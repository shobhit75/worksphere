import jwt from "jsonwebtoken";
import { aiEnv } from "./env";

export type AiPrincipal = {
  userId: string;
  organisationId: string;
  /** Tenant role from the membership row. Never the platform-admin role. */
  role: string;
  /** Same value as the x-request-id the browser received, so one id follows the whole request. */
  correlationId: string;
};

/** Short-lived token for the Python service. Tenant and role come from here, never from a request body. */
export function mintServiceToken(p: AiPrincipal): string {
  return jwt.sign({ sub: p.userId, org: p.organisationId, role: p.role, cid: p.correlationId }, aiEnv.serviceSecret, {
    algorithm: "HS256",
    expiresIn: aiEnv.tokenTtlSeconds,
    issuer: aiEnv.issuer,
    audience: aiEnv.audience,
  });
}
