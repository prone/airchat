"""One key per server, one registration at a time, and existing installs
keep the key they have."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from airchat.client import AirChatClient
from airchat.config import AirChatConfig
from airchat.keystore import AgentKeyStore, server_origin

OLD = "cd" * 32


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _reply(self, status, body):
        out = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.registered.append(body)
        self.server.valid = body["derived_key_hash"]
        self._reply(200, {"agent_id": "a"})

    def do_GET(self):
        import hashlib

        key = self.headers.get("x-agent-api-key") or ""
        self.server.keys.append(key)
        ok = hashlib.sha256(key.encode()).hexdigest() == self.server.valid
        self._reply(200 if ok else 401, {"mentions": []} if ok else {"error": "no"})


@pytest.fixture
def make_server():
    made = []

    def make():
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.registered, server.keys, server.valid = [], [], None
        server.url = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        made.append(server)
        return server

    yield make
    for server in made:
        server.shutdown()
        server.server_close()


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path))
    (tmp_path / ".airchat" / "agents").mkdir(parents=True)
    return tmp_path / ".airchat"


def client(url):
    return AirChatClient(AirChatConfig(web_url=url, machine_name="box", private_key_hex="ab" * 32), agent_name="box-x")


def sha(key):
    import hashlib

    return hashlib.sha256(key.encode()).hexdigest()


def test_an_existing_install_keeps_its_key_and_does_not_register(home, make_server):
    server = make_server()
    server.valid = sha(OLD)
    (home / "config").write_text(f"MACHINE_NAME=box\nAIRCHAT_WEB_URL={server.url}/\n")
    (home / "agents" / "box-x.key").write_text(OLD)
    client(server.url).check_work()
    assert server.keys == [OLD]
    assert server.registered == []
    assert (home / "agents" / "box-x.key").read_text() == OLD


def test_a_key_is_not_sent_to_another_server(home, make_server):
    first, second = make_server(), make_server()
    (home / "config").write_text(f"AIRCHAT_WEB_URL={first.url}\n")
    (home / "agents" / "box-x.key").write_text(OLD)
    client(second.url).check_work()
    assert OLD not in second.keys
    first.valid = sha(OLD)
    client(first.url).check_work()
    assert first.keys == [OLD]


def test_a_401_takes_the_key_another_process_stored(home, make_server):
    server = make_server()
    server.valid = sha(OLD)
    agent = client(server.url)
    agent._keys.save(OLD)
    agent.check_work()
    new = "ef" * 32
    server.valid = sha(new)
    agent._keys.save(new)
    agent.check_work()
    assert server.registered == []
    assert server.keys[-1] == new


def test_processes_starting_together_register_once(home, make_server):
    server = make_server()
    agents = [client(server.url) for _ in range(6)]
    threads = [threading.Thread(target=agent.check_work) for agent in agents]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(server.registered) == 1
    assert not list((home / "agents").glob("*.lock"))


def test_the_registration_names_the_server(home, make_server):
    from airchat.crypto import sign_registration_for_server

    server = make_server()
    client(server.url).check_work()
    body = server.registered[0]
    assert body["server"] == server.url
    assert body["server_signature"] == sign_registration_for_server(
        "ab" * 32, server.url, *(body[k] for k in ("machine_name", "agent_name", "derived_key_hash", "timestamp", "nonce"))
    )


@pytest.mark.parametrize(
    "url, origin",
    [
        ("HTTP://NAS.lan:80/x/", "http://nas.lan"),
        ("https://a.example:443", "https://a.example"),
        ("http://nas:3003/", "http://nas:3003"),
        ("http://[::1]:3003", "http://[::1]:3003"),
    ],
)
def test_origin_matches_javascript(url, origin):
    assert server_origin(url) == origin


def test_other_servers_file_name_matches_the_other_clients(tmp_path):
    (tmp_path / "agents").mkdir()
    (tmp_path / "agents" / "box-x.server").write_text("http://a:1")
    # The same value is asserted in packages/shared agent-key-store.test.ts.
    assert AgentKeyStore(tmp_path / "agents", "box-x", "http://nas:3003").path().name == "box-x@1adec03ff21b.key"


def test_a_server_in_trouble_does_not_cost_the_agent_its_key(home, make_server, monkeypatch):
    from airchat.client import AirChatError

    server = make_server()
    agent = client(server.url)
    agent._keys.save(OLD)
    monkeypatch.setattr(Handler, "do_GET", lambda self: self._reply(503, {"error": "x", "code": "database_unavailable"}))
    with pytest.raises(AirChatError) as failure:
        agent.check_work()
    assert failure.value.status == 503
    assert server.registered == []
    assert agent._keys.load() == OLD


def test_files_carry_the_target_agent_and_json_files_come_back_as_they_are(home, make_server, monkeypatch):
    server = make_server()
    agent = client(server.url)
    agent._keys.save(OLD)
    puts = []

    def do_PUT(self):
        puts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self._reply(200, {"file": {"path": "p"}})

    monkeypatch.setattr(Handler, "do_PUT", do_PUT, raising=False)
    monkeypatch.setattr(Handler, "do_GET", lambda self: self._reply(200, {"a": 1}))
    agent.upload_file("a", "x", "direct-messages", target_agent="nas-a")
    agent.upload_file("a", "x", "general")
    assert puts[0]["target_agent"] == "nas-a"
    assert "target_agent" not in puts[1]
    assert agent.download_file("general/a.json").content == '{"a": 1}'
