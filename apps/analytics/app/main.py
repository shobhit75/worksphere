import os
from datetime import datetime, timezone
from typing import Any

import pandas as pd
import psycopg
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from jose import JWTError, jwt
from redis import Redis

DATABASE_URL = os.getenv("DATABASE_URL", "postgres://atlas_readonly:atlas_ro_password@localhost:5432/atlas")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
JWT_ACCESS_SECRET = os.getenv("JWT_ACCESS_SECRET", "dev-access-secret-change-me")

app = FastAPI(title="WorkSphere Analytics", version="1.0.0")
redis = Redis.from_url(REDIS_URL, decode_responses=True)


def db():
    with psycopg.connect(DATABASE_URL) as conn:
        yield conn


def current_user(authorization: str | None = Header(default=None)):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "unauthenticated")
    token = authorization.split(" ", 1)[1]
    try:
        payload = jwt.decode(token, JWT_ACCESS_SECRET, algorithms=["HS256"])
    except JWTError as exc:
        raise HTTPException(401, "unauthenticated") from exc
    return payload


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/readyz")
def readyz():
    return {"ok": True}


def require_org(user: dict[str, Any], organisation_id: str) -> None:
    if user.get("admin"):
        return
    if user.get("org") != organisation_id:
        raise HTTPException(403, "forbidden")
    if user.get("role") not in {
        "platform_administrator",
        "organisation_owner",
        "project_manager",
        "auditor",
    }:
        raise HTTPException(403, "forbidden")


@app.get("/v1/org/{organisation_id}/workload")
def workload(organisation_id: str, user=Depends(current_user), conn=Depends(db)):
    require_org(user, organisation_id)
    df = pd.read_sql(
        """
        SELECT status, priority, assignee_id
        FROM tasks
        WHERE organisation_id = %s
        """,
        conn,
        params=(organisation_id,),
    )
    if df.empty:
        return {"byStatus": {}, "byPriority": {}, "assigned": 0, "unassigned": 0}
    return {
        "byStatus": df["status"].value_counts().to_dict(),
        "byPriority": df["priority"].value_counts().to_dict(),
        "assigned": int(df["assignee_id"].notna().sum()),
        "unassigned": int(df["assignee_id"].isna().sum()),
    }


@app.get("/v1/projects/{project_id}/throughput")
def throughput(project_id: str, user=Depends(current_user), conn=Depends(db)):
    organisation_id = user.get("org")
    if not organisation_id and not user.get("admin"):
        raise HTTPException(403, "forbidden")
    if organisation_id:
        require_org(user, organisation_id)
    df = pd.read_sql(
        """
        SELECT t.status, t.created_at, t.updated_at, t.organisation_id
        FROM tasks t
        WHERE t.project_id = %s AND (%s::uuid IS NULL OR t.organisation_id = %s::uuid)
        """,
        conn,
        params=(project_id, organisation_id, organisation_id),
    )
    if df.empty:
        raise HTTPException(404, "not_found")
    org = str(df["organisation_id"].iloc[0])
    require_org(user, org)
    done = df[df["status"] == "done"]
    return {
        "total": int(len(df)),
        "done": int(len(done)),
        "open": int(len(df) - len(done)),
        "completionRate": float(len(done) / len(df)),
    }


@app.post("/v1/org/{organisation_id}/reports")
def enqueue_report(organisation_id: str, user=Depends(current_user)):
    require_org(user, organisation_id)
    redis.lpush(
        "reports",
        f'{{"organisationId":"{organisation_id}","requestedBy":"{user.get("sub")}","at":"{datetime.now(timezone.utc).isoformat()}"}}',
    )
    return {"queued": True}


@app.get("/v1/reports/{report_id}")
def get_report(report_id: str, user=Depends(current_user), conn=Depends(db)):
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, organisation_id, kind, payload, created_at FROM analytics_snapshots WHERE id = %s",
            (report_id,),
        )
        row = cur.fetchone()
    if not row:
        raise HTTPException(404, "not_found")
    require_org(user, str(row[1]))
    return {"id": str(row[0]), "kind": row[2], "payload": row[3], "createdAt": row[4].isoformat()}


@app.get("/v1/org/{organisation_id}/reports")
def list_reports(organisation_id: str, user=Depends(current_user), conn=Depends(db)):
    require_org(user, organisation_id)
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT id, kind, payload, created_at
            FROM analytics_snapshots
            WHERE organisation_id = %s
            ORDER BY created_at DESC
            LIMIT 20
            """,
            (organisation_id,),
        )
        rows = cur.fetchall()
    return [
        {"id": str(r[0]), "kind": r[1], "payload": r[2], "createdAt": r[3].isoformat()}
        for r in rows
    ]


@app.exception_handler(Exception)
def errors(_req, _exc):
    return JSONResponse({"error": "internal_error"}, status_code=500)
