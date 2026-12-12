import http from "http";
import { createApp } from "./app";
import { migrate } from "./migrate";
import { seed } from "./seed";
import { env } from "./env";
import { attachRealtime } from "./realtime";
import { ensureBucket } from "./storage";
import { enqueue } from "./queue";
import { assertAiConfig } from "./ai/env";
import { purgeExpired } from "./ai/store";

async function main() {
  assertAiConfig();
  await migrate();
  if (env.seedOnStart) await seed();
  await ensureBucket().catch(() => undefined);
  const app = createApp();
  const server = http.createServer(app);
  attachRealtime(server);
  setInterval(() => {
    enqueue("outbox", { tick: Date.now() }).catch(() => undefined);
  }, 10000);
  // Retention: purge expired AI conversation content and old request metadata hourly.
  setInterval(() => purgeExpired().catch((e) => console.warn("ai_purge_failed", e.message)), 3600_000).unref();
  server.listen(env.port, () => {
    console.log(`api listening on ${env.port}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
