export const ROLES = [
  "platform_administrator",
  "organisation_owner",
  "project_manager",
  "team_member",
  "auditor",
] as const;

export type Role = (typeof ROLES)[number];

export const ORG_ROLES = [
  "organisation_owner",
  "project_manager",
  "team_member",
  "auditor",
] as const;

export type OrgRole = (typeof ORG_ROLES)[number];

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
    "org:read",
    "org:write",
    "team:read",
    "invite:read",
    "project:read",
    "task:read",
    "comment:read",
    "attachment:read",
    "timeline:read",
    "workflow:read",
    "notification:read",
    "analytics:read",
    "audit:read",
    "platform:admin",
  ],
  organisation_owner: [
    "org:read",
    "org:write",
    "org:billing",
    "team:read",
    "team:write",
    "invite:read",
    "invite:write",
    "project:read",
    "project:write",
    "task:read",
    "task:write",
    "comment:read",
    "comment:write",
    "attachment:read",
    "attachment:write",
    "timeline:read",
    "workflow:read",
    "workflow:write",
    "notification:read",
    "analytics:read",
    "audit:read",
  ],
  project_manager: [
    "org:read",
    "team:read",
    "team:write",
    "invite:read",
    "invite:write",
    "project:read",
    "project:write",
    "task:read",
    "task:write",
    "comment:read",
    "comment:write",
    "attachment:read",
    "attachment:write",
    "timeline:read",
    "workflow:read",
    "workflow:write",
    "notification:read",
    "analytics:read",
  ],
  team_member: [
    "org:read",
    "team:read",
    "project:read",
    "task:read",
    "task:write",
    "comment:read",
    "comment:write",
    "attachment:read",
    "attachment:write",
    "timeline:read",
    "workflow:read",
    "notification:read",
  ],
  auditor: [
    "org:read",
    "team:read",
    "invite:read",
    "project:read",
    "task:read",
    "comment:read",
    "attachment:read",
    "timeline:read",
    "workflow:read",
    "notification:read",
    "analytics:read",
    "audit:read",
  ],
};

export function can(role: Role | null | undefined, action: Action): boolean {
  if (!role) return false;
  return MATRIX[role]?.includes(action) ?? false;
}

export const QUEUES = {
  email: "email",
  notify: "notify",
  workflow: "workflow",
  reports: "reports",
  webhooks: "webhooks",
  outbox: "outbox",
} as const;

export const SOCKET_EVENTS = {
  taskUpdated: "task.updated",
  commentCreated: "comment.created",
  notification: "notification.created",
  activity: "activity.created",
} as const;
