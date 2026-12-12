"""Checkpoint stores. A thread belongs to exactly one organisation and user; loads are scoped."""
from __future__ import annotations

from typing import Protocol

from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from .state import AgentState


class Checkpointer(Protocol):
    async def save(self, state: AgentState) -> None: ...
    async def load(self, thread_id: str, organisation_id: str) -> AgentState | None: ...


class ThreadOwnershipError(Exception):
    pass


class MemoryCheckpointer:
    def __init__(self) -> None:
        self._data: dict[str, AgentState] = {}

    async def save(self, state: AgentState) -> None:
        existing = self._data.get(state.thread_id)
        if existing and existing.organisation_id != state.organisation_id:
            raise ThreadOwnershipError()
        self._data[state.thread_id] = state.model_copy(deep=True)

    async def load(self, thread_id: str, organisation_id: str) -> AgentState | None:
        s = self._data.get(thread_id)
        return s.model_copy(deep=True) if s and s.organisation_id == organisation_id else None


class PgCheckpointer:
    def __init__(self, pool: AsyncConnectionPool):
        self.pool = pool

    async def save(self, state: AgentState) -> None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                """INSERT INTO ai_agent_checkpoints (thread_id, organisation_id, user_id, node, step, status, state)
                   VALUES (%s,%s,%s,%s,%s,%s,%s)
                   ON CONFLICT (thread_id) DO UPDATE SET node = EXCLUDED.node, step = EXCLUDED.step,
                     status = EXCLUDED.status, state = EXCLUDED.state, updated_at = now()
                   WHERE ai_agent_checkpoints.organisation_id = EXCLUDED.organisation_id
                   RETURNING thread_id""",
                (state.thread_id, state.organisation_id, state.user_id, state.node, state.transitions, state.status,
                 Jsonb(state.model_dump(mode="json"))),
            )
            if await cur.fetchone() is None:  # conflict on a thread owned by another tenant
                raise ThreadOwnershipError()

    async def load(self, thread_id: str, organisation_id: str) -> AgentState | None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT state FROM ai_agent_checkpoints WHERE thread_id = %s AND organisation_id = %s",
                (thread_id, organisation_id),
            )
            row = await cur.fetchone()
        return AgentState.model_validate(row[0]) if row else None
