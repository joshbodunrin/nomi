"""Private bounded per-record journal. No application objects or credentials stored."""

import base64
import hashlib
import json
import os
import re
import stat
import struct
import threading
import uuid
from collections import deque
from pathlib import Path

MAGIC = b"AICJ0001"
HEADER = 44


class SpoolRefused(ValueError):
    """A spool another nomi SDK wrote; the message names no path or content."""


# The TypeScript SDK marks its spools ("sdk": "typescript" in binding.json). Its lock
# is an owner file, not flock, so neither SDK could see the other holding a spool:
# each refuses the other's.
TYPESCRIPT_SPOOL = (
    "this spool was written by the nomi TypeScript SDK; a Python process cannot use it: "
    "give this process its own spool directory"
)


def private_directory(info):
    """The spool folder's rule: owned by this user, mode exactly 0700."""
    return info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700


def folder_facts(directory):
    """What the connection check (nomi.check) reports about a spool folder, read
    without creating, locking or writing anything: the same rules a Journal applies
    when it opens the folder (absolute, not a symbolic link, made with its parent
    already there, owned by this user with mode 0700, writable)."""
    path = Path(directory)
    facts = dict(state="not_usable", path=str(directory), owner=None, mode=None,
                 writable=None, reason=None)
    if not path.is_absolute():
        facts["reason"] = "not an absolute path"
        return facts
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        info = None
    except OSError as error:
        facts["reason"] = "cannot be read: " + type(error).__name__
        return facts
    if info is None:
        # A Journal creates the folder (mode 0700), never its parent.
        parent = path.parent
        try:
            parent_info = os.stat(parent)
        except OSError:
            facts["reason"] = "does not exist, and neither does its parent folder"
            return facts
        writable = stat.S_ISDIR(parent_info.st_mode) and os.access(parent, os.W_OK | os.X_OK)
        facts["writable"] = writable
        if writable:
            facts["state"] = "creatable"
            facts["reason"] = "does not exist; durable delivery creates it with mode 0700"
        else:
            facts["reason"] = "does not exist, and its parent folder is not writable by this user"
        return facts
    if stat.S_ISLNK(info.st_mode):
        facts["reason"] = "a symbolic link"
        return facts
    if not stat.S_ISDIR(info.st_mode):
        facts["reason"] = "not a folder"
        return facts
    facts["owner"] = "this_user" if info.st_uid == os.getuid() else "another_user"
    facts["mode"] = "%04o" % stat.S_IMODE(info.st_mode)
    facts["writable"] = os.access(path, os.W_OK | os.X_OK)
    problems = []
    if facts["owner"] != "this_user":
        problems.append("owned by another user")
    if stat.S_IMODE(info.st_mode) != 0o700:
        problems.append("mode is not 0700")
    if not facts["writable"]:
        problems.append("not writable by this user")
    if not problems and _spool_sdk(path) not in (None, "python"):
        # Read only: a spool the TypeScript SDK wrote is refused when a Journal opens it.
        problems.append(TYPESCRIPT_SPOOL)
    if problems:
        facts["reason"] = "; ".join(problems)
    else:
        facts["state"] = "exists"
    return facts


