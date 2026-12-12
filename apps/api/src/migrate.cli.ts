/* Migration CLI.  `npm run migrate` applies pending migrations.  `npm run migrate:check` is the CI gate. */
import fs from "fs";
import path from "path";
import { migrate } from "./migrate";
import { pool, query } from "./db";

const dir = path.join(__dirname, "..", "migrations");

export function lintMigrations(files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  files.forEach((f, i) => {
    const m = /^(\d{3})_[a-z0-9_]+(\.optional)?\.sql$/.exec(f);
    if (!m) return void problems.push(`${f}: name must look like 005_description.sql`);
    if (seen.has(m[1])) problems.push(`${f}: duplicate version ${m[1]}`);
    seen.add(m[1]);
    if (Number(m[1]) !== i + 1) problems.push(`${f}: versions must be contiguous (expected ${String(i + 1).padStart(3, "0")})`);
    const sql = fs.readFileSync(path.join(dir, f), "utf8");
    // Destructive changes need an explicit, reviewable opt-in marker so they cannot slip in unnoticed.
    if (/\b(DROP\s+(TABLE|COLUMN|SCHEMA)|TRUNCATE)\b/i.test(sql.replace(/--.*$/gm, "")) && !/--\s*allow-destructive/i.test(sql)) {
      problems.push(`${f}: contains DROP/TRUNCATE without a '-- allow-destructive: <reason>' marker`);
    }
  });
  return problems;
}

async function check() {
  const problems = lintMigrations();
  if (problems.length) throw new Error("migration lint failed:\n  " + problems.join("\n  "));
  await migrate();
  const before = (await query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n;
  await migrate(); // idempotent: a second run applies nothing
  const after = (await query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n;
  if (before !== after) throw new Error("second migration run changed state");
  const rls = await query(`SELECT relname FROM pg_class WHERE relname IN ('ai_documents','ai_chunks') AND relrowsecurity`);
  const tables = await query(`SELECT to_regclass('ai_requests') IS NOT NULL AS a, to_regclass('ai_action_proposals') IS NOT NULL AS b`);
  if (!tables.rows[0].a || !tables.rows[0].b) throw new Error("AI core tables missing");
  const hasVector = ((await query(`SELECT 1 FROM pg_extension WHERE extname='vector'`)).rowCount ?? 0) > 0;
  if (hasVector && (rls.rowCount ?? 0) !== 2) throw new Error("pgvector tables must have row-level security enabled");
  // RLS only protects if the AI role is not a superuser, not BYPASSRLS and owns nothing it could re-grant.
  const role = (await query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname='atlas_ai'`)).rows[0];
  if (!role || role.rolsuper || role.rolbypassrls || role.rolcreaterole || role.rolcreatedb) throw new Error("atlas_ai must be a plain least-privilege role");
  const owned = (await query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE r.rolname='atlas_ai' AND c.relkind IN ('r','v')`)).rows[0].n;
  if (owned) throw new Error("atlas_ai must not own any tables (owners are exempt from row-level security)");
  console.log(`migrations OK (${after} applied, idempotent, vector=${hasVector}, rls=${rls.rowCount ?? 0}/2, atlas_ai least-privilege)`);
}

async function main() {
  const cmd = process.argv[2] || "up";
  try {
    if (cmd === "check") await check();
    else await migrate();
  } finally {
    await pool.end();
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
