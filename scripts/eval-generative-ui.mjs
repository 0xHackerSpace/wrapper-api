// Runs the fixed prompts in tests/fixtures/generative-ui-prompts.json against
// POST /v1/generative-ui and checks each output against the component catalog
// (issue #30, ADR 0030). Exit code: 0 all ok, 1 some output breaks the
// catalog, 2 missing or rejected token, 3 none broke it but some prompts were not evaluated.
//
//   WRAPPER_TOKEN=<JWT with ai:generate> node scripts/eval-generative-ui.mjs
//
// WRAPPER_AI_URL overrides the base URL (default: dev). The endpoint allows 10
// requests per 60 s per user, so keep the fixture list at 10 prompts or fewer.
import fs from "node:fs";
import { checkOpenUi } from "./lib/openui-check.mjs";

const token = process.env.WRAPPER_TOKEN;
if (!token) {
  console.error("WRAPPER_TOKEN is not set: export a JWT with ai:generate (Admin) from the auth worker /login.");
  process.exit(2);
}
const baseUrl = process.env.WRAPPER_AI_URL ?? "https://dev-ai.0xhackerspace.workers.dev";
const prompts = JSON.parse(fs.readFileSync(new URL("../tests/fixtures/generative-ui-prompts.json", import.meta.url)));

let failed = 0;
let skipped = 0;
for (const [i, prompt] of prompts.entries()) {
  const label = `[${i + 1}/${prompts.length}] ${prompt}`;
  let output;
  try {
    const response = await fetch(`${baseUrl}/v1/generative-ui`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(120_000),
    });
    if (response.status === 401 || response.status === 403) {
      console.error(`HTTP ${response.status}: WRAPPER_TOKEN is expired, invalid or lacks ai:generate.`);
      process.exit(2);
    }
    if (!response.ok) {
      // 429 (our limit or the free model's) or a provider error: not a catalog result.
      console.log(`SKIP ${label}\n  HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      skipped++;
      continue;
    }
    output = await response.text();
  } catch (error) {
    console.log(`SKIP ${label}\n  request failed or timed out: ${error.message}`);
    skipped++;
    continue;
  }

  const errors = checkOpenUi(output);
  if (errors.length) {
    failed++;
    console.log(`FAIL ${label}\n${errors.map((error) => `  - ${error}`).join("\n")}\n  --- output ---\n${output}\n  --------------`);
  } else {
    console.log(`OK   ${label}`);
  }
}

console.log(`\n${prompts.length - failed - skipped} ok, ${failed} failed, ${skipped} not evaluated`);
process.exit(failed ? 1 : skipped ? 3 : 0);
