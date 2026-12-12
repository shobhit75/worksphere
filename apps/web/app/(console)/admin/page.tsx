"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";

export default function AdminPage() {
  const [orgs, setOrgs] = useState<any[]>([]);
  const [health, setHealth] = useState<any>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");

  async function load() {
    setOrgs(await api("/v1/organisations"));
    setHealth(await api("/v1/admin/health-extended"));
  }
  useEffect(() => {
    load().catch(() => undefined);
  }, []);

  return (
    <div>
      <h1>Control plane</h1>
      <p className="lede">Platform organisations, queue health, and system posture.</p>
      <div className="grid">
        <div className="card">
          <h2>Outbox pending</h2>
          <p>{health?.outboxPending ?? "—"}</p>
        </div>
        <div className="card">
          <h2>Queues</h2>
          <p>{(health?.queues || []).join(", ")}</p>
        </div>
      </div>
      <div className="card" style={{ marginTop: 24 }}>
        <h2>Create organisation</h2>
        <div className="row">
          <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <input placeholder="slug" value={slug} onChange={(e) => setSlug(e.target.value)} />
          <button
            className="btn"
            onClick={async () => {
              await api("/v1/organisations", { method: "POST", body: JSON.stringify({ name, slug }) });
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
            <th>Slug</th>
          </tr>
        </thead>
        <tbody>
          {orgs.map((o) => (
            <tr key={o.id}>
              <td>{o.name}</td>
              <td>{o.slug}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
