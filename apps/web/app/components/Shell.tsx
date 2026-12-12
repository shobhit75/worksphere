"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ReactNode, useEffect, useState } from "react";
import { api, User } from "@/lib/api";
import { NAV } from "@/lib/nav";
import { io } from "socket.io-client";
import { AssistantPanel } from "./AssistantPanel";

export function Shell({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [note, setNote] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const path = usePathname();
  const router = useRouter();

  useEffect(() => {
    api<{ user: User }>("/v1/me")
      .then((d) => setUser(d.user))
      .catch(() => router.replace("/login"));
  }, [router]);

  useEffect(() => {
    const token = localStorage.getItem("accessToken");
    if (!token) return;
    const socket = io("/", { auth: { token }, path: "/socket.io" });
    socket.on("notification.created", (n: { title: string }) => setNote(n.title));
    socket.on("task.updated", () => setNote("Board updated"));
    return () => {
      socket.close();
    };
  }, []);

  if (!user) return <p className="main">Loading workspace…</p>;
  const links = NAV[user.role] || NAV.organisation_owner;

  return (
    <div className="shell">
      <button className="mobile-menu btn ghost" onClick={() => setMenuOpen((open) => !open)} aria-expanded={menuOpen} aria-controls="primary-navigation">Menu</button>
      <aside id="primary-navigation" className={`nav ${menuOpen ? "open" : ""}`}>
        <div className="brand">
          Work<span>Sphere</span>
        </div>
        <div className="role">{user.name} · {user.role.replaceAll("_", " ")}</div>
        {links.map((l) => (
          <Link key={l.href} href={l.href} onClick={() => setMenuOpen(false)} className={path.startsWith(l.href) ? "active" : ""}>
            {l.label}
          </Link>
        ))}
        {user.role !== "platform_administrator" && (
          <button className="btn" style={{ marginTop: 20 }} onClick={() => setAiOpen((o) => !o)} aria-expanded={aiOpen}>
            ✦ Assistant
          </button>
        )}
        <button
          className="btn ghost"
          style={{ marginTop: 32 }}
          onClick={async () => {
            await api("/v1/auth/logout", { method: "POST" });
            localStorage.removeItem("accessToken");
            router.push("/login");
          }}
        >
          Sign out
        </button>
        {note && <p className="notice" role="status">{note}</p>}
      </aside>
      <main className="main">{children}</main>
      {aiOpen && <AssistantPanel onClose={() => setAiOpen(false)} />}
    </div>
  );
}
