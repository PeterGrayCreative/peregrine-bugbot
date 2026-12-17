import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseEngineResult } from "../src/core/review-result.js";
import { verifyFindings } from "../src/core/verification.js";
import { createClaudeEngine } from "../src/engines/claude.js";
import { createCodexEngine } from "../src/engines/codex.js";
import type { EngineResult, Finding, ReviewContext } from "../src/types.js";
import { exec } from "../src/util/exec.js";

const diff = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-return old\n+return revised\n";
const context = (): ReviewContext => ({
  repoPath: resolve("."), diffPath: "", diffText: diff, baseRef: "HEAD", headRef: "HEAD", verify: true,
  config: JSON.parse(readFileSync("peregrine.config.json", "utf8")),
});
const finding = (title: string): Finding => ({
  file: "src/app.ts", startLine: 1, endLine: 1, severity: "medium", disposition: "fix-in-pr",
  category: "logic", title, invariant: "check-value", explanation: "The wrong value reaches the caller.",
  failurePath: "Pass an empty list.", confidence: 0.91,
});
const findings = ["first", "second", "third", "fourth", "fifth"].map(finding);
const comparisons = (...changes: string[]) => Object.fromEntries(changes.map((change, i) =>
  ["F" + (i + 1), { input: "empty list", before: "returns zero", after: "returns null", change, reason: "See the return expression." }]));
const final = (...changes: string[]) => ({ answer: { comparisons: comparisons(...changes) } });
const audit = (result: EngineResult) => (result.raw as {
  verification: { status: string; suppressed: { id: string; finding: Finding }[];
    comparisons: Record<string, { change: string }>; failure?: string; rounds: number };
}).verification;
const original = (count = 1): EngineResult => ({
  engine: "codex", status: "completed", findings: findings.slice(0, count),
  durationMs: 1, modelConfig: "discovery", usage: { inputTokens: 10 },
});

for (const runner of ["codex", "claude"] as const) {
  const engine = (run: typeof exec) => runner === "codex" ? createCodexEngine(run) : createClaudeEngine(run);
  const respond = (args: string[], value: unknown) => {
    if (runner === "codex") writeFileSync(args[args.indexOf("--output-last-message") + 1]!, JSON.stringify(value));
    return {
      stdout: JSON.stringify({ type: "turn.completed", structured_output: value, num_turns: 3, total_cost_usd: 0.25,
        usage: { input_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3 } }),
      code: 0, stderr: "", timedOut: false,
    };
  };

  test(runner + " verifies only the frozen list, keeps uncertain reports and accounts for both stages", async () => {
    const ctx = context();
    const calls: Array<{ args: string[]; cwd?: string; stdin?: string }> = [];
    const review = await engine(async (_, args, options) => {
      calls.push({ args, cwd: options?.cwd, stdin: options?.stdin });
      return respond(args, calls.length === 1 ? { status: "completed", limitations: [], findings }
        : final("introduced", "pre_existing", "disproved", "newly_exposed", "unresolved"));
    }).review(ctx);
    assert.equal(calls.length, 2);
    const second = calls[1]!;
    assert.notEqual(second.cwd, ctx.repoPath);
    const value = (flag: string) => second.args[second.args.indexOf(flag) + 1]!;
    assert.equal(value("--model"), ctx.config.runners[runner].investigationModel);
    const prompt = runner === "codex" ? second.stdin! : value("-p");
    assert.match(prompt, /same concrete input/);
    assert.match(prompt, /"id":"F5"/);
    assert.match(prompt, /return revised/);
    assert.doesNotMatch(prompt, /"confidence"|"severity"|"disposition"|"invariant"/);
    if (runner === "codex") {
      assert.ok(second.args.includes('model_reasoning_effort="medium"'));
      assert.ok(second.args.includes("shell_tool") && second.args.includes("unified_exec"));
    } else {
      assert.equal(value("--tools"), "");
      assert.ok(!second.args.includes("--plugin-dir"));
      assert.equal(value("--max-turns"), "37");
      assert.equal(value("--max-budget-usd"), "2.75");
      assert.equal(value("--effort"), "medium");
      assert.equal(review.usage.costUsd, 0.5);
    }
    const saved = parseEngineResult(JSON.parse(JSON.stringify(review)));
    assert.deepEqual(saved.findings, [findings[0], findings[3], findings[4]]);
    assert.deepEqual(audit(saved).suppressed, [{ id: "F2", finding: findings[1] }, { id: "F3", finding: findings[2] }]);
    assert.equal(audit(saved).status, "completed");
    assert.equal(saved.usage.inputTokens, 22);
    assert.equal(saved.usage.outputTokens, 6);
  });

  test(runner + " skips empty reviews and rejects classic verification before provider work", async () => {
    let calls = 0;
    const ctx = context();
    const reviewer = engine(async (_, args) => {
      calls++;
      return respond(args, { status: "completed", limitations: [], findings: [] });
    });
    const clean = await reviewer.review(ctx);
    assert.equal(clean.status, "clean");
    assert.equal(audit(clean), undefined);
    ctx.config.runners[runner].investigationPromptMode = "legacy";
    await assert.rejects(reviewer.review(ctx), /--verify requires/);
    assert.equal(calls, 1);
  });

  test(runner + " verification errors retain original findings and never retry", async () => {
    let calls = 0;
    const review = await engine(async (_, args) => {
      if (++calls === 1) return respond(args, { status: "completed", limitations: [], findings });
      return { stdout: "", stderr: "verification failed", code: 1, timedOut: false };
    }).review(context());
    assert.equal(calls, 2);
    assert.deepEqual(review.findings, findings);
    assert.equal(audit(review).status, "incomplete");
    assert.equal(review.usage.costUsd, undefined);
    assert.equal(review.status, "completed");
  });
}