def _spool_sdk(path):
    """The SDK that wrote the spool in `path` (its binding.json's "sdk", "python" when
    absent), or None when there is no readable binding. Reads, never writes."""
    try:
        fd = os.open(path / "binding.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as stream:
            data = json.loads(stream.read(4097))
    except (OSError, ValueError):
        return None
    return str(data.get("sdk", "python")) if isinstance(data, dict) else None


class Journal:
    def __init__(
        self,
        directory,
        binding,
        *,
        max_bytes=16 * 1024 * 1024,
        max_records=1024,
        max_payload=32768,
        recover_tail=False,
        rotate_token=False,
    ):
        try:
            import fcntl
        except ImportError:
            raise ValueError(
                "durable delivery requires POSIX flock and directory fsync support"
            ) from None
        if not (
            65536 <= max_bytes <= 256 * 1024 * 1024
            and 1 <= max_records <= 4096
            and 1024 <= max_payload <= 32768
        ):
            raise ValueError("invalid journal bounds")
        self.path = Path(directory)
        if not self.path.is_absolute() or self.path.is_symlink():
            raise ValueError("spool_directory must be an absolute private directory")
        self.path.mkdir(mode=0o700, parents=False, exist_ok=True)
        info = self.path.stat()
        if not private_directory(info):
            raise ValueError(
                "spool_directory must be owned by this user with mode 0700"
            )
        self.pid = os.getpid()
        self.lock = threading.RLock()
        self.max_bytes, self.max_records, self.max_payload = (
            max_bytes,
            max_records,
            max_payload,
        )
        self.pending: deque[str] = deque()
        self.sizes: dict[str, int] = {}
        self.rejected = self.partial = self.uncertain = 0
        self.poisoned = False
        self.closed = False
        self.acknowledged = 0
        self.fd = self._open("owner.lock", os.O_CREAT | os.O_RDWR)
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(self.fd)
            raise ValueError(
                "spool already owned; stop its client before recovery/status"
            ) from None
        try:
            self._initialize(binding, recover_tail, rotate_token)
            self.recovered_pending = len(self.pending)
        except BaseException:
            self.close()
            raise
        # Closing the inherited descriptor does not unlock the parent's flock.
        # Weak reference avoids keeping every closed client alive forever.
        import weakref

        ref = weakref.ref(self)

        def child():
            instance = ref()
            if instance is not None and not instance.closed:
                os.close(instance.fd)
                instance.closed = True

        os.register_at_fork(after_in_child=child)

    def _open(self, name, flags):
        fd = os.open(self.path / name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_nlink != 1
        ):
            os.close(fd)
            raise ValueError(
                "journal files must be private regular files, without hardlinks"
            )
        return fd

    def _sync_directory(self):
        fd = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def _write(self, name, data):
        fd = self._open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        except BaseException:
            raise

    def _read(self, name, limit):
        fd = self._open(name, os.O_RDONLY)
        with os.fdopen(fd, "rb") as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("journal record exceeds configured bound")
        return data

    def _initialize(self, binding, recover_tail, rotate_token):
        names = []
        with os.scandir(self.path) as entries:
            for entry in entries:
                names.append(entry.name)
                if len(names) > self.max_records + 3:
                    raise ValueError("journal inventory exceeds configured count")
        manifest = {"version": 1, **binding}
        if "binding.json" in names:
            old = json.loads(self._read("binding.json", 4096))
            if isinstance(old, dict) and old.get("sdk", "python") != "python":
                raise SpoolRefused(TYPESCRIPT_SPOOL)
            compare = dict(old)
            if rotate_token:
                compare["credential_sha256"] = manifest["credential_sha256"]
            if compare != manifest:
                raise ValueError(
                    "spool source/destination/producer/credential mismatch; use original binding or a new spool"
                )
            if old != manifest:
                if "binding.tmp" in names:
                    raise ValueError(
                        "uncertain credential rotation; inspect binding.tmp before retry"
                    )
                self._write("binding.tmp", json.dumps(manifest).encode())
                os.replace(self.path / "binding.tmp", self.path / "binding.json")
                self._sync_directory()
        else:
            if set(names) != {"owner.lock"}:
                raise ValueError(
                    "incomplete spool initialization; preserve and inspect directory"
                )
            self._write("binding.tmp", json.dumps(manifest).encode())
            os.replace(self.path / "binding.tmp", self.path / "binding.json")
            self._sync_directory()
            # Persist newly created directory entry as well.
            fd = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        for name in sorted(names):
            if name in ("owner.lock", "binding.json"):
                continue
            if not re.fullmatch(
                r"[0-9a-f]{32}\.(pending|tmp|acked|rejected|partial|uncertain)", name
            ):
                raise ValueError("unrecognized journal entry; operator review required")
            raw = self._read(name, self.max_payload * 2 + 1024)
            self.sizes[name] = len(raw)
            if name.endswith(".partial"):
                self.partial += 1
                continue
            valid = self._decode(raw, allow_partial=name.endswith(".tmp"))
            if name.endswith(".tmp"):
                if not recover_tail:
                    raise ValueError(
                        "unpublished record; retry explicitly with recover_tail=True"
                    )
                fd = self._open(name, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
                suffix = "pending" if valid is not None else "partial"
                new = name[:-3] + suffix
                os.rename(self.path / name, self.path / new)
                self._sync_directory()
                self.sizes[new] = self.sizes.pop(name)
                name = new
                if suffix == "partial":
                    self.partial += 1
            if name.endswith(".pending"):
                self.pending.append(name)
            elif name.endswith(".rejected"):
                self.rejected += 1
            elif name.endswith(".uncertain"):
                self.uncertain += 1
            elif name.endswith(".acked"):
                self._reclaim(name)
        if len(self.sizes) > self.max_records or self.bytes_used > self.max_bytes:
            raise ValueError(
                "retained journal exceeds configured limits; increase within hard bounds"
            )

    @property
    def bytes_used(self):
        return 8192 + sum(self.sizes.values())

    def _decode(self, raw, allow_partial=False):
        if len(raw) < HEADER:
            if allow_partial and MAGIC.startswith(raw[:8]):
                return None
            raise ValueError("invalid journal frame header")
        length = struct.unpack(">I", raw[8:12])[0]
        if raw[:8] != MAGIC or length > self.max_payload * 2 + 980:
            raise ValueError("invalid journal frame length/version")
        if len(raw) < HEADER + length and allow_partial:
            return None
        body = raw[HEADER:]
        if len(body) != length or hashlib.sha256(body).digest() != raw[12:HEADER]:
            raise ValueError(
                "journal checksum/length corruption; continuity unavailable"
            )
        data = json.loads(body)
        if data["version"] != 1 or data["signal"] not in ("traces", "lifecycle"):
            raise ValueError("unsupported journal record")
        payload = base64.b64decode(data["payload"], validate=True)
        if len(payload) > self.max_payload:
            raise ValueError("journal payload exceeds bound")
        return data["signal"], payload

    def append(self, kind, payload):
        with self.lock:
            if self.closed or self.poisoned:
                return False
            if len(payload) > self.max_payload:
                return False
            body = json.dumps(
                {
                    "version": 1,
                    "signal": kind,
                    "payload": base64.b64encode(payload).decode(),
                },
                separators=(",", ":"),
            ).encode()
            frame = (
                MAGIC
                + struct.pack(">I", len(body))
                + hashlib.sha256(body).digest()
                + body
            )
            if (
                len(self.sizes) >= self.max_records
                or self.bytes_used + len(frame) > self.max_bytes
            ):
                return False
            name = uuid.uuid4().hex
            # Reserve space before I/O, including uncertain partial writes.
            self.sizes[name + ".tmp"] = len(frame)
            try:
                self._write(name + ".tmp", frame)
                os.rename(self.path / (name + ".tmp"), self.path / (name + ".pending"))
                self._sync_directory()
            except OSError:
                self.poisoned = True
                return False
            self.sizes[name + ".pending"] = self.sizes.pop(name + ".tmp")
            self.pending.append(name + ".pending")
            return True

    def next(self):
        with self.lock:
            if self.closed or self.poisoned or not self.pending:
                return None
            name = self.pending[0]
            self.pending.rotate(-1)
            try:
                result = self._decode(self._read(name, self.max_payload * 2 + 1024))
                return name, result
            except (OSError, ValueError):
                self.poisoned = True
                return None

    def _reclaim(self, name):
        os.unlink(self.path / name)
        self._sync_directory()
        self.sizes.pop(name)

    def _reclaim_many(self, names):
        for name in names:
            os.unlink(self.path / name)
        self._sync_directory()
        for name in names:
            self.sizes.pop(name)

    def finish(self, name, accepted):
        with self.lock:
            if self.poisoned or self.closed:
                return False
            suffix = (
                ".acked"
                if accepted is True
                else ".uncertain"
                if accepted == "partial"
                else ".rejected"
            )
            target = name.rsplit(".", 1)[0] + suffix
            try:
                os.rename(self.path / name, self.path / target)
                self._sync_directory()
                self.sizes[target] = self.sizes.pop(name)
                self.pending.remove(name)
                if accepted is True:
                    self.acknowledged += 1
                    self._reclaim(target)
                elif accepted == "partial":
                    self.uncertain += 1
                else:
                    self.rejected += 1
                return True
            except OSError:
                self.poisoned = True
                return False

    def finish_many(self, names, accepted):
        """Finish records sent together in one request: same outcome, one directory sync per stage."""
        if len(names) == 1:
            return self.finish(names[0], accepted)
        with self.lock:
            if self.poisoned or self.closed:
                return False
            suffix = (
                ".acked"
                if accepted is True
                else ".uncertain"
                if accepted == "partial"
                else ".rejected"
            )
            try:
                targets = []
                for name in names:
                    target = name.rsplit(".", 1)[0] + suffix
                    os.rename(self.path / name, self.path / target)
                    targets.append((name, target))
                self._sync_directory()
                for name, target in targets:
                    self.sizes[target] = self.sizes.pop(name)
                    self.pending.remove(name)
                if accepted is True:
                    self.acknowledged += len(targets)
                    self._reclaim_many([target for _, target in targets])
                elif accepted == "partial":
                    self.uncertain += len(targets)
                else:
                    self.rejected += len(targets)
                return True
            except OSError:
                self.poisoned = True
                return False

    def status(self):
        with self.lock:
            return dict(
                pending=len(self.pending),
                rejected=self.rejected,
                uncertain=self.uncertain,
                recovered_pending_initial=self.recovered_pending,
                partial=self.partial,
                journal_bytes=self.bytes_used,
                journal_records=len(self.sizes),
                poisoned=self.poisoned,
                acknowledged=self.acknowledged,
                owner_pid=self.pid,
                ownership="released" if self.closed else "exclusive",
            )

    def close(self):
        with self.lock:
            if not self.closed and os.getpid() == self.pid:
                os.close(self.fd)
                self.closed = True
