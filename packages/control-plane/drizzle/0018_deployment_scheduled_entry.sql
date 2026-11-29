-- 1 when the deployment's main module was wrapped in Creek's scheduled entry
-- (deploy-core/scheduled-entry.ts), so dispatch-worker can fire the project's
-- cron schedules at it while it is production. 0: never fire cron at it; its
-- fetch would receive the call as an ordinary request.
--
-- Apply before deploying the control plane that writes it: a deploy that
-- declares cron schedules sets it in the same batch that activates the
-- deployment.
ALTER TABLE deployment ADD COLUMN `scheduledEntry` integer NOT NULL DEFAULT 0;
