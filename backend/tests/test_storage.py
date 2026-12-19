"""Unit tests for StorageService, persistence helpers, AgentRuntime, and SSE formatting.

Runs completely in memory without PostgreSQL or Redis.
"""
from pathlib import Path
import json
import sys
import uuid

import pytest
from requests.adapters import HTTPAdapter

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from agent_client import AgentRuntime
from api.routes import _sse_chunks
from storage.persistence import (
    EMPTY_USAGE,
    TITLE_MAX_LEN,
    _extract_title,
    normalize_usage,
)
from storage.service import StorageService


class FakeCache:
    """In-memory replacement for CacheLayer."""

    def __init__(self):
        self.sessions: dict[str, list] = {}
        self.locks: dict[str, str] = {}

    def get_session(self, session_id: str):
        msgs = self.sessions.get(session_id)
        return list(msgs) if msgs is not None else None

    def set_session(self, session_id: str, messages: list) -> list:
        self.sessions[session_id] = list(messages)
        return self.sessions[session_id]

    def update_session(self, session_id: str, message: dict) -> list:
        msgs = self.get_session(session_id) or []
        msgs.append(message)
        return self.set_session(session_id, msgs)

    def delete_session(self, session_id: str) -> None:
        self.sessions.pop(session_id, None)

    def acquire_lock(self, key: str, ttl_seconds: int) -> str | None:
        if key in self.locks:
            return None
        token = uuid.uuid4().hex
        self.locks[key] = token
        return token

    def release_lock(self, key: str, token: str) -> None:
        if self.locks.get(key) == token:
            del self.locks[key]


class FakePersistence:
    """In-memory replacement for PersistenceLayer."""

    def __init__(self):
        self.sessions: dict[str, dict] = {}
        self.cleared_llm_sessions: list[str] = []

    def seed_session(
        self,
        session_id: str,
        user_id: str,
        messages: list,
        *,
        token_usage: dict | None = None,
        llm_messages: list | None = None,
    ) -> None:
        self.sessions[session_id] = {
            "user_id": user_id,
            "messages": list(messages),
            "token_usage": normalize_usage(token_usage),
            "llm_messages": list(llm_messages) if llm_messages is not None else None,
        }

    def save_session(self, session_id: str, user_id: str, messages: list) -> None:
        existing = self.sessions.get(session_id)
        if existing is None:
            self.sessions[session_id] = {
                "user_id": user_id,
                "messages": list(messages),
                "token_usage": dict(EMPTY_USAGE),
                "llm_messages": None,
            }
        else:
            existing["messages"] = list(messages)

    def get_history(self, session_id: str):
        row = self.sessions.get(session_id)
        return list(row["messages"]) if row is not None else None

    def get_user_id(self, session_id: str):
        row = self.sessions.get(session_id)
        return row["user_id"] if row is not None else None

    def get_session_record(self, session_id: str) -> dict | None:
        row = self.sessions.get(session_id)
        if row is None:
            return None
        return {
            "user_id": row["user_id"],
            "messages": list(row["messages"]),
            "token_usage": normalize_usage(row["token_usage"]),
        }

    def get_llm_messages(self, session_id: str):
        row = self.sessions.get(session_id)
        if row is None:
            return None
        raw = row["llm_messages"]
        return list(raw) if isinstance(raw, list) else None

    def set_llm_messages(self, session_id: str, messages: list) -> None:
        row = self.sessions.get(session_id)
        if row is not None:
            row["llm_messages"] = list(messages)

    def clear_llm_messages(self, session_id: str) -> None:
        self.cleared_llm_sessions.append(session_id)
        row = self.sessions.get(session_id)
        if row is not None:
            row["llm_messages"] = None


class FakeSemantic:
    """In-memory stub for SemanticLayer."""

    def __init__(self):
        self.memories: list[tuple[str, str, list]] = []

    def store_memory(self, session_id: str, content: str, embedding: list) -> None:
        self.memories.append((session_id, content, list(embedding)))

    def search_memory(self, query_embedding: list, limit: int = 5) -> list:
        return []


