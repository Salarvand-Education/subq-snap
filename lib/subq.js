// Shared logic for the subq-snap service, CLI and MCP server.
// Uses the SubQ Snap Decisions API: POST /v1/systemone

export const VERSION = "1.0.0";
export const DEFAULT_BASE_URL = "https://api.subq.ai/v1";
export const DEFAULT_MODEL = "subq-snap-1.3";
export const DEFAULT_TIMEOUT_MS = 15000;
export const DEFAULT_SERVICE_URL = "http://127.0.0.1:4107";

export class SnapError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = "SnapError";
    this.code = code;
    this.status = status;
  }
}

function fmt(n) {
  return String(Math.round(n * 1000) / 1000);
}

// Validate and clean the input of POST /decide and snap_decide.
export function normalizeInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new SnapError("invalid_request", "Request body must be a JSON object.", 400);
  }
  const { situation, question, options } = body;

  if (typeof situation !== "string" || situation.trim() === "") {
    throw new SnapError("invalid_request", 'Field "situation" must be a non-empty string.', 400);
  }
  if (typeof question !== "string" || question.trim() === "") {
    throw new SnapError("invalid_request", 'Field "question" must be a non-empty string.', 400);
  }

  let opts = null;
  if (options !== undefined && options !== null) {
    if (!Array.isArray(options)) {
      throw new SnapError(
        "invalid_options",
        'Field "options" must be an array of strings. Omit it for a yes/no question.',
        400,
      );
    }
    if (options.length < 2) {
      throw new SnapError(
        "invalid_options",
        'Field "options" needs at least 2 items. Omit it for a yes/no question.',
        400,
      );
    }
    if (options.length > 2500) {
      throw new SnapError("invalid_options", 'Field "options" can have at most 2500 items.', 400);
    }
    const seen = new Set();
    for (let i = 0; i < options.length; i++) {
      const o = options[i];
      if (typeof o !== "string" || o.trim() === "") {
        throw new SnapError("invalid_options", `options[${i}] must be a non-empty string.`, 400);
      }
      if (seen.has(o)) {
        throw new SnapError("invalid_options", `options[${i}] is a duplicate option: "${o}".`, 400);
      }
      seen.add(o);
    }
    opts = [...options];
  }

  return { situation: situation.trim(), question: question.trim(), options: opts };
}

// Map our simple input to the SubQ Decisions API request body.
export function buildSubqRequest(input, opts = {}) {
  const model = opts.model ?? DEFAULT_MODEL;
  const decision = input.options
    ? {
        type: "choice",
        instructions: input.question,
        criteria: Object.fromEntries(input.options.map((o) => [o, null])),
      }
    : { type: "noul", instructions: input.question };

  return {
    model,
    state: input.situation,
    questions: { decision },
    store: opts.store ?? false,
  };
}

// Map the SubQ "decision" answer to our flat, structured result.
export function normalizeAnswer(answer, { input, model, usage } = {}) {
  if (!answer || typeof answer !== "object") {
    throw new SnapError("invalid_response", "SubQ response has no decision answer.", 502);
  }
  const base = { model, ...(usage ? { usage } : {}) };
  const options = input?.options ?? null;

  if (options) {
    if (answer.type !== "choice" || typeof answer.choice !== "string") {
      throw new SnapError("invalid_response", "SubQ did not return a choice answer.", 502);
    }
    if (!options.includes(answer.choice)) {
      throw new SnapError("invalid_response", `SubQ chose an unknown option: "${answer.choice}".`, 502);
    }
    const probabilities = {};
    for (const o of options) {
      const p = answer.probabilities?.[o];
      probabilities[o] = typeof p === "number" && Number.isFinite(p) ? p : 0;
    }
    const probability = probabilities[answer.choice];
    const confidence =
      typeof answer.confidence === "number" && Number.isFinite(answer.confidence)
        ? answer.confidence
        : Math.max(...Object.values(probabilities));

    return {
      kind: "choice",
      decision: answer.choice,
      choice: answer.choice,
      probability,
      confidence,
      probabilities,
      ...base,
      explanation: `گزینه «${answer.choice}» انتخاب شد (احتمال ${fmt(probability)}، اطمینان ${fmt(confidence)}).`,
    };
  }

  if (answer.type !== "noul" || typeof answer.noul !== "number" || !Number.isFinite(answer.noul)) {
    throw new SnapError("invalid_response", "SubQ did not return a yes/no answer.", 502);
  }
  const p = Math.min(1, Math.max(0, answer.noul));
  const yes = p >= 0.5;
  const confidence = Math.max(p, 1 - p);

  return {
    kind: "yes_no",
    decision: yes ? "yes" : "no",
    answer: yes,
    probability: p,
    confidence,
    ...base,
    explanation: `پاسخ ${yes ? "بله" : "خیر"} است (احتمال بله ${fmt(p)}، اطمینان ${fmt(confidence)}).`,
  };
}

