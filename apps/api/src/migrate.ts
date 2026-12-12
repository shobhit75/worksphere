import fs from "fs";
import path from "path";
import { pool } from "./db";

export async function migrate() {
  const client = await pool.connect();
  const lockId = 842017305;
  await client.query("SELECT pg_advisory_lock($1)", [lockId]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const dir = path.join(__dirname, "..", "migrations");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE id = $1", [file]);
      if (applied.rowCount) continue;
      const sql = fs.readFileSync(path.join(dir, file), "utf8");
      // "*.optional.sql" migrations add non-essential capabilities (e.g. pgvector). A failure is
      // logged and skipped so the core application still starts; it is retried on next start.
      const optional = file.includes(".optional.");
      try {
        await client.query(sql);
      } catch (err) {
        if (!optional) throw err;
        console.warn("skipped optional migration", file, (err as Error).message);
        continue;
      }
      await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
      console.log("applied migration", file);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [lockId]).catch(() => undefined);
    client.release();
  }
}
