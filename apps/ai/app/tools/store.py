"""Read access to task data for agent tools. Every method takes the organisation id explicitly."""
from __future__ import annotations

from datetime import date
from typing import Protocol

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool


class TaskStore(Protocol):
    async def search_tasks(self, org: str, query: str | None, status: str | None, project_id: str | None, limit: int) -> list[dict]: ...
    async def list_projects(self, org: str, limit: int) -> list[dict]: ...
    async def project_summary(self, org: str, project_id: str) -> dict | None: ...
    async def get_task(self, org: str, task_id: str) -> dict | None: ...
    async def project_exists(self, org: str, project_id: str) -> bool: ...


def _like(q: str) -> str:
    return "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


class PgTaskStore:
    """Uses the least-privilege `atlas_ai` role (SELECT on tasks/projects only)."""

    def __init__(self, pool: AsyncConnectionPool):
        self.pool = pool

    async def _rows(self, sql: str, params: tuple) -> list[dict]:
        async with self.pool.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cur:
                await cur.execute(sql, params)
                return await cur.fetchall()

    async def search_tasks(self, org, query, status, project_id, limit):
        rows = await self._rows(
            """SELECT id::text, title, status, priority, project_id::text, due_date::text FROM tasks
               WHERE organisation_id = %s
                 AND (%s::text IS NULL OR title ILIKE %s OR description ILIKE %s)
                 AND (%s::text IS NULL OR status = %s)
                 AND (%s::uuid IS NULL OR project_id = %s::uuid)
               ORDER BY updated_at DESC LIMIT %s""",
            (org, query, _like(query or ""), _like(query or ""), status, status, project_id, project_id, limit),
        )
        return rows

    async def list_projects(self, org, limit):
        return await self._rows(
            "SELECT id::text, name, status FROM projects WHERE organisation_id = %s ORDER BY name LIMIT %s", (org, limit)
        )

    async def project_summary(self, org, project_id):
        proj = await self._rows("SELECT id::text, name FROM projects WHERE organisation_id = %s AND id = %s::uuid", (org, project_id))
        if not proj:
            return None
        counts = await self._rows(
            """SELECT status, count(*)::int AS n,
                      count(*) FILTER (WHERE due_date < current_date AND status <> 'done')::int AS overdue
               FROM tasks WHERE organisation_id = %s AND project_id = %s::uuid GROUP BY status""",
            (org, project_id),
        )
        return {
            "project_id": proj[0]["id"], "name": proj[0]["name"],
            "total": sum(r["n"] for r in counts), "by_status": {r["status"]: r["n"] for r in counts},
            "overdue": sum(r["overdue"] for r in counts),
        }

    async def get_task(self, org, task_id):
        rows = await self._rows(
            "SELECT id::text, title, status, priority, project_id::text, due_date::text FROM tasks WHERE organisation_id = %s AND id = %s::uuid",
            (org, task_id),
        )
        return rows[0] if rows else None

    async def project_exists(self, org, project_id):
        return bool(await self._rows("SELECT 1 FROM projects WHERE organisation_id = %s AND id = %s::uuid", (org, project_id)))


class MemoryTaskStore:
    """Test/eval double with the same org-scoping contract."""

    def __init__(self, projects: list[dict] | None = None, tasks: list[dict] | None = None):
        self.projects = projects or []  # {id, organisation_id, name, status}
        self.tasks = tasks or []        # {id, organisation_id, project_id, title, status, priority, due_date}

    async def search_tasks(self, org, query, status, project_id, limit):
        out = []
        for t in self.tasks:
            if t["organisation_id"] != org:
                continue
            if query and query.lower() not in t["title"].lower():
                continue
            if status and t["status"] != status:
                continue
            if project_id and t["project_id"] != project_id:
                continue
            out.append({k: t.get(k) for k in ("id", "title", "status", "priority", "project_id", "due_date")})
        return out[:limit]

    async def list_projects(self, org, limit):
        return [{"id": p["id"], "name": p["name"], "status": p.get("status", "active")} for p in self.projects if p["organisation_id"] == org][:limit]

    async def project_summary(self, org, project_id):
        proj = next((p for p in self.projects if p["id"] == project_id and p["organisation_id"] == org), None)
        if not proj:
            return None
        ts = [t for t in self.tasks if t["organisation_id"] == org and t["project_id"] == project_id]
        by: dict[str, int] = {}
        for t in ts:
            by[t["status"]] = by.get(t["status"], 0) + 1
        overdue = sum(1 for t in ts if t.get("due_date") and t["status"] != "done" and str(t["due_date"]) < date.today().isoformat())
        return {"project_id": project_id, "name": proj["name"], "total": len(ts), "by_status": by, "overdue": overdue}

    async def get_task(self, org, task_id):
        t = next((t for t in self.tasks if t["id"] == task_id and t["organisation_id"] == org), None)
        return {k: t.get(k) for k in ("id", "title", "status", "priority", "project_id", "due_date")} if t else None

    async def project_exists(self, org, project_id):
        return any(p["id"] == project_id and p["organisation_id"] == org for p in self.projects)
