-- The project list reads each project's newest deployment
-- (projects/routes.ts GET /: ORDER BY version DESC LIMIT 1), and the
-- deployments list reads a project's newest twenty the same way. With only
-- idx_deployment_project, SQLite reads and sorts every deployment a project
-- ever had; with this index it reads the newest rows directly.
--
-- Only speeds the lookups up: the routes answer the same with or without
-- it, so it may be applied before or after deploying.
CREATE INDEX IF NOT EXISTS `idx_deployment_project_version` ON `deployment` (`projectId`, `version`);
