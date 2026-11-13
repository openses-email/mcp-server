#!/usr/bin/env node
/**
 * OpenSES MCP for stdio clients.
 *
 * Without OPENSES_API_KEY it runs mcp-remote against the hosted server, which opens OpenSES
 * sign-in in the browser (OAuth with PKCE) and keeps the token on this computer. With
 * OPENSES_API_KEY it relays MCP messages itself and sends the key as a bearer header, for
 * headless agents. OPENSES_API_URL points either mode at a self-hosted OpenSES API.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const HELP = `${config.brand} MCP connector ${config.version}

Starts an MCP server on stdio that relays to ${config.endpoint}.

Environment:
  OPENSES_API_URL   Your self-hosted OpenSES API, e.g. https://api.example.com (default: OpenSES Cloud)
  OPENSES_API_KEY   An API key from the dashboard (API & MCP). Without it, sign-in opens in your browser.
`;

const args = process.argv.slice(2);
if (args.includes("--version")) exit(config.version);
if (args.includes("--help")) exit(HELP);
if (args.length) fail("Unexpected arguments. Configure the connector with environment variables; see --help.", 2);

const endpoint = resolveEndpoint(process.env.OPENSES_API_URL);
const key = process.env.OPENSES_API_KEY?.trim();
if (key) relayWithKey(endpoint, key);
else runOAuthBridge(endpoint);

/** The MCP URL for an API base URL; only https, or http on localhost for development. */
function resolveEndpoint(base) {
  if (!base) return config.endpoint;
  let url;
  try { url = new URL(base); } catch { fail("OPENSES_API_URL is not a valid URL.", 2); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) fail("OPENSES_API_URL must use https.", 2);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/mcp`.replace(/\/mcp\/mcp$/, "/mcp");
  url.search = "";
  url.hash = "";
  return url.toString();
}

function runOAuthBridge(url) {
  const proxy = createRequire(import.meta.url).resolve("mcp-remote/dist/proxy.js");
  const child = spawn(process.execPath, [proxy, url, "--transport", "http-only"], { stdio: "inherit", shell: false });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", () => fail("Unable to start the MCP connector. Reinstall the package and try again.", 1));
  child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}

/**
 * The OpenSES server answers each JSON-RPC request with one JSON response, so the relay is a
 * plain POST per line. Requests are sent in order; notifications get no reply.
 */
function relayWithKey(url, apiKey) {
  let queue = Promise.resolve();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(() => forward(url, apiKey, line));
  });
  lines.on("close", () => { queue.then(() => process.exit(0)); });
}

async function forward(url, apiKey, line) {
  let id = null;
  try { id = JSON.parse(line).id ?? null; } catch { return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": `openses-mcp/${config.version}` },
      body: line,
      signal: AbortSignal.timeout(60_000),
    });
    const body = await res.text();
    if (!body) return;
    if (res.ok || body.startsWith("{")) return process.stdout.write(`${body.trim()}\n`);
    reply({ jsonrpc: "2.0", id, error: { code: -32000, message: `OpenSES answered ${res.status}` } });
  } catch (err) {
    reply({ jsonrpc: "2.0", id, error: { code: -32000, message: `Could not reach OpenSES: ${err instanceof Error ? err.message : String(err)}` } });
  }
}

function reply(msg) { if (msg.id !== null) process.stdout.write(`${JSON.stringify(msg)}\n`); }
function exit(text) { console.log(text); process.exit(0); }
function fail(text, code) { console.error(text); process.exit(code); }
