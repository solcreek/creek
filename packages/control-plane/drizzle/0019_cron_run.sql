-- One row per cron schedule dispatch-worker fired at a project's production
-- deployment (dispatch-worker/src/cron.ts), kept 7 days. GET
-- /projects/:id/cron-logs reads it: since cron reaches the deployment as a
-- dispatch fetch, Cloudflare analytics cannot tell a cron run from a request.
--
-- status: HTTP status of the Creek entry's answer (204 ran, 500 scheduled()
-- failed, 501 no handler); NULL when the call itself threw (error says why).
-- scheduledTime: the minute the schedule fired for, epoch ms.
--
-- Apply before deploying the dispatch worker that writes it. Until then the
-- worker logs that it cannot record runs and still fires them.
CREATE TABLE IF NOT EXISTS `cron_run` (
	`id` text PRIMARY KEY NOT NULL,
	`projectId` text NOT NULL,
	`deploymentId` text NOT NULL,
	`cron` text NOT NULL,
	`scheduledTime` integer NOT NULL,
	`status` integer,
	`error` text,
	`durationMs` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_cron_run_project_time` ON `cron_run` (`projectId`, `scheduledTime`);
CREATE INDEX IF NOT EXISTS `idx_cron_run_time` ON `cron_run` (`scheduledTime`);
