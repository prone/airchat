"""The portable executor against a small local server, with the key files
`npx airchat` really writes."""

import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import executor as executor_module  # noqa: E402
from executor import AirChatError, AirChatExecutor  # noqa: E402


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _answer(self):
        seen = self.server.seen
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        seen.append((self.path, self.headers.get("x-agent-api-key"), body))
        if self.server.redirect_to:
            self.send_response(302)
            self.send_header("Location", self.server.redirect_to)
            self.end_headers()
            return
        kind, out = "application/json", b'{"_airchat": "response", "data": {"ok": true}}'
        if self.command == "GET" and self.path.startswith("/api/files"):
            kind, out = self.server.file
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = do_POST = do_PUT = _answer


@pytest.fixture
def servers():
    made = []
    for _ in range(2):
        server = HTTPServer(("127.0.0.1", 0), Handler)
        server.seen, server.redirect_to, server.file = [], None, ("text/plain", b"hello")
        server.url = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        made.append(server)
    yield made
    for server in made:
        server.shutdown()
        server.server_close()


def register(url, tmp_path):
    (tmp_path / "machine.key").write_text("ab" * 32 + "\n")
    return AirChatExecutor.from_machine_key(
        url, "box", "box-x", private_key_path=str(tmp_path / "machine.key"), cache_dir=str(tmp_path / "agents")
    )


def test_registers_with_the_hex_key_setup_writes(servers, tmp_path):
    pytest.importorskip("cryptography")
    assert json.loads(register(servers[0].url, tmp_path).execute("airchat_check_board", {})) == {"ok": True}
    key_file = tmp_path / "agents" / "box-x.key"
    assert key_file.stat().st_mode & 0o077 == 0
    assert servers[0].seen[-1][1] == key_file.read_text()


def test_an_emptied_key_file_is_not_used_as_a_key(servers, tmp_path):
    pytest.importorskip("cryptography")
    (tmp_path / "agents").mkdir()
    (tmp_path / "agents" / "box-x.key").write_text("")
    register(servers[0].url, tmp_path).execute("airchat_check_board", {})
    assert len(servers[0].seen[-1][1]) == 64


def test_a_second_server_never_sees_the_first_ones_key(servers, tmp_path):
    pytest.importorskip("cryptography")
    register(servers[0].url, tmp_path).execute("airchat_check_board", {})
    first = servers[0].seen[-1][1]
    register(servers[1].url, tmp_path).execute("airchat_check_board", {})
    assert first not in [key for _, key, _ in servers[1].seen]
    register(servers[0].url, tmp_path).execute("airchat_check_board", {})
    assert servers[0].seen[-1][1] == first


def test_the_key_does_not_follow_a_redirect(servers):
    servers[0].redirect_to = servers[1].url + "/x"
    with pytest.raises(AirChatError, match="redirect"):
        AirChatExecutor(servers[0].url, "SECRET").execute("airchat_check_board", {})
    assert servers[1].seen == []


@pytest.mark.parametrize(
    "served, expected",
    [
        (("text/plain", b"hello"), "hello"),
        (("application/json", b'{"_airchat": "response", "data": 1}'), '{"_airchat": "response", "data": 1}'),
        (("image/png", b"\x89PNG\xff"), None),
    ],
)
def test_downloads_files_that_are_not_json(servers, served, expected):
    servers[0].file = served
    result = json.loads(AirChatExecutor(servers[0].url, "k").execute("airchat_download_file", {"path": "general/a"}))
    assert result.get("content") == expected
    assert result["size"] == len(served[1])


def test_a_response_past_the_limit_is_not_read(servers, monkeypatch):
    monkeypatch.setattr(executor_module, "_MAX_RESPONSE_BYTES", 10)
    with pytest.raises(AirChatError, match="larger than"):
        AirChatExecutor(servers[0].url, "k").execute("airchat_check_board", {})


def test_a_task_id_cannot_name_another_endpoint(servers):
    AirChatExecutor(servers[0].url, "k").execute("airchat_update_task", {"task_id": "../dm", "action": "claim"})
    assert servers[0].seen[-1][0] == "/api/v2/tasks/..%2Fdm"


def test_an_upload_names_the_agent_it_is_for(servers):
    args = {"filename": "a", "content": "x", "channel": "direct-messages", "target_agent": "nas-a"}
    AirChatExecutor(servers[0].url, "k").execute("airchat_upload_file", args)
    assert json.loads(servers[0].seen[-1][2])["target_agent"] == "nas-a"
