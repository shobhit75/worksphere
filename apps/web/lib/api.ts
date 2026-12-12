export const API = "/api";
export const ANALYTICS = "/analytics";

export class ApiError extends Error {
  constructor(message: string, public status: number, public requestId?: string) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let res = await fetch(`${API}${path}`, { ...init, headers, credentials: "include" });
  if (res.status === 401 && path !== "/v1/auth/login" && path !== "/v1/auth/refresh") {
    const refresh = await fetch(`${API}/v1/auth/refresh`, { method: "POST", credentials: "include" });
    if (refresh.ok) {
      const refreshed = await refresh.json();
      localStorage.setItem("accessToken", refreshed.accessToken);
      headers.set("Authorization", `Bearer ${refreshed.accessToken}`);
      res = await fetch(`${API}${path}`, { ...init, headers, credentials: "include" });
    }
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `request_failed_${res.status}`, res.status, data.requestId);
  return data as T;
}

export async function analytics<T>(path: string): Promise<T> {
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;
  const res = await fetch(`${ANALYTICS}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "analytics_failed");
  return data as T;
}

export type User = {
  id: string;
  email: string;
  name: string;
  role: string;
  organisationId: string | null;
  is_platform_admin: boolean;
};

export function homeFor(role: string) {
  if (role === "platform_administrator") return "/admin";
  if (role === "auditor") return "/audit";
  if (role === "team_member") return "/tasks";
  if (role === "project_manager") return "/projects";
  return "/org";
}
