-- Read-only checks for existing data before applying 002_tenant_integrity.sql.
-- Every issue_count must be zero before the constraint migration can succeed.
SELECT 'team member team tenant mismatch' AS check_name, count(*) AS issue_count
FROM team_members tm JOIN teams t ON t.id = tm.team_id
WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.organisation_id = t.organisation_id AND m.user_id = tm.user_id)
UNION ALL
SELECT 'project member tenant mismatch', count(*)
FROM project_members pm JOIN projects p ON p.id = pm.project_id
WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.organisation_id = p.organisation_id AND m.user_id = pm.user_id)
UNION ALL
SELECT 'milestone project tenant mismatch', count(*)
FROM milestones m JOIN projects p ON p.id = m.project_id
WHERE m.organisation_id <> p.organisation_id
UNION ALL
SELECT 'task project tenant mismatch', count(*)
FROM tasks t JOIN projects p ON p.id = t.project_id
WHERE t.organisation_id <> p.organisation_id
UNION ALL
SELECT 'task milestone tenant or project mismatch', count(*)
FROM tasks t JOIN milestones m ON m.id = t.milestone_id
WHERE t.organisation_id <> m.organisation_id OR t.project_id <> m.project_id
UNION ALL
SELECT 'task assignee is not a tenant member', count(*)
FROM tasks t
WHERE t.assignee_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM memberships m WHERE m.organisation_id = t.organisation_id AND m.user_id = t.assignee_id
)
UNION ALL
SELECT 'subtask task tenant mismatch', count(*)
FROM subtasks s JOIN tasks t ON t.id = s.task_id
WHERE s.organisation_id <> t.organisation_id
UNION ALL
SELECT 'comment task tenant mismatch', count(*)
FROM comments c JOIN tasks t ON t.id = c.task_id
WHERE c.organisation_id <> t.organisation_id
UNION ALL
SELECT 'attachment task tenant mismatch', count(*)
FROM attachments a JOIN tasks t ON t.id = a.task_id
WHERE a.organisation_id <> t.organisation_id
UNION ALL
SELECT 'workflow project tenant mismatch', count(*)
FROM workflow_rules w JOIN projects p ON p.id = w.project_id
WHERE w.organisation_id <> p.organisation_id
UNION ALL
SELECT 'notification recipient is not a tenant member', count(*)
FROM notifications n
WHERE NOT EXISTS (
  SELECT 1 FROM memberships m WHERE m.organisation_id = n.organisation_id AND m.user_id = n.user_id
);