class FakeAgent:
    """Stub for AgentRuntime so StorageService never touches the network."""


def _make_service() -> tuple[StorageService, FakeCache, FakePersistence]:
    cache = FakeCache()
    persistence = FakePersistence()
    service = StorageService(
        cache=cache,
        persistence=persistence,
        semantic=FakeSemantic(),
        agent=FakeAgent(),
    )
    return service, cache, persistence


# -- _extract_title -----------------------------------------------------------


def test_extract_title_empty_and_non_list():
    assert _extract_title([]) is None
    assert _extract_title(None) is None


def test_extract_title_only_assistant_messages():
    messages = [
        {"role": "assistant", "content": "Hello, how can I help?"},
        {"role": "system", "content": "System prompt"},
    ]
    assert _extract_title(messages) is None


def test_extract_title_trims_whitespace_and_skips_blank_user():
    messages = [
        {"role": "assistant", "content": "Welcome"},
        {"role": "user", "content": "   \t\n  "},
        {"role": "user", "content": "  \n  First real question  \t "},
        {"role": "user", "content": "Second question"},
    ]
    assert _extract_title(messages) == "First real question"


def test_extract_title_truncates_at_120_chars():
    raw = "  " + ("x" * (TITLE_MAX_LEN + 50)) + "  "
    title = _extract_title([{"role": "user", "content": raw}])
    assert title == "x" * TITLE_MAX_LEN
    assert len(title) == 120


# -- normalize_usage ----------------------------------------------------------


def test_normalize_usage_invalid_inputs():
    for bad in (None, "invalid", 42, ["not", "a", "dict"]):
        assert normalize_usage(bad) == EMPTY_USAGE

    assert normalize_usage(
        {
            "prompt_tokens": "abc",
            "completion_tokens": None,
            "total_tokens": {},
            "last_prompt_tokens": "NaN",
        }
    ) == EMPTY_USAGE


def test_normalize_usage_clamps_negatives_to_zero():
    assert normalize_usage(
        {
            "prompt_tokens": -10,
            "completion_tokens": -5,
            "total_tokens": -15,
            "last_prompt_tokens": -3,
        }
    ) == EMPTY_USAGE

    assert normalize_usage(
        {
            "prompt_tokens": -4,
            "completion_tokens": 12,
            "last_prompt_tokens": -1,
        }
    ) == {
        "prompt_tokens": 0,
        "completion_tokens": 12,
        "total_tokens": 12,
        "last_prompt_tokens": 0,
    }


def test_normalize_usage_auto_sums_total_tokens():
    assert normalize_usage({"prompt_tokens": 120, "completion_tokens": 45}) == {
        "prompt_tokens": 120,
        "completion_tokens": 45,
        "total_tokens": 165,
        "last_prompt_tokens": 0,
    }

    assert normalize_usage(
        {
            "prompt_tokens": 100,
            "completion_tokens": 50,
            "total_tokens": 175,
            "last_prompt_tokens": 100,
        }
    ) == {
        "prompt_tokens": 100,
        "completion_tokens": 50,
        "total_tokens": 175,
        "last_prompt_tokens": 100,
    }


# -- StorageService.get_full_session -----------------------------------------


def test_get_full_session_unknown_returns_empty_and_zero_usage():
    service, _, _ = _make_service()
    sid = str(uuid.uuid4())

    result = service.get_full_session(sid, "user-1")

    assert result == {
        "session_id": sid,
        "user_id": "user-1",
        "messages": [],
        "usage": EMPTY_USAGE,
    }


