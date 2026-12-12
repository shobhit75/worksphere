"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { api, homeFor, User } from "@/lib/api";

export default function Home() {
  const router = useRouter();
  useEffect(() => {
    api<{ user: User }>("/v1/me")
      .then((d) => router.replace(homeFor(d.user.role)))
      .catch(() => router.replace("/login"));
  }, [router]);
  return <p className="main">Loading…</p>;
}
