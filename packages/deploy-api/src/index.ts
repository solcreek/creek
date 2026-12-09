import { Hono } from "hono";
import { cors } from "hono/cors";

type Env = {
  BUILD_STATUS: KVNamespace;
  REMOTE_BUILDER: Fetcher;
  SANDBOX_API_URL: string;
  INTERNAL_SECRET: string;
  ALLOWED_ORIGINS: string;
};

const app = new Hono<{ Bindings: Env }>();

// CORS
app.use("*", async (c, next) => {
  const allowed = (c.env.ALLOWED_ORIGINS || "https://creek.dev").split(",");
  return cors({
    origin: allowed,
    allowMethods: ["POST", "GET", "OPTIONS"],
    allowHeaders: ["Content-Type"],
  })(c, next);
});

// Health
app.get("/", (c) => c.json({ status: "ok", service: "creek-deploy-api" }));

// POST /deploy — disabled (anonymous sandbox deploys turned off)
app.post("/deploy", async (c) => {
  return c.json(
    {
      error: "sandbox_disabled",
      message:
        "Anonymous deploys have been disabled. Sign in at https://app.creek.dev/login to deploy.",
      loginUrl: "https://app.creek.dev/login",
    },
    403,
  );
});

// GET /deploy/:buildId/status
app.get("/deploy/:buildId/status", async (c) => {
  const buildId = c.req.param("buildId");
  const data = await c.env.BUILD_STATUS.get(`build:${buildId}`);
  if (!data) return c.json({ error: "Build not found" }, 404);
  return c.json(JSON.parse(data));
});

export default app;
