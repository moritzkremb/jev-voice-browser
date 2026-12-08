import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { WebSocket } from "ws";
import { createControlServer, allowedHostHeaders, isAllowedSocketRequest, rateLimiter } from "../../src/server.js";

function fakeController() {
  const c = new EventEmitter();
  c.commands = [];
  c.uiState = () => ({ snapshot: null });
  c.handleTranscript = (t) => c.commands.push(t.text);
  c.handleCommand = (text) => c.commands.push(text);
  c.undo = () => {};
  c.refreshSnapshot = () => {};
  return c;
}

async function startFake(t) {
  const controller = fakeController();
  const s = createControlServer(controller, { host: "127.0.0.1", port: 0, token: "secret-token" });
  const port = await s.listen();
  t.after(() => {
    for (const c of s.wss.clients) c.terminate();
    s.wss.close();
    s.server.close();
  });
  return { ...s, port, controller };
}

/** Resolves "open" or the HTTP status of a rejected handshake. */
function connect(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("open", () => resolve({ status: "open", ws }));
    ws.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode }));
    ws.on("error", () => resolve({ status: "error" }));
  });
}

test("a page on another origin cannot open the control socket", async (t) => {
  const { port, controller } = await startFake(t);
  const r = await connect(`ws://127.0.0.1:${port}/?token=secret-token`, { Origin: "https://evil.example" });
  assert.equal(r.status, 401);
  assert.deepEqual(controller.commands, []);
});

test("a DNS-rebinding page (foreign Host header) is refused for HTTP and WebSocket", async (t) => {
  const { port } = await startFake(t);
  const status = await new Promise((resolve, reject) =>
    http.get({ host: "127.0.0.1", port, path: "/", headers: { Host: `evil.example:${port}` } }, (res) => resolve(res.statusCode)).on("error", reject),
  );
  assert.equal(status, 403);
  const r = await connect(`ws://127.0.0.1:${port}/?token=secret-token`, {
    Host: `evil.example:${port}`,
    Origin: `http://evil.example:${port}`,
  });
  assert.equal(r.status, 401);
});

test("the control page's own origin needs the per-launch token", async (t) => {
  const { port } = await startFake(t);
  const origin = `http://localhost:${port}`;
  assert.equal((await connect(`ws://localhost:${port}/`, { Origin: origin })).status, 401);
  assert.equal((await connect(`ws://localhost:${port}/?token=wrong-token!`, { Origin: origin })).status, 401);
});

test("the served page carries the token and can drive the controller with it", async (t) => {
  const { port, controller } = await startFake(t);
  const html = await (await fetch(`http://localhost:${port}/`)).text();
  const token = html.match(/<meta name="vb-token" content="([^"]+)"/)[1];
  assert.equal(token, "secret-token");
  const r = await connect(`ws://localhost:${port}/?token=${token}`, { Origin: `http://localhost:${port}` });
  assert.equal(r.status, "open");
  r.ws.send(JSON.stringify({ type: "command", text: "scroll down" }));
  await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(controller.commands, ["scroll down"]);
  r.ws.close();
});

test("a flood of commands on one connection is capped", async (t) => {
  const { port, controller } = await startFake(t);
  const r = await connect(`ws://localhost:${port}/?token=secret-token`, { Origin: `http://localhost:${port}` });
  for (let i = 0; i < 100; i++) r.ws.send(JSON.stringify({ type: "transcript", text: `word ${i}`, final: true, utteranceId: `u${i}` }));
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(controller.commands.length >= 20 && controller.commands.length <= 22, `got ${controller.commands.length}`);
  r.ws.close();
});

test("rateLimiter refills over time", () => {
  let now = 0;
  const allow = rateLimiter({ burst: 2, perSec: 10, now: () => now });
  assert.equal(allow(), true);
  assert.equal(allow(), true);
  assert.equal(allow(), false);
  now = 100;
  assert.equal(allow(), true);
  assert.equal(allow(), false);
});

test("allowedHostHeaders: loopback binds pin the Host header, LAN binds cannot", () => {
  assert.deepEqual([...allowedHostHeaders("127.0.0.1", 8787)], ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]);
  assert.equal(allowedHostHeaders("0.0.0.0", 8787), null);
  const req = (host, origin, url = "/?token=t") => ({ headers: { host, origin }, url });
  assert.equal(isAllowedSocketRequest(req("192.168.1.5:8787", "http://192.168.1.5:8787"), { allowedHosts: null, token: "t" }), true);
  assert.equal(isAllowedSocketRequest(req("192.168.1.5:8787", "http://evil.example"), { allowedHosts: null, token: "t" }), false);
  assert.equal(isAllowedSocketRequest(req("192.168.1.5:8787", undefined), { allowedHosts: null, token: "t" }), false);
});
