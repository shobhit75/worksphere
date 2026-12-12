#!/bin/sh
set -euo pipefail
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT=/backups/atlas-${STAMP}.sql.gz
pg_dump -h postgres -U "${POSTGRES_USER:-atlas}" "${POSTGRES_DB:-atlas}" | gzip > "$OUT"
echo "wrote $OUT"
ls -1t /backups/atlas-*.sql.gz | tail -n +8 | xargs -r rm --
