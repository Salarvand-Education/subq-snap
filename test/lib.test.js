import test from "node:test";
import assert from "node:assert/strict";
import {
  SnapError,
  buildSubqRequest,
  decideDirect,
  normalizeAnswer,
  normalizeInput,
} from "../lib/subq.js";

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("normalizeInput accepts a yes/no input without options", () => {
  const out = normalizeInput({ situation: "  tests fail on main  ", question: " Should I fix main first? " });
  assert.deepEqual(out, { situation: "tests fail on main", question: "Should I fix main first?", options: null });
});

test("normalizeInput accepts a choice input", () => {
  const out = normalizeInput({ situation: "s", question: "q", options: ["الف", "ب"] });
  assert.deepEqual(out.options, ["الف", "ب"]);
});

test("normalizeInput rejects bad input", () => {
  assert.throws(() => normalizeInput(null), (e) => e instanceof SnapError && e.code === "invalid_request" && e.status === 400);
  assert.throws(() => normalizeInput({ situation: "", question: "q" }), /situation/);
  assert.throws(() => normalizeInput({ situation: "s", question: "  " }), /question/);
  assert.throws(() => normalizeInput({ situation: "s", question: "q", options: "a" }), /options/);
  assert.throws(() => normalizeInput({ situation: "s", question: "q", options: ["only"] }), /at least 2/);
  assert.throws(() => normalizeInput({ situation: "s", question: "q", options: ["a", "a"] }), /duplicate/);
  assert.throws(() => normalizeInput({ situation: "s", question: "q", options: ["a", ""] }), /non-empty/);
  assert.throws(() => normalizeInput({ situation: "s", question: "q", options: ["a", 3] }), /non-empty/);
});

test("buildSubqRequest builds a noul question for yes/no", () => {
  const body = buildSubqRequest({ situation: "state", question: "Is it safe?", options: null }, { model: "subq-snap-1.3" });
  assert.deepEqual(body, {
    model: "subq-snap-1.3",
    state: "state",
    questions: { decision: { type: "noul", instructions: "Is it safe?" } },
    store: false,
  });
});

test("buildSubqRequest builds a choice question with null descriptions", () => {
  const body = buildSubqRequest(
    { situation: "state", question: "Which tool?", options: ["grep", "glob"] },
    { model: "subq-snap-latest", store: true },
  );
  assert.equal(body.questions.decision.type, "choice");
  assert.deepEqual(body.questions.decision.criteria, { grep: null, glob: null });
  assert.equal(body.store, true);
});

test("normalizeAnswer maps a choice answer", () => {
  const input = { options: ["grep", "glob"] };
  const out = normalizeAnswer(
    { type: "choice", choice: "glob", probabilities: { grep: 0.1, glob: 0.9 }, confidence: 0.8 },
    { input, model: "subq-snap-1.3", usage: { input_tokens: 20, output_tokens: 0 } },
  );
  assert.equal(out.kind, "choice");
  assert.equal(out.decision, "glob");
  assert.equal(out.choice, "glob");
  assert.equal(out.probability, 0.9);
  assert.equal(out.confidence, 0.8);
  assert.deepEqual(out.probabilities, { grep: 0.1, glob: 0.9 });
  assert.equal(out.model, "subq-snap-1.3");
  assert.match(out.explanation, /glob/);
});

test("normalizeAnswer maps a noul answer", () => {
  const yes = normalizeAnswer({ type: "noul", noul: 0.92 }, { input: { options: null } });
  assert.equal(yes.kind, "yes_no");
  assert.equal(yes.answer, true);
  assert.equal(yes.decision, "yes");
  assert.equal(yes.probability, 0.92);
  assert.equal(yes.confidence, 0.92);

  const no = normalizeAnswer({ type: "noul", noul: 0.3 }, { input: { options: null } });
  assert.equal(no.answer, false);
  assert.equal(no.decision, "no");
  assert.equal(no.probability, 0.3);
  assert.equal(no.confidence, 0.7);
});

test("normalizeAnswer rejects an unknown option or wrong type", () => {
  assert.throws(() => normalizeAnswer({ type: "choice", choice: "other", probabilities: {} }, { input: { options: ["a", "b"] } }), /unknown option/);
  assert.throws(() => normalizeAnswer({ type: "noul", noul: 0.5 }, { input: { options: ["a", "b"] } }), /choice answer/);
  assert.throws(() => normalizeAnswer({ type: "choice", choice: "a", probabilities: {} }, { input: { options: null } }), /yes\/no answer/);
  assert.throws(() => normalizeAnswer(null, { input: { options: null } }), /no decision answer/);
});

test("decideDirect sends the documented SubQ request and returns the mapped result", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return fakeResponse(200, {
      model: "subq-snap-1.3",
      answers: { decision: { type: "noul", noul: 0.81 } },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
  };
  const out = await decideDirect(
    { situation: "The build passes.", question: "Can I merge?" },
    { apiKey: "test-key", fetchImpl, model: "subq-snap-1.3" },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.subq.ai/v1/systemone");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer test-key");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, "subq-snap-1.3");
  assert.equal(sent.state, "The build passes.");
  assert.equal(sent.questions.decision.type, "noul");
  assert.equal(out.decision, "yes");
  assert.equal(out.probability, 0.81);

  await assert.rejects(
    () => decideDirect({ situation: "s", question: "q" }, { apiKey: "k", fetchImpl: async () => fakeResponse(200, { model: "x" }) }),
    (e) => e instanceof SnapError && e.code === "invalid_response",
  );
});

test("decideDirect needs an API key", async () => {
  const old = process.env.SUBQ_API_KEY;
  delete process.env.SUBQ_API_KEY;
  try {
    await assert.rejects(
      () => decideDirect({ situation: "s", question: "q" }, { apiKey: undefined }),
      (e) => e instanceof SnapError && e.code === "missing_api_key" && e.status === 500,
    );
  } finally {
    if (old !== undefined) process.env.SUBQ_API_KEY = old;
  }
});