def test_get_full_session_own_session_returns_messages_and_usage():
    service, _, persistence = _make_service()
    sid = str(uuid.uuid4())
    msg_id = str(uuid.uuid4())
    usage = {
        "prompt_tokens": 80,
        "completion_tokens": 20,
        "total_tokens": 100,
        "last_prompt_tokens": 80,
    }
    persistence.seed_session(
        sid,
        "user-1",
        [{"id": msg_id, "role": "user", "content": "hi"}],
        token_usage=usage,
    )

    result = service.get_full_session(sid, "user-1")

    assert result == {
        "session_id": sid,
        "user_id": "user-1",
        "messages": [{"id": msg_id, "role": "user", "content": "hi"}],
        "usage": usage,
    }


def test_get_full_session_other_user_returns_none():
    service, _, persistence = _make_service()
    sid = str(uuid.uuid4())
    persistence.seed_session(
        sid,
        "owner-user",
        [{"id": str(uuid.uuid4()), "role": "user", "content": "secret"}],
    )

    assert service.get_full_session(sid, "other-user") is None


# -- StorageService.truncate_user_message ------------------------------------


def test_truncate_user_message_success_and_clears_llm_messages():
    service, cache, persistence = _make_service()
    sid = str(uuid.uuid4())
    u1_id = str(uuid.uuid4())
    a1_id = str(uuid.uuid4())
    u2_id = str(uuid.uuid4())
    a2_id = str(uuid.uuid4())
    initial = [
        {"id": u1_id, "role": "user", "content": "first"},
        {"id": a1_id, "role": "assistant", "content": "reply 1"},
        {"id": u2_id, "role": "user", "content": "second"},
        {"id": a2_id, "role": "assistant", "content": "reply 2"},
    ]
    persistence.seed_session(
        sid,
        "user-1",
        initial,
        llm_messages=[{"role": "system", "content": "compacted summary"}],
    )

    updated = service.truncate_user_message(sid, "user-1", u2_id, "edited second")

    expected = [
        {"id": u1_id, "role": "user", "content": "first"},
        {"id": a1_id, "role": "assistant", "content": "reply 1"},
        {"id": u2_id, "role": "user", "content": "edited second"},
    ]
    assert updated == expected
    assert persistence.get_history(sid) == expected
    assert cache.get_session(sid) == expected
    assert persistence.get_llm_messages(sid) is None
    assert persistence.cleared_llm_sessions == [sid]


def test_truncate_user_message_missing_session_raises_404():
    service, _, _ = _make_service()

    with pytest.raises(ValueError) as exc_info:
        service.truncate_user_message(
            str(uuid.uuid4()), "user-1", str(uuid.uuid4()), "edited"
        )

    assert getattr(exc_info.value, "status_code", None) == 404


def test_truncate_user_message_missing_message_raises_404():
    service, _, persistence = _make_service()
    sid = str(uuid.uuid4())
    persistence.seed_session(
        sid,
        "user-1",
        [{"id": str(uuid.uuid4()), "role": "user", "content": "hello"}],
    )

    with pytest.raises(ValueError) as exc_info:
        service.truncate_user_message(sid, "user-1", str(uuid.uuid4()), "edited")

    assert getattr(exc_info.value, "status_code", None) == 404


def test_truncate_user_message_assistant_role_raises_400():
    service, _, persistence = _make_service()
    sid = str(uuid.uuid4())
    a_id = str(uuid.uuid4())
    persistence.seed_session(
        sid,
        "user-1",
        [
            {"id": str(uuid.uuid4()), "role": "user", "content": "hello"},
            {"id": a_id, "role": "assistant", "content": "hi there"},
        ],
        llm_messages=[{"role": "system", "content": "summary"}],
    )

    with pytest.raises(ValueError) as exc_info:
        service.truncate_user_message(sid, "user-1", a_id, "cannot edit")

    assert getattr(exc_info.value, "status_code", None) == 400
    assert persistence.get_llm_messages(sid) is not None


# -- AgentRuntime HTTPAdapter pooling ----------------------------------------


def test_agent_runtime_mounts_pooled_http_adapters():
    runtime = AgentRuntime("http://agent.local:8001/")
    assert runtime.url == "http://agent.local:8001"

    for prefix in ("http://", "https://"):
        adapter = runtime._http.adapters[prefix]
        assert isinstance(adapter, HTTPAdapter)
        assert adapter._pool_connections == 32
        assert adapter._pool_maxsize == 64


