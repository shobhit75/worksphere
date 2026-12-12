import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import swaggerUi from "swagger-ui-express";
import { v1 } from "./routes/v1";
import { openapi } from "./openapi";
import { env } from "./env";
import { pool } from "./db";
import { connection } from "./queue";
import { randomUUID } from "crypto";
import { ZodError } from "zod";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((req, res, next) => {
    const requestId = req.get("x-request-id") || randomUUID();
    res.setHeader("x-request-id", requestId);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "SAMEORIGIN");
    res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
    res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
    next();
  });
  app.use(cors({ origin: env.webOrigin, credentials: true }));
  // rawBody is kept so signed webhooks (ledger) can verify the HMAC over the exact bytes the provider sent.
  app.use(express.json({ limit: "1mb", strict: true, verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use(cookieParser());
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/readyz", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      await connection.ping();
      res.json({ ok: true, dependencies: { postgres: "ok", redis: "ok" } });
    } catch {
      res.status(503).json({ ok: false, error: "dependencies_unavailable" });
    }
  });
  app.get("/metrics", (_req, res) => {
    res.type("text/plain").send("# TYPE atlas_up gauge\natlas_up 1\n");
  });
  app.use("/v1/docs", swaggerUi.serve, swaggerUi.setup(openapi));
  app.get("/v1/openapi.json", (_req, res) => res.json(openapi));
  app.use("/v1", v1);
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error({ requestId: res.getHeader("x-request-id"), path: req.path, error: err });
    const status = err instanceof ZodError ? 400 : err.status || 500;
    const safeMessage = err instanceof ZodError ? "validation_error" : status >= 500 ? "internal_error" : err.message || "request_failed";
    res.status(status).json({ error: safeMessage, details: err instanceof ZodError ? err.flatten() : undefined, requestId: res.getHeader("x-request-id") });
  });
  return app;
}
