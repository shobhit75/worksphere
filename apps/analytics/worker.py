import json
import os
import time
from datetime import datetime, timezone

import pandas as pd
import psycopg
from redis import Redis

DATABASE_URL = os.getenv("DATABASE_URL", "postgres://atlas_readonly:atlas_ro_password@localhost:5432/atlas")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")


def process_org(organisation_id: str) -> None:
    with psycopg.connect(DATABASE_URL) as conn:
        df = pd.read_sql(
            """
            SELECT id, status, priority, created_at, updated_at
            FROM tasks
            WHERE organisation_id = %s
            """,
            conn,
            params=(organisation_id,),
        )
        payload = {
            "rows": int(len(df)),
            "byStatus": df["status"].value_counts().to_dict() if not df.empty else {},
            "generatedAt": datetime.now(timezone.utc).isoformat(),
        }
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO analytics_snapshots (organisation_id, kind, payload)
                VALUES (%s, 'task_history', %s::jsonb)
                """,
                (organisation_id, json.dumps(payload)),
            )
        conn.commit()
        print("wrote snapshot", organisation_id, payload["rows"])


def main() -> None:
    redis = Redis.from_url(REDIS_URL, decode_responses=True)
    print("analytics worker listening on reports list")
    while True:
        item = redis.brpop("reports", timeout=5)
        if not item:
            continue
        try:
            data = json.loads(item[1])
            process_org(data["organisationId"])
        except Exception as exc:  # noqa: BLE001
            print("report_failed", exc)
            time.sleep(1)


if __name__ == "__main__":
    main()