function upstreamError(status, data) {
  const detail = data && typeof data === "object" ? data.detail : undefined;
  const upstreamCode = detail && typeof detail === "object" ? detail.error_type : undefined;
  const upstreamMessage =
    detail && typeof detail === "object" && typeof detail.message === "string" ? detail.message : undefined;
  const suffix = upstreamMessage ? ` ${upstreamMessage}` : "";

  if (status === 401) {
    return new SnapError("invalid_api_key", `SubQ rejected the API key (HTTP 401).${suffix}`, 401);
  }
  if (status === 402) {
    return new SnapError("insufficient_credits", `The SubQ account is out of credits (HTTP 402).${suffix}`, 402);
  }
  if (status === 403) {
    return new SnapError("model_not_allowed", `The API key cannot use this model (HTTP 403).${suffix}`, 403);
  }
  if (status === 429) {
    return new SnapError(
      "rate_limited",
      `SubQ rate limit reached (HTTP 429).${suffix} Wait for Retry-After, then retry.`,
      429,
    );
  }
  if (status >= 500) {
    return new SnapError(
      "upstream_unavailable",
      `SubQ is temporarily unavailable (HTTP ${status}).${suffix}`,
      502,
    );
  }
  return new SnapError(
    upstreamCode || (status === 422 ? "validation_error" : "upstream_rejected_request"),
    upstreamMessage || `SubQ rejected the request (HTTP ${status}).`,
    status,
  );
}

// Call the SubQ Decisions API directly.
export async function decideDirect(input, opts = {}) {
  const clean = normalizeInput(input);

  const apiKey = opts.apiKey ?? process.env.SUBQ_API_KEY;
  if (!apiKey) {
    throw new SnapError(
      "missing_api_key",
      "SUBQ_API_KEY is not set. Set it in the environment before you start the service.",
      500,
    );
  }

  const baseUrl = String(opts.baseUrl ?? process.env.SUBQ_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = opts.model ?? process.env.SUBQ_SNAP_MODEL ?? DEFAULT_MODEL;
  const timeoutMs = Number(opts.timeoutMs ?? process.env.SUBQ_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const store = opts.store ?? process.env.SUBQ_STORE === "true";
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  const url = `${baseUrl}/systemone`;
  const body = buildSubqRequest(clean, { model, store });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) {
      throw new SnapError("timeout", `SubQ did not answer within ${timeoutMs} ms.`, 504);
    }
    const cause = err?.cause?.message ?? err?.message ?? String(err);
    throw new SnapError("upstream_unreachable", `Could not reach SubQ at ${url}: ${cause}`, 502);
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) throw upstreamError(res.status, data);
  if (!data || typeof data !== "object") {
    throw new SnapError("invalid_response", "SubQ returned a response that is not JSON.", 502);
  }
  const answer = data.answers?.decision;
  if (!answer) {
    throw new SnapError("invalid_response", "SubQ response has no answers.decision field.", 502);
  }
  return normalizeAnswer(answer, { input: clean, model: data.model ?? model, usage: data.usage });
}

// Call the local HTTP service (used by the CLI and the MCP server).
export async function decideViaService(input, opts = {}) {
  const base = String(
    opts.url ?? opts.serviceUrl ?? process.env.SNAP_SERVICE_URL ?? DEFAULT_SERVICE_URL,
  ).replace(/\/+$/, "");
  const url = `${base}/decide`;
  const timeoutMs = Number(opts.timeoutMs ?? process.env.SNAP_CLIENT_TIMEOUT_MS ?? 20000);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const payload = { situation: input.situation, question: input.question };
  if (input.options !== undefined && input.options !== null) payload.options = input.options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) {
      throw new SnapError("timeout", `The local subq-snap service did not answer within ${timeoutMs} ms.`, 504);
    }
    throw new SnapError(
      "service_unreachable",
      `Cannot reach the local subq-snap service at ${url}. Start it with "npm start" or set SNAP_MCP_DIRECT=1.`,
      502,
    );
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const e = data && typeof data === "object" ? data.error : undefined;
    throw new SnapError(
      e?.code || `http_${res.status}`,
      e?.message || `The local service returned HTTP ${res.status}.`,
      res.status,
    );
  }
  if (!data || typeof data !== "object") {
    throw new SnapError("invalid_response", "The local service returned invalid JSON.", 502);
  }
  return data;
}
