-- Storage schema (Persistence + Semantic + users).
-- The Cache Layer (Redis) needs no DDL.
--
-- This file is idempotent: it can run on every boot via
--     docker-entrypoint-initdb.d/01_schema.sql  (fresh volume)
-- or manually via
--     python init_db.py

CREATE EXTENSION IF NOT EXISTS vector;

-- Email-login identities. sessions.user_id stores users.id as text.
CREATE TABLE IF NOT EXISTS users (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email      TEXT NOT NULL UNIQUE,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- ① Persistence Layer — full session history (messages as JSONB)
CREATE TABLE IF NOT EXISTS sessions (
    id         UUID PRIMARY KEY,
    user_id    TEXT NOT NULL,
    messages   JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS token_usage JSONB NOT NULL DEFAULT '{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}'::jsonb;

-- Compacted history sent to the Agent. NULL means "same as messages".
ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS llm_messages JSONB;

-- ② Semantic Layer — embedding vectors for cross-session memory retrieval
CREATE TABLE IF NOT EXISTS memory_vectors (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    content    TEXT NOT NULL,
    embedding  VECTOR(1536),
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- IVFFlat index for cosine-similarity search (spec: vector_cosine_ops)
CREATE INDEX IF NOT EXISTS memory_vectors_embedding_idx
    ON memory_vectors
    USING ivfflat (embedding vector_cosine_ops)
    WITH (lists = 100);

-- Sidebar title, derived from the first non-empty user message.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title TEXT;

-- Backfill titles for existing sessions that already have user messages.
UPDATE sessions
SET title = left(btrim(sub.content), 120)
FROM (
    SELECT s.id,
           (
               SELECT m->>'content'
               FROM jsonb_array_elements(s.messages) AS m
               WHERE m->>'role' = 'user'
                 AND NULLIF(btrim(m->>'content'), '') IS NOT NULL
               LIMIT 1
           ) AS content
    FROM sessions s
    WHERE s.title IS NULL
      AND jsonb_array_length(s.messages) > 0
) AS sub
WHERE sessions.id = sub.id
  AND sub.content IS NOT NULL;

-- Index for "list this user's sessions, newest first" (GET /api/users/{id}/sessions)
CREATE INDEX IF NOT EXISTS sessions_user_id_updated_at_idx
    ON sessions (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS sessions_user_id_created_at_idx
    ON sessions (user_id, created_at DESC);
