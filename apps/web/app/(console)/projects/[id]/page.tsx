"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import { api } from "@/lib/api";
type Project = { id: string; name: string; slug: string; description: string; status: string; milestones: { id: string; name: string; due_date?: string }[]; tasks: { id: string; title: string; status: string; priority: string }[] };
export default function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>(); const [project, setProject] = useState<Project | null>(null); const [title, setTitle] = useState(""); const [error, setError] = useState("");
  async function load() { try { setProject(await api<Project>(`/v1/projects/${id}`)); } catch (err: any) { setError(err.message); } }
  useEffect(() => { load(); }, [id]);
  async function createTask(event: FormEvent) { event.preventDefault(); try { await api(`/v1/tasks`, { method: "POST", body: JSON.stringify({ projectId: id, title, priority: "medium" }) }); setTitle(""); await load(); } catch (err: any) { setError(err.message); } }
  if (error) return <div><h1>Project unavailable</h1><p className="err" role="alert">{error}</p><Link className="btn" href="/projects">Back to projects</Link></div>;
  if (!project) return <p className="muted">Loading project…</p>;
  return <div><Link className="muted" href="/projects">← Projects</Link><div className="row" style={{ justifyContent: "space-between", marginTop: 18 }}><div><h1>{project.name}</h1><p className="lede">{project.description || "A focused delivery workspace."}</p></div><span className={`status ${project.status}`}>{project.status}</span></div><div className="grid"><section className="card"><h2>Milestones</h2>{project.milestones.length ? project.milestones.map((m) => <p key={m.id}><strong>{m.name}</strong><br /><span className="muted">Due {m.due_date || "not scheduled"}</span></p>) : <p className="muted">No milestones yet.</p>}</section><section className="card"><h2>Add task</h2><form onSubmit={createTask}><label className="field">Task title<input required minLength={2} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs to move?" /></label><button className="btn" type="submit">Create task</button></form></section></div><section className="card" style={{ marginTop: 18 }}><h2>Tasks <span className="pill">{project.tasks.length}</span></h2>{project.tasks.length ? <table className="table"><thead><tr><th>Title</th><th>Status</th><th>Priority</th></tr></thead><tbody>{project.tasks.map((task) => <tr key={task.id}><td>{task.title}</td><td><span className={`status ${task.status}`}>{task.status.replace("_", " ")}</span></td><td>{task.priority}</td></tr>)}</tbody></table> : <p className="muted">No tasks yet. Add the first one above.</p>}</section></div>;
}
