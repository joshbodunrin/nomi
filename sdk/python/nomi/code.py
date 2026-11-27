"""Which code ran: the version (a commit) and where each scope was opened.

Version sources, first match wins:
  {prefix}_CODE_VERSION       an explicit commit or version (set by CI or a deploy)
  {prefix}_CODE_VERSION_FILE  a release file: JSON with "commit"/"sha"/"revision",
                              or plain text whose first line is the version
  git                         the repository containing the working directory
The repository (which codebase) is its root commit; see `repository`.
Locations are recorded relative to the code root (the git root, the release file's
folder, or {prefix}_CODE_ROOT); code outside it is named by module, never by path.
"""

import inspect
import json
import os
import re
import subprocess
from pathlib import Path

_VERSION = re.compile(r"[0-9A-Za-z._+-]{1,64}")
_PACKAGE = str(Path(__file__).resolve().parent)


def _valid(value):
    value = str(value or "").strip()
    return value if _VERSION.fullmatch(value) else None


def _git_root(start):
    for path in (start, *start.parents):
        if (path / ".git").exists():
            return path
    return None


def _git_commit(root):
    git = root / ".git"
    if git.is_file():  # worktree or submodule: "gitdir: <path>"
        text = git.read_text().strip()
        if text.startswith("gitdir:"):
            git = (root / text.split(":", 1)[1].strip()).resolve()
    head = (git / "HEAD").read_text().strip()
    if not head.startswith("ref:"):
        return _valid(head)
    ref = head.split(":", 1)[1].strip()
    for base in (git, git.parent.parent if git.parent.name == "worktrees" else git):
        loose = base / ref
        if loose.is_file():
            return _valid(loose.read_text())
        packed = base / "packed-refs"
        if packed.is_file():
            for line in packed.read_text().splitlines():
                parts = line.split()
                if len(parts) == 2 and parts[1] == ref:
                    return _valid(parts[0])
    return None


def _git_dirty(root):
    try:
        result = subprocess.run(
            ["git", "-C", str(root), "status", "--porcelain", "--untracked-files=no"],
            capture_output=True, text=True, timeout=2,
        )
        return bool(result.stdout.strip()) if result.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def _release_file(path):
    text = Path(path).read_text()[:65536]
    try:
        data = json.loads(text)
    except ValueError:
        return _valid(text.splitlines()[0] if text.strip() else "")
    if isinstance(data, dict):
        for key in ("commit", "sha", "revision", "version"):
            if _valid(data.get(key)):
                return _valid(data.get(key))
    return None


def detect(prefix, cwd=None):
    """Returns (version or None, root or None). Never raises."""
    try:
        cwd = Path(cwd or os.getcwd()).resolve()
        explicit_root = os.environ.get(prefix + "_CODE_ROOT")
        git_root = _git_root(cwd)
        root = Path(explicit_root).resolve() if explicit_root else None
        explicit = _valid(os.environ.get(prefix + "_CODE_VERSION"))
        if explicit:
            return {"commit": explicit, "source": "environment"}, root or git_root or cwd
        release = os.environ.get(prefix + "_CODE_VERSION_FILE")
        if release:
            commit = _release_file(release)
            folder = Path(release).resolve().parent
            if commit:
                return {"commit": commit, "source": "release_file"}, root or folder
        if git_root:
            commit = _git_commit(git_root)
            if commit:
                return {"commit": commit, "dirty": _git_dirty(git_root), "source": "git"}, root or git_root
        return None, root or cwd
    except Exception:
        return None, None


_ROOT_COMMIT = re.compile(r"[0-9a-f]{7,64}")


def _root_commits(values):
    found = sorted({str(v).strip().lower() for v in values if _ROOT_COMMIT.fullmatch(str(v).strip().lower())})
    return found[:8] or None


def repository(prefix, cwd=None):
    """Which codebase this is, as the repository's root commit(s): the same in every
    clone, with or without a remote. Sources, first match wins:
      {prefix}_ROOT_COMMIT        explicit (comma-separated for several roots)
      {prefix}_CODE_VERSION_FILE  a release file with "root_commit" or "root_commits"
      git                         `git rev-list --max-parents=0 HEAD`
    Otherwise {"state": "unknown", "reason": ...}. A shallow clone's oldest commit is
    a cut-off, not the root, so it is unknown. Never raises."""
    try:
        explicit = os.environ.get(prefix + "_ROOT_COMMIT")
        if explicit:
            roots = _root_commits(explicit.split(","))
            if roots:
                return {"root_commits": roots, "source": "environment"}
            return {"state": "unknown", "reason": "invalid_root_commit"}
        release = os.environ.get(prefix + "_CODE_VERSION_FILE")
        if release:
            try:
                data = json.loads(Path(release).read_text()[:65536])
            except (OSError, ValueError):
                data = None
            if isinstance(data, dict):
                value = data.get("root_commits", data.get("root_commit"))
                roots = _root_commits(value if isinstance(value, list) else [value])
                if roots:
                    return {"root_commits": roots, "source": "release_file"}
        root = _git_root(Path(cwd or os.getcwd()).resolve())
        if root is None:
            return {"state": "unknown", "reason": "no_git_repository"}
        git = root / ".git"
        if git.is_file():
            text = git.read_text().strip()
            if text.startswith("gitdir:"):
                git = (root / text.split(":", 1)[1].strip()).resolve()
        common = git.parent.parent if git.parent.name == "worktrees" else git
        if (git / "shallow").exists() or (common / "shallow").exists():
            return {"state": "unknown", "reason": "shallow_clone"}
        result = subprocess.run(
            ["git", "-C", str(root), "rev-list", "--max-parents=0", "HEAD"],
            capture_output=True, text=True, timeout=2,
        )
        roots = _root_commits(result.stdout.split()) if result.returncode == 0 else None
        if roots:
            return {"root_commits": roots, "source": "git"}
        return {"state": "unknown", "reason": "git_unreadable"}
    except Exception:
        return {"state": "unknown", "reason": "git_unreadable"}


def location(root, frame):
    """The first caller frame outside this package and contextlib, as a location."""
    try:
        while frame is not None:
            name = frame.f_code.co_filename
            if not name.startswith(_PACKAGE) and not name.endswith("contextlib.py"):
                break
            frame = frame.f_back
        if frame is None:
            return None
        found = {"function": frame.f_code.co_name[:128], "line": frame.f_lineno}
        path = Path(frame.f_code.co_filename).resolve()
        if root is not None and path.is_relative_to(root):
            found["file"] = path.relative_to(root).as_posix()[:256]
        else:
            found["module"] = str(frame.f_globals.get("__name__", ""))[:128]
        return found
    except Exception:
        return None


def function_location(function, root):
    """File (or module), function and first line of a Python function, or None."""
    try:
        function = inspect.unwrap(function) if callable(function) else None
        function = getattr(function, "__func__", function)
        code = getattr(function, "__code__", None)
        if code is None:
            return None
        name = getattr(function, "__qualname__", code.co_name)
        found = {"function": name[:128], "line": code.co_firstlineno}
        path = Path(code.co_filename).resolve()
        if root is not None and path.is_relative_to(root):
            found["file"] = path.relative_to(root).as_posix()[:256]
        else:
            found["module"] = str(getattr(function, "__module__", ""))[:128]
        return found
    except Exception:
        return None
