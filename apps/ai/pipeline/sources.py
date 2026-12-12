"""Record sources: a versioned JSONL file (samples/tests) and the live PostgreSQL tables."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Iterator

from psycopg.rows import dict_row
from pydantic import ValidationError

from .models import QuarantineEntry, SourceRecord

ALL_ROLES = ["auditor", "organisation_owner", "project_manager", "team_member"]
MAX_LINE_BYTES = 200_000


class JsonlSource:
    """Yields valid records; malformed lines are quarantined (line number + reason, never content)."""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.quarantine: list[QuarantineEntry] = []

    def __iter__(self) -> Iterator[SourceRecord]:
        with self.path.open("r", encoding="utf-8", errors="replace") as fh:
            for n, line in enumerate(fh, 1):
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if len(line.encode()) > MAX_LINE_BYTES:
                    self.quarantine.append(QuarantineEntry(line=n, reason="line_too_long"))
                    continue
                try:
                    yield SourceRecord.model_validate(json.loads(line))
                except json.JSONDecodeError:
                    self.quarantine.append(QuarantineEntry(line=n, reason="invalid_json"))
                except ValidationError as exc:
                    fields = sorted({str(e["loc"][0]) if e["loc"] else "record" for e in exc.errors()})
                    self.quarantine.append(QuarantineEntry(line=n, reason="invalid_fields:" + ",".join(fields)))


class PgSource:
    """Maps application tables to indexable records. Role scopes mirror apps/api/src/rbac.ts:
    task:read, comment:read, project:read and workflow:read are held by every tenant role."""

    TYPES = ("task", "comment", "project", "workflow_rule")

    def __init__(self, pool):
        self.pool = pool

    async def _rows(self, sql: str, params: tuple) -> list[dict]:
        async with self.pool.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cur:
                await cur.execute(sql, params)
                return await cur.fetchall()

    async def iter_org(self, org: str, types: tuple[str, ...] | None = None):
        for t in types or self.TYPES:
            for rec in await self._fetch(org, t, None):
                yield rec

    async def fetch_one(self, org: str, source_type: str, source_id: str) -> SourceRecord | None:
        recs = await self._fetch(org, source_type, source_id)
        return recs[0] if recs else None

    async def _fetch(self, org: str, t: str, one: str | None) -> list[SourceRecord]:
        # SQL safety: `idf` is one of two fixed literals; org/id values are always bound parameters (nosec B608 below).
        idf = "AND x.id = %s::uuid" if one else ""
        extra = (one,) if one else ()
        out: list[SourceRecord] = []
        if t == "task":
            rows = await self._rows(
                f"""SELECT x.id::text, x.project_id::text, x.title, x.description, x.status, x.priority, x.due_date::text AS due,
                           p.name AS project, x.updated_at
                    FROM tasks x JOIN projects p ON p.id = x.project_id AND p.organisation_id = x.organisation_id
                    WHERE x.organisation_id = %s {idf}""", (org, *extra))  # nosec B608
            for r in rows:
                body = f"Task: {r['title']}. Status: {r['status']}. Priority: {r['priority']}. Due: {r['due'] or 'not set'}. Project: {r['project']}. {r['description']}"
                out.append(self._rec(org, t, r["id"], r["title"], body, r["project_id"], f"/tasks?task={r['id']}", r["updated_at"]))
        elif t == "comment":
            rows = await self._rows(
                f"""SELECT x.id::text, x.body, t.id::text AS task_id, t.title AS task_title, t.project_id::text, x.created_at
                    FROM comments x JOIN tasks t ON t.id = x.task_id AND t.organisation_id = x.organisation_id
                    WHERE x.organisation_id = %s {idf}""", (org, *extra))  # nosec B608
            for r in rows:
                out.append(self._rec(org, t, r["id"], f"Comment on {r['task_title']}", f"Comment on task '{r['task_title']}': {r['body']}",
                                     r["project_id"], f"/tasks?task={r['task_id']}", r["created_at"]))
        elif t == "project":
            rows = await self._rows(
                f"SELECT x.id::text, x.name, x.description, x.status, x.updated_at FROM projects x WHERE x.organisation_id = %s {idf}", (org, *extra))  # nosec B608
            for r in rows:
                out.append(self._rec(org, t, r["id"], r["name"], f"Project: {r['name']}. Status: {r['status']}. {r['description']}",
                                     r["id"], f"/projects/{r['id']}", r["updated_at"]))
        elif t == "workflow_rule":
            rows = await self._rows(
                f"SELECT x.id::text, x.project_id::text, x.name, x.enabled, x.trigger, x.action FROM workflow_rules x WHERE x.organisation_id = %s {idf}", (org, *extra))  # nosec B608
            for r in rows:
                body = f"Workflow rule: {r['name']}. Enabled: {r['enabled']}. Trigger: {json.dumps(r['trigger'])}. Action: {json.dumps(r['action'])}."
                out.append(self._rec(org, t, r["id"], r["name"], body, r["project_id"], "/projects", None))
        return out

    @staticmethod
    def _rec(org, t, sid, title, body, project_id, ref, updated):
        return SourceRecord(organisation_id=org, source_type=t, source_id=sid, title=title[:300], body=body[:50_000],
                            project_id=project_id, allowed_roles=ALL_ROLES, source_ref=ref, updated_at=updated)
