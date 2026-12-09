export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  sandboxId?: string;
  ipHash?: string;
}

export const OUTBOUND_BLOCK_THRESHOLD = 5;
export const IP_BLOCK_TTL_SECONDS = 86_400;

function extractTargetHost(url: string): string {
  try {
    return new URL(url).hostname || "invalid-url";
  } catch {
    return "invalid-url";
  }
}

/**
 * Record an outbound egress violation for a sandbox and auto-block the
 * sandbox (and originating IP hash if known) once the threshold is reached.
 * Failures in KV/D1 accounting are swallowed so the 403 block response is
 * always returned.
 */
export async function recordOutboundViolation(
  env: Env,
  sandboxId: string | undefined,
  ipHash: string | undefined,
  targetHost: string,
): Promise<void> {
  if (!sandboxId) return;

  try {
    const countKey = `ob:${sandboxId}`;
    const rawCount = await env.KV.get(countKey);
    const parsed = rawCount ? parseInt(rawCount, 10) : 0;
    const nextCount = (Number.isFinite(parsed) ? parsed : 0) + 1;

    await env.KV.put(countKey, String(nextCount), { expirationTtl: 3600 });

    if (nextCount >= OUTBOUND_BLOCK_THRESHOLD) {
      const now = Date.now();
      await env.DB.prepare(
        "UPDATE deployments SET status = 'blocked' WHERE id = ? AND status = 'active'",
      )
        .bind(sandboxId)
        .run();

      await env.DB.prepare(
        "INSERT INTO sandbox_abuse_report (id, sandboxId, reason, ipHash, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(
          crypto.randomUUID().slice(0, 8),
          sandboxId,
          `outbound_egress_blocked:${targetHost}`,
          ipHash || null,
          now,
        )
        .run();

      if (ipHash) {
        await env.KV.put(
          `blocked_ip:${ipHash}`,
          JSON.stringify({
            reason: "outbound_egress_blocked",
            sandboxId,
            targetHost,
            blockedAt: now,
          }),
          { expirationTtl: IP_BLOCK_TTL_SECONDS },
        );
      }
    }
  } catch {
    // Accounting failures must never crash the 403 block response.
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const sandboxId = env.sandboxId ?? "";
    const ipHash = env.ipHash ?? "";
    const targetHost = extractTargetHost(request.url);

    console.warn(
      JSON.stringify({
        event: "sandbox_outbound_blocked",
        sandboxId,
        ipHash,
        method: request.method,
        targetHost,
      }),
    );

    const violationPromise = recordOutboundViolation(env, sandboxId, ipHash, targetHost);
    if (ctx?.waitUntil) {
      ctx.waitUntil(violationPromise);
    } else {
      await violationPromise;
    }

    return Response.json(
      {
        error: "sandbox_egress_blocked",
        message:
          "Outbound network requests are disabled in anonymous sandboxes. Run `creek login` and deploy to an account for external network access.",
        targetHost,
      },
      {
        status: 403,
        headers: { "Cache-Control": "no-store" },
      },
    );
  },
};
