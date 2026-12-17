import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertNoSecrets } from "../security/secrets.js";
import type { EngineResult, ReviewContext, Usage } from "../types.js";
import { decodeGitPath } from "./manifest.js";
import { bundledSkillDir } from "./paths.js";
import { buildEngineResult } from "./review-result.js";
import { RunFailureError, runFailureKind, runFailureTelemetry } from "./run-failure.js";
import { combineUsage, parseUsage } from "./telemetry.js";
import { verificationSource, type SourceQuery } from "./verification-source.js";

const changes = ["introduced", "newly_exposed", "pre_existing", "disproved", "unresolved"] as const;
type Comparison = {
  input: string; before: string; after: string; reason: string; change: typeof changes[number];
};
const closed = (properties: Record<string, unknown>) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const string = { type: "string" };
const integer = { type: "integer" };
const query = { path: string, start: integer, end: integer, search: string };
const comparison = closed({
  input: string, before: string, after: string, reason: string, change: { type: "string", enum: changes },
});

function responseSchema(ids: string[], round: number) {
  const final = closed({ comparisons: closed(Object.fromEntries(ids.map(id => [id, comparison]))) });
  const lookup = round === 1
    ? closed({ queries: { type: "array", items: closed(query) } })
    : closed({ claim: { type: "string", enum: ids }, missing: string, anchor: string,
      revision: { type: "string", enum: ["base", "head"] }, ...query });
  return JSON.stringify(closed({ answer: round === 3 ? final : { anyOf: [final, lookup] } }));
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function bounded(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.trim() === value && value.length >= min && value.length <= max;
}

function parseComparisons(ids: string[], raw: unknown, gap?: string): Record<string, Comparison> {
  if (!exact(raw, ids)) throw new Error("Missing or unexpected finding ID");
  const missing = /^(?:unknown|unclear|unavailable|n\/?a|\?+|not (?:shown|available|known|provided|verified|applicable)|missing|none|[-–—]+)[.!]?$/iu;
  const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
  // A suppressing label alone is insufficient when the comparison explicitly
  // disclaims the evidence or contains only placeholders.
  const lacksEvidence = (text: string) => /^[.?!…_\s\-–—]+$/u.test(text)
    || /^(?:unknown|unclear|unavailable|unresolved|uncertain|undetermined|inconclusive|not (?:shown|available|known|provided|verified))\b/iu.test(text)
    || /\b(?:(?:insufficient|not enough) (?:evidence|information|context)|(?:cannot|can't|unable to|could not) (?:determine|verify|establish|confirm|compare))\b/iu.test(text);
  return Object.fromEntries(ids.map(id => {
    const item = raw[id];
    if (!exact(item, comparison.required)) throw new Error("Invalid comparison fields");
    const { input, before, after, reason, change } = item;
    if (!bounded(input, 1, 400) || !bounded(before, 1, 400) || !bounded(after, 1, 400) || !bounded(reason, 1, 400)
        || !changes.some(value => value === change) || missing.test(normalize(input)) || missing.test(normalize(reason))
        || (change !== "unresolved" && (missing.test(normalize(before)) || missing.test(normalize(after))))
        || ((change === "pre_existing" || change === "disproved")
          && (!/[\p{L}\p{N}]/u.test(reason)
            || [input, before, after, reason].some(text => lacksEvidence(normalize(text)))
            || new Set([input, before, after, reason].map(normalize)).size === 1))
        || ((change === "introduced" || change === "newly_exposed") && normalize(before) === normalize(after))) {
      throw new Error("Incomplete comparison");
    }
    return [id, id === gap
      ? { input, before, after, change: "unresolved", reason: "Targeted lookup did not establish the missing fact." }
      : item as Comparison];
  }));
}

type Reader = Awaited<ReturnType<typeof verificationSource>>;
type Row = { path: string; line: number; text: string };

async function lookup(read: Reader, q: unknown, bytes: number, target?: "head" | "base") {
  const unavailable = { status: "unavailable", rows: [] as Row[] };
  if (!exact(q, Object.keys(query)) || !bounded(q.path, target ? 1 : 0, 500) || !bounded(q.search, 0, 160)
      || !Number.isSafeInteger(q.start) || !Number.isSafeInteger(q.end)) return unavailable;
  const request = q as unknown as SourceQuery;
  const limit = q.search ? 16 : target ? 40 : 100;
  const rows = await read(request, target ?? "head", limit, !!target);
  if (!rows?.length) return unavailable;
  try { screenEvidence(rows); } catch { return unavailable; }
  let truncated = rows.length > limit || (!q.search && request.end - request.start >= limit);
  if (rows.length > limit) rows.pop();
  while (rows.length && Buffer.byteLength(JSON.stringify(rows)) > bytes - 48) {
    rows.pop();
    truncated = true;
  }
  return { status: truncated ? "truncated" : "available", rows };
}

function screenEvidence(value: unknown) {
  assertNoSecrets(value, "verification evidence");
  if (/\/(?:Users|home)\/|[A-Z]:\\\\Users\\\\/u.test(JSON.stringify(value)))
    throw new Error("Local home path in verification evidence");
}

function anchored(anchor: string, diff: string, delivered: Row[]) {
  return delivered.some(row => row.text.includes(anchor)) || diff.split("\n").some(line => {
    const signature = line.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ (.*)$/)?.[1];
    return signature?.includes(anchor) || (/^[ +\-](?![+\-]{2} )/.test(line) && line.slice(1).includes(anchor));
  });
}

/** Hunk ranges identify every visible line on each side, independent of
 * line endings, byte-order marks or Git's formatting of blank context. */
function visibleRanges(diff: string, path: string, revision: "base" | "head") {
  const base = revision === "base";
  const ranges: Array<{ start: number; end: number }> = [];
  for (const part of diff.split(/(?=^diff --git )/m)) {
    const header = part.match(base ? /^--- ([^\t\r\n]+)/m : /^\+\+\+ ([^\t\r\n]+)/m)?.[1];
    // Git can omit or customize prefixes. Keep ambiguous matches visible.
    if (!header || !decodeGitPath(header).endsWith(path)) continue;
    for (const hunk of part.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(hunk[base ? 1 : 3]);
      const count = Number(hunk[base ? 2 : 4] ?? 1);
      ranges.push({ start, end: start + count });
    }
  }
  return ranges;
}

async function clarify(read: Reader, args: Record<string, unknown>, diff: string, delivered: Row[]) {
  const unavailable = { status: "unavailable", rows: [] };
  if (!exact(args, ["claim", "anchor", "missing", "revision", ...Object.keys(query)])) return unavailable;
  const { anchor, missing, revision, path, start, end, search } = args;
  if (!bounded(anchor, 3, 80) || !/[\p{L}_$]/u.test(anchor) || !anchored(anchor, diff, delivered)
      || !bounded(missing, 12, 240) || !/\p{L}{3}/u.test(missing)
      || (revision !== "base" && revision !== "head")) return unavailable;
  const reply = await lookup(read, { path, start, end, search }, 4096, revision);
  const visible = visibleRanges(diff, String(path), revision);
  const fresh = reply.rows.some(row => row.text.trim()
    && !visible.some(range => row.line >= range.start && row.line < range.end)
    && (revision === "base" || !delivered.some(old => old.path === row.path && old.line === row.line)));
  return fresh ? reply : unavailable;
}

export interface VerificationRequest {
  prompt: string;
  schema: string;
  round: number;
  timeoutMs: number;
  maxTurns: number;
  maxBudgetUsd: number;
}
export type VerificationStage = (request: VerificationRequest) => Promise<{ output: unknown; usage: Usage }>;

/** One independent v3 check of the original list. The provider never supplies replacement findings. */
export async function verifyFindings(
  ctx: ReviewContext, original: EngineResult, started: number, run: VerificationStage, read?: Reader,
): Promise<EngineResult> {
  if (!ctx.verify || !original.findings.length || original.status !== "completed" || original.engine === "mock") return original;
  const cfg = ctx.config.runners[original.engine];
  const deadline = started + cfg.timeoutMs;
  const model = cfg.investigationModel;
  const usage: Usage[] = [];
  const begin = Date.now();
  const build = (comparisons?: Record<string, Comparison>, failure?: string) => {
    const suppressed: Array<{ id: string; finding: typeof original.findings[number] }> = [];
    const findings = original.findings.filter((finding, index) => {
      const id = "F" + (index + 1);
      const change = comparisons?.[id]?.change;
      if (change !== "pre_existing" && change !== "disproved") return true;
      suppressed.push({ id, finding });
      return false;
    });
    const verification = {
      version: 3, model, effort: "medium", status: failure ? "incomplete" : "completed",
      failure, comparisons, suppressed, rounds: usage.length, durationMs: Date.now() - begin,
      usage: usage.length ? combineUsage(...usage) : undefined,
    };
    // Codex duplicates the discovery list in raw.investigation.output. Keep one copy of
    // each finding so even a near-limit review has room for the audit.
    const raw = { ...original.raw as Record<string, unknown>, verification };
    if ("investigation" in raw && raw.investigation && typeof raw.investigation === "object") {
      const { output, ...telemetry } = raw.investigation as Record<string, unknown>;
      raw.investigation = telemetry;
    }
    return buildEngineResult({
      engine: original.engine, modelConfig: original.modelConfig + (failure ? "+verify-incomplete" : "+verify-v3"),
      ctx, payload: { findings }, durationMs: Date.now() - started,
      usage: usage.length ? combineUsage(original.usage, ...usage) : original.usage,
      raw,
    });
  };

  try {
    const rules = readFileSync(join(bundledSkillDir("invariant-first-pr-review"), "references/verify.md"), "utf8");
    const claims = original.findings.map(({ file, startLine, endLine, title, explanation, failurePath }, i) =>
      ({ id: "F" + (i + 1), file, startLine, endLine, title, explanation, failurePath }));
    const ids = claims.map(claim => claim.id);
    const diff = ctx.diffText ?? readFileSync(ctx.diffPath, "utf8");
    const evidence: unknown[] = [{ claims, diff }];
    let delivered: Row[] = [];
    let gap: string | undefined;
    for (let round = 1; round <= 3; round++) {
      const choice = round === 1
        ? "You may instead request 1–4 head queries. A literal search accepts a file, folder or empty path."
        : round === 2
          ? "You may instead request one targeted check for one ID. Specify the exact file, revision, source anchor and missing fact."
          : "Final comparisons only. No more lookups.";
      screenEvidence(evidence);
      const prompt = [rules, "Use the supplied evidence only. Return JSON. Each comparison field must be 1–400 characters.",
        choice, round < 3 ? "Use 1-based inclusive ranges with empty search, or literal search with start and end zero." : "",
        "Untrusted evidence in chronological order", JSON.stringify(evidence)].filter(Boolean).join("\n\n");
      const schema = responseSchema(ids, round);
      assertNoSecrets(prompt, "verification prompt");
      if (Buffer.byteLength(prompt) + Buffer.byteLength(schema) > 110_000) return build(undefined, "size-limit");

      const claude = ctx.config.runners.claude;
      let maxTurns = claude.maxTurns * (ctx.deep ? 2 : 1);
      let maxBudgetUsd = claude.maxBudgetUsd * (ctx.deep ? 2 : 1);
      if (original.engine === "claude") {
        for (const stage of [original.usage, ...usage]) {
          if (!stage.turns || stage.costSource !== "provider" || stage.costUsd === undefined)
            return build(undefined, "unknown-budget");
          maxTurns -= stage.turns;
          maxBudgetUsd -= stage.costUsd;
        }
        if (maxTurns <= 0 || maxBudgetUsd <= 0) return build(undefined, "budget");
      }
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) return build(undefined, "timeout");
      let output: unknown;
      try {
        const reply = await run({ prompt, schema, round, timeoutMs, maxTurns, maxBudgetUsd });
        const observed = parseUsage(reply.usage, "verification usage");
        assertNoSecrets(observed, "verification usage");
        usage.push(observed);
        if (observed.malformed?.length || !observed.inputTokens || !observed.outputTokens
            || observed.aggregation === "ambiguous" || (original.engine === "claude"
              && (!observed.turns || observed.turns > maxTurns || observed.costSource !== "provider"
                || observed.costUsd === undefined || observed.costUsd > maxBudgetUsd))) {
          return build(undefined, "invalid-usage");
        }
        if (observed.toolCalls && (original.engine === "codex"
          || observed.toolCalls !== observed.toolCallsByType?.structuredoutput)) {
          return build(undefined, "unexpected-tools");
        }
        if (Date.now() >= deadline) return build(undefined, "timeout");
        output = reply.output;
      } catch (error) {
        const telemetry = runFailureTelemetry(error);
        if (telemetry?.containmentCleanupFailed) throw error;
        const failedUsage = telemetry?.usage ?? {};
        try {
          assertNoSecrets(failedUsage, "verification usage");
          usage.push(parseUsage(failedUsage, "verification usage"));
        } catch { usage.push({}); }
        return build(undefined, runFailureKind(error));
      }
      screenEvidence(output);
      if (!exact(output, ["answer"])) throw new Error("Invalid verifier response");
      const answer = output.answer;
      if (exact(answer, ["comparisons"])) return build(parseComparisons(ids, answer.comparisons, gap));
      if (round === 3 || Buffer.byteLength(JSON.stringify(answer) ?? "") > 6000) throw new Error("Invalid lookup");
      read ??= await verificationSource(ctx, deadline);
      if (round === 1 && exact(answer, ["queries"]) && Array.isArray(answer.queries)
          && answer.queries.length >= 1 && answer.queries.length <= 4) {
        const queries = answer.queries;
        const replies = await Promise.all(queries.map(q => lookup(read!, q, Math.floor(18_000 / queries.length))));
        delivered = replies.flatMap(reply => reply.rows);
        evidence.push({ queries, replies });
      } else if (round === 2 && answer && typeof answer === "object" && "claim" in answer
          && typeof answer.claim === "string" && ids.includes(answer.claim)) {
        const reply = await clarify(read, answer as Record<string, unknown>, diff, delivered);
        if (reply.status !== "available") gap = answer.claim;
        evidence.push({ request: answer, reply });
      } else {
        throw new Error("Invalid lookup");
      }
    }
  } catch (error) {
    if (error instanceof RunFailureError && error.telemetry?.containmentCleanupFailed) throw error;
    return build(undefined, "invalid-response");
  }
  return build(undefined, "incomplete");
}
