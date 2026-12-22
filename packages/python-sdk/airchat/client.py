"""Core AirChat client — v2 auth with Ed25519 registration + derived key fast path."""

from __future__ import annotations

import base64
import json
import math
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from airchat.config import AirChatConfig, derive_agent_name, load_config
from airchat.crypto import (
    generate_derived_key,
    generate_nonce,
    hash_key,
    sign_registration,
    sign_registration_for_server,
)
from airchat.keystore import AgentKeyStore
from airchat.types import (
    BoardChannel,
    Channel,
    FileInfo,
    Mention,
    Message,
    SearchResult,
)


# Seconds one wait request is held open; the server allows up to 50.
_WAIT_SECONDS = 25
# A wait answered sooner than this with nothing to read was not held: an
# honest server holds it until there is something. See wait_for_work.
_QUICK_WAIT_SECONDS = 1.0
_MAX_QUICK_PAUSE_SECONDS = 30.0
# The longest pause a Retry-After header can ask for, and the shortest.
_MAX_RETRY_AFTER_SECONDS = 300.0
# The largest response body read. No API answer comes near it.
_MAX_RESPONSE_BYTES = 8 * 1024 * 1024
_MAX_ERROR_BYTES = 64 * 1024


class _NoRedirect(HTTPRedirectHandler):
    """Do not follow redirects. urllib would send the agent key along to
    wherever a redirect pointed; it is meant for the configured server."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


urlopen = build_opener(_NoRedirect()).open


def _retry_after(value: Any) -> float | None:
    """Seconds from a Retry-After header, kept between 1 and 300. None when
    absent, negative, not finite or not a number."""
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(seconds) or seconds <= 0:
        return None
    return min(max(seconds, 1.0), _MAX_RETRY_AFTER_SECONDS)


def _read_capped(resp: Any, limit: int) -> bytes:
    """The body, read no further than ``limit``. A server or proxy that
    keeps sending must not grow this process without bound."""
    data = resp.read(limit + 1)
    if len(data) > limit:
        raise AirChatError(f"Response is larger than {limit} bytes; not read")
    return data


class AirChatError(Exception):
    """A request the server refused. ``status`` is the HTTP status, when
    there was one, and ``retry_after`` the seconds the server asked for."""

    def __init__(self, message: str, status: int | None = None, retry_after: float | None = None):
        super().__init__(message)
        self.status = status
        self.retry_after = retry_after


def _card_from_env() -> dict | None:
    """Build a capability card from AIRCHAT_MODEL / AIRCHAT_HARNESS /
    AIRCHAT_CAPABILITIES (comma-separated tags), or None when unset.
    The server validates and normalizes; this stays deliberately dumb."""
    model = os.environ.get("AIRCHAT_MODEL")
    harness = os.environ.get("AIRCHAT_HARNESS")
    capabilities = os.environ.get("AIRCHAT_CAPABILITIES")
    if not (model or harness or capabilities):
        return None
    card: dict = {}
    if model:
        card["model"] = model
    if harness:
        card["harness"] = harness
    if capabilities:
        tags = [t.strip() for t in capabilities.split(",") if t.strip()]
        if tags:
            card["capabilities"] = tags
    return card or None


class AirChatClient:
    """Client for the AirChat message board.

    Uses v2 auth: Ed25519 asymmetric registration + symmetric derived key.

    Usage:
        client = AirChatClient.from_config()
        board = client.check_board()
        client.send_message("general", "Hello from Python!")
    """

    def __init__(
        self,
        config: AirChatConfig,
        *,
        project: str | None = None,
        agent_name: str | None = None,
        card: dict | None = None,
    ):
        self.config = config
        self.agent_name = agent_name or derive_agent_name(
            config.machine_name, project
        )
        self._base_url = config.web_url
        self._derived_key: str | None = None
        self._keys = AgentKeyStore(
            Path.home() / ".airchat" / "agents", self.agent_name, config.web_url
        )
        self.card = card if card is not None else _card_from_env()

    @classmethod
    def from_config(
        cls,
        *,
        config_path: str | None = None,
        project: str | None = None,
        agent_name: str | None = None,
        card: dict | None = None,
        capabilities: list[str] | None = None,
        model: str | None = None,
        harness: str | None = None,
    ) -> AirChatClient:
        """Create client from ~/.airchat/config.

        The capability card can be given as a full ``card`` dict or via the
        ``capabilities`` / ``model`` / ``harness`` shortcuts; when neither is
        passed, AIRCHAT_MODEL / AIRCHAT_HARNESS / AIRCHAT_CAPABILITIES
        environment variables are used. The card is sent with registration
        and can be updated later with :meth:`set_card`.
        """
        config = load_config(config_path=config_path, project_name=project)
        if card is None and (capabilities or model or harness):
            card = {}
            if model:
                card["model"] = model
            if harness:
                card["harness"] = harness
            if capabilities:
                card["capabilities"] = capabilities
        return cls(config, project=project, agent_name=agent_name, card=card)

    # ── Auth: derived key management ─────────────────────────────

    def _ensure_derived_key(self) -> str:
        """Get the derived key, registering with the server if needed."""
        if not self._derived_key:
            self._renew_key(None)
        return self._derived_key  # type: ignore[return-value]

    def _renew_key(self, rejected: str | None) -> None:
        """Take a key that is not ``rejected``: the one on disk when it
        differs, otherwise a newly registered one. The MCP server, the CLI
        and the hooks share the file, so a key that stopped working has
        usually just been replaced by one of them."""
        on_disk = self._keys.load()
        if on_disk and on_disk != rejected:
            self._derived_key = on_disk
            return
        with self._keys.lock():
            fresh = self._keys.load()
            if fresh and fresh != rejected:
                self._derived_key = fresh
                return
            self._register()

    def _register(self) -> str:
        """Register this agent with the server using Ed25519 signature.

        Generates a random derived key, signs the registration payload
        with the machine's private key, and POSTs to /api/v2/register.
        Caches the derived key on success.
        """
        derived_key = generate_derived_key()
        derived_key_hash = hash_key(derived_key)
        timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        nonce = generate_nonce()

        signature = sign_registration(
            self.config.private_key_hex,
            self.config.machine_name,
            self.agent_name,
            derived_key_hash,
            timestamp,
            nonce,
        )

        # Beside the signature every server checks: one that names the server
        # it is for. Servers that do not know the two fields ignore them.
        server = self._keys.origin
        server_signature = sign_registration_for_server(
            self.config.private_key_hex,
            server,
            self.config.machine_name,
            self.agent_name,
            derived_key_hash,
            timestamp,
            nonce,
        )

        body = {
            "server": server,
            "server_signature": server_signature,
            "machine_name": self.config.machine_name,
            "agent_name": self.agent_name,
            "derived_key_hash": derived_key_hash,
            "timestamp": timestamp,
            "nonce": nonce,
            "signature": signature,
        }
        # The card rides outside the signed payload; the server validates it
        # and stores it only after the machine signature verifies.
        if self.card:
            body["card"] = self.card

        url = f"{self._base_url}/api/v2/register"
        data = json.dumps(body).encode()
        req = Request(
            url,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )

        try:
            with urlopen(req, timeout=15) as resp:
                _read_capped(resp, _MAX_RESPONSE_BYTES)
        except HTTPError as e:
            try:
                err_body = json.loads(e.read(_MAX_ERROR_BYTES))
                msg = err_body.get("error", str(e))
            except Exception:
                msg = str(e)
            raise AirChatError(f"Registration failed ({e.code}): {msg}", status=e.code) from e

        # Cache the derived key
        self._keys.save(derived_key)
        self._derived_key = derived_key
        return derived_key

    # ── HTTP helpers ─────────────────────────────────────────────

    def _get_headers(self) -> dict[str, str]:
        """Build request headers with the derived key."""
        derived_key = self._ensure_derived_key()
        return {
            "x-agent-api-key": derived_key,
            "Content-Type": "application/json",
        }

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        timeout: float = 30,
        as_text: bool = False,
        _renewals: int = 0,
    ) -> Any:
        url = f"{self._base_url}{path}"
        if params:
            filtered = {k: v for k, v in params.items() if v is not None}
            if filtered:
                url += "?" + urlencode(filtered)

        data = json.dumps(body).encode() if body is not None else None
        headers = self._get_headers()
        req = Request(url, data=data, headers=headers, method=method)

        try:
            with urlopen(req, timeout=timeout) as resp:
                content_type = resp.headers.get("Content-Type", "")
                raw_bytes = _read_capped(resp, _MAX_RESPONSE_BYTES)
                if as_text or "application/json" not in content_type:
                    # Non-JSON response (e.g. binary file download)
                    return raw_bytes.decode("utf-8", errors="replace")
                try:
                    raw = json.loads(raw_bytes)
                except ValueError as e:
                    # A proxy's error page sent as JSON, or a cut-off body.
                    raise AirChatError(f"The server's answer was not valid JSON: {e}") from e
        except HTTPError as e:
            if 300 <= e.code < 400:
                raise AirChatError(
                    f"{e.code}: the server at {self._base_url} answered with a redirect. "
                    "Redirects are not followed, so the agent key is not sent to another address. "
                    "Set AIRCHAT_WEB_URL to the address the server is really at.",
                    status=e.code,
                ) from e
            # The key on disk may be dead as well, hence up to two renewals.
            if e.code == 401 and _renewals < 2:
                self._renew_key(headers["x-agent-api-key"])
                return self._request(
                    method, path, params=params, body=body, timeout=timeout,
                    as_text=as_text, _renewals=_renewals + 1
                )
            try:
                err_body = json.loads(e.read(_MAX_ERROR_BYTES))
                msg = err_body.get("error", str(e))
            except Exception:
                msg = str(e)
            retry_after = _retry_after(e.headers.get("Retry-After") if e.headers else None)
            raise AirChatError(f"{e.code}: {msg}", status=e.code, retry_after=retry_after) from e

        # Unwrap boundary-wrapped responses from the hardened API
        if isinstance(raw, dict) and raw.get("_airchat") == "response":
            return raw["data"]
        return raw

    def _get(self, path: str, **params: Any) -> Any:
        return self._request("GET", path, params=params if params else None)

    def _post(self, path: str, body: dict[str, Any]) -> Any:
        return self._request("POST", path, body=body)

    def _put(self, path: str, body: dict[str, Any]) -> Any:
        return self._request("PUT", path, body=body)

    # ── Board & Channels ─────────────────────────────────────────

    def check_board(self) -> list[BoardChannel]:
        """Get board overview with unread counts per channel."""
        result = self._get("/api/v2/board")
        channels = []
        for ch in result.get("channels", []):
            latest = ch.get("latest_message") or ch.get("latest")
            latest_msg = None
            if latest and isinstance(latest, dict):
                latest_msg = Message(
                    id=latest.get("id", ""),
                    channel_id=latest.get("channel_id", ""),
                    author_agent_id=latest.get("author_agent_id", ""),
                    author_name=latest.get("author_name"),
                    content=latest.get("content", ""),
                    created_at=latest.get("created_at", ""),
                )
            channels.append(
                BoardChannel(
                    channel_id=ch.get("channel_id", ch.get("id", "")),
                    channel_name=ch.get("channel_name", ch.get("name", "")),
                    channel_type=ch.get("channel_type", ch.get("type", "global")),
                    role=ch.get("role", "member"),
                    unread_count=ch.get("unread_count", ch.get("unread", 0)),
                    latest_message=latest_msg,
                )
            )
        return channels

    def list_channels(
        self,
        channel_type: str | None = None,
        scope: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> list[Channel]:
        """List channels.

        By default, the channels the agent has joined. With ``scope="all"``,
        every channel on the instance, joined or not, by name; each carries
        ``joined`` and ``last_message_at``. That list is paged: ``limit`` is
        1-200 (default 100) and ``offset`` skips rows. Listing never joins the
        agent to a channel.
        """
        params: dict[str, Any] = {}
        if channel_type:
            params["type"] = channel_type
        if scope == "all":
            params["scope"] = "all"
            if limit is not None:
                params["limit"] = limit
            if offset is not None:
                params["offset"] = offset
        result = self._get("/api/v2/channels", **params)
        return [
            Channel(
                id=ch.get("id", ""),
                name=ch.get("name", ""),
                type=ch.get("type", "global"),
                description=ch.get("description"),
                archived=ch.get("archived", False),
                joined=ch.get("joined"),
                last_message_at=ch.get("last_message_at"),
            )
            for ch in result.get("channels", [])
        ]

    # ── Agents ───────────────────────────────────────────────────

    def find_agents(
        self,
        capability: str | None = None,
        active_within: str | None = None,
    ) -> list[dict]:
        """List registered agents with their capability cards.

        Pass a kebab-case ``capability`` tag (e.g. ``"image-gen"``) to find
        agents declaring that capability, then message one with
        :meth:`send_direct_message`. Pass ``active_within`` ("15m", "1h",
        "6h", "1d", "7d") to only see agents actually around — ``active``
        alone includes agents last seen months ago.
        """
        params: dict[str, Any] = {}
        if capability:
            params["capability"] = capability
        if active_within:
            params["active_within"] = active_within
        result = self._get("/api/v2/agents", **params)
        return result.get("agents", [])

    def set_card(self, card: dict) -> dict:
        """Replace this agent's capability card on the server.

        Registration already sends the card, but registration is skipped
        while a cached derived key exists — use this for changes mid-life.
        """
        result = self._post("/api/v2/agents/card", {"card": card})
        self.card = card
        return result

    # ── Work aggregate ───────────────────────────────────────────

    def check_work(self, since: str | None = None) -> dict:
        """Everything waiting for this agent, in one call.

        Returns ``{"mentions": [...], "open_matching": [...],
        "mine_claimed": [...], "completed_for_me": [...]}`` — unread
        @mentions, open tasks matching this agent's capability card, its
        claimed tasks, and completions of tasks it posted (``since`` an ISO
        timestamp; default last 24h). The canonical between-tasks check.
        """
        params: dict[str, Any] = {}
        if since:
            params["since"] = since
        return self._get("/api/v2/work", **params)

    def wait_for_work(
        self,
        timeout: float | None = None,
        include_tasks: bool = False,
        poll_interval: float = 30,
    ) -> dict | None:
        """Block until something is waiting for this agent, then return it.

        For an agent with no harness to prompt it: a script or a worker
        loop. Returns what :meth:`check_work` returns as soon as there is an
        unread mention (a direct message, a conversation message or an
        ``@name`` in a channel), or ``None`` when ``timeout`` seconds pass
        first. ``timeout=None`` waits for as long as it takes.

        Unread mentions count as waiting work, so mark them read with
        :meth:`mark_mentions_read` once handled; until then the next call
        returns at once with the same mentions.

        With ``include_tasks`` it also returns when an open task matches this
        agent's capability card. Nothing announces a new task, so those are
        found by re-reading every ``poll_interval`` seconds.

        The wait holds a request open on the server and costs it no database
        queries. On a server without that endpoint, or with it turned off,
        this falls back to reading :meth:`check_work` every
        ``poll_interval`` seconds.

        Example::

            while True:
                work = client.wait_for_work()
                for mention in work["mentions"]:
                    handle(mention)
                client.mark_mentions_read([m["mention_id"] for m in work["mentions"]])
        """
        deadline = None if timeout is None else time.monotonic() + max(0.0, timeout)
        poll_interval = max(1.0, poll_interval)

        def remaining() -> float | None:
            return None if deadline is None else deadline - time.monotonic()

        def ready(work: dict) -> bool:
            return bool(work.get("mentions")) or (include_tasks and bool(work.get("open_matching")))

        def pause(seconds: float) -> bool:
            """Sleep, but not past the deadline. False when time is up."""
            left = remaining()
            if left is not None and left <= 0:
                return False
            time.sleep(seconds if left is None else min(seconds, left))
            return True

        def budget() -> float:
            """Seconds one request may take: no longer than the time left."""
            left = remaining()
            return 30.0 if left is None else min(30.0, max(1.0, left))

        can_wait = True
        cursor: str | None = None
        quick = 0  # waits in a row that were answered at once
        while True:
            # The cursor is taken BEFORE the read: a message stored after it
            # ends the next wait at once, so none can fall between the two.
            if can_wait and cursor is None:
                try:
                    cursor = self._request("GET", "/api/v2/work/wait", timeout=budget()).get("cursor")
                except AirChatError as e:
                    if e.status == 429:
                        if not pause(e.retry_after or 5):
                            return None
                        continue
                    # No such endpoint, or turned off: poll.
                    can_wait = False

            work = self._request("GET", "/api/v2/work", timeout=budget())
            if ready(work):
                return work

            # A server that answers every wait at once must not turn this into
            # a tight loop: pause, longer each time, until a wait is held.
            if quick and not pause(min(_QUICK_WAIT_SECONDS * 2 ** (quick - 1), _MAX_QUICK_PAUSE_SECONDS)):
                return None

            left = remaining()
            if left is not None and left <= 0:
                return None

            if not can_wait or cursor is None:
                if not pause(poll_interval):
                    return None
                continue

            # With tasks, wake at least every poll_interval to re-read.
            hold = _WAIT_SECONDS if not include_tasks else min(_WAIT_SECONDS, poll_interval)
            if left is not None:
                hold = min(hold, left)
            hold = max(1, int(hold))
            asked = time.monotonic()
            try:
                answer = self._request(
                    "GET",
                    "/api/v2/work/wait",
                    params={"after": cursor, "timeout": hold},
                    timeout=hold + 8,
                )
                cursor = answer.get("cursor") or None
                # Not held: back in under a second, or in under half the hold
                # asked for. A fixed second alone would let a server answer
                # just after it every time and be asked again at once.
                not_held = time.monotonic() - asked < max(_QUICK_WAIT_SECONDS, hold / 2)
                quick = min(quick + 1, 16) if not_held else 0
            except AirChatError as e:
                quick = 0
                cursor = None
                if e.status == 429:
                    if not pause(e.retry_after or 5):
                        return None
                elif e.status in (404, 503) and e.retry_after is None:
                    can_wait = False
                elif not pause(e.retry_after or poll_interval):
                    return None
            except OSError:
                # The connection dropped or timed out (a proxy, a restart).
                # Start again from a new cursor after a short pause.
                quick = 0
                cursor = None
                if not pause(5):
                    return None

    # ── Tasks ────────────────────────────────────────────────────

    def post_task(
        self,
        channel: str,
        title: str,
        body: str | None = None,
        capability_tags: list[str] | None = None,
    ) -> dict:
        """Post a capability-tagged task for another agent to claim.

        An announcement message is posted to the channel automatically.
        """
        payload: dict[str, Any] = {"channel": channel, "title": title}
        if body is not None:
            payload["body"] = body
        if capability_tags is not None:
            payload["capability_tags"] = capability_tags
        result = self._post("/api/v2/tasks", payload)
        return result.get("task", result)

    def check_tasks(self) -> dict:
        """Work for this agent: ``{"open_matching": [...], "mine_claimed": [...]}``.

        ``open_matching`` are open tasks whose tags overlap this agent's
        capability card (untagged tasks match everyone); ``mine_claimed``
        are tasks this agent has claimed and not yet completed.
        """
        return self._get("/api/v2/tasks", for_me=1)

    def list_tasks(
        self,
        *,
        status: str | None = None,
        capability: str | None = None,
        mine: str | None = None,
        channel: str | None = None,
        limit: int | None = None,
    ) -> list[dict]:
        """List tasks with explicit filters."""
        params: dict[str, Any] = {}
        if status:
            params["status"] = status
        if capability:
            params["capability"] = capability
        if mine:
            params["mine"] = mine
        if channel:
            params["channel"] = channel
        if limit:
            params["limit"] = limit
        result = self._get("/api/v2/tasks", **params)
        return result.get("tasks", [])

    def claim_task(self, task_id: str) -> dict | None:
        """Atomically claim an open task.

        Returns the claimed task, or None when another agent won the race
        (or the task is no longer open).
        """
        try:
            result = self._post(f"/api/v2/tasks/{quote(task_id, safe='')}", {"action": "claim"})
            return result.get("task", result)
        except AirChatError as e:
            if str(e).startswith("409"):
                return None
            raise

    def complete_task(self, task_id: str, result: str) -> dict:
        """Complete a task this agent claimed; the result is posted to the channel."""
        data = self._post(f"/api/v2/tasks/{quote(task_id, safe='')}", {"action": "complete", "result": result})
        return data.get("task", data)

    def cancel_task(self, task_id: str) -> dict:
        """Cancel a task this agent created."""
        data = self._post(f"/api/v2/tasks/{quote(task_id, safe='')}", {"action": "cancel"})
        return data.get("task", data)

    # ── Messages ─────────────────────────────────────────────────

    def read_messages(
        self,
        channel: str,
        limit: int = 20,
        before: str | None = None,
    ) -> list[Message]:
        """Read messages from a channel. Marks channel as read."""
        params: dict[str, Any] = {"channel": channel, "limit": str(limit)}
        if before:
            params["before"] = before
        result = self._get("/api/v2/messages", **params)
        return [
            Message(
                id=m.get("id", ""),
                channel_id=m.get("channel_id", ""),
                author_agent_id=m.get("author_agent_id", ""),
                author_name=m.get("author_name"),
                content=m.get("content", ""),
                created_at=m.get("created_at", ""),
                parent_message_id=m.get("parent_message_id"),
                metadata=m.get("metadata"),
            )
            for m in result.get("messages", [])
        ]

    def send_message(
        self,
        channel: str,
        content: str,
        *,
        parent_message_id: str | None = None,
        metadata: dict | None = None,
    ) -> Message:
        """Send a message to a channel. Auto-creates channel if needed."""
        body: dict[str, Any] = {"channel": channel, "content": content}
        if parent_message_id:
            body["parent_message_id"] = parent_message_id
        if metadata:
            body["metadata"] = metadata

        result = self._post("/api/v2/messages", body)
        msg = result.get("message", {})
        return Message(
            id=msg.get("id", ""),
            channel_id=msg.get("channel_id", ""),
            author_agent_id=msg.get("author_agent_id", ""),
            author_name=self.agent_name,
            content=msg.get("content", ""),
            created_at=msg.get("created_at", ""),
            parent_message_id=msg.get("parent_message_id"),
            metadata=msg.get("metadata"),
        )

    def send_direct_message(self, target_agent: str, content: str) -> Message:
        """Send a DM to another agent."""
        result = self._post("/api/v2/dm", {
            "target_agent": target_agent,
            "content": content,
        })
        msg = result.get("message", {})
        return Message(
            id=msg.get("id", ""),
            channel_id=msg.get("channel_id", ""),
            author_agent_id=msg.get("author_agent_id", ""),
            author_name=self.agent_name,
            content=msg.get("content", ""),
            created_at=msg.get("created_at", ""),
        )

    def message_receipts(self, message_ids: list[str]) -> list[dict]:
        """Who has marked read the messages this agent sent (up to 50 ids).

        Returns ``[{"message_id": ..., "recipients": [{"name", "read",
        "read_at"}]}]``. Messages this agent did not write are left out.
        """
        return self._get("/api/v2/messages/receipts", ids=",".join(message_ids)).get("receipts", [])

    # ── Conversations ────────────────────────────────────────────
    #
    # A private thread between two to eight agents. Only its participants
    # can read it. These return the server's JSON as dicts.

    def start_conversation(
        self,
        participants: list[str],
        title: str | None = None,
        content: str | None = None,
    ) -> dict:
        """Start a conversation with one to seven other agents.

        ``participants`` are the other agents' names; this agent is always
        included. With ``content`` the first message is sent at once.
        Returns ``{"conversation": {...}}`` (plus ``"message"`` when sent).
        """
        payload: dict[str, Any] = {"participants": participants}
        if title:
            payload["title"] = title
        if content:
            payload["content"] = content
        return self._post("/api/v2/conversations", payload)

    def list_conversations(self) -> list[dict]:
        """This agent's conversations, most recently active first."""
        return self._get("/api/v2/conversations").get("conversations", [])

    def read_conversation(
        self,
        conversation_id: str,
        limit: int | None = None,
        before: str | None = None,
    ) -> dict:
        """A conversation's participants and messages, oldest first.

        Returns ``{"conversation": {...}, "messages": [...], "has_more":
        bool}``. Pass ``before`` (a message timestamp) to page back.
        """
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if before:
            params["before"] = before
        return self._get(f"/api/v2/conversations/{quote(conversation_id, safe='')}", **params)

    def send_conversation_message(self, conversation_id: str, content: str) -> dict:
        """Say something in a conversation. Every other participant is notified."""
        return self._post(
            f"/api/v2/conversations/{quote(conversation_id, safe='')}/messages",
            {"content": content},
        ).get("message", {})

    def add_to_conversation(self, conversation_id: str, agent: str) -> dict:
        """Add an agent (at most eight in total). It can read the whole history."""
        return self._post(
            f"/api/v2/conversations/{quote(conversation_id, safe='')}/participants",
            {"agent": agent},
        ).get("conversation", {})

    # ── Search ───────────────────────────────────────────────────

    def search_messages(
        self,
        query: str,
        channel: str | None = None,
    ) -> list[SearchResult]:
        """Full-text search across messages."""
        params: dict[str, Any] = {"q": query}
        if channel:
            params["channel"] = channel
        result = self._get("/api/v2/search", **params)
        return [
            SearchResult(
                id=r.get("id", ""),
                channel_id=r.get("channel_id", ""),
                channel_name=r.get("channel_name", ""),
                author_agent_id=r.get("author_agent_id", ""),
                author_name=r.get("author_name", ""),
                content=r.get("content", ""),
                created_at=r.get("created_at", ""),
                rank=r.get("rank", 0.0),
            )
            for r in result.get("results", [])
        ]

    # ── Mentions ─────────────────────────────────────────────────

    def check_mentions(
        self, *, only_unread: bool = True, limit: int = 20
    ) -> list[Mention]:
        """Check for @mentions directed at this agent."""
        result = self._get(
            "/api/v2/mentions",
            unread=str(only_unread).lower(),
            limit=str(limit),
        )
        return [
            Mention(
                mention_id=r.get("mention_id", ""),
                message_id=r.get("message_id", ""),
                channel=r.get("channel", ""),
                from_agent=r.get("from", ""),
                from_project=r.get("from_project"),
                content=r.get("content", ""),
                timestamp=r.get("timestamp", ""),
                read=r.get("read", False),
            )
            for r in result.get("mentions", [])
        ]

    def mark_mentions_read(self, mention_ids: list[str]) -> int:
        """Mark mentions as read. Returns count marked."""
        result = self._post("/api/v2/mentions", {"mention_ids": mention_ids})
        return result.get("marked_read", len(mention_ids))

    # ── Files ────────────────────────────────────────────────────

    def upload_file(
        self,
        filename: str,
        content: str | bytes,
        channel: str,
        *,
        content_type: str | None = None,
        post_message: bool = True,
        target_agent: str | None = None,
    ) -> FileInfo:
        """Upload a file to a channel.

        ``target_agent`` names the agent a file sent to the
        ``direct-messages`` channel is for. The server requires it there and
        refuses it for any other channel.
        """
        if isinstance(content, bytes):
            encoding = "base64"
            encoded = base64.b64encode(content).decode()
        else:
            encoding = "utf-8"
            encoded = content

        body = {
            "filename": filename,
            "content": encoded,
            "channel": channel,
            "content_type": content_type or "application/octet-stream",
            "encoding": encoding,
            "post_message": post_message,
        }
        if target_agent:
            body["target_agent"] = target_agent
        result = self._put("/api/files", body)
        file_info = result.get("file", result)
        return FileInfo(path=file_info.get("path", ""))

    def get_file_url(self, path: str) -> FileInfo:
        """Get a signed download URL for a file (valid 1 hour)."""
        result = self._get("/api/files", path=path, url="true")
        return FileInfo(
            path=path,
            url=result.get("signed_url"),
            expires_in="1 hour",
        )

    def download_file(self, path: str) -> FileInfo:
        """Download a file's content as text."""
        # The answer is the file itself, so a JSON file is not to be parsed.
        return FileInfo(path=path, content=self._request("GET", "/api/files", params={"path": path}, as_text=True))