test("invalid, incomplete, extra and sensitive verdicts cannot suppress findings", async () => {
  const { F1 } = comparisons("pre_existing");
  for (const output of [null, final(), final("pre_existing", "disproved"), final("refuted"),
    { answer: { comparisons: { F1: { ...F1, after: "unknown" } } } },
    { answer: { comparisons: { F1: { ...F1, input: "...", before: "...", after: "...", reason: "..." } } } },
    { answer: { comparisons: { F1: { ...F1, before: "Unknown because the original function is unavailable",
      after: "Unknown because the revised function is unavailable", reason: "Insufficient evidence to compare." } } } },
    { answer: { comparisons: { F1: { ...F1, change: "disproved", reason: "I cannot determine if this changed." } } } },
    { answer: { comparisons: { F1: { ...F1, title: "replacement" } } } },
    { answer: { comparisons: { F1: { ...F1, reason: "token=abcd123456789012" } } } },
    { answer: { queries: Array(5).fill({}) } }]) {
    const result = await verifyFindings(context(), original(), Date.now(), async () => ({ output, usage: { inputTokens: 8, outputTokens: 1 } }));
    assert.deepEqual(result.findings, original().findings);
    assert.equal(audit(result).status, "incomplete");
    assert.equal(result.usage.inputTokens, 18);
    assert.doesNotMatch(JSON.stringify(result), /abcd123456789012/);
  }
});

test("one lookup batch, one anchored clarification and a final answer with no more queries", async () => {
  const range = { path: "src/types.ts", start: 1, end: 2, search: "" };
  const target = { ...range, claim: "F1", revision: "head", anchor: "return revised", missing: "What does the caller return?" };
  for (const [request, allowed] of [
    [{ ...target, start: 3, end: 5 }, true], [{ ...target, revision: "base" }, true],
    [target, false], [{ ...target, end: 130 }, false], [{ ...target, path: "missing-file" }, false],
    [{ ...target, anchor: "src/app.ts", start: 3, end: 4 }, false],
    [{ ...target, search: "import type", start: 0, end: 0 }, false],
  ] as const) {
    const prompts: string[] = [];
    const result = await verifyFindings(context(), original(2), Date.now(), async ({ round, prompt, schema }) => {
      prompts.push(prompt + "\n" + schema);
      const output = round === 1 ? { answer: { queries: [range] } }
        : round === 2 ? { answer: request } : final("pre_existing", "disproved");
      return { output, usage: { inputTokens: 10, outputTokens: 1 } };
    });
    assert.equal(prompts.length, 3);
    assert.match(prompts[1]!, /RunFailureKind/);
    assert.match(prompts[2]!, /Final comparisons only/);
    assert.doesNotMatch(prompts[2]!.split("\n").at(-1)!, /queries|anchor/);
    assert.equal(result.usage.inputTokens, 40);
    assert.equal(audit(result).comparisons.F1!.change, allowed ? "pre_existing" : "unresolved");
    assert.deepEqual(result.findings, allowed ? [] : [findings[0]]);
    assert.equal(result.status, allowed ? "clean" : "completed");
  }
});

