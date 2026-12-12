export type Role =
  | "platform_administrator"
  | "organisation_owner"
  | "project_manager"
  | "team_member"
  | "auditor";

export type Action =
  | "org:read"
  | "org:write"
  | "org:billing"
  | "team:read"
  | "team:write"
  | "invite:read"
  | "invite:write"
  | "project:read"
  | "project:write"
  | "task:read"
  | "task:write"
  | "comment:read"
  | "comment:write"
  | "attachment:read"
  | "attachment:write"
  | "timeline:read"
  | "workflow:read"
  | "workflow:write"
  | "notification:read"
  | "analytics:read"
  | "audit:read"
  | "platform:admin";

const MATRIX: Record<Role, Action[]> = {
  platform_administrator: [
    "org:read", "org:write", "team:read", "invite:read", "project:read", "task:read",
    "comment:read", "attachment:read", "timeline:read", "workflow:read", "notification:read",
    "analytics:read", "audit:read", "platform:admin",
  ],
  organisation_owner: [
    "org:read", "org:write", "org:billing", "team:read", "team:write", "invite:read", "invite:write",
    "project:read", "project:write", "task:read", "task:write", "comment:read", "comment:write",
    "attachment:read", "attachment:write", "timeline:read", "workflow:read", "workflow:write",
    "notification:read", "analytics:read", "audit:read",
  ],
  project_manager: [
    "org:read", "team:read", "team:write", "invite:read", "invite:write", "project:read", "project:write",
    "task:read", "task:write", "comment:read", "comment:write", "attachment:read", "attachment:write",
    "timeline:read", "workflow:read", "workflow:write", "notification:read", "analytics:read",
  ],
  team_member: [
    "org:read", "team:read", "project:read", "task:read", "task:write", "comment:read", "comment:write",
    "attachment:read", "attachment:write", "timeline:read", "workflow:read", "notification:read",
  ],
  auditor: [
    "org:read", "team:read", "invite:read", "project:read", "task:read", "comment:read",
    "attachment:read", "timeline:read", "workflow:read", "notification:read", "analytics:read", "audit:read",
  ],
};

export function can(role: Role | null | undefined, action: Action): boolean {
  if (!role) return false;
  return MATRIX[role].includes(action);
}

export function effectiveRole(user: { is_platform_admin: boolean; orgRole?: string | null }): Role | null {
  if (user.is_platform_admin) return "platform_administrator";
  return (user.orgRole as Role) || null;
}
