"""Service-to-service authentication and the role -> scope model.

The browser never talks to this service. The Express API authenticates the user, applies
RBAC and rate limits, then signs a SHORT-LIVED token that carries the tenant and role.
This service trusts only that token, never a request body field, for tenant and role.
"""
from __future__ import annotations

import time
from dataclasses import dataclass

from fastapi import Header, HTTPException, Request
from jose import JWTError, jwt

ROLES = {"organisation_owner", "project_manager", "team_member", "auditor"}

# Roles that may see each kind of knowledge. platform_administrator is deliberately absent:
# platform staff have no tenant context and receive no AI access to tenant data.
SCOPES: dict[str, set[str]] = {
    "organisation_owner": {"tasks:read", "projects:read", "knowledge:read", "tasks:propose"},
    "project_manager": {"tasks:read", "projects:read", "knowledge:read", "tasks:propose"},
    "team_member": {"tasks:read", "projects:read", "knowledge:read", "tasks:propose"},
    "auditor": {"tasks:read", "projects:read", "knowledge:read"},
}

MAX_TOKEN_LIFETIME_S = 120


@dataclass(frozen=True)
class Principal:
    user_id: str
    organisation_id: str
    role: str
    correlation_id: str

    @property
    def scopes(self) -> set[str]:
        return SCOPES.get(self.role, set())

    def has(self, scope: str) -> bool:
        return scope in self.scopes


def decode_service_token(token: str, *, secret: str, issuer: str, audience: str) -> Principal:
    try:
        claims = jwt.decode(token, secret, algorithms=["HS256"], issuer=issuer, audience=audience)
    except JWTError as exc:
        raise HTTPException(401, "invalid_service_token") from exc
    now = time.time()
    exp, iat = claims.get("exp"), claims.get("iat")
    if not exp or not iat or exp - iat > MAX_TOKEN_LIFETIME_S or exp < now:
        raise HTTPException(401, "invalid_service_token")
    role, org, sub = claims.get("role"), claims.get("org"), claims.get("sub")
    if role not in ROLES or not org or not sub:
        raise HTTPException(403, "no_ai_access")
    return Principal(user_id=str(sub), organisation_id=str(org), role=str(role), correlation_id=str(claims.get("cid") or "-"))


def principal_dependency(request: Request, authorization: str | None = Header(default=None)) -> Principal:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "unauthenticated")
    settings = request.app.state.container.settings
    return decode_service_token(
        authorization.split(" ", 1)[1],
        secret=settings.service_secret,
        issuer=settings.service_issuer,
        audience=settings.service_audience,
    )
