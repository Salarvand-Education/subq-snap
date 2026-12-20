#!/usr/bin/env node
// Quick CLI: snap "سوال" --options "الف" "ب" --situation "شرح وضعیت"
import { pathToFileURL } from "node:url";
import { VERSION, SnapError, decideDirect, decideViaService } from "./lib/subq.js";

const HELP = `subq-snap CLI ${VERSION}

Usage:
  snap "question" [--options "A" "B" ...] [--situation "text"] [--json] [--direct] [--url URL]

Options:
  --options, -o    2 or more options for a choice question. Omit for a yes/no question.
  --situation, -s  Text that describes the situation. Defaults to the question text.
  --json           Print the full JSON result instead of the short summary.
  --direct         Call the SubQ API directly instead of the local HTTP service.
  --url URL        Local service URL. Default: $SNAP_SERVICE_URL or http://127.0.0.1:4107
  --help, -h       Show this help.
  --version, -v    Show the version.

Reads SUBQ_API_KEY from the environment for --direct, or for the service when started with npm start.
`;

export function parseArgs(argv) {
  const out = { question: null, options: null, situation: null, json: false, direct: false, url: null, help: false, version: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--version" || a === "-v") out.version = true;
    else if (a === "--json") out.json = true;
    else if (a === "--direct") out.direct = true;
    else if (a === "--url") {
      out.url = argv[++i];
      if (!out.url) throw new SnapError("invalid_args", "--url needs a value.", 400);
    } else if (a === "--situation" || a === "-s") {
      out.situation = argv[++i];
      if (out.situation === undefined) throw new SnapError("invalid_args", "--situation needs a value.", 400);
    } else if (a === "--options" || a === "-o") {
      if (!out.options) out.options = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out.options.push(argv[++i]);
    } else if (a.startsWith("--")) {
      throw new SnapError("invalid_args", `Unknown flag: ${a}`, 400);
    } else {
      positional.push(a);
    }
  }
  out.question = positional.join(" ").trim() || null;
  return out;
}

function printSummary(r) {
  if (r.kind === "choice") {
    console.log(`decision: ${r.decision}`);
    console.log(`probability: ${r.probability}`);
    console.log(`confidence: ${r.confidence}`);
    console.log("probabilities:");
    for (const [name, p] of Object.entries(r.probabilities ?? {})) console.log(`  ${name}: ${p}`);
  } else {
    console.log(`decision: ${r.decision} (${r.answer ? "yes" : "no"})`);
    console.log(`probability(yes): ${r.probability}`);
    console.log(`confidence: ${r.confidence}`);
  }
  console.log(`explanation: ${r.explanation}`);
  if (r.model) console.log(`model: ${r.model}`);
}

export async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    console.log(VERSION);
    return 0;
  }
  if (!args.question) {
    throw new SnapError("invalid_args", 'A question is required. Example: snap "Should I run the tests now?"', 400);
  }
  const payload = {
    situation: args.situation ?? args.question,
    question: args.question,
  };
  if (args.options) payload.options = args.options;

  const result = args.direct
    ? await decideDirect(payload)
    : await decideViaService(payload, { url: args.url ?? undefined });

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printSummary(result);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      if (err instanceof SnapError) {
        console.error(`snap error (${err.code}): ${err.message}`);
        process.exitCode = 1;
      } else {
        console.error(`snap error: ${err?.stack ?? err}`);
        process.exitCode = 1;
      }
    });
}
