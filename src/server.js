/**
 * Node server: serves the control page, bridges WebSocket <-> Controller, owns the API key.
 *
 *   node src/server.js [--port 8787] [--host 127.0.0.1] [--headless] [--cdp ws://127.0.0.1:9222/devtools/browser/...] [--start-url https://...]
 */
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { BrowserManager } from "./browser.js";
import { Controller } from "./controller.js";
import { hasApiKey } from "./jev.js";
import { MODEL, QUESTIONS, T } from "./constants.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const out = {
    port: Number(process.env.PORT) || 8787,
    // Bind to loopback only by default: anyone who can reach this port can drive the browser
    // and spend your API credits. Use --host 0.0.0.0 deliberately if you need LAN access.
    host: process.env.HOST || "127.0.0.1",
    headless: false,
    cdp: null,
    startUrl: "https://example.com/",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") out.port = Number(argv[++i]);
    else if (a === "--host") out.host = argv[++i];
    else if (a === "--headless") out.headless = true;
    else if (a === "--cdp") out.cdp = argv[++i];
    else if (a === "--start-url") out.startUrl = argv[++i];
  }
  return out;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
// Speech partials arrive at a few per second; this leaves room for bursts while capping paid requests.
const RATE_BURST = 20;
const RATE_PER_SEC = 10;

/**
 * Host header values the server answers to, or null when bound to a non-loopback address
 * (LAN use, where the address the browser uses is not known in advance). Checking Host on a
 * loopback bind stops DNS rebinding: a page on evil.example resolved to 127.0.0.1 still sends
 * `Host: evil.example:<port>`.
 */
export function allowedHostHeaders(host, port) {
  if (!LOOPBACK_HOSTS.has(host)) return null;
  return new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
}

/**
 * Browsers do not apply the same-origin policy to WebSocket handshakes, so any page open in the
 * operator's browser could otherwise connect. Only the control page itself (same origin as the
 * server) is accepted, and it must present the per-launch token embedded in the page.
 */
export function isAllowedSocketRequest({ headers, url }, { allowedHosts, token }) {
  const host = headers.host;
  if (!host || (allowedHosts && !allowedHosts.has(host))) return false;
  if (headers.origin !== `http://${host}`) return false;
  const given = Buffer.from(new URL(url, "http://x").searchParams.get("token") || "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function rateLimiter({ burst = RATE_BURST, perSec = RATE_PER_SEC, now = Date.now } = {}) {
  let tokens = burst;
  let last = now();
  return () => {
    const t = now();
    tokens = Math.min(burst, tokens + ((t - last) / 1000) * perSec);
    last = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

/** HTTP + WebSocket front end for a controller. `listen()` resolves with the bound port. */
export function createControlServer(controller, { host = "127.0.0.1", port = 8787, token = randomBytes(24).toString("hex") } = {}) {
  const indexHtml = fs
    .readFileSync(path.join(__dirname, "public", "index.html"), "utf8")
    .replace("<head>", `<head>\n<meta name="vb-token" content="${token}" />`);
  let allowedHosts = allowedHostHeaders(host, port);

  const app = express();
  app.use((req, res, next) => (allowedHosts && !allowedHosts.has(req.headers.host) ? res.status(403).end() : next()));
  app.get(["/", "/index.html"], (_req, res) => res.type("html").set("Cache-Control", "no-store").send(indexHtml));
  app.use(express.static(path.join(__dirname, "public"), { index: false }));
  app.get("/api/state", (_req, res) => res.json(controller.uiState()));
  app.get("/api/questions", (_req, res) => res.json({ model: MODEL, thresholds: T, questions: QUESTIONS }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    verifyClient: ({ req }) => isAllowedSocketRequest(req, { allowedHosts, token }),
  });

  const broadcast = (type, payload) => {
    const msg = JSON.stringify({ type, payload });
    for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
  };

  controller.on("transcript", (p) => broadcast("transcript", p));
  controller.on("decision", (p) => broadcast("decision", p));
  controller.on("action", (p) => broadcast("action", { ...p, ui: controller.uiState() }));
  controller.on("snapshot", () => broadcast("snapshot", controller.uiState().snapshot));
  controller.on("log", (p) => broadcast("log", p));
  controller.on("candidates", (p) => broadcast("candidates", p));
  controller.on("pending", (p) => broadcast("pending", p));
  controller.on("tabs", (p) => broadcast("tabs", p));

  wss.on("connection", (ws) => {
    const allowCommand = rateLimiter();
    ws.send(JSON.stringify({ type: "hello", payload: controller.uiState() }));
    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if ((msg.type === "transcript" || msg.type === "command") && !allowCommand()) return;
      switch (msg.type) {
        case "transcript":
          controller.handleTranscript({ text: msg.text, final: Boolean(msg.final), utteranceId: msg.utteranceId });
          break;
        case "command":
          controller.handleCommand(msg.text);
          break;
        case "undo":
          controller.undo();
          break;
        case "snapshot":
          controller.refreshSnapshot();
          break;
        case "state":
          ws.send(JSON.stringify({ type: "hello", payload: controller.uiState() }));
          break;
        default:
          break;
      }
    });
  });

  const listen = () =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        const bound = server.address().port;
        allowedHosts = allowedHostHeaders(host, bound);
        resolve(bound);
      });
    });
  return { app, server, wss, listen, token };
}

export async function startServer(opts = {}) {
  if (!hasApiKey()) {
    console.error("Missing TYPESAFE_API_KEY (or JEV_API_KEY). Use ./run.sh or export it first.");
    process.exit(1);
  }
  const browser = new BrowserManager();
  await browser.launch({ headless: opts.headless, cdp: opts.cdp, startUrl: opts.startUrl });
  const controller = new Controller({ browser });
  await controller.start();

  const host = opts.host || "127.0.0.1";
  const { app, server, listen } = createControlServer(controller, { host, port: opts.port });
  await listen();
  const url = `http://localhost:${opts.port}`;
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.warn(`WARNING: listening on ${host} — anyone who can reach this port can control the browser and spend API credits.`);
  }
  console.log(`\nvoice-browser ready → open ${url} in Chrome (mic needs Chrome/Edge)`);
  console.log(`model ${MODEL} · controlled window: ${opts.cdp ? "attached via CDP" : opts.headless ? "headless" : "headed Chromium"}\n`);

  const shutdown = async () => {
    await controller.close();
    await browser.close();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return { app, server, controller, browser, url };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer(parseArgs(process.argv.slice(2))).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
