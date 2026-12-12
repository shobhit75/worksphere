"use client";
import { FormEvent, useState } from "react";
import { api, homeFor, User } from "@/lib/api";
import { useRouter } from "next/navigation";

const DEMOS = [
  ["admin@atlas.local", "Platform administrator"],
  ["owner@acme.local", "Organisation owner"],
  ["pm@acme.local", "Project manager"],
  ["member@acme.local", "Team member"],
  ["auditor@acme.local", "Auditor"],
];

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("owner@acme.local");
  const [password, setPassword] = useState("Password123!");
  const [error, setError] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      const data = await api<{ accessToken: string; user: User }>("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      localStorage.setItem("accessToken", data.accessToken);
      router.push(homeFor(data.user.role));
    } catch (err: any) {
      setError(err.message);
    }
  }

  return (
    <div className="login">
      <div className="card login-card">
        <p className="brand">
          Work<span>Sphere</span>
        </p>
        <h1>Sign in</h1>
        <p className="lede">Local demo password for every seeded account is Password123!</p>
        <form onSubmit={onSubmit}>
          <label className="field">
            Email
            <input value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="field">
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {error && <p className="err">{error}</p>}
          <button className="btn" type="submit">
            Enter workspace
          </button>
        </form>
        <p className="lede" style={{ marginTop: 24 }}>
          Demo roles
        </p>
        {DEMOS.map(([demoEmail, label]) => (
          <button
            key={demoEmail}
            className="btn ghost"
            style={{ margin: "0 8px 8px 0" }}
            type="button"
            onClick={() => setEmail(demoEmail)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
