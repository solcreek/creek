-- The dispatch worker checks a team-member rule against the team as it is
-- now (dispatch-worker/src/index.ts memberQuery): one lookup per request,
-- cached 15 s per isolate. Without this index each lookup scans every
-- team's members. With it, the lookup reads one team's members and joins
-- each to its user by primary key.
--
-- Only speeds the lookup up: the worker answers the same with or without
-- it, so it may be applied before or after deploying.
CREATE INDEX IF NOT EXISTS `idx_member_org_user` ON `member` (`organizationId`, `userId`);
