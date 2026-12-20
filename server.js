#!/usr/bin/env node
// Local HTTP service: GET /health and POST /decide
import http from "node:http";
import { pathToFileURL } from "node:url";
import {
  VERSION,
  DEFAULT_SERVICE_URL,
  SnapError,
  decideDirect,
  normalizeInput,
} from "./lib/subq.js";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB is plenty for one decision.

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new SnapError("body_too_large", `Request body is larger than ${limit} bytes.`, 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

export function createServer(options = {}) {
  const quiet = options.quiet ?? process.env.SNAP_QUIET === "1";

  return http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    let status = 500;

    const send = (code, payload) => {
      status = code;
      const body = JSON.stringify(payload);
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
      });
      res.end(body);
    };

    try {
      if (req.method === "GET" && url.pathname === "/health") {
        send(200, {
          status: "ok",
          service: "subq-snap",
          version: VERSION,
          model: options.model ?? process.env.SUBQ_SNAP_MODEL ?? "subq-snap-1.3",
          api_key_configured: Boolean(options.apiKey ?? process.env.SUBQ_API_KEY),
          uptime_seconds: Math.round(process.uptime()),
        });
        return;
      }

      if (url.pathname === "/decide" && req.method !== "POST") {
        res.setHeader("allow", "POST");
        send(405, { error: { code: "method_not_allowed", message: "Use POST /decide." } });
        return;
      }

      if (url.pathname !== "/decide") {
        send(404, { error: { code: "not_found", message: "Routes: GET /health, POST /decide." } });
        return;
      }

      const raw = await readBody(req, MAX_BODY_BYTES);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new SnapError("invalid_json", "Request body must be valid JSON.", 400);
      }

      const input = normalizeInput(body);
      const decision = await decideDirect(input, {
        apiKey: options.apiKey,
        baseUrl: options.baseUrl,
        model: options.model,
        timeoutMs: options.timeoutMs,
        store: options.store,
        fetchImpl: options.fetchImpl,
      });
      send(200, decision);
    } catch (err) {
      if (err instanceof SnapError) {
        send(err.status ?? 500, { error: { code: err.code, message: err.message } });
      } else {
        console.error("subq-snap: unexpected error:", err);
        send(500, { error: { code: "internal_error", message: "Unexpected server error." } });
      }
    } finally {
      if (!quiet) {
        console.error(`${new Date().toISOString()} ${req.method} ${url.pathname} ${status} ${Date.now() - started}ms`);
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 4107);
  const server = createServer();

  server.on("error", (err) => {
    console.error(`subq-snap: cannot listen on ${host}:${port}: ${err.message}`);
    process.exit(1);
  });

  server.listen(port, host, () => {
    console.log(`subq-snap listening on http://${host}:${port}`);
    if (!process.env.SUBQ_API_KEY) {
      console.error("subq-snap: warning: SUBQ_API_KEY is not set. /decide will fail until you set it.");
    }
    if (host === "127.0.0.1") {
      console.error(`subq-snap: local only (${DEFAULT_SERVICE_URL}). Change HOST to expose it on the network.`);
    }
  });

  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
