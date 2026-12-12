"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

type Task = { id: string; title: string; status: "todo" | "in_progress" | "blocked" | "done"; priority: string; assignee_name?: string };
const columns = ["todo", "in_progress", "blocked", "done"] as const;

export default function TasksPage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true); setError("");
    try { setTasks(await api<Task[]>("/v1/tasks")); } catch (err: any) { setError(err.message); } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  async function update(id: string, status: Task["status"]) {
    try { const updated = await api<Task>(`/v1/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status }) }); setTasks((all) => all.map((task) => task.id === id ? updated : task)); }
    catch (err: any) { setError(err.message); }
  }
  const visible = tasks.filter((task) => `${task.title} ${task.priority} ${task.assignee_name || ""}`.toLowerCase().includes(filter.toLowerCase()));
  return <div>
    <div className="row" style={{ justifyContent: "space-between" }}><div><h1>Task board</h1><p className="lede">Keep delivery moving with tenant-scoped work and live status updates.</p></div><button className="btn ghost" onClick={load}>Refresh</button></div>
    <label className="field"><span className="muted">Filter work</span><input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search title, priority, assignee" /></label>
    {error && <p className="err" role="alert">{error} <button className="btn ghost" onClick={load}>Try again</button></p>}
    {loading ? <p className="muted">Loading board…</p> : <div className="grid">{columns.map((status) => <section className="card" key={status} aria-labelledby={`column-${status}`}><h2 id={`column-${status}`}>{status.replace("_", " ")} <span className="pill">{visible.filter((task) => task.status === status).length}</span></h2>{visible.filter((task) => task.status === status).map((task) => <article className="card" key={task.id} style={{ marginTop: 10, padding: 12 }}><strong>{task.title}</strong><p className="muted">{task.priority} · {task.assignee_name || "Unassigned"}</p><span className={`status ${task.status}`}>{task.status.replace("_", " ")}</span><select aria-label={`Move ${task.title}`} value={task.status} onChange={(e) => update(task.id, e.target.value as Task["status"])} style={{ marginTop: 10, width: "100%" }}><option value="todo">To do</option><option value="in_progress">In progress</option><option value="blocked">Blocked</option><option value="done">Done</option></select></article>)}</section>)}</div>}
  </div>;
}
