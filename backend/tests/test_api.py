"""HTTP API tests using FastAPI TestClient without external PostgreSQL or Redis."""
from pathlib import Path
import json
import sys
import uuid

from fastapi.testclient import TestClient
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import auth.routes as auth_routes
import auth.store as auth_store
import main
from storage.persistence import EMPTY_USAGE


class FakeRedis:
    """Minimal in-memory Redis double supporting auth.store operations."""

    def __init__(self):
        self.data: dict[str, str] = {}
        self.ttls: dict[str, int] = {}

    def get(self, key: str):
        return self.data.get(key)

    def set(self, key: str, value: str, nx: bool = False, ex: int | None = None):
        if nx and key in self.data:
            return False
        self.data[key] = str(value)
        if ex is not None:
            self.ttls[key] = int(ex)
        return True

    def setex(self, key: str, seconds: int, value: str):
        self.data[key] = str(value)
        self.ttls[key] = int(seconds)
        return True

    def expire(self, key: str, seconds: int):
        if key in self.data:
            self.ttls[key] = int(seconds)
            return True
        return False

    def delete(self, *keys: str) -> int:
        removed = 0
        for key in keys:
            if key in self.data:
                del self.data[key]
                self.ttls.pop(key, None)
                removed += 1
        return removed

    def eval(self, script: str, numkeys: int, *keys_and_args):
        keys = keys_and_args[:numkeys]
        args = keys_and_args[numkeys:]

        if script == auth_store._RATE_LIMIT_LUA:
            key = keys[0]
            limit = int(args[0])
            window = int(args[1])
            current = int(self.data.get(key, "0")) + 1
            self.data[key] = str(current)
            if current == 1:
                self.ttls[key] = window
            return 1 if current <= limit else 0

        if script == auth_store._VERIFY_OTP_LUA:
            key = keys[0]
            expected = str(args[0])
            max_attempts = int(args[1])
            raw = self.data.get(key)
            if not raw:
                return 0
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                self.delete(key)
                return 0
            attempts = int(payload.get("attempts") or 0)
            if attempts >= max_attempts:
                self.delete(key)
                return 0
            if str(payload.get("code") or "") == expected:
                self.delete(key)
                return 1
            attempts += 1
            if attempts >= max_attempts:
                self.delete(key)
                return 0
            payload["attempts"] = attempts
            self.data[key] = json.dumps(payload)
            return 0

        raise NotImplementedError("Unexpected Lua script in FakeRedis.eval")


class FakeStorageService:
    """In-memory StorageService double for HTTP route testing."""

    def __init__(self):
        self.sessions: dict[str, dict] = {}
        self.locks: dict[str, str] = {}

    def seed_session(self, session_id: str, user_id: str, messages: list | None = None) -> None:
        self.sessions[session_id] = {
            "session_id": session_id,
            "user_id": user_id,
            "messages": list(messages or []),
            "usage": dict(EMPTY_USAGE),
        }

    def get_full_session(self, session_id: str, user_id: str) -> dict | None:
        record = self.sessions.get(session_id)
        if record is not None and record["user_id"] != user_id:
            return None
        if record is None:
            return {
                "session_id": session_id,
                "user_id": user_id,
                "messages": [],
                "usage": dict(EMPTY_USAGE),
            }
        return dict(record)

    def session_owned_by(self, session_id: str, user_id: str) -> bool:
        record = self.sessions.get(session_id)
        return record is None or record["user_id"] == user_id

    def session_exists_for_user(self, session_id: str, user_id: str) -> bool:
        record = self.sessions.get(session_id)
        return record is not None and record["user_id"] == user_id

    def delete_session_for_user(self, session_id: str, user_id: str) -> bool:
        record = self.sessions.get(session_id)
        if record is None or record["user_id"] != user_id:
            return False
        del self.sessions[session_id]
        return True

    def rename_session_for_user(self, session_id: str, user_id: str, title: str) -> dict | None:
        clean = (title or "").strip()[:120]
        if not clean:
            raise ValueError("title cannot be empty")
        record = self.sessions.get(session_id)
        if record is None or record["user_id"] != user_id:
            return None
        record["title"] = clean
        return {"session_id": session_id, "title": clean}

    def try_begin_generation(self, session_id: str) -> str | None:
        if session_id in self.locks:
            return None
        token = uuid.uuid4().hex
        self.locks[session_id] = token
        return token

    def end_generation(self, session_id: str, token: str) -> None:
        if self.locks.get(session_id) == token:
            del self.locks[session_id]

    def stream_user_message(
        self,
        session_id: str,
        user_id: str,
        message: str,
        message_id: str | None = None,
    ):
        yield {"type": "delta", "delta": "ok"}
        yield {
            "type": "done",
            "message": {"role": "assistant", "content": "ok"},
            "usage": dict(EMPTY_USAGE),
        }


@pytest.fixture
def api_env(monkeypatch):
    fake_redis = FakeRedis()
    fake_storage = FakeStorageService()

    monkeypatch.setattr(auth_store, "get_redis", lambda: fake_redis)
    monkeypatch.setattr(auth_store, "_redis", fake_redis)
    monkeypatch.setattr(auth_routes, "get_redis", lambda: fake_redis)
    monkeypatch.setattr(auth_routes, "AUTH_EMAIL_ALLOWLIST", "")
    monkeypatch.setattr(main, "StorageService", lambda: fake_storage)

    app = main.create_app()
    app.state.storage = fake_storage

    with TestClient(app) as client:
        yield client, fake_storage, fake_redis


