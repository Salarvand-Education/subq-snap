import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../server.js";

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function mockFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return responder(url, init);
  };
  fn.calls = calls;
  return fn;
}

async function startServer(options = {}) {
  const server = createServer({ apiKey: "test-key", quiet: true, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    fetchImpl: options.fetchImpl,
    close: () => new Promise((resolve) => server.close(resolve)),
    post: (path, body, raw = false) =>
      fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw ? body : JSON.stringify(body),
      }),
    get: (path, method = "GET") => fetch(base + path, { method }),
  };
}

test("GET /health reports status and key configuration", async () => {
  const s = await startServer({ fetchImpl: mockFetch(() => fakeResponse(500, {})), apiKey: "test-key" });
  try {
    const res = await s.get("/health");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.service, "subq-snap");
    assert.equal(body.api_key_configured, true);

    const res2 = await s.get("/nope");
    assert.equal(res2.status, 404);
    assert.equal((await res2.json()).error.code, "not_found");

    const res3 = await s.get("/decide");
    assert.equal(res3.status, 405);
    assert.equal(res3.headers.get("allow"), "POST");
  } finally {
    await s.close();
  }
});

test("POST /decide returns a choice decision from the mocked SubQ answer", async () => {
  const fetchImpl = mockFetch(() =>
    fakeResponse(200, {
      model: "subq-snap-1.3",
      answers: {
        decision: { type: "choice", choice: "ب", probabilities: { "الف": 0.12, "ب": 0.88 }, confidence: 0.76 },
      },
      usage: { input_tokens: 30, output_tokens: 0 },
    }),
  );
  const s = await startServer({ fetchImpl });
  try {
    const res = await s.post("/decide", {
      situation: "وضعیت تست",
      question: "کدام گزینه؟",
      options: ["الف", "ب"],
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, "choice");
    assert.equal(body.decision, "ب");
    assert.equal(body.probability, 0.88);
    assert.equal(body.confidence, 0.76);
    assert.deepEqual(body.probabilities, { "الف": 0.12, "ب": 0.88 });
    assert.ok(body.explanation.includes("ب"));

    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].url, "https://api.subq.ai/v1/systemone");
    const sent = fetchImpl.calls[0].body;
    assert.equal(sent.questions.decision.type, "choice");
    assert.deepEqual(sent.questions.decision.criteria, { "الف": null, "ب": null });
  } finally {
    await s.close();
  }
});

test("POST /decide returns a yes/no decision when options are omitted", async () => {
  const fetchImpl = mockFetch(() =>
    fakeResponse(200, { model: "subq-snap-1.3", answers: { decision: { type: "noul", noul: 0.2 } } }),
  );
  const s = await startServer({ fetchImpl });
  try {
    const res = await s.post("/decide", { situation: "s", question: "q?" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, "yes_no");
    assert.equal(body.decision, "no");
    assert.equal(body.answer, false);
    assert.equal(body.probability, 0.2);
    assert.ok(Math.abs(body.confidence - 0.8) < 1e-9);
    assert.equal(fetchImpl.calls[0].body.questions.decision.type, "noul");
  } finally {
    await s.close();
  }
});

test("POST /decide rejects bad input with 400 and never calls SubQ", async () => {
  const fetchImpl = mockFetch(() => fakeResponse(200, {}));
  const s = await startServer({ fetchImpl });
  try {
    const cases = [
      [{ question: "q" }, "invalid_request"],
      [{ situation: "s" }, "invalid_request"],
      [{ situation: "s", question: "q", options: ["one"] }, "invalid_options"],
      [{ situation: "s", question: "q", options: "ab" }, "invalid_options"],
    ];
    for (const [payload, code] of cases) {
      const res = await s.post("/decide", payload);
      assert.equal(res.status, 400, JSON.stringify(payload));
      const body = await res.json();
      assert.equal(body.error.code, code);
      assert.ok(body.error.message.length > 0);
    }
    const bad = await s.post("/decide", "{not json", true);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, "invalid_json");
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    await s.close();
  }
});

test("POST /decide maps upstream errors cleanly", async () => {
  let responder;
  const s = await startServer({ fetchImpl: (url, init) => responder(url, init) });
  try {
    responder = async () =>
      fakeResponse(401, { detail: { error_type: "authentication_error", message: "Invalid API key" } });
    let res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 401);
    let body = await res.json();
    assert.equal(body.error.code, "invalid_api_key");
    assert.match(body.error.message, /API key/);

    responder = async () =>
      fakeResponse(422, { detail: { error_type: "validation_error", message: "questions/decision: bad" } });
    res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 422);
    body = await res.json();
    assert.equal(body.error.code, "validation_error");
    assert.match(body.error.message, /questions\/decision: bad/);

    responder = async () => fakeResponse(529, { detail: { error_type: "overloaded_error", message: "busy" } });
    res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 502);
    body = await res.json();
    assert.equal(body.error.code, "upstream_unavailable");

    responder = async () => fakeResponse(429, { detail: { error_type: "rate_limit_error", message: "slow down" } });
    res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 429);
    body = await res.json();
    assert.equal(body.error.code, "rate_limited");

    responder = async () => fakeResponse(502, "<html>bad gateway</html>");
    res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "upstream_unavailable");
  } finally {
    await s.close();
  }
});

test("POST /decide returns 504 on timeout and 502 when SubQ is unreachable", async () => {
  const timeoutFetch = (url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
  let s = await startServer({ fetchImpl: timeoutFetch, timeoutMs: 30 });
  try {
    const res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 504);
    const body = await res.json();
    assert.equal(body.error.code, "timeout");
  } finally {
    await s.close();
  }

  s = await startServer({
    fetchImpl: async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.subq.ai") });
    },
  });
  try {
    const res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, "upstream_unreachable");
    assert.match(body.error.message, /ENOTFOUND/);
  } finally {
    await s.close();
  }
});

test("POST /decide returns missing_api_key when no key is configured", async () => {
  const s = await startServer({ apiKey: "", fetchImpl: mockFetch(() => fakeResponse(200, {})) });
  try {
    const res = await s.post("/decide", { situation: "s", question: "q" });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error.code, "missing_api_key");
    const health = await (await s.get("/health")).json();
    assert.equal(health.api_key_configured, false);
  } finally {
    await s.close();
  }
});