# -- _sse_chunks formatting --------------------------------------------------


def test_sse_chunks_delta_loop_and_done():
    usage = {
        "prompt_tokens": 10,
        "completion_tokens": 5,
        "total_tokens": 15,
        "last_prompt_tokens": 10,
    }
    events = [
        {"type": "loop", "event": {"type": "tool_call", "step": 1}},
        {"type": "delta", "delta": "你好"},
        {
            "type": "done",
            "message": {"role": "assistant", "content": "你好"},
            "usage": usage,
        },
    ]

    chunks = list(_sse_chunks(events))

    assert len(chunks) == 4
    assert chunks[0] == (
        "event: loop\n"
        f"data: {json.dumps({'type': 'tool_call', 'step': 1}, ensure_ascii=False)}\n\n"
    )
    assert chunks[1] == 'data: {"delta": "你好"}\n\n'
    assert chunks[2].startswith("data: ") and chunks[2].endswith("\n\n")
    done_payload = json.loads(chunks[2][len("data: "):].strip())
    assert done_payload == {
        "done": True,
        "message": {"role": "assistant", "content": "你好"},
        "usage": usage,
    }
    assert chunks[3] == "data: [DONE]\n\n"


def test_sse_chunks_interrupt_has_no_done_and_stops():
    events = [
        {"type": "delta", "delta": "thinking"},
        {
            "type": "interrupt",
            "run_id": "run-123",
            "pending": [{"tool_call_id": "tc-1", "code": "1 + 1"}],
            "usage": {"prompt_tokens": 5},
        },
        {"type": "done", "message": {"role": "assistant", "content": "ignored"}},
    ]

    chunks = list(_sse_chunks(events))

    assert len(chunks) == 2
    assert chunks[1].startswith("event: interrupt\ndata: ")
    payload = json.loads(chunks[1].split("data: ", 1)[1].strip())
    assert payload == {
        "run_id": "run-123",
        "pending": [{"tool_call_id": "tc-1", "code": "1 + 1"}],
        "usage": {"prompt_tokens": 5},
    }
    assert all("[DONE]" not in c for c in chunks)


def test_sse_chunks_cancelled_has_no_done_and_stops():
    events = [
        {"type": "cancelled", "usage": {"prompt_tokens": 7}},
        {"type": "done", "message": {"role": "assistant", "content": "ignored"}},
    ]

    chunks = list(_sse_chunks(events))

    assert len(chunks) == 1
    assert chunks[0].startswith("event: cancelled\ndata: ")
    payload = json.loads(chunks[0].split("data: ", 1)[1].strip())
    assert payload == {"cancelled": True, "usage": {"prompt_tokens": 7}}
    assert "[DONE]" not in chunks[0]


def test_sse_chunks_error_is_terminal_and_includes_optional_status():
    events_with_status = [
        {
            "type": "error",
            "error": "agent_http_error",
            "detail": "upstream 502",
            "status": 502,
        },
        {"type": "done", "message": {"role": "assistant", "content": "ignored"}},
    ]

    chunks = list(_sse_chunks(events_with_status))

    assert len(chunks) == 1
    assert chunks[0].startswith("event: error\ndata: ")
    payload = json.loads(chunks[0].split("data: ", 1)[1].strip())
    assert payload == {
        "error": "agent_http_error",
        "detail": "upstream 502",
        "status": 502,
    }
    assert "[DONE]" not in chunks[0]

    chunks_without_status = list(
        _sse_chunks([{"type": "error", "error": "agent_error", "detail": "failed"}])
    )
    assert len(chunks_without_status) == 1
    payload_no_status = json.loads(
        chunks_without_status[0].split("data: ", 1)[1].strip()
    )
    assert payload_no_status == {"error": "agent_error", "detail": "failed"}
