"""HTTP API for the chat storage service.

    Frontend → HTTP API → StorageService → Agent / Redis / PostgreSQL / pgvector

This layer only ever talks to StorageService — never to Redis/PostgreSQL directly.

POST /api/sessions/{session_id}/messages and POST /api/sessions/{session_id}/resume
stream SSE: the Agent runtime may take seconds; the browser renders tokens as
they arrive. A HITL pause is `event: interrupt` with no trailing [DONE].
"""
import json
import os
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import iterate_in_threadpool

from auth.deps import get_current_user
from auth.store import check_rate_limit, is_guest_user_id
from storage.service import StorageService

router = APIRouter(prefix="/api")


class MessageIn(BaseModel):
    message: str = Field(..., min_length=1, max_length=4000)
    id: str | None = None


class ResumeResultIn(BaseModel):
    tool_call_id: str
    content: str
    outcome: Literal["ok", "error", "rejected"]


class ResumeIn(BaseModel):
    run_id: str = Field(..., min_length=1)
    results: list[ResumeResultIn]


class SessionRenameIn(BaseModel):
    title: str = Field(..., min_length=1, max_length=120)


def _storage(request: Request) -> StorageService:
    return request.app.state.storage


def _require_uuid(value: str, name: str = "session_id") -> str:
    try:
        return str(UUID(value))
    except ValueError:
        raise HTTPException(status_code=400, detail=f"invalid {name}: {value!r}")


def _user_id(user: dict) -> str:
    return user["user_id"]


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _client_ip(request: Request) -> str:
    real_ip = (request.headers.get("x-real-ip") or "").strip()
    if real_ip:
        return real_ip.split(",")[0].strip()
    forwarded = (request.headers.get("x-forwarded-for") or "").strip()
    if forwarded:
        return forwarded.split(",")[0].strip()
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def _enforce_chat_rate_limit(request: Request, user: dict) -> None:
    """Limit streaming chat endpoints by user, and guests also by client IP."""
    uid = _user_id(user)
    guest = is_guest_user_id(uid)
    user_limit = _env_int(
        "RATE_LIMIT_GUEST_PER_MIN" if guest else "RATE_LIMIT_USER_PER_MIN",
        10 if guest else 30,
    )
    if not check_rate_limit(f"rl:chat:user:{uid}", user_limit, 60):
        raise HTTPException(status_code=429, detail="rate limit exceeded, please slow down")
    if guest:
        ip_limit = _env_int("RATE_LIMIT_GUEST_IP_PER_MIN", 20)
        if not check_rate_limit(f"rl:chat:ip:{_client_ip(request)}", ip_limit, 60):
            raise HTTPException(status_code=429, detail="rate limit exceeded, please slow down")


_SSE_HEADERS = {
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",  # disable proxy buffering (nginx)
    "Content-Encoding": "identity",
    "Connection": "keep-alive",
}


def _sse_chunks(events):
    """Translate StorageService events into SSE bytes. interrupt/cancelled have no [DONE]."""
    for event in events:
        if event["type"] == "loop":
            yield (
                "event: loop\n"
                f"data: {json.dumps(event['event'], ensure_ascii=False)}\n\n"
            )
        elif event["type"] == "delta":
            yield f"data: {json.dumps({'delta': event['delta']}, ensure_ascii=False)}\n\n"
        elif event["type"] == "interrupt":
            yield (
                "event: interrupt\n"
                f"data: {json.dumps({'run_id': event.get('run_id'), 'pending': event.get('pending') or [], 'usage': event.get('usage')}, ensure_ascii=False)}\n\n"
            )
            return
        elif event["type"] == "cancelled":
            yield f"event: cancelled\ndata: {json.dumps({'cancelled': True, 'usage': event.get('usage')}, ensure_ascii=False)}\n\n"
            return
        elif event["type"] == "done":
            yield f"data: {json.dumps({'done': True, 'message': event['message'], 'usage': event.get('usage')}, ensure_ascii=False)}\n\n"
            yield "data: [DONE]\n\n"
        elif event["type"] == "error":
            payload = {
                "error": event["error"],
                "detail": event.get("detail", ""),
            }
            if event.get("status") is not None:
                payload["status"] = event["status"]
            yield f"event: error\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
            break  # errors are terminal; close the stream


async def _sse_body(request: Request, storage: StorageService, session_id: str, lock_token: str, events):
    gen = _sse_chunks(events)
    try:
        # gen blocks on Agent I/O (requests); iterating it here would stall the event loop.
        async for chunk in iterate_in_threadpool(gen):
            if await request.is_disconnected():
                break
            yield chunk
    finally:
        gen.close()
        # Sync on purpose: an await here can be cancelled on client disconnect, skipping the release.
        storage.end_generation(session_id, lock_token)


def _stream(request: Request, storage: StorageService, session_id: str, events, lock_token: str | None = None):
    if lock_token is None:
        lock_token = storage.try_begin_generation(session_id)
        if lock_token is None:
            raise HTTPException(status_code=409, detail="session is generating")
    return StreamingResponse(
        _sse_body(request, storage, session_id, lock_token, events),
        media_type="text/event-stream",
        headers=_SSE_HEADERS,
    )


@router.get("/health")
def health(request: Request):
    """Liveness check for the storage service."""
    return {"status": "ok"}


@router.post("/sessions")
def create_session(request: Request, user: dict = Depends(get_current_user)):
    """POST /api/sessions — pre-create an empty session row for the current user."""
    return _storage(request).create_session(_user_id(user))


