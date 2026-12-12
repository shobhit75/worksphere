"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";

export default function ProjectsPage() {
  const [projects, setProjects] = useState<any[]>([]);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");

  async function load() {
    setProjects(await api("/v1/projects"));
  }
  useEffect(() => {
    load().catch(() => undefined);
  }, []);

  return (
    <div>
      <h1>Projects</h1>
      <p className="lede">Milestones, boards, and delivery status.</p>
      <div className="card">
        <div className="row">
          <input placeholder="Project name" value={name} onChange={(e) => setName(e.target.value)} />
          <input placeholder="slug" value={slug} onChange={(e) => setSlug(e.target.value)} />
          <button
            className="btn"
            onClick={async () => {
              await api("/v1/projects", { method: "POST", body: JSON.stringify({ name, slug }) });
              setName("");
              setSlug("");
              await load();
            }}
          >
            Create
          </button>
        </div>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Status</th>
            <th>Tasks</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => (
            <tr key={p.id}>
              <td>
                <Link href={`/projects/${p.id}`}>{p.name}</Link>
              </td>
              <td>{p.status}</td>
              <td>{p.task_count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
