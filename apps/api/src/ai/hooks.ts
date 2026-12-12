import { AuthedRequest } from "../types";
import { aiFlags } from "./flags";
import { getTransport } from "./transport";

/**
 * Keep the search index fresh. Called after a task/comment/project is written. Fire-and-forget:
 * a failure must never fail the business request, and the periodic/manual full sync repairs any gap.
 */
export function aiSourceChanged(req: AuthedRequest, sourceType: "task" | "comment" | "project", sourceId: string, correlationId?: string) {
  const u = req.user;
  if (!u?.organisationId || !u.orgRole) return;
  void (async () => {
    try {
      const flags = await aiFlags();
      if (!flags.ai_retrieval) return;
      await getTransport()(
        { userId: u.id, organisationId: u.organisationId!, role: u.orgRole!, correlationId: correlationId || "index-hook" },
        "POST", "/v1/index/source", { source_type: sourceType, source_id: sourceId }
      );
    } catch (err) {
      console.warn("ai_index_hook_failed", sourceType, (err as Error).name);
    }
  })();
}
