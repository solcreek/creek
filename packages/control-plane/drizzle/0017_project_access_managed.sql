-- Access applications Creek created for a project, in the team's own
-- Cloudflare account, through its "Connect Cloudflare" grant.
--
-- JSON: { accountId, appId, bypassAppId, emails, emailDomains, teamMembers },
-- and since #171/#175 also appliedHostnames, appliedMemberEmails and
-- pendingRevocations (ManagedAccess in modules/domains/access-managed.ts).
-- NULL: Creek manages nothing for this project (unprotected, or protected by an
-- application the customer made and registered with PUT /projects/:id/access).
--
-- This column is how Creek finds the applications again to update or delete
-- them. The dispatch worker enforces accessTeamDomain/accessAud (0016) either
-- way, and since #175 also reads this column: for a managed project it lets a
-- token through only when its email is on the list as last applied.
--
-- (Comments revised after this migration was applied; D1 tracks migrations by
-- file name, so a comment-only edit is never re-run.)
ALTER TABLE project ADD COLUMN `accessManaged` text;

-- A lease (epoch ms) held while a request changes the project's Access
-- settings, so two changes never interleave their Cloudflare calls and D1
-- writes. NULL or past: free.
ALTER TABLE project ADD COLUMN `accessLockedUntil` integer;