@router.get("/me/sessions")
def list_my_sessions(request: Request, user: dict = Depends(get_current_user)):
    """GET /api/me/sessions — list the current user's sessions, newest first."""
    return _storage(request).list_user_sessions(_user_id(user))


@router.get("/sessions/{session_id}")
def get_session(session_id: str, request: Request, user: dict = Depends(get_current_user)):
    """GET /api/sessions/{session_id} — fetch the current session."""
    _require_uuid(session_id)
    data = _storage(request).get_full_session(session_id, _user_id(user))
    if data is None:
        raise HTTPException(status_code=404, detail="session not found")
    return data


@router.delete("/sessions/{session_id}")
def delete_session(
    session_id: str,
    request: Request,
    user: dict = Depends(get_current_user),
):
    """DELETE /api/sessions/{session_id} — delete a session owned by the current user."""
    _require_uuid(session_id)
    storage = _storage(request)
    uid = _user_id(user)
    if not storage.session_exists_for_user(session_id, uid):
        raise HTTPException(status_code=404, detail="session not found")
    lock_token = storage.try_begin_generation(session_id)
    if lock_token is None:
        raise HTTPException(status_code=409, detail="session is generating")
    try:
        deleted = storage.delete_session_for_user(session_id, uid)
    finally:
        storage.end_generation(session_id, lock_token)
    if not deleted:
        raise HTTPException(status_code=404, detail="session not found")
    return {"ok": True, "session_id": session_id}


@router.patch("/sessions/{session_id}")
def rename_session(
    session_id: str,
    body: SessionRenameIn,
    request: Request,
    user: dict = Depends(get_current_user),
):
    """PATCH /api/sessions/{session_id} — rename a session owned by the current user."""
    _require_uuid(session_id)
    text = body.title.strip()
    if not text:
        raise HTTPException(status_code=400, detail="title cannot be empty")
    storage = _storage(request)
    uid = _user_id(user)
    try:
        result = storage.rename_session_for_user(session_id, uid, text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=404, detail="session not found")
    return result


@router.post("/sessions/{session_id}/messages")
def post_message(
    session_id: str,
    body: MessageIn,
    request: Request,
    user: dict = Depends(get_current_user),
):
    """POST /api/sessions/{session_id}/messages — send one message (SSE stream).

    SSE event shapes:
      - event: loop / data: {type, step, ...}                     0..N (local Agent)
      - data: {"delta": "..."}                                    0..N
      - event: interrupt / data: {"run_id", "pending", "usage"}    0 or 1 (no [DONE])
      - event: cancelled / data: {"cancelled", "usage"}           0 or 1 (stop; no [DONE])
      - data: {"done": true, "message": {...}, "usage"}           1 if finished
      - data: [DONE]                                              terminator (done only)
      - event: error / data: {"error": "...", "detail": "..."}    0..1
    """
    _require_uuid(session_id)
    storage = _storage(request)
    uid = _user_id(user)
    if not storage.session_owned_by(session_id, uid):
        raise HTTPException(status_code=404, detail="session not found")
    _enforce_chat_rate_limit(request, user)

    return _stream(
        request,
        storage,
        session_id,
        storage.stream_user_message(session_id, uid, body.message, body.id),
    )


@router.post("/sessions/{session_id}/resume")
def post_resume(
    session_id: str,
    body: ResumeIn,
    request: Request,
    user: dict = Depends(get_current_user),
):
    """POST /api/sessions/{session_id}/resume — continue a HITL run (SSE stream).

    Same SSE shapes as POST .../messages (loop / delta / interrupt / done / error).
    """
    _require_uuid(session_id)
    storage = _storage(request)
    uid = _user_id(user)
    if not storage.session_owned_by(session_id, uid):
        raise HTTPException(status_code=404, detail="session not found")
    _enforce_chat_rate_limit(request, user)

    results = [item.model_dump() for item in body.results]
    return _stream(
        request,
        storage,
        session_id,
        storage.stream_resume(session_id, uid, body.run_id, results),
    )


@router.post("/sessions/{session_id}/messages/{message_id}")
def edit_message(
    session_id: str,
    message_id: str,
    body: MessageIn,
    request: Request,
    user: dict = Depends(get_current_user),
):
    """POST /api/sessions/{session_id}/messages/{message_id} — edit a user bubble (SSE).

    Truncates history after that user message, then streams a new Agent run.
    Same SSE shapes as POST .../messages.
    """
    _require_uuid(session_id)
    _require_uuid(message_id, "message_id")
    text = body.message.strip()
    if not text:
        raise HTTPException(status_code=400, detail="message is empty")
    storage = _storage(request)
    uid = _user_id(user)
    if not storage.session_owned_by(session_id, uid):
        raise HTTPException(status_code=404, detail="session not found")
    _enforce_chat_rate_limit(request, user)
    lock_token = storage.try_begin_generation(session_id)
    if lock_token is None:
        raise HTTPException(status_code=409, detail="session is generating")
    try:
        messages = storage.truncate_user_message(session_id, uid, message_id, text)
    except ValueError as exc:
        storage.end_generation(session_id, lock_token)
        status = getattr(exc, "status_code", 400)
        raise HTTPException(status_code=status, detail=str(exc)) from exc
    return _stream(
        request,
        storage,
        session_id,
        storage.stream_truncated(session_id, uid, messages),
        lock_token=lock_token,
    )
