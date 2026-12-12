import { env } from "../env";

const DEV_SECRET = "dev-ai-service-secret-change-me-0123456789";

export const aiEnv = {
  serviceUrl: (process.env.AI_SERVICE_URL || "http://localhost:8100").replace(/\/$/, ""),
  serviceSecret: process.env.AI_SERVICE_SECRET || DEV_SECRET,
  issuer: "worksphere-api",
  audience: "worksphere-ai",
  tokenTtlSeconds: 60, // the AI service rejects anything longer than 120s
  timeoutMs: Number(process.env.AI_GATEWAY_TIMEOUT_MS || 45000),
  rateLimitPerMin: Number(process.env.AI_GATEWAY_RATE_LIMIT_PER_MIN || 20),
  agentRateLimitPerMin: Number(process.env.AI_GATEWAY_AGENT_RATE_LIMIT_PER_MIN || 6),
  /** Master switch. false => every /v1/ai route answers 503 ai_disabled and core features are untouched. */
  enabled: (process.env.AI_ENABLED ?? "true") === "true",
  retentionDays: Number(process.env.AI_MESSAGE_RETENTION_DAYS || 30),
};

/** Pure rule so it can be tested: returns a problem description, or null when the config is acceptable. */
export function checkAiConfig(nodeEnv: string, enabled: boolean, secret: string): string | null {
  if (nodeEnv === "production" && enabled && (secret === DEV_SECRET || secret.length < 32)) {
    return "AI_SERVICE_SECRET must be set to a unique value of at least 32 characters in production";
  }
  return null;
}

/** Called at startup: refuse to run AI in production with a development secret. */
export function assertAiConfig() {
  const problem = checkAiConfig(env.nodeEnv, aiEnv.enabled, aiEnv.serviceSecret);
  if (problem) throw new Error(problem);
}
