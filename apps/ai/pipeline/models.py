"""Typed, validated records entering the knowledge pipeline."""
from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.security import ROLES

SourceType = Literal["task", "comment", "project", "workflow_rule", "knowledge"]


class SourceRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    organisation_id: UUID
    source_type: SourceType
    source_id: UUID
    title: str = Field(min_length=1, max_length=300)
    body: str = Field(default="", max_length=50_000)
    project_id: UUID | None = None
    allowed_roles: list[str] = Field(min_length=1)
    source_ref: str = Field(max_length=300)
    updated_at: datetime | None = None
    revoked: bool = False
    deleted: bool = False
    retention_days: int | None = Field(default=None, ge=1, le=3650)

    @field_validator("allowed_roles")
    @classmethod
    def _roles(cls, v: list[str]) -> list[str]:
        if not set(v) <= ROLES:
            raise ValueError("unknown role in allowed_roles")
        return sorted(set(v))

    @field_validator("source_ref")
    @classmethod
    def _ref(cls, v: str) -> str:
        # Citations may only point at internal console routes, never external URLs.
        if not v.startswith("/") or v.startswith("//") or "://" in v:
            raise ValueError("source_ref must be an internal route")
        return v


class QuarantineEntry(BaseModel):
    line: int
    reason: str
