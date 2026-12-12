"""Dependency container (dependency injection). Tests and drills swap any member."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .agent.checkpoint import Checkpointer, MemoryCheckpointer, PgCheckpointer
from .config import Settings
from .embeddings import Embedder, build_embedder
from .prompts import PromptRegistry
from .providers.chain import ProviderChain, build_chain
from .resilience import BoundedExecutor, RateLimiter
from .retrieval.base import VectorStore
from .retrieval.memory import MemoryVectorStore
from .tools.builtin import build_registry
from .tools.registry import ToolRegistry
from .tools.store import MemoryTaskStore, PgTaskStore, TaskStore


@dataclass
class Container:
    settings: Settings
    prompts: PromptRegistry
    chain: ProviderChain
    embedder: Embedder
    store: VectorStore
    tasks: TaskStore
    checkpoints: Checkpointer
    tools: ToolRegistry
    executor: BoundedExecutor
    limiter: RateLimiter
    pool: Any = None  # shared psycopg pool when pgvector is configured

    async def start(self) -> None:
        if hasattr(self.store, "open"):
            await self.store.open()  # opens the shared pool and detects pgvector capabilities

    async def close(self) -> None:
        for obj in (self.chain.providers + [self.embedder]):
            closer = getattr(obj, "aclose", None)
            if closer:
                await closer()
        if hasattr(self.store, "close"):
            await self.store.close()


def build_container(settings: Settings, **overrides: Any) -> Container:
    prompt_dir = Path(settings.prompt_dir)
    if not prompt_dir.is_absolute():
        prompt_dir = Path(__file__).resolve().parent.parent / prompt_dir
    pool = None
    if settings.retriever == "pgvector":
        from psycopg_pool import AsyncConnectionPool

        from .retrieval.pgvector import PgVectorStore

        store: VectorStore = PgVectorStore(settings.database_url, mode=settings.vector_search_mode, dim=settings.embedding_dim)
        pool = store.pool  # share one pool for retrieval, task lookups and checkpoints
        tasks: TaskStore = PgTaskStore(pool)
        checkpoints: Checkpointer = PgCheckpointer(pool)
    else:
        store, tasks, checkpoints = MemoryVectorStore(), MemoryTaskStore(), MemoryCheckpointer()
    c = Container(
        settings=settings,
        prompts=PromptRegistry(prompt_dir, settings.env),
        chain=build_chain(settings),
        embedder=build_embedder(settings),
        store=store, tasks=tasks, checkpoints=checkpoints,
        tools=build_registry(),
        executor=BoundedExecutor(settings.max_concurrency, settings.queue_wait_s),
        limiter=RateLimiter(settings.rate_limit_per_min),
        pool=pool,
    )
    for key, value in overrides.items():
        setattr(c, key, value)
    return c
