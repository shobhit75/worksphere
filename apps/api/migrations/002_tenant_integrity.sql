-- Enforce organisation boundaries in the relational model as well as in API queries.
ALTER TABLE teams ADD CONSTRAINT uq_teams_organisation_id_id UNIQUE (organisation_id, id);
ALTER TABLE projects ADD CONSTRAINT uq_projects_organisation_id_id UNIQUE (organisation_id, id);
ALTER TABLE milestones ADD CONSTRAINT uq_milestones_organisation_id_id UNIQUE (organisation_id, id);
ALTER TABLE milestones ADD CONSTRAINT uq_milestones_project_id_id UNIQUE (project_id, id);
ALTER TABLE tasks ADD CONSTRAINT uq_tasks_organisation_id_id UNIQUE (organisation_id, id);

ALTER TABLE team_members ADD COLUMN organisation_id UUID;
UPDATE team_members tm SET organisation_id = t.organisation_id FROM teams t WHERE t.id = tm.team_id;
ALTER TABLE team_members ALTER COLUMN organisation_id SET NOT NULL;
ALTER TABLE team_members ADD CONSTRAINT fk_team_members_team_tenant
  FOREIGN KEY (organisation_id, team_id) REFERENCES teams (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE team_members ADD CONSTRAINT fk_team_members_membership
  FOREIGN KEY (organisation_id, user_id) REFERENCES memberships (organisation_id, user_id) ON DELETE CASCADE;

ALTER TABLE project_members ADD COLUMN organisation_id UUID;
UPDATE project_members pm SET organisation_id = p.organisation_id FROM projects p WHERE p.id = pm.project_id;
ALTER TABLE project_members ALTER COLUMN organisation_id SET NOT NULL;
ALTER TABLE project_members ADD CONSTRAINT fk_project_members_project_tenant
  FOREIGN KEY (organisation_id, project_id) REFERENCES projects (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE project_members ADD CONSTRAINT fk_project_members_membership
  FOREIGN KEY (organisation_id, user_id) REFERENCES memberships (organisation_id, user_id) ON DELETE CASCADE;

ALTER TABLE milestones ADD CONSTRAINT fk_milestones_project_tenant
  FOREIGN KEY (organisation_id, project_id) REFERENCES projects (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_project_tenant
  FOREIGN KEY (organisation_id, project_id) REFERENCES projects (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_milestone_tenant
  FOREIGN KEY (organisation_id, milestone_id) REFERENCES milestones (organisation_id, id) ON DELETE SET NULL (milestone_id);
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_milestone_project
  FOREIGN KEY (project_id, milestone_id) REFERENCES milestones (project_id, id) ON DELETE SET NULL (milestone_id);
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_assignee_membership
  FOREIGN KEY (organisation_id, assignee_id) REFERENCES memberships (organisation_id, user_id) ON DELETE SET NULL (assignee_id);

ALTER TABLE subtasks ADD CONSTRAINT fk_subtasks_task_tenant
  FOREIGN KEY (organisation_id, task_id) REFERENCES tasks (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE comments ADD CONSTRAINT fk_comments_task_tenant
  FOREIGN KEY (organisation_id, task_id) REFERENCES tasks (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE attachments ADD CONSTRAINT fk_attachments_task_tenant
  FOREIGN KEY (organisation_id, task_id) REFERENCES tasks (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE workflow_rules ADD CONSTRAINT fk_workflow_rules_project_tenant
  FOREIGN KEY (organisation_id, project_id) REFERENCES projects (organisation_id, id) ON DELETE CASCADE;
ALTER TABLE notifications ADD CONSTRAINT fk_notifications_membership
  FOREIGN KEY (organisation_id, user_id) REFERENCES memberships (organisation_id, user_id) ON DELETE CASCADE;
