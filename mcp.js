#!/usr/bin/env node
// MCP server over stdio. Gives Claude Code one tool: snap_decide.
// Uses the local HTTP service (SNAP_SERVICE_URL) or calls SubQ directly when SNAP_MCP_DIRECT=1.
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { VERSION, SnapError, decideDirect, decideViaService } from "./lib/subq.js";

const TOOL = {
  name: "snap_decide",
  description:
    "Ask SubQ Snap for a fast, structured decision instead of reasoning for a long time. " +
    "Use it when you must choose one tool or one option, or answer yes/no about a situation. " +
    "Send a short description of the situation, the question, and (for a choice) the option list. " +
    "Returns choice or yes/no with probability, confidence and a short explanation.",
  inputSchema: {
    type: "object",
    properties: {
      situation: {
        type: "string",
        description: "Short text that describes the situation, facts and constraints (the SubQ state).",
      },
      question: {
        type: "string",
        description: "One clear question: a yes/no question, or 'which option should I pick?'.",
      },
      options: {
        type: "array",
        items: { type: "string" },
        minItems: 2,
        description:
          "Optional list of 2 or more options for a choice question. Omit it for a yes/no question.",
      },
    },
    required: ["situation", "question"],
    additionalProperties: false,
  },
};

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

export async function callSnap(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new SnapError("invalid_request", "arguments must be an object.", 400);
  }
  const payload = { situation: args.situation, question: args.question };
  if (args.options !== undefined && args.options !== null) payload.options = args.options;

  const direct = /^(1|true|yes)$/i.test(process.env.SNAP_MCP_DIRECT || "");
  if (direct) return decideDirect(payload);
  return decideViaService(payload);
}

export async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return fail(msg && typeof msg === "object" && "id" in msg ? msg.id : null, -32600, "Invalid Request");
  }
  // Notifications have no id and get no answer.
  if (!("id" in msg) || msg.id === undefined) return null;

  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "subq-snap", version: VERSION },
      });
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: [TOOL] });
    case "tools/call": {
      if (params?.name !== "snap_decide") {
        return fail(id, -32602, `Unknown tool: ${params?.name}`);
      }
      try {
        const result = await callSnap(params.arguments);
        return ok(id, {
          content: [{ type: "text", text: `${result.explanation}\n\n${JSON.stringify(result, null, 2)}` }],
          structuredContent: result,
          isError: false,
        });
      } catch (err) {
        const code = err instanceof SnapError ? err.code : "internal_error";
        console.error(`subq-snap mcp: snap_decide failed (${code}): ${err?.message ?? err}`);
        return ok(id, {
          content: [{ type: "text", text: `snap_decide failed (${code}): ${err?.message ?? err}` }],
          isError: true,
        });
      }
    }
    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

async function processLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify(fail(null, -32700, "Parse error")) + "\n");
    return;
  }
  const list = Array.isArray(msg) ? msg : [msg];
  for (const item of list) {
    const response = await handleMessage(item);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  }
}

function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Handle messages one at a time, and finish pending work before exit on stdin close.
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue
      .then(() => processLine(line))
      .catch((err) => console.error("subq-snap mcp: handler error:", err));
  });
  rl.on("close", () => {
    queue.finally(() => process.exit(0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
