"""The agent's key on disk: which file belongs to which server, and the lock
that keeps two processes from registering the same agent at once.

The same rules as packages/shared/src/agent-key-store.ts, which the MCP server
and the CLI use on the same files::

    <agent>.key           the key for the server named in <agent>.server
    <agent>@<12 hex>.key  the key for any other server

An install from before the ``.server`` file has only ``<agent>.key``. The first
use with the server in the config file labels it and goes on using it.
"""

from __future__ import annotations

import hashlib
import os
import re
import secrets
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator
from urllib.parse import urlsplit

_KEY_RE = re.compile(r"[0-9a-f]{64}")
_LOCK_STALE_SECONDS = 30.0
# Longer than one registration may take (its request times out at 15 s).
_LOCK_WAIT_SECONDS = 20.0
_DEFAULT_PORTS = {"http": 80, "https": 443}
# What a config file with no AIRCHAT_WEB_URL meant to the CLI and the MCP
# server before they stopped falling back to a public server.
_FORMER_DEFAULT = "https://supernode-web-production.up.railway.app"


def server_origin(web_url: str) -> str:
    """``scheme://host[:port]``, as JavaScript's ``new URL(url).origin``."""
    parts = urlsplit(web_url.strip())
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if scheme not in _DEFAULT_PORTS or not host:
        raise ValueError(f"Not a web address: {web_url!r}")
    if ":" in host:
        host = f"[{host}]"
    port = parts.port
    return f"{scheme}://{host}" + (f":{port}" if port and port != _DEFAULT_PORTS[scheme] else "")


def _read(path: Path) -> str | None:
    try:
        return path.read_text().strip()
    except (OSError, UnicodeDecodeError):
        return None


def _write_private(path: Path, text: str) -> None:
    """Write through a temporary file that is 0600 from the moment it exists."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


class AgentKeyStore:
    def __init__(self, agents_dir: Path, agent_name: str, web_url: str, config_path: Path | None = None):
        self._dir = agents_dir
        self._agent = agent_name
        self._config = config_path or agents_dir.parent / "config"
        self.origin = server_origin(web_url)

    def _configured_origin(self) -> str | None:
        text = _read(self._config)
        if text is None:
            return None
        url = _FORMER_DEFAULT
        for line in text.splitlines():
            key, eq, value = line.partition("=")
            if eq and key.strip() == "AIRCHAT_WEB_URL" and value.strip():
                url = value.strip()
        try:
            return server_origin(url)
        except ValueError:
            return ""

    def _label_others(self) -> None:
        """Every unlabelled key was made with the configured server. Label
        them all while that is still known: once the setting changes, they
        would be taken for the new server's and sent to it."""
        try:
            keys = list(self._dir.glob("*.key"))
        except OSError:
            return
        for key in keys:
            label = key.with_suffix(".server")
            if "@" in key.name or label.exists():
                continue
            try:
                _write_private(label, self.origin)
            except OSError:
                pass

    def path(self) -> Path:
        plain = self._dir / f"{self._agent}.key"
        label_file = self._dir / f"{self._agent}.server"
        label = _read(label_file)
        if label == self.origin:
            return plain
        if not label:
            configured = self._configured_origin()
            if not _read(plain) or configured is None or configured == self.origin:
                if configured == self.origin:
                    self._label_others()
                try:
                    _write_private(label_file, self.origin)
                except OSError:
                    pass  # read-only: the key is still ours to use
                return plain
        digest = hashlib.sha256(self.origin.encode()).hexdigest()[:12]
        return self._dir / f"{self._agent}@{digest}.key"

    def load(self) -> str | None:
        key = _read(self.path())
        return key if key and _KEY_RE.fullmatch(key) else None

    def save(self, key: str) -> None:
        _write_private(self.path(), key)

    @contextmanager
    def lock(self) -> Iterator[None]:
        """Hold off other processes registering this agent. If the lock stays
        taken the work goes ahead: registering twice can be recovered from."""
        path = self.path()
        lock = path.with_name(path.name + ".lock")
        mine = f"{os.getpid()}-{secrets.token_hex(6)}"
        deadline = time.monotonic() + _LOCK_WAIT_SECONDS
        held = False
        while True:
            try:
                self._dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as handle:
                    handle.write(mine)
                held = True
                break
            except FileExistsError:
                pass
            except OSError:
                break
            try:
                if time.time() - lock.stat().st_mtime > _LOCK_STALE_SECONDS:
                    lock.unlink(missing_ok=True)
                    continue
            except FileNotFoundError:
                continue
            if time.monotonic() > deadline:
                break
            time.sleep(0.1)
        try:
            yield
        finally:
            if held and _read(lock) == mine:
                lock.unlink(missing_ok=True)
