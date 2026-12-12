"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";

export default function OrgPage() {
  const [teams, setTeams] = useState<any[]>([]);
  const [invites, setInvites] = useState<any[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("team_member");
  const [teamName, setTeamName] = useState("");

  async function load() {
    setTeams(await api("/v1/teams"));
    setInvites(await api("/v1/invitations"));
  }
  useEffect(() => {
    load().catch(() => undefined);
  }, []);

  return (
    <div>
      <h1>Organisation</h1>
      <p className="lede">Teams, invitations, and workspace settings.</p>
      <div className="grid">
        <div className="card">
          <h2>Invite teammate</h2>
          <label className="field">
            Email
            <input value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="field">
            Role
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="organisation_owner">Owner</option>
              <option value="project_manager">Project manager</option>
              <option value="team_member">Team member</option>
              <option value="auditor">Auditor</option>
            </select>
          </label>
          <button
            className="btn"
            onClick={async () => {
              await api("/v1/invitations", { method: "POST", body: JSON.stringify({ email, role }) });
              setEmail("");
              await load();
            }}
          >
            Send invite
          </button>
        </div>
        <div className="card">
          <h2>New team</h2>
          <label className="field">
            Name
            <input value={teamName} onChange={(e) => setTeamName(e.target.value)} />
          </label>
          <button
            className="btn"
            onClick={async () => {
              await api("/v1/teams", { method: "POST", body: JSON.stringify({ name: teamName }) });
              setTeamName("");
              await load();
            }}
          >
            Create team
          </button>
        </div>
      </div>
      <h2>Teams</h2>
      <ul>
        {teams.map((t) => (
          <li key={t.id}>{t.name}</li>
        ))}
      </ul>
      <h2>Invitations</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Email</th>
            <th>Role</th>
            <th>Accepted</th>
          </tr>
        </thead>
        <tbody>
          {invites.map((i) => (
            <tr key={i.id}>
              <td>{i.email}</td>
              <td>{i.role}</td>
              <td>{i.accepted_at || "pending"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
