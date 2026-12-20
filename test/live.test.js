// Optional live test. Runs only when SUBQ_API_KEY is set.
// It makes one real request to SubQ and costs a few tokens.
import test from "node:test";
import assert from "node:assert/strict";
import { decideDirect } from "../lib/subq.js";

const hasKey = Boolean(process.env.SUBQ_API_KEY);

test("live: yes/no decision against SubQ", { skip: !hasKey && "SUBQ_API_KEY is not set" }, async () => {
  const out = await decideDirect({
    situation: "It is noon on a clear summer day. The sun is up and the sky is blue.",
    question: "Is it daytime?",
  });
  assert.equal(out.kind, "yes_no");
  assert.equal(out.decision, "yes");
  assert.ok(out.probability >= 0 && out.probability <= 1);
  assert.ok(out.confidence >= 0.5 && out.confidence <= 1);
  assert.ok(out.model);
});

test("live: choice decision against SubQ", { skip: !hasKey && "SUBQ_API_KEY is not set" }, async () => {
  const out = await decideDirect({
    situation: "I need to know what text is inside many files in a large folder on my computer.",
    question: "Which tool should I use first?",
    options: ["grep", "glob", "web search"],
  });
  assert.equal(out.kind, "choice");
  assert.ok(["grep", "glob", "web search"].includes(out.decision));
  assert.ok(out.probability >= 0 && out.probability <= 1);
  assert.ok(out.confidence >= 0 && out.confidence <= 1);
  assert.deepEqual(Object.keys(out.probabilities), ["grep", "glob", "web search"]);
});
