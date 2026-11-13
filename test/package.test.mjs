import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
const entry = new URL("../server/index.js", import.meta.url).pathname;
const run = (args, env = {}) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env: { ...process.env, OPENSES_API_KEY: "", OPENSES_API_URL: "", ...env } });

test("package, extension and registry versions agree", () => {
  const pkg = read("package.json");
  for (const f of ["manifest.json", "server/config.json", "server.json"]) assert.equal(read(f).version, pkg.version, f);
  assert.equal(read("server.json").packages[0].identifier, pkg.name);
  assert.equal(read("server.json").packages[0].version, pkg.version);
  assert.equal(read("server.json").name, pkg.mcpName);
});

test("help and version work without signing in", () => {
  for (const flag of ["--help", "--version"]) {
    const p = run([flag]);
    assert.equal(p.status, 0, p.stderr);
    assert.ok(p.stdout.length);
  }
});

test("rejects command-line arguments and insecure endpoints", () => {
  assert.equal(run(["https://example.com"]).status, 2);
  assert.equal(run([], { OPENSES_API_URL: "http://api.example.com" }).status, 2);
  assert.equal(run([], { OPENSES_API_URL: "not a url" }).status, 2);
  assert.match(read("server/config.json").endpoint, /^https:\/\//);
});

test("pinned OAuth bridge is installed", () => {
  assert.ok(createRequire(import.meta.url).resolve("mcp-remote/dist/proxy.js"));
  assert.equal(read("package.json").dependencies["mcp-remote"], "0.14.2");
});

test("API key mode relays JSON-RPC to /mcp with a bearer header", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      const msg = JSON.parse(body);
      if (msg.id === undefined) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: msg.method } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const child = spawn(process.execPath, [entry], { env: { ...process.env, OPENSES_API_KEY: "test_key", OPENSES_API_URL: `http://localhost:${port}/` } });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  server.close();

  const replies = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(replies.map((r) => r.id), [1, 2], "one reply per request, none for the notification, in order");
  assert.equal(replies[1].result.ok, "tools/list");
  assert.equal(seen.length, 3);
  for (const s of seen) {
    assert.equal(s.path, "/mcp");
    assert.equal(s.auth, "Bearer test_key");
  }
});

test("API key mode reports an unreachable server as a JSON-RPC error", async () => {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, OPENSES_API_KEY: "k", OPENSES_API_URL: "http://localhost:9" } });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`);
  await new Promise((r) => child.on("exit", r));
  const reply = JSON.parse(out.trim());
  assert.equal(reply.id, 7);
  assert.match(reply.error.message, /Could not reach OpenSES/);
});
