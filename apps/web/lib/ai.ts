import { API, ApiError, api } from "./api";
import { SseParser } from "./sse";

export type Citation = { ref: string; title: string; snippet: string; source_ref: string; source_type: string; score: number };
export type FinalAnswer = {
  answer: string; citations: Citation[]; grounded: boolean; confidence: number; degraded: boolean;
  status: "ok" | "degraded" | "blocked" | "no_evidence"; notice: string; messageId: string; conversationId: string;
};
export type Proposal = {
  id: string; tool: string; args: Record<string, unknown>; summary: string; status: string; thread_id?: string; expires_at?: string;
};
export type AiStatus = { enabled: boolean; canApprove?: boolean };
export type ConversationSummary = { id: string; title: string; updated_at: string };
export type StoredMessage = {
  id: string; role: "user" | "assistant"; content: string; citations?: Citation[]; confidence?: number | null;
  grounded?: boolean | null; feedback_rating?: "up" | "down" | null;
};

export type AskHandlers = {
  onMeta?: (m: { conversationId: string }) => void;
  onStatus?: (stage: string) => void;
  onToken?: (text: string) => void;
  onFinal?: (f: FinalAnswer) => void;
};

/** Human-friendly, non-leaky error text for each failure class. */
export function describeAiError(e: unknown): string {
  if (e instanceof DOMException && e.name === "AbortError") return "Stopped.";
  if (e instanceof ApiError) {
    if (e.status === 429) return "You're sending questions too quickly. Please wait a moment and try again.";
    if (e.status === 403) return "Your role can't use the assistant.";
    if (e.status === 503 || e.status === 502) return "The assistant is unavailable right now. The rest of WorkSphere still works.";
    if (e.status === 400) return "That question couldn't be processed. Try rephrasing it.";
  }
  return "Something went wrong. Please try again.";
}

/** Streams an answer. Resolves when the stream ends; rejects with ApiError/AbortError. Pass a signal to cancel. */
export async function askStream(
  body: { question: string; conversationId?: string; projectId?: string },
  h: AskHandlers,
  signal: AbortSignal
): Promise<void> {
  const token = localStorage.getItem("accessToken");
  const res = await fetch(`${API}/v1/ai/ask`, {
    method: "POST", credentials: "include", signal,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    const d = await res.json().catch(() => ({}));
    throw new ApiError(d.error || `request_failed_${res.status}`, res.status, d.requestId);
  }
  const parser = new SseParser();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let finalSeen = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const f of parser.push(dec.decode(value, { stream: true }))) {
      const d = f.data as any;
      if (f.event === "meta") h.onMeta?.(d);
      else if (f.event === "status") h.onStatus?.(String(d.stage ?? ""));
      else if (f.event === "token") h.onToken?.(String(d.text ?? ""));
      else if (f.event === "final") { finalSeen = true; h.onFinal?.(d); }
      else if (f.event === "error") throw new ApiError("ai_unavailable", 502, d.correlation_id);
    }
  }
  if (!finalSeen) throw new ApiError("ai_unavailable", 502);
}

export const aiApi = {
  status: () => api<AiStatus>("/v1/ai/status"),
  conversations: () => api<ConversationSummary[]>("/v1/ai/conversations"),
  conversation: (id: string) => api<{ id: string; messages: StoredMessage[] }>(`/v1/ai/conversations/${id}`),
  remove: (id: string) => api<void>(`/v1/ai/conversations/${id}`, { method: "DELETE" }),
  feedback: (messageId: string, rating: "up" | "down", correction?: string) =>
    api(`/v1/ai/messages/${messageId}/feedback`, { method: "POST", body: JSON.stringify({ rating, ...(correction ? { correction } : {}) }) }),
  runAgent: (goal: string) => api<{ status: string; message: string; proposals: Proposal[] }>("/v1/ai/agent/runs", { method: "POST", body: JSON.stringify({ goal }) }),
  proposals: () => api<Proposal[]>("/v1/ai/proposals?status=pending"),
  decide: (id: string, action: "approve" | "reject" | "compensate") => api<{ proposal: Proposal; replayed?: boolean }>(`/v1/ai/proposals/${id}/${action}`, { method: "POST", body: "{}" }),
};

/** Only same-app relative links are made clickable; anything else renders as text. */
export function safeCitationHref(sourceRef: string): string | null {
  return /^\/[A-Za-z0-9_\-/?=&%.]*$/.test(sourceRef) && !sourceRef.startsWith("//") ? sourceRef : null;
}

/** Splits answer text into plain and [S#] citation segments so markers can be rendered as links. */
export function splitCitations(text: string): Array<{ text: string; ref?: string }> {
  const out: Array<{ text: string; ref?: string }> = [];
  let last = 0;
  for (const m of text.matchAll(/\[(S\d{1,2})\]/g)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], ref: m[1] });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
