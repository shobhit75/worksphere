export const NAV: Record<string, { href: string; label: string }[]> = {
  platform_administrator: [
    { href: "/admin", label: "Control plane" },
    { href: "/audit", label: "System audit" },
  ],
  organisation_owner: [
    { href: "/org", label: "Organisation" },
    { href: "/projects", label: "Projects" },
    { href: "/tasks", label: "Tasks" },
    { href: "/org/analytics", label: "Analytics" },
    { href: "/audit", label: "Audit" },
    { href: "/notifications", label: "Notifications" },
  ],
  project_manager: [
    { href: "/projects", label: "Projects" },
    { href: "/tasks", label: "Board" },
    { href: "/org/analytics", label: "Analytics" },
    { href: "/notifications", label: "Notifications" },
  ],
  team_member: [
    { href: "/tasks", label: "My work" },
    { href: "/notifications", label: "Notifications" },
  ],
  auditor: [
    { href: "/audit", label: "Audit log" },
    { href: "/org/analytics", label: "Analytics" },
    { href: "/projects", label: "Projects" },
  ],
};
