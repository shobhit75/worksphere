"use client";
import Link from "next/link";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { aiApi, askStream, Citation, ConversationSummary, describeAiError, FinalAnswer, Proposal, safeCitationHref, splitCitations, StoredMessage } from "@/lib/ai";

type Msg = StoredMessage & { pending?: boolean; stage?: string; error?: string; final?: FinalAnswer };

const STAGES: Record<string, string> = { retrieving: "Searching your workspace…", generating: "Writing an answer…", checking: "Checking sources…" };

function Answer({ m }: { m: Msg }) {
  const cites = new Map((m.citations ?? []).map((c) => [c.ref, c] as const));
  return (
    <p className="ai-text">
      {splitCitations(m.content).map((s, i) => {
        const c = s.ref ? cites.get(s.ref) : undefined;
        const href = c ? safeCitationHref(c.source_ref) : null;
        if (!s.ref) return <span key={i}>{s.text}</span>;
        return href ? <Link key={i} href={href} className="ai-cite" title={c!.title}>{s.text}</Link> : <span key={i} className="ai-cite">{s.text}</span>;
      })}
    </p>
  );
}

function Sources({ citations }: { citations: Citation[] }) {
  if (!citations.length) return null;
  return (
    <details className="ai-sources">
      <summary>{citations.length} source{citations.length > 1 ? "s" : ""}</summary>
      <ul>
        {citations.map((c) => {
          const href = safeCitationHref(c.source_ref);
          return (
            <li key={c.ref}>
              <strong>{c.ref}</strong> {href ? <Link href={href}>{c.title}</Link> : c.title}
              <div className="muted">{c.snippet}</div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function Feedback({ m, onDone }: { m: Msg; onDone: (rating: "up" | "down") => void }) {
  const [correcting, setCorrecting] = useState(false);
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  async function send(rating: "up" | "down", correction?: string) {
    try { await aiApi.feedback(m.id, rating, correction); onDone(rating); setCorrecting(false); setErr(""); }
    catch { setErr("Couldn't save feedback."); }
  }
  return (
    <div className="ai-feedback">
      <button className="btn ghost" aria-pressed={m.feedback_rating === "up"} onClick={() => send("up")} aria-label="Helpful">👍</button>
      <button className="btn ghost" aria-pressed={m.feedback_rating === "down"} onClick={() => setCorrecting(true)} aria-label="Not helpful, add a correction">👎</button>
      {correcting && (
        <form onSubmit={(e) => { e.preventDefault(); send("down", text.trim() || undefined); }}>
          <label className="muted" htmlFor={`corr-${m.id}`}>What should the answer have said? (optional)</label>
          <textarea id={`corr-${m.id}`} value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} rows={3} />
          <button className="btn" type="submit">Send correction</button>
        </form>
      )}
      {err && <span role="alert" className="ai-err">{err}</span>}
    </div>
  );
}

function ProposalCard({ p, canApprove, onChange }: { p: Proposal; canApprove: boolean; onChange: (p: Proposal) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function decide(action: "approve" | "reject" | "compensate") {
    setBusy(true); setErr("");
    try { onChange((await aiApi.decide(p.id, action)).proposal); }
    catch (e: any) { setErr(e?.message === "stale_state" ? "This item changed since the assistant looked. Ask again." : "Couldn't complete that action."); }
    finally { setBusy(false); }
  }
  return (
    <div className="ai-proposal" role="group" aria-label="Proposed change">
      <div className="muted">Proposed change · {p.status}</div>
      <p>{p.summary}</p>
      <details><summary>Details</summary><pre>{JSON.stringify(p.args, null, 2)}</pre></details>
      {p.status === "pending" && (canApprove
        ? <div className="ai-actions"><button className="btn" disabled={busy} onClick={() => decide("approve")}>Approve</button><button className="btn ghost" disabled={busy} onClick={() => decide("reject")}>Reject</button></div>
        : <p className="muted">Your role can view but not approve changes.</p>)}
      {p.status === "executed" && canApprove && <button className="btn ghost" disabled={busy} onClick={() => decide("compensate")}>Undo</button>}
      {err && <p role="alert" className="ai-err">{err}</p>}
    </div>
  );
}

export function AssistantPanel({ onClose }: { onClose: () => void }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [canApprove, setCanApprove] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [conv, setConv] = useState<string | undefined>();
  const [history, setHistory] = useState<ConversationSummary[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"ask" | "act">("ask");
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [actMsg, setActMsg] = useState("");
  const [actErr, setActErr] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const refreshHistory = useCallback(() => aiApi.conversations().then(setHistory).catch(() => setHistory([])), []);
  useEffect(() => {
    aiApi.status().then((s) => { setEnabled(s.enabled); setCanApprove(!!s.canApprove); }).catch(() => setEnabled(false));
    refreshHistory();
    aiApi.proposals().then(setProposals).catch(() => undefined);
    inputRef.current?.focus();
    return () => abortRef.current?.abort();
  }, [refreshHistory]);
  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [msgs, proposals]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function open(id: string) {
    try {
      const c = await aiApi.conversation(id);
      setConv(id); setMsgs(c.messages); setShowHistory(false);
    } catch { setActErr("Couldn't open that conversation."); }
  }
  function fresh() { abortRef.current?.abort(); setConv(undefined); setMsgs([]); setShowHistory(false); setActErr(""); setBusy(false); }

  async function ask(question: string) {
    const ac = new AbortController();
    abortRef.current = ac;
    const tempId = `tmp-${Date.now()}`;
    setBusy(true); setActErr("");
    setMsgs((m) => [...m, { id: `u-${tempId}`, role: "user", content: question }, { id: tempId, role: "assistant", content: "", pending: true, stage: "Starting…" }]);
    const patch = (fn: (m: Msg) => Msg) => setMsgs((all) => all.map((x) => (x.id === tempId ? fn(x) : x)));
    try {
      await askStream({ question, conversationId: conv }, {
        onMeta: (m) => setConv(m.conversationId),
        onStatus: (s) => patch((x) => ({ ...x, stage: STAGES[s] ?? "Working…" })),
        onToken: (t) => patch((x) => ({ ...x, content: x.content + t })),
        onFinal: (f) => patch((x) => ({ ...x, id: f.messageId, content: f.answer, citations: f.citations, confidence: f.confidence, grounded: f.grounded, final: f, pending: false })),
      }, ac.signal);
      refreshHistory();
    } catch (e) {
      const stopped = e instanceof DOMException && e.name === "AbortError";
      patch((x) => ({ ...x, pending: false, error: stopped ? undefined : describeAiError(e), content: x.content + (stopped ? " (stopped)" : "") }));
    } finally { setBusy(false); abortRef.current = null; }
  }

  async function act(goal: string) {
    setBusy(true); setActErr(""); setActMsg("");
    try {
      const r = await aiApi.runAgent(goal);
      setActMsg(r.message);
      setProposals((p) => [...r.proposals, ...p.filter((x) => !r.proposals.some((n) => n.id === x.id))]);
    } catch (e) { setActErr(describeAiError(e)); }
    finally { setBusy(false); }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const q = input.trim();
    if (q.length < 3 || busy) return;
    setInput("");
    mode === "ask" ? ask(q) : act(q);
  }

  const updateProposal = (p: Proposal) => setProposals((all) => all.map((x) => (x.id === p.id ? { ...x, ...p } : x)));

  return (
    <aside className="ai-panel" role="complementary" aria-label="AI assistant">
      <header>
        <strong>Assistant</strong>
        <div>
          <button className="btn ghost" onClick={() => { setShowHistory((s) => !s); refreshHistory(); }} aria-expanded={showHistory}>History</button>
          <button className="btn ghost" onClick={fresh}>New</button>
          <button className="btn ghost" onClick={onClose} aria-label="Close assistant">✕</button>
        </div>
      </header>

      {enabled === false && <p className="ai-banner" role="status">The assistant is turned off or unavailable. Everything else in WorkSphere works as normal.</p>}
      <p className="muted ai-disclaimer">AI-generated. Answers cite your workspace data where possible; check sources before acting. Changes are never made without your approval.</p>

      {showHistory ? (
        <ul className="ai-history" aria-label="Past conversations">
          {history.length === 0 && <li className="muted">No conversations yet.</li>}
          {history.map((h) => (
            <li key={h.id}>
              <button className="btn ghost" onClick={() => open(h.id)}>{h.title}</button>
              <button className="btn ghost" aria-label={`Delete conversation ${h.title}`} onClick={async () => { await aiApi.remove(h.id); if (conv === h.id) fresh(); refreshHistory(); }}>Delete</button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="ai-log" aria-live="polite">
          {msgs.length === 0 && <p className="muted">Ask about your tasks, projects and documents. Try “What is blocked and why?”</p>}
          {msgs.map((m) => (
            <div key={m.id} className={`ai-msg ${m.role}`}>
              {m.role === "user" ? <p>{m.content}</p> : (
                <>
                  {m.pending && !m.content && <p className="muted" role="status"><span className="ai-dots" aria-hidden /> {m.stage}</p>}
                  {m.content && <Answer m={m} />}
                  {m.error && <p role="alert" className="ai-err">{m.error}</p>}
                  {!m.pending && !m.error && m.citations && <Sources citations={m.citations} />}
                  {!m.pending && !m.error && m.final?.status === "degraded" && <p className="ai-banner">Limited mode: the primary model was unavailable, so this answer may be less complete.</p>}
                  {!m.pending && m.grounded === false && m.content && <p className="muted">Not backed by a source. Treat this as a suggestion, not a verified fact.</p>}
                  {!m.pending && !m.error && m.id && !m.id.startsWith("tmp-") && <Feedback m={m} onDone={(r) => setMsgs((all) => all.map((x) => x.id === m.id ? { ...x, feedback_rating: r } : x))} />}
                </>
              )}
            </div>
          ))}
          {actMsg && <p className="muted">{actMsg}</p>}
          {proposals.map((p) => <ProposalCard key={p.id} p={p} canApprove={canApprove} onChange={updateProposal} />)}
          {actErr && <p role="alert" className="ai-err">{actErr}</p>}
          <div ref={endRef} />
        </div>
      )}

      <form onSubmit={submit} className="ai-form">
        <div role="radiogroup" aria-label="Mode" className="ai-mode">
          <button type="button" role="radio" aria-checked={mode === "ask"} className={`btn ghost ${mode === "ask" ? "on" : ""}`} onClick={() => setMode("ask")}>Ask</button>
          {canApprove && <button type="button" role="radio" aria-checked={mode === "act"} className={`btn ghost ${mode === "act" ? "on" : ""}`} onClick={() => setMode("act")}>Propose changes</button>}
        </div>
        <label htmlFor="ai-input" className="sr-only">{mode === "ask" ? "Your question" : "What should be done?"}</label>
        <textarea id="ai-input" ref={inputRef} rows={3} maxLength={mode === "ask" ? 2000 : 1000} value={input} disabled={enabled === false}
          placeholder={mode === "ask" ? "Ask a question…" : "e.g. Create a task to rotate the API keys"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(e as any); } }} />
        {busy && mode === "ask"
          ? <button type="button" className="btn ghost" onClick={() => abortRef.current?.abort()}>Stop</button>
          : <button className="btn" type="submit" disabled={busy || enabled === false || input.trim().length < 3}>{busy ? "Working…" : "Send"}</button>}
      </form>
    </aside>
  );
}