def test_health_endpoint(api_env):
    client, _, _ = api_env

    resp = client.get("/api/health")

    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}


def test_me_issues_guest_cookie_and_returns_guest_true(api_env):
    client, _, _ = api_env

    resp = client.get("/api/me")

    assert resp.status_code == 200
    data = resp.json()
    assert data["guest"] is True
    assert data["id"].startswith("guest:")
    assert data["email"] == ""
    assert auth_store.COOKIE_NAME in resp.cookies

    # Subsequent call with the issued cookie keeps the same guest identity.
    resp2 = client.get("/api/me")
    assert resp2.status_code == 200
    assert resp2.json()["id"] == data["id"]


def test_get_session_invalid_uuid_returns_400(api_env):
    client, _, _ = api_env

    resp = client.get("/api/sessions/not-a-uuid")

    assert resp.status_code == 400
    assert "invalid session_id" in resp.json()["detail"]


def test_get_session_owned_by_other_user_returns_404(api_env):
    client, storage, _ = api_env
    other_sid = str(uuid.uuid4())
    storage.seed_session(other_sid, "other-user-id", [{"role": "user", "content": "private"}])

    resp = client.get(f"/api/sessions/{other_sid}")

    assert resp.status_code == 404
    assert resp.json()["detail"] == "session not found"


def test_post_message_locked_session_returns_409(api_env):
    client, storage, _ = api_env
    sid = str(uuid.uuid4())
    token = storage.try_begin_generation(sid)
    assert token is not None

    resp = client.post(f"/api/sessions/{sid}/messages", json={"message": "hello"})

    assert resp.status_code == 409
    assert resp.json()["detail"] == "session is generating"


def test_post_message_rate_limited_returns_429(api_env, monkeypatch):
    client, _, _ = api_env
    monkeypatch.setenv("RATE_LIMIT_GUEST_PER_MIN", "1")
    monkeypatch.setenv("RATE_LIMIT_GUEST_IP_PER_MIN", "10")
    # Establish a guest cookie first (StreamingResponse endpoints do not emit dependency cookies).
    assert client.get("/api/me").status_code == 200
    sid = str(uuid.uuid4())

    first = client.post(f"/api/sessions/{sid}/messages", json={"message": "first"})
    assert first.status_code == 200
    assert "data: [DONE]" in first.text

    second = client.post(f"/api/sessions/{sid}/messages", json={"message": "second"})
    assert second.status_code == 429
    assert "rate limit" in second.json()["detail"].lower()


def test_auth_request_invalid_email_returns_400(api_env):
    client, _, _ = api_env

    resp = client.post("/api/auth/request", json={"email": "not-an-email"})

    assert resp.status_code == 400
    assert resp.json()["detail"] == "invalid email"


def test_auth_request_mail_failure_returns_502_without_leaking_error(api_env, monkeypatch):
    client, _, fake_redis = api_env
    secret_error = "Resend API error: secret-key-re_99999"

    def _boom(to: str, code: str) -> None:
        raise RuntimeError(secret_error)

    monkeypatch.setattr(auth_routes, "send_otp_email", _boom)

    resp = client.post("/api/auth/request", json={"email": "alice@example.com"})

    assert resp.status_code == 502
    assert resp.json() == {"detail": "failed to send verification email"}
    assert secret_error not in resp.text
    assert "re_99999" not in resp.text
    # Rate-limit lock should be cleared after send failure so the user can retry.
    assert fake_redis.get("otp_rate:alice@example.com") is None


def test_rename_and_delete_session_routes(api_env):
    client, storage, _ = api_env
    me = client.get("/api/me").json()
    uid = me["id"]

    own_sid = str(uuid.uuid4())
    other_sid = str(uuid.uuid4())
    storage.seed_session(own_sid, uid, [{"role": "user", "content": "hi"}])
    storage.seed_session(other_sid, "someone-else", [{"role": "user", "content": "secret"}])

    # Whitespace-only title is rejected with 400.
    bad = client.patch(f"/api/sessions/{own_sid}", json={"title": "   "})
    assert bad.status_code == 400

    # Renaming another user's session returns 404.
    forbidden_rename = client.patch(f"/api/sessions/{other_sid}", json={"title": "hacked"})
    assert forbidden_rename.status_code == 404

    # Renaming own session succeeds and trims whitespace.
    ok_rename = client.patch(f"/api/sessions/{own_sid}", json={"title": "  My Session  "})
    assert ok_rename.status_code == 200
    assert ok_rename.json() == {"session_id": own_sid, "title": "My Session"}

    # Deleting while locked returns 409.
    lock_token = storage.try_begin_generation(own_sid)
    assert lock_token is not None
    busy_delete = client.delete(f"/api/sessions/{own_sid}")
    assert busy_delete.status_code == 409
    storage.end_generation(own_sid, lock_token)

    # Deleting another user's session returns 404.
    forbidden_delete = client.delete(f"/api/sessions/{other_sid}")
    assert forbidden_delete.status_code == 404

    # Deleting own unlocked session succeeds and removes it.
    ok_delete = client.delete(f"/api/sessions/{own_sid}")
    assert ok_delete.status_code == 200
    assert ok_delete.json() == {"ok": True, "session_id": own_sid}
    assert own_sid not in storage.sessions
    assert client.delete(f"/api/sessions/{own_sid}").status_code == 404
