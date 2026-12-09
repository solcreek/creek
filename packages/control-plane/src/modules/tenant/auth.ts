import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, organization } from "better-auth/plugins";
import { apiKey } from "@better-auth/api-key";
import { drizzle } from "drizzle-orm/d1";
import type { Env } from "../../types.js";
import * as schema from "../../db/schema.js";
import { syncTeamManagedAccess } from "../domains/access-sync.js";

const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_ORG_SLUGS = new Set([
  "dispatch",
  "control-plane",
  "sandbox",
  "sandbox-api",
  "sandbox-dispatch",
  "tail",
  "realtime",
  "remote-builder",
  "deploy-api",
  "mcp",
  "mcp-server",
  "og",
  "og-api",
  "creek",
  "www",
  "app",
  "api",
]);

function validateOrgSlug(slug: unknown): void {
  if (typeof slug !== "string" || !ORG_SLUG_RE.test(slug) || RESERVED_ORG_SLUGS.has(slug)) {
    throw new APIError("BAD_REQUEST", { message: "Invalid organization slug" });
  }
}

function generateUniqueSlug(name: string, email: string): string {
  const base = (name || email.split("@")[0])
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30);
  const suffix = crypto.randomUUID().slice(0, 4);
  return base ? `${base}-${suffix}` : `user-${suffix}`;
}

/**
 * Create a Better Auth instance per-request.
 * D1 is only available from env bindings at request time on Workers.
 *
 * Return type is `any` because Better Auth 1.6+ infers a return type that
 * references zod's internal v4 types (`.pnpm/zod@4.x.x/zod/v4/core`), which
 * TS considers non-portable. Annotating with `ReturnType<typeof betterAuth>`
 * has the same issue. We use `any` here since the auth instance is only
 * consumed via its runtime `handler`/`api` methods, not its type surface.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createAuth(env: Env, waitUntil?: (work: Promise<unknown>) => void): any {
  const db = drizzle(env.DB, { schema });

  // A team's members changed: its Creek-managed Access applications that let
  // the members in follow, after the response. Without waitUntil (an auth
  // instance used only to read the session) the cron does it.
  const membersChanged = async ({ organization }: { organization: { id: string } }) => {
    waitUntil?.(
      syncTeamManagedAccess(env, organization.id).catch((err) =>
        console.error(`[access-sync] team ${organization.id}:`, err),
      ),
    );
  };

  return betterAuth({
    appName: "Creek",
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    secret: env.BETTER_AUTH_SECRET,

    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        organization: schema.organization,
        member: schema.member,
        invitation: schema.invitation,
        apikey: schema.apikey,
      },
    }),

    trustedOrigins: [
      "http://localhost:3000",
      "http://localhost:3001",
      "http://localhost:5173",
      "http://localhost:8787",
      `https://app.${env.CREEK_DOMAIN}`,
      `https://${env.CREEK_DOMAIN}`,
      "https://app.creek.dev",
      "https://api.creek.dev",
      "https://creek.dev",
      "https://creek-control-plane.kaik.workers.dev",
    ],

    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false, // MVP: skip email verification
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true,
    },

    socialProviders: {
      github: {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
      },
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
    },

    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh after 1 day
      cookieCache: {
        enabled: true,
        maxAge: 300, // 5 min cookie cache
      },
    },

    advanced: {
      defaultCookieAttributes: {
        secure: env.BETTER_AUTH_URL.startsWith("https"),
        httpOnly: true,
        // SameSite=Lax (not None): the dashboard (app.creek.dev) and this API
        // (api.creek.dev) are the same site, so Lax cookies are still sent on
        // dashboard -> API requests. Lax keeps the session cookie OFF
        // genuinely cross-site requests, which removes the CSRF vector that
        // None opens for any external page hitting the API with the user's
        // logged-in session.
        sameSite: "lax" as const,
      },
    },

    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // Auto-create a personal organization for every new user.
            // D1 has no transactions, so no FK violation risk here.
            const slug = generateUniqueSlug(user.name ?? "", user.email);
            const orgId = crypto.randomUUID();
            const memberId = crypto.randomUUID();
            // organization/member are Better Auth tables: their createdAt is
            // read through drizzle's `timestamp` mode, i.e. epoch seconds.
            const now = Math.floor(Date.now() / 1000);

            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO organization (id, name, slug, plan, createdAt) VALUES (?, ?, ?, 'free', ?)`,
              ).bind(orgId, `${user.name ?? user.email}'s team`, slug, now),
              env.DB.prepare(
                `INSERT INTO member (id, userId, organizationId, role, createdAt) VALUES (?, ?, ?, 'owner', ?)`,
              ).bind(memberId, user.id, orgId, now),
            ]);
          },
        },
      },
    },

    plugins: [
      admin({
        defaultRole: "user",
      }),
      apiKey({
        defaultPrefix: "crk_sk_live_",
        enableSessionForAPIKeys: true,
        startingCharactersConfig: {
          shouldStore: true,
          charactersLength: 16, // prefix + first few chars visible
        },
        rateLimit: {
          enabled: false,
        },
        // POST /api-keys tags each key it mints with a per-attempt nonce in
        // metadata (written in the same INSERT), so a failed attempt can
        // delete exactly its own row. Metadata is owner-writable through
        // Better Auth's endpoints and never carries authorization (that is
        // `permissions`, server-only); see api-keys/service.ts.
        enableMetadata: true,
      }),
      organization({
        schema: {
          organization: {
            additionalFields: {
              plan: {
                type: "string",
                required: false,
                defaultValue: "free",
              },
            },
          },
        },
        // Auto-create personal org on signup
        allowUserToCreateOrganization: true,
        // Leaving a team runs no hook (Better Auth 1.7): the cron catches it.
        organizationHooks: {
          beforeCreateOrganization: async ({ organization: org }) => {
            validateOrgSlug(org.slug);
          },
          beforeUpdateOrganization: async ({ organization: org }) => {
            if (org.slug !== undefined) validateOrgSlug(org.slug);
          },
          afterAddMember: membersChanged,
          afterAcceptInvitation: membersChanged,
          afterRemoveMember: membersChanged,
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
