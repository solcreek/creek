-- cloudflare_connection (0015) held each team's Cloudflare OAuth grant until
-- the grants moved into the per-team CloudflareGrant Durable Object (#153).
-- Nothing has read or written it since; what is left in it are encrypted
-- tokens of grants made before that move. cloudflare_oauth_state (0015) stays:
-- the authorization flow still uses it.
DROP TABLE IF EXISTS `cloudflare_connection`;
