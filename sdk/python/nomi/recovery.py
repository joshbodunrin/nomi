"""Explicit stopped-spool status and replay; never runs an application task."""

import argparse
import hashlib
import json
import os
import stat
from pathlib import Path

from .client import Client
from .journal import Journal


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("status", "resume"))
    parser.add_argument("--spool", required=True)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--producer", required=True)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--timeout", type=float, default=5)
    parser.add_argument("--recover-tail", action="store_true")
    parser.add_argument("--rotate-token", action="store_true")
    parser.add_argument("--journal-bytes", type=int, default=16 * 1024 * 1024)
    parser.add_argument("--journal-records", type=int, default=1024)
    parser.add_argument("--max-event-bytes", type=int, default=32768)
    parser.add_argument("--recovery-batch", type=int, default=16)
    parser.add_argument("--allow-insecure-http", action="store_true",
                        help="allow plain http to a host that is not this machine "
                        "(the write token is then sent unencrypted)")
    parser.add_argument("--remote", action="store_true",
                        help="nomi is on another machine behind a loopback endpoint "
                        "(an SSH tunnel): use the remote delivery timing")
    args = parser.parse_args()
    try:
        if not (Path(args.spool) / "binding.json").is_file():
            raise ValueError("existing explicitly selected spool required")
        fd = os.open(args.token_file, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "r") as stream:
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600
            ):
                raise ValueError(
                    "token file must be private (0600) and owned by this user"
                )
            token = stream.read(258).strip()
        options = dict(
            max_bytes=args.journal_bytes,
            max_records=args.journal_records,
            max_payload=args.max_event_bytes,
            recover_tail=args.recover_tail,
            rotate_token=args.rotate_token,
        )
        if args.command == "status":
            # Binding matches the client's own endpoint form.
            from .endpoint import parse

            url = parse(args.endpoint, args.allow_insecure_http)
            journal = Journal(
                args.spool,
                dict(
                    endpoint=url.spool_identity,
                    source=args.source,
                    producer=args.producer,
                    credential_sha256=hashlib.sha256(token.encode()).hexdigest(),
                ),
                **options,
            )
            try:
                print(json.dumps(journal.status(), sort_keys=True))
            finally:
                journal.close()
            return 0
        client = Client(
            args.endpoint,
            token,
            args.producer,
            delivery="durable",
            spool_directory=args.spool,
            source=args.source,
            journal_bytes=args.journal_bytes,
            journal_records=args.journal_records,
            max_event_bytes=args.max_event_bytes,
            recovery_batch=args.recovery_batch,
            recover_tail=args.recover_tail,
            rotate_token=args.rotate_token,
            allow_insecure_http=args.allow_insecure_http,
            remote=args.remote,
        )
        ok = client.close(args.timeout)
        print(json.dumps({"complete": ok, **client.diagnostics()}, sort_keys=True))
        return 0 if ok else 2
    except ValueError as exc:
        parser.exit(
            2,
            f"Recovery refused: {exc}. Preserve uncertain files; see Durable delivery in the nomi Python SDK README.\n",
        )
    except OSError as exc:
        # Report actionable errno without private paths or content.
        parser.exit(
            2,
            f"Recovery I/O failed (errno {exc.errno}); verify private paths and permissions, preserve uncertain files.\n",
        )


if __name__ == "__main__":
    raise SystemExit(main())
