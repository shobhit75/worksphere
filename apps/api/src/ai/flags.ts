import { query } from "../db";
import { aiEnv } from "./env";

export type AiFlag = "ai_assistant" | "ai_agent" | "ai_retrieval";

let cache: { at: number; flags: Record<string, boolean> } | null = null;
const TTL_MS = 5000;

/** Runtime kill switches stored in feature_flags. Fails CLOSED for AI: if the flag cannot be read,
 *  AI is treated as off while every non-AI feature keeps working. */
export async function aiFlags(): Promise<Record<AiFlag, boolean>> {
  if (!aiEnv.enabled) return { ai_assistant: false, ai_agent: false, ai_retrieval: false };
  if (!cache || Date.now() - cache.at > TTL_MS) {
    try {
      const rows = await query<{ key: string; enabled: boolean }>(
        `SELECT key, enabled FROM feature_flags WHERE key IN ('ai_assistant','ai_agent','ai_retrieval')`
      );
      cache = { at: Date.now(), flags: Object.fromEntries(rows.rows.map((r) => [r.key, r.enabled])) };
    } catch {
      return { ai_assistant: false, ai_agent: false, ai_retrieval: false };
    }
  }
  const f = cache.flags;
  return { ai_assistant: !!f.ai_assistant, ai_agent: !!f.ai_agent, ai_retrieval: !!f.ai_retrieval };
}

export function invalidateFlagCache() {
  cache = null;
}