test("a targeted lookup must add evidence beyond the diff on that revision", async () => {
  const quoted = diff.replace(/([ab])\/src\/app\.ts/g, '"$1/src/caf\\303\\251.ts"');
  const cases = [
    ["src/app.ts", diff],
    ["src/app.ts", diff.replaceAll("return ", "\uFEFFreturn ")],
    ["src/café.ts", quoted],
    ["src/app.ts", diff.replaceAll("\n", "\r\n")],
    ["src/app.ts", diff.replace(/[ab]\/src\//g, "src/")],
    ["src/app.ts", diff.replace("--- a/", "--- from/").replace("+++ b/", "+++ to/")],
    ["src/app.ts", diff.replace("--- a/", "--- old:").replace("+++ b/", "+++ new:")],
    ["src/app.ts", diff.replace("--- a/", "--- a/old/").replace("+++ b/", "+++ b/new/")],
  ] as const;
  for (const [path, diffText] of cases) for (const revision of ["base", "head"]) {
    const query = { path, start: 1, end: 1, search: "" };
    const result = await verifyFindings({ ...context(), diffText }, original(2), Date.now(), async ({ round }) => {
      const output = round === 1 ? { answer: { queries: [{ ...query, path: "other.ts" }] } }
        : round === 2 ? { answer: { ...query, revision, claim: "F1", anchor: "return revised", missing: "Which value is returned?" } }
          : final("pre_existing", "disproved");
      return { output, usage: { inputTokens: 10, outputTokens: 5 } };
    }, async (request, side) => [{
      path: request.path, line: 1, text: side === "head" ? "return revised" : "return old",
    }]);
    assert.deepEqual(result.findings, [findings[0]]);
    assert.equal(audit(result).comparisons.F1!.change, "unresolved");
  }
});

test("Git hunk coordinates handle omitted blank context, asymmetric counts and multiple hunks", async () => {
  const diffText = [
    "diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts",
    "@@ -1,2 +1,3 @@", "", "-return old", "+log()", "+return revised",
    "@@ -20,0 +22 @@", "+added", "",
  ].join("\n");
  for (const [revision, line, fresh] of [
    ["base", 2, false], ["head", 3, false], ["base", 3, true], ["head", 4, true],
    ["base", 20, true], ["head", 22, false], ["head", 23, true],
  ] as const) {
    const query = { path: "src/app.ts", start: line, end: line, search: "" };
    const result = await verifyFindings({ ...context(), diffText }, original(), Date.now(), async ({ round }) => {
      const output = round === 1 ? { answer: { queries: [{ ...query, path: "other.ts" }] } }
        : round === 2 ? { answer: { ...query, revision, claim: "F1", anchor: "return revised", missing: "Which value is returned?" } }
          : final("disproved");
      return { output, usage: { inputTokens: 10, outputTokens: 5 } };
    }, async request => [{ path: request.path, line, text: "nonempty source" }]);
    assert.equal(audit(result).comparisons.F1!.change, fresh ? "disproved" : "unresolved");
  }
});

test("a Claude verifier setup failure retains the completed discovery", async () => {
  const previous = process.env.TMPDIR;
  let calls = 0;
  try {
    const result = await createClaudeEngine(async () => {
      calls++;
      process.env.TMPDIR = "/dev/null";
      const structured_output = { status: "completed", limitations: [], findings };
      return { stdout: JSON.stringify({ structured_output, num_turns: 1, total_cost_usd: 0.2 }),
        stderr: "", timedOut: false, code: 0 };
    }).review(context());
    assert.equal(calls, 1);
    assert.equal(audit(result).status, "incomplete");
    assert.deepEqual(result.findings, findings);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test("a verifier cannot suppress after an unexpected tool invocation", async () => {
  for (const name of ["command_execution", "web_search", "mcp_tool_call"]) {
    let calls = 0;
    const result = await createCodexEngine(async (_, args) => {
      const output = ++calls === 1 ? { status: "completed", limitations: [], findings: findings.slice(0, 1) }
        : final("pre_existing");
      writeFileSync(args[args.indexOf("--output-last-message") + 1]!, JSON.stringify(output));
      const item = { id: "tool", type: name };
      const events: unknown[] = calls === 1 ? [] : [{ type: "item.started", item }, { type: "item.completed", item }];
      events.push({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
      return { stdout: events.map(event => JSON.stringify(event)).join("\n"), code: 0, timedOut: false, stderr: "" };
    }).review(context());
    assert.equal(calls, 2);
    assert.equal(audit(result).status, "incomplete");
    assert.deepEqual(result.findings, [findings[0]]);
  }
});

test("Claude structured output is allowed but external verification tools are refused", async () => {
  for (const name of ["structuredoutput", "read"]) {
    const usage = { provider: "anthropic" as const, turns: 1, inputTokens: 10, outputTokens: 2, costSource: "provider" as const, costUsd: 0.25 };
    const result = await verifyFindings(context(), { ...original(), engine: "claude", usage }, Date.now(),
      async () => ({ output: final("disproved"), usage: { ...usage, toolCalls: 1, toolCallsByType: { [name]: 1 } } }));
    assert.equal(result.findings.length, name === "structuredoutput" ? 0 : 1);
  }
});

test("Claude rejects reported verification tools even outside ordinary tool telemetry", async () => {
  for (const [extra, allowed] of [
    [{ usage: { server_tool_use: { web_search_requests: 1 } } }, false],
    [{ modelUsage: { opus: { webSearchRequests: 1 } } }, false],
    [{ messages: [{ content: [{ type: "server_tool_use", name: "web_search" }] }] }, false],
    [{ events: [{ type: "tool_use", name: "Read" }] }, false],
    [{ usage: { server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } },
      modelUsage: { opus: { webSearchRequests: 0 } },
      messages: [{ type: "tool_use", id: "one", name: "StructuredOutput" }] }, true],
  ] as const) {
    let calls = 0;
    const result = await createClaudeEngine(async () => {
      const discovery = ++calls === 1;
      const detail: { usage?: object } & Record<string, unknown> = discovery ? {} : extra;
      const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0, ...detail.usage };
      const structured_output = discovery ? { status: "completed", limitations: [], findings: findings.slice(0, 1) }
        : final("pre_existing");
      return { stdout: JSON.stringify({ ...detail, usage, structured_output, num_turns: 1, total_cost_usd: 0.25 }),
        code: 0, stderr: "", timedOut: false };
    }).review(context());
    assert.equal(calls, 2);
    assert.equal(audit(result).status, allowed ? "completed" : "incomplete");
    assert.equal(result.findings.length, allowed ? 0 : 1);
    assert.equal(result.usage.costUsd, 0.5);
  }
});

test("an early verifier exit cannot crash the runner or discard discovery", async () => {
  const review = await createCodexEngine(async (_, args, options) => {
    if (args.includes("shell_tool")) return exec(process.execPath, ["-e", "process.exit(1)"], options);
    writeFileSync(args[args.indexOf("--output-last-message") + 1]!, JSON.stringify({
      status: "completed", limitations: [], findings,
    }));
    return { stdout: '{"type":"turn.completed"}', code: 0, timedOut: false, stderr: "" };
  }).review({ ...context(), diffText: "+".repeat(99_000) });
  assert.deepEqual(review.findings, findings);
  assert.equal(audit(review).failure, "provider");

  // Exceed the OS pipe buffer even on hosts where a normal prompt fits.
  const result = await exec(process.execPath, ["-e", "process.exit(0)"], { stdin: "x".repeat(4_000_000) });
  assert.notEqual(result.code, 0);
});

test("only a valid final answer is accepted after the two source requests", async () => {
  const query = { path: "src/types.ts", start: 1, end: 1, search: "" };
  const requests = [
    { queries: [query] },
    { ...query, claim: "F1", revision: "base", anchor: "return revised", missing: "What does the caller return?" },
    { queries: [query] },
  ];
  let calls = 0;
  const result = await verifyFindings(context(), original(), Date.now(), async () => ({
    output: { answer: requests[calls++] }, usage: { inputTokens: 2, outputTokens: 1 },
  }));
  assert.equal(calls, 3);
  assert.equal(audit(result).status, "incomplete");
  assert.deepEqual(result.findings, original().findings);
});

test("verification observes Claude's remaining spend and turn limits and the shared deadline", async () => {
  for (const usage of [{}, { costUsd: 3, turns: 1 }, { costUsd: 0, turns: 40 }]) {
    let calls = 0;
    const result = await verifyFindings(context(), { ...original(), engine: "claude",
      usage: { ...usage, costSource: "provider" } }, Date.now(), async () => { calls++; throw Error(); });
    assert.equal(calls, 0);
    assert.equal(audit(result).status, "incomplete");
  }
  const result = await verifyFindings(context(), original(), 1, async () => { throw Error(); });
  assert.equal(audit(result).failure, "timeout");
});

test("quoted credentials and oversized inputs skip verification without losing discovery", async () => {
  const ctx = context();
  const initial = { ...original(), raw: { mode: "lite", investigation: { output: "x".repeat(199_900) } } };
  for (const diffText of ['+password = "abc1234567890"', "+/Users/synthetic/project", "+".repeat(110_000)]) {
    let calls = 0;
    const result = await verifyFindings({ ...ctx, diffText }, initial, Date.now(), async () => {
      calls++;
      throw Error();
    });
    assert.equal(calls, 0);
    assert.equal(audit(result).status, "incomplete");
    assert.deepEqual(parseEngineResult(JSON.parse(JSON.stringify(result))).findings, initial.findings);
  }
});

test("missing or malformed final accounting never removes a finding", async () => {
  for (const engine of ["claude", "codex"] as const) {
    const usage = { provider: engine === "claude" ? "anthropic" as const : "openai" as const,
      inputTokens: 10, outputTokens: 2, turns: 1, costSource: "provider" as const, costUsd: 1 };
    for (const invalid of [{}, { ...usage, malformed: ["costUsd" as const] }, { ...usage, costUsd: -1 }]) {
      const result = await verifyFindings(context(), { ...original(), engine, usage }, Date.now(),
        async () => ({ output: final("disproved"), usage: invalid }));
      assert.deepEqual(result.findings, original().findings);
      assert.equal(audit(result).status, "incomplete");
    }
  }
});

test("review CLI only applies the verifier when explicitly requested", t => {
  const dir = mkdtempSync(join(tmpdir(), "peregrine-cli-verify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const arg = flag => process.argv[process.argv.indexOf(flag)+1];',
    'const verify = process.argv.includes("shell_tool");',
    'fs.writeFileSync(arg("--output-last-message"), JSON.stringify(verify ? ' + JSON.stringify(final("pre_existing"))
      + ' : ' + JSON.stringify({ status: "completed", limitations: [], findings: findings.slice(0, 1) }) + '));',
    'console.log(JSON.stringify({type: "turn.completed", usage: {input_tokens: 5, output_tokens: 1}}));',
  ];
  writeFileSync(join(dir, "codex"), script.join("\n"), { mode: 0o755 });
  const input = join(dir, "review.diff");
  const output = join(dir, "result.json");
  writeFileSync(input, diff);
  for (const verify of [false, true]) {
    const log = execFileSync(process.execPath, ["--import", "tsx", "src/index.ts", "review", "--runner", "codex",
      "--repo", dir, "--diff", input, "--output", output, ...(verify ? ["--verify"] : [])],
    { env: { PATH: dir + ":" + process.env.PATH, HOME: dir }, encoding: "utf8" });
    const result = parseEngineResult(JSON.parse(readFileSync(output, "utf8")));
    assert.equal(result.findings.length, verify ? 0 : 1);
    assert.equal(result.usage.inputTokens, verify ? 10 : 5);
    assert.equal(log.includes("1 suppressed"), verify);
  }
});
