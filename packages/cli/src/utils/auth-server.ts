import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";

// The dashboard checks the listener before minting a key, then posts it
// in the body. Keep GET callbacks for older dashboards during rollout.
export async function startAuthServer(dashboard = "https://app.creek.dev") {
  const origin = new URL(dashboard).origin;
  const state = randomBytes(16).toString("hex");
  let finished = false;
  let resolveCallback: (key: string) => void;
  let rejectCallback: (err: Error) => void;

  const callbackPromise = new Promise<string>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const returnedState = url.searchParams.get("state");
    const post = req.method === "POST";
    res.setHeader("Cache-Control", "no-store");
    if (finished) {
      res.writeHead(410).end();
      return;
    }
    if (url.pathname === "/connect" && req.method === "GET") {
      if (returnedState !== state) {
        res.writeHead(403).end();
        return;
      }
      res
        .writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        })
        .end(connectionPage(origin));
      return;
    }

    if (url.pathname === "/ready" || post || req.method === "OPTIONS") {
      const localPost = post && req.headers.origin === `http://localhost:${port}`;
      if (returnedState !== state || (!localPost && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      if (!localPost) res.setHeader("Access-Control-Allow-Origin", origin);
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST");
        res.setHeader("Access-Control-Allow-Private-Network", "true");
        res.writeHead(204).end();
        return;
      }
      if (url.pathname === "/ready") {
        res.writeHead(204).end();
        return;
      }
    }

    if (url.pathname === "/callback") {
      if (returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(htmlPage("Authentication Failed", "Invalid state parameter. Please try again."));
        rejectCallback(new Error("State mismatch — possible CSRF attack"));
        return;
      }

      const accept = (key: string | null) => {
        if (finished) {
          res.writeHead(410).end();
          return;
        }
        if (!key) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end(htmlPage("Authentication Failed", "No API key received. Please try again."));
          rejectCallback(new Error("No API key in callback"));
          return;
        }
        finished = true;
        if (post) res.writeHead(204).end();
        else
          res
            .writeHead(200, { "Content-Type": "text/html" })
            .end(
              htmlPage(
                "Return to your terminal or agent",
                "Creek CLI will verify the connection. You can close this tab.",
              ),
            );
        resolveCallback(key);
        server.close();
      };

      if (post) {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 4096) req.destroy();
        });
        req.on("end", () => accept(new URLSearchParams(body).get("key")));
      } else if (req.method === "GET") {
        accept(url.searchParams.get("key"));
      } else {
        res.writeHead(405).end();
      }
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  // Listen on port 0 = OS picks a random available port.
  // server.listen() is async — we MUST await the 'listening' event before
  // reading server.address(), otherwise address() returns null and the
  // callback URL ships ?port=0 to the dashboard (which correctly rejects
  // with "Missing port or state parameter"). Regression seen in the wild
  // on macOS — Node's behavior here is timing-dependent.
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", (err) => reject(err));
    server.listen(0, "localhost");
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  if (port === 0) {
    server.close();
    throw new Error(
      "Could not determine local port for auth callback — server.address() returned null after listening.",
    );
  }

  const expiresAt = Date.now() + 120_000;
  const timeout = setTimeout(() => {
    finished = true;
    rejectCallback(new Error("Login timed out after 2 minutes"));
    server.close();
  }, 120_000);

  return {
    port,
    state,
    expiresAt,
    waitForCallback: () => callbackPromise.finally(() => clearTimeout(timeout)),
    close: () => {
      finished = true;
      clearTimeout(timeout);
      server.close();
    },
  };
}

// WebKit can block a dashboard fetch to loopback. In a top-level local
// tab the POST is same-origin. Only the original dashboard receives a port
// and the API key never travels in the navigation URL.
function connectionPage(dashboardOrigin: string) {
  return `<!doctype html><meta charset="utf-8"><title>Creek CLI</title>
<p>Connecting to Creek CLI. Keep this tab open.</p>
<script>
  const state = new URL(location.href).searchParams.get("state");
  history.replaceState(null, "", "/connect");
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = async ({ data: key }) => {
    port1.onmessage = null;
    const received = await fetch("/callback?state=" + state, {
      method: "POST", credentials: "omit", redirect: "error", body: new URLSearchParams({ key })
    }).then(response => response.status === 204, () => false);
    port1.postMessage(received);
    document.querySelector("p").textContent = "Return to the dashboard and check your terminal.";
  };
  window.opener.postMessage(state, ${JSON.stringify(dashboardOrigin)}, [port2]);
</script>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function htmlPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Creek CLI - ${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #0a0a0a; color: #eee; }
    .card { text-align: center; padding: 2rem; }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
    p { color: #888; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}
