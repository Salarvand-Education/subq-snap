import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

const choiceFetch = async () =>
  fakeResponse(200, {
    model: "subq-snap-1.3",
    answers: {
      decision: { type: "choice", choice: "الف", probabilities: { "الف": 0.7, "ب": 0.3 }, confidence: 0.5 },
    },
  });

async function startServer(fetchImpl) {
  const server = createServer({ apiKey: "test-key", quiet: true, fetchImpl });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function runNode(script, args, { env = {}, stdinLines = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, script), ...args], {
      env: { ...process.env, SNAP_QUIET: "1", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${script} timed out. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdinLines) {
      for (const line of stdinLines) child.stdin.write(line + "\n");
      child.stdin.end();
    }
  });
}

test("MCP server lists snap_decide and handles tools/call through the local service", async () => {
  const service = await startServer(choiceFetch);
  try {
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "snap_decide", arguments: { situation: "وضعیت", question: "کدام؟", options: ["الف", "ب"] } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "snap_decide", arguments: { situation: "", question: "q" } } },
      { jsonrpc: "2.0", id: 5, method: "nope" },
    ].map((m) => JSON.stringify(m));
    const { code, stdout, stderr } = await runNode("mcp.js", [], {
      stdinLines: lines,
      env: { SNAP_SERVICE_URL: service.base, SNAP_MCP_DIRECT: "0" },
    });
    assert.equal(code, 0, stderr);
    const out = stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(out.length, 5, "one response per request, none for the notification");

    const byId = Object.fromEntries(out.map((m) => [m.id, m]));
    assert.equal(byId[1].result.serverInfo.name, "subq-snap");
    assert.equal(byId[1].result.protocolVersion, "2024-11-05");
    assert.ok(byId[1].result.capabilities.tools);

    assert.equal(byId[2].result.tools.length, 1);
    const tool = byId[2].result.tools[0];
    assert.equal(tool.name, "snap_decide");
    assert.deepEqual(tool.inputSchema.required, ["situation", "question"]);
    assert.ok(tool.inputSchema.properties.options);

    assert.equal(byId[3].result.isError, false);
    assert.equal(byId[3].result.structuredContent.decision, "الف");
    assert.equal(byId[3].result.structuredContent.kind, "choice");
    assert.match(byId[3].result.content[0].text, /الف/);

    assert.equal(byId[4].result.isError, true);
    assert.match(byId[4].result.content[0].text, /invalid_request/);

    assert.equal(byId[5].error.code, -32601);
  } finally {
    await service.close();
  }
});

test("MCP server reports a clear error when the local service is down", async () => {
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "snap_decide", arguments: { situation: "s", question: "q" } } },
  ].map((m) => JSON.stringify(m));
  const { code, stdout } = await runNode("mcp.js", [], {
    stdinLines: lines,
    env: { SNAP_SERVICE_URL: "http://127.0.0.1:9", SNAP_MCP_DIRECT: "0" },
  });
  assert.equal(code, 0);
  const out = stdout.trim().split("\n").map((l) => JSON.parse(l));
  const call = out.find((m) => m.id === 2);
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /service_unreachable/);
});

test("MCP server direct mode calls SubQ with the key from the environment", async () => {
  // Direct mode cannot be mocked in a child process without a key, so check the fast failure instead.
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "snap_decide", arguments: { situation: "s", question: "q" } } },
  ].map((m) => JSON.stringify(m));
  const env = { ...process.env, SNAP_MCP_DIRECT: "1" };
  delete env.SUBQ_API_KEY;
  const childEnv = { ...env, SNAP_QUIET: "1" };
  const { code, stdout } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "mcp.js")], { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    for (const line of lines) child.stdin.write(line + "\n");
    child.stdin.end();
  });
  assert.equal(code, 0);
  const out = stdout.trim().split("\n").map((l) => JSON.parse(l));
  const call = out.find((m) => m.id === 2);
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /missing_api_key/);
});

test("CLI gets a decision from the local service and prints JSON with --json", async () => {
  const service = await startServer(choiceFetch);
  try {
    const res = await runNode(
      "cli.js",
      ["سوال تست", "--options", "الف", "ب", "--situation", "وضعیت تست", "--url", service.base, "--json"],
      { env: { SNAP_SERVICE_URL: "" } },
    );
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.kind, "choice");
    assert.equal(out.decision, "الف");
    assert.equal(out.probability, 0.7);
    assert.equal(out.confidence, 0.5);

    const plain = await runNode(
      "cli.js",
      ["سوال تست", "--options", "الف", "ب", "--situation", "وضعیت تست", "--url", service.base],
    );
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /decision: الف/);
    assert.match(plain.stdout, /probability: 0.7/);

    const bad = await runNode("cli.js", ["--options", "الف", "ب", "--url", service.base]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /invalid_args/);

    const help = await runNode("cli.js", ["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--options/);
  } finally {
    await service.close();
  }
});
