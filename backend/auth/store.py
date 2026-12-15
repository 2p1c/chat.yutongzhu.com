"""Redis-backed OTP codes and login sessions.

Keys (separate from the chat cache window):
    otp:{email}       -> {code, attempts}   TTL 10 minutes
    otp_rate:{email}  -> 1                  TTL 60 seconds (send throttle)
    sess:{token}      -> {user_id, email}   TTL 30 days
    rl:{...}          -> integer counter    TTL = rate-limit window
"""
import json
import logging
import secrets
import uuid

import redis

from storage.config import REDIS_URL

OTP_TTL_SECONDS = 10 * 60
OTP_SEND_INTERVAL_SECONDS = 60
OTP_MAX_ATTEMPTS = 5
SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
COOKIE_NAME = "chat_session"
GUEST_ID_PREFIX = "guest:"

logger = logging.getLogger(__name__)

_VERIFY_OTP_LUA = """
local key = KEYS[1]
local expected = ARGV[1]
local max_attempts = tonumber(ARGV[2])
local default_ttl = tonumber(ARGV[3])
local raw = redis.call('GET', key)
if not raw then
  return 0
end
local ok, data = pcall(cjson.decode, raw)
if not ok or type(data) ~= 'table' then
  redis.call('DEL', key)
  return 0
end
local attempts = tonumber(data['attempts'] or 0) or 0
if attempts >= max_attempts then
  redis.call('DEL', key)
  return 0
end
if tostring(data['code'] or '') == expected then
  redis.call('DEL', key)
  return 1
end
attempts = attempts + 1
if attempts >= max_attempts then
  redis.call('DEL', key)
  return 0
end
data['attempts'] = attempts
local ttl = redis.call('TTL', key)
if ttl <= 0 then
  ttl = default_ttl
end
redis.call('SET', key, cjson.encode(data), 'EX', ttl)
return 0
"""

_RATE_LIMIT_LUA = """
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
if current <= tonumber(ARGV[1]) then
  return 1
end
return 0
"""

_redis = None


def get_redis() -> redis.Redis:
    global _redis
    if _redis is None:
        _redis = redis.Redis.from_url(REDIS_URL, decode_responses=True)
    return _redis


def normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def new_otp() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def can_send_otp(email: str) -> bool:
    """True if this address has not requested a code in the last minute."""
    return bool(
        get_redis().set(
            f"otp_rate:{email}",
            "1",
            nx=True,
            ex=OTP_SEND_INTERVAL_SECONDS,
        )
    )


def store_otp(email: str, code: str) -> None:
    get_redis().setex(
        f"otp:{email}",
        OTP_TTL_SECONDS,
        json.dumps({"code": code, "attempts": 0}),
    )


def verify_otp(email: str, code: str) -> bool:
    """Atomically verify an OTP: match deletes the key; mismatch bumps attempts."""
    allowed = get_redis().eval(
        _VERIFY_OTP_LUA,
        1,
        f"otp:{email}",
        str(code).strip(),
        OTP_MAX_ATTEMPTS,
        OTP_TTL_SECONDS,
    )
    return int(allowed) == 1


def check_rate_limit(key: str, limit: int, window_seconds: int) -> bool:
    """Fixed-window counter. True if `key` is still within `limit` for this window.

    Redis outages fail open (allow the request) after logging, so chat stays up.
    """
    try:
        allowed = get_redis().eval(
            _RATE_LIMIT_LUA,
            1,
            key,
            int(limit),
            int(window_seconds),
        )
        return int(allowed) == 1
    except Exception as exc:
        logger.warning("rate limit check failed for %s: %s", key, exc)
        return True


def is_guest_user_id(user_id: str) -> bool:
    return (user_id or "").startswith(GUEST_ID_PREFIX)


def create_guest_session() -> str:
    return create_login_session(GUEST_ID_PREFIX + str(uuid.uuid4()), "")


def create_login_session(user_id: str, email: str) -> str:
    token = secrets.token_urlsafe(32)
    get_redis().setex(
        f"sess:{token}",
        SESSION_TTL_SECONDS,
        json.dumps({"user_id": user_id, "email": email}),
    )
    return token


def load_login_session(token: str):
    if not token:
        return None
    raw = get_redis().get(f"sess:{token}")
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict) or not data.get("user_id"):
        return None
    get_redis().expire(f"sess:{token}", SESSION_TTL_SECONDS)
    return data


def delete_login_session(token: str) -> None:
    if token:
        get_redis().delete(f"sess:{token}")
