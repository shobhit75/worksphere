"""The only tools the agent has. Two kinds: read-only lookups and propose-only write drafts."""
from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from ..redaction import minimise_for_model
from .registry import ProposalDraft, ToolContext, ToolError, ToolRegistry, ToolSpec

Status = Literal["todo", "in_progress", "blocked", "done"]
Priority = Literal["low", "medium", "high", "urgent"]


class Args(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# ---------- argument models ---------------------------------------------------------------
class SearchTasksArgs(Args):
    query: str | None = Field(default=None, max_length=200, description="Words to match in the task title or description")
    status: Status | None = None
    project_id: UUID | None = None
    limit: int = Field(default=5, ge=1, le=10)


class ListProjectsArgs(Args):
    limit: int = Field(default=20, ge=1, le=20)


class ProjectSummaryArgs(Args):
    project_id: UUID


class SearchKnowledgeArgs(Args):
    query: str = Field(min_length=2, max_length=200)
    limit: int = Field(default=3, ge=1, le=5)


class CreateTaskArgs(Args):
    project_id: UUID
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=2000)
    priority: Priority = "medium"


class UpdateStatusArgs(Args):
    task_id: UUID
    status: Status


# ---------- result models -------------------------------------------------------------------
class TaskView(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    title: str = Field(max_length=300)
    status: Status
    priority: Priority
    project_id: str
    due_date: str | None = None


class ProjectView(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    name: str = Field(max_length=200)
    status: str


class ProjectSummary(BaseModel):
    model_config = ConfigDict(extra="ignore")
    project_id: str
    name: str
    total: int = Field(ge=0)
    by_status: dict[str, int]
    overdue: int = Field(ge=0)


class KnowledgeHit(BaseModel):
    model_config = ConfigDict(extra="ignore")
    title: str
    source_ref: str
    snippet: str = Field(max_length=400)
    score: float


# ---------- handlers --------------------------------------------------------------------------
async def search_tasks(ctx: ToolContext, a: SearchTasksArgs):
    return await ctx.store.search_tasks(
        ctx.principal.organisation_id, a.query, a.status, str(a.project_id) if a.project_id else None, a.limit
    )


async def list_projects(ctx: ToolContext, a: ListProjectsArgs):
    return await ctx.store.list_projects(ctx.principal.organisation_id, a.limit)


async def get_project_summary(ctx: ToolContext, a: ProjectSummaryArgs):
    summary = await ctx.store.project_summary(ctx.principal.organisation_id, str(a.project_id))
    if summary is None:
        raise ToolError("not_found")  # also what a project in another tenant looks like
    return summary


async def search_knowledge(ctx: ToolContext, a: SearchKnowledgeArgs):
    vec = (await ctx.embedder.embed([minimise_for_model(a.query, pii=ctx.settings.redact_pii)]))[0]
    chunks = await ctx.vectors.search(
        organisation_id=ctx.principal.organisation_id, role=ctx.principal.role, vector=vec, k=a.limit,
        min_score=ctx.settings.min_score, project_id=None, embedding_version=ctx.embedder.version,
    )
    return [{"title": c.title, "source_ref": c.source_ref, "snippet": c.content[:300], "score": round(c.score, 4)} for c in chunks]


async def propose_create_task(ctx: ToolContext, a: CreateTaskArgs) -> ProposalDraft:
    if not await ctx.store.project_exists(ctx.principal.organisation_id, str(a.project_id)):
        raise ToolError("not_found")
    return ProposalDraft(
        summary=f"Create task '{a.title}' ({a.priority} priority) in the selected project",
        args={"project_id": str(a.project_id), "title": a.title, "description": a.description, "priority": a.priority},
    )


async def propose_update_task_status(ctx: ToolContext, a: UpdateStatusArgs) -> ProposalDraft:
    task = await ctx.store.get_task(ctx.principal.organisation_id, str(a.task_id))
    if not task:
        raise ToolError("not_found")
    return ProposalDraft(
        summary=f"Change status of '{task['title']}' from {task['status']} to {a.status}",
        args={"task_id": str(a.task_id), "status": a.status},
        previous_state={"status": task["status"]},  # lets a reviewer reverse the change
    )


def build_registry() -> ToolRegistry:
    return ToolRegistry([
        ToolSpec("search_tasks", "Find tasks by words in the title/description, status or project.", SearchTasksArgs,
                 list[TaskView], True, "tasks:read", search_tasks),
        ToolSpec("list_projects", "List the projects in the user's organisation.", ListProjectsArgs,
                 list[ProjectView], True, "projects:read", list_projects),
        ToolSpec("get_project_summary", "Task counts by status and overdue count for one project.", ProjectSummaryArgs,
                 ProjectSummary, True, "projects:read", get_project_summary),
        ToolSpec("search_knowledge", "Semantic search over documents and records the user may read.", SearchKnowledgeArgs,
                 list[KnowledgeHit], True, "knowledge:read", search_knowledge, timeout_s=8.0),
        ToolSpec("propose_create_task", "Propose creating a task. A person must approve it; nothing is created by this call.",
                 CreateTaskArgs, None, False, "tasks:propose", propose_create_task),
        ToolSpec("propose_update_task_status", "Propose changing a task's status. A person must approve it.",
                 UpdateStatusArgs, None, False, "tasks:propose", propose_update_task_status),
    ])
