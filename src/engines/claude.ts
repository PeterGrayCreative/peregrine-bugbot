import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breadthSchemaJson, parseBreadthResult } from "../core/breadth-result.js";
import { claudeSchemaJson, packageRoot } from "../core/paths.js";
import { prepareReviewPlan } from "./review-plan.js";
import { verifyFindings } from "../core/verification.js";
import { buildEngineResult, parseLiteReviewPayload, parseReviewPayload, reviewSchemaJson } from "../core/review-result.js";
import { applyUsageCost } from "../core/pricing.js";
import { RunFailureError, runFailureKind, runFailureTelemetry } from "../core/run-failure.js";
import { claudeUsageFromEnvelope, combineUsage, promptBytes, sha256, withUnavailable } from "../core/telemetry.js";
import { assertNoSecrets, safeDiagnostic } from "../security/secrets.js";
import { isolatedProviderEnvironment, providerEnvironment } from "../security/provider-env.js";
import type { ClaudeEffort, EngineResult, ReviewContext, StageTelemetry, Usage } from "../types.js";
import { type ExecResult, exec, lastJsonBlock } from "../util/exec.js";
import type { Engine } from "./engine.js";

type ExecFunction = typeof exec;
type BuildEngineResult = typeof buildEngineResult;

interface ClaudeStageResult<T> {
  output: T;
  usage: Usage;
  durationMs: number;
  model: string;
  promptSha256: string;
}

async function runStage<T>(args: {
  run: ExecFunction;
  ctx: ReviewContext;
  model: string;
  effort: ClaudeEffort;
  prompt: string;
  untrustedModelText?: string;
  schema: string;
  maxTurns: number;
  maxBudgetUsd: number;
  timeoutMs: number;
  allowedTools: string;
  lite?: boolean;
  stage: StageTelemetry["stage"];
  parse: (value: unknown) => T;
}): Promise<ClaudeStageResult<T>> {
  const started = Date.now();
  try {
    if (args.stage === "verification") {
      if (args.ctx.evaluationIsolation) throw new Error("Verification is unavailable in evaluations");
    } else args.ctx.evaluationIsolation?.validatePrompt({
      prompt: args.prompt,
      stage: args.stage,
      untrustedModelText: args.untrustedModelText,
    });
  } catch (error) {
    throw new RunFailureError(
      "configuration",
      `evaluation ${args.stage} prompt isolation failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const isolationArgs = args.ctx.evaluationIsolation
    ? [
        "--bare",
        "--disable-slash-commands",
        "--setting-sources", "",
        "--strict-mcp-config",
        "--no-chrome",
      ]
    : [];
  const result = await (args.ctx.evaluationIsolation?.runProvider ?? args.run)(
    "claude",
    [
      ...(args.stage === "verification"
        ? ["--disable-slash-commands", "--setting-sources", "", "--strict-mcp-config", "--no-chrome"]
        : ["--plugin-dir", args.ctx.evaluationIsolation?.providerAssetsRoot ?? packageRoot()]),
      ...isolationArgs,
      "-p", args.prompt,
      "--output-format", "json",
      "--json-schema", args.schema,
      "--model", args.model,
      "--effort", args.effort,
      "--max-turns", String(args.maxTurns),
      "--max-budget-usd", String(args.maxBudgetUsd),
      "--permission-mode", "dontAsk",
      "--no-session-persistence",
      ...(args.stage === "verification" ? ["--tools", ""] : ["--allowedTools", args.allowedTools]),
    ],
    {
      cwd: args.ctx.repoPath,
      timeoutMs: args.timeoutMs,
      env: args.ctx.evaluationIsolation
        ? isolatedProviderEnvironment("claude", args.ctx.evaluationIsolation.providerHome)
        : providerEnvironment("claude"),
      inheritEnv: false,
    },
  );
  const observed = claudeUsageFromResult(result, args.prompt);
  const failureTelemetry = (usage = observed): StageTelemetry => ({
    stage: args.stage,
    model: args.model,
    promptSha256: sha256(args.prompt),
    usage: applyUsageCost(usage, args.model, args.ctx.config.pricing),
    durationMs: Date.now() - started,
    completed: false,
  });
  if (result.timedOut) {
    throw stageFailure("timeout", withCleanupDetail(
      `claude ${args.model} stage timed out after ${args.timeoutMs}ms`, result,
    ), failureTelemetry());
  }
  if (result.code !== 0) {
    throw stageFailure(
      "provider",
      withCleanupDetail(`claude ${args.model} stage exited with code ${result.code}: ${claudeFailureDetail(result)}`, result),
      failureTelemetry(),
    );
  }
  // Cleanup is the containment verdict and must win over provider-output
  // parsing. Only retain usage parsed from captured stdout; do not inspect the
  // provider's structured payload after cleanup has failed.
  if (result.cleanupErrors?.length) {
    throw new RunFailureError(
      "configuration",
      `claude ${args.model} stage completed but containment cleanup failed: ${result.cleanupErrors.join("; ")}`,
      {
        telemetry: {
          ...singleStageFailure("claude", args.model, failureTelemetry(observed)),
          containmentCleanupFailed: true,
        },
      },
    );
  }
  let parsed: ReturnType<typeof parseClaudeEnvelope>;
  let output: T;
  try {
    parsed = parseClaudeEnvelope(result, args.prompt, args.lite, args.stage === "verification");
    output = args.parse(parsed.structured);
    assertNoSecrets(output, `claude ${args.model} stage output`);
  } catch (error) {
    throw new RunFailureError(
      "parse",
      error instanceof Error ? error.message : "claude returned invalid structured output",
      {
        cause: error,
        telemetry: singleStageFailure("claude", args.model, failureTelemetry(observed)),
      },
    );
  }
  return {
    output,
    usage: applyUsageCost(parsed.usage, args.model, args.ctx.config.pricing),
    durationMs: Date.now() - started,
    model: args.model,
    promptSha256: sha256(args.prompt),
  };
}

function withCleanupDetail(message: string, result: ExecResult): string {
  return result.cleanupErrors?.length
    ? `${message}; containment cleanup failed: ${result.cleanupErrors.join("; ")}`
    : message;
}

// Claude can report server-side tools only in usage counters, without a
// corresponding client tool event. Its schema response is allowed.
function reportsVerifierTool(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(reportsVerifierTool);
  const item = value as Record<string, unknown>;
  if (item.type === "tool_use") return item.name !== "StructuredOutput";
  if (item.type === "server_tool_use" || item.type === "mcp_tool_use") return true;
  if (item.server_tool_use != null && (typeof item.server_tool_use !== "object"
      || Object.values(item.server_tool_use).some(count => count !== 0))) return true;
  return Object.entries(item).some(([key, nested]) =>
    /^(?:webSearchRequests|webFetchRequests|web_search_requests|web_fetch_requests)$/i.test(key)
      ? nested !== 0 : reportsVerifierTool(nested));
}

function parseClaudeEnvelope(
  result: ExecResult,
  prompt: string,
  lite = false,
  verification = false,
): { structured: unknown; usage: Usage } {
  let outer: Record<string, unknown>;
  try {
    outer = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    throw new Error("claude returned invalid JSON");
  }
  if (lite && ((outer.is_error !== undefined && outer.is_error !== false)
    || (outer.subtype !== undefined && outer.subtype !== "success"))) {
    throw new Error("claude reported an unsuccessful review");
  }
  if (verification && reportsVerifierTool(outer)) throw new Error("claude reported unexpected verifier tool use");
  let structured = outer.structured_output ?? outer.result;
  if (typeof structured === "string" && outer.structured_output == null) {
    if (lite) {
      // Prose describing a failure can contain a perfectly valid example.
      try { structured = JSON.parse(structured); }
      catch { throw new Error("claude review result must be a complete JSON object"); }
    } else {
      structured = lastJsonBlock(structured);
    }
  }
  if (structured === undefined) {
    throw new Error("claude returned no structured output");
  }
  return {
    structured,
    usage: claudeUsageFromEnvelope(outer, prompt),
  };
}

function claudeUsageFromResult(result: ExecResult, prompt: string): Usage {
  try {
    const envelope = JSON.parse(result.stdout) as unknown;
    return envelope && typeof envelope === "object" && !Array.isArray(envelope)
      ? claudeUsageFromEnvelope(envelope as Record<string, unknown>, prompt, {
          completeEventStream: !result.timedOut && result.code === 0 &&
            (Array.isArray((envelope as Record<string, unknown>).messages) ||
              Array.isArray((envelope as Record<string, unknown>).events)),
        })
      : unknownClaudeUsage(prompt);
  } catch {
    return unknownClaudeUsage(prompt);
  }
}

function unknownClaudeUsage(prompt: string): Usage {
  return withUnavailable({
    provider: "anthropic",
    aggregation: "ambiguous",
    promptBytes: promptBytes(prompt),
  });
}

function singleStageFailure(engine: "claude", modelConfig: string, stage: StageTelemetry) {
  return { engine, modelConfig, usage: stage.usage, durationMs: stage.durationMs, stages: [stage] };
}

function stageFailure(kind: "timeout" | "provider", message: string, stage: StageTelemetry): RunFailureError {
  return new RunFailureError(kind, message, { telemetry: singleStageFailure("claude", stage.model, stage) });
}

function completedStage<T>(stage: StageTelemetry["stage"], result: ClaudeStageResult<T>): StageTelemetry {
  return { stage, model: result.model, promptSha256: result.promptSha256, usage: result.usage, durationMs: result.durationMs, completed: true };
}

function wrapClaudeFailure(error: unknown, modelConfig: string, started: number, completed: StageTelemetry[]): RunFailureError {
  const failureTelemetry = runFailureTelemetry(error);
  const partial = failureTelemetry?.stages ?? [];
  const stages = [...completed, ...partial];
  const telemetry = stages.length === 0
    ? undefined
    : {
        engine: "claude" as const,
        modelConfig,
        usage: stages.length === 1
          ? stages[0]!.usage
          : combineUsage(...stages.map((stage) => stage.usage)),
        durationMs: Date.now() - started,
        stages,
        ...(failureTelemetry?.containmentCleanupFailed
          ? { containmentCleanupFailed: true as const }
          : {}),
      };
  return new RunFailureError(
    runFailureKind(error),
    error instanceof Error ? error.message : "claude review failed",
    {
      cause: error,
      ...(telemetry ? { telemetry } : {}),
    },
  );
}

export function createClaudeEngine(
  run: ExecFunction = exec,
  buildResult: BuildEngineResult = buildEngineResult,
): Engine {
  return {
    name: "claude",
    async review(ctx: ReviewContext): Promise<EngineResult> {
      const cfg = ctx.config.runners.claude;
      const started = Date.now();
      const plan = await prepareReviewPlan(ctx, "claude", run, started);
      const { modelConfig, methodPacket } = plan;
      const totalTurns = ctx.deep ? cfg.maxTurns * 2 : cfg.maxTurns;
      const totalBudget = ctx.deep ? cfg.maxBudgetUsd * 2 : cfg.maxBudgetUsd;
      const breadthTurns = plan.lite ? 0 : Math.max(1, Math.floor(totalTurns * 0.25));
      const breadthBudget = plan.lite ? 0 : totalBudget * 0.25;
      const breadthTimeout = Math.min(300_000, Math.floor(cfg.timeoutMs * 0.35));
      let breadth: ClaudeStageResult<ReturnType<typeof parseBreadthResult>> | undefined;
      if (!plan.lite) {
        try {
          breadth = await runStage({
            run,
            ctx,
            model: cfg.breadthModel,
            effort: cfg.breadthEffort,
            prompt: plan.breadthPrompt,
            schema: breadthSchemaJson(),
            maxTurns: breadthTurns,
            maxBudgetUsd: breadthBudget,
            timeoutMs: breadthTimeout,
            allowedTools: ["Read", "Grep", "Glob"].join(","),
            stage: "breadth",
            parse: (value) => parseBreadthResult(value, "claude breadth output"),
          });
        } catch (error) {
          throw wrapClaudeFailure(error, modelConfig, started, []);
        }
      }
      const completed = breadth ? [completedStage("breadth", breadth)] : [];
      const elapsed = Date.now() - started;
      const remaining = cfg.timeoutMs - elapsed;
      if (remaining <= 0) {
        throw wrapClaudeFailure(
          new RunFailureError("timeout", `claude review exhausted its ${cfg.timeoutMs}ms timeout`),
          modelConfig,
          started,
          completed,
        );
      }
      const breadthText = JSON.stringify(breadth?.output);
      let investigation: ClaudeStageResult<ReturnType<typeof parseReviewPayload>>;
      try {
        investigation = await runStage({
          run,
          ctx,
          model: cfg.investigationModel,
          effort: cfg.investigationEffort,
          prompt: plan.investigationPrompt(breadthText),
          lite: plan.lite,
          untrustedModelText: breadthText,
          schema: plan.lite ? claudeSchemaJson("lite-review-result") : reviewSchemaJson(),
          maxTurns: Math.max(1, totalTurns - breadthTurns),
          maxBudgetUsd: totalBudget - breadthBudget,
          timeoutMs: remaining,
          allowedTools: ["Read", "Grep", "Glob"].join(","),
          stage: "investigation",
          parse: (value) => (plan.lite ? parseLiteReviewPayload : parseReviewPayload)(value, "claude review output"),
        });
      } catch (error) {
        throw wrapClaudeFailure(error, modelConfig, started, completed);
      }

      let result: EngineResult;
      try {
        result = buildResult({
          engine: "claude",
          modelConfig,
          ctx,
          payload: investigation.output,
          usage: breadth ? combineUsage(breadth.usage, investigation.usage) : investigation.usage,
          durationMs: Date.now() - started,
          raw: {
            ...(breadth ? {
              manifest: plan.manifest,
              breadth: {
                output: breadth.output,
                model: breadth.model,
                promptSha256: breadth.promptSha256,
                usage: breadth.usage,
                durationMs: breadth.durationMs,
              },
            } : { mode: "lite" }),
            investigation: {
              model: investigation.model,
              promptSha256: investigation.promptSha256,
              usage: investigation.usage,
              durationMs: investigation.durationMs,
              ...(methodPacket ? {
                methodCoreSha256: methodPacket.stableCoreSha256,
                methodSourceSha256: methodPacket.sourceSha256,
              } : {}),
            },
          },
        });
      } catch (error) {
        throw wrapClaudeFailure(
          new RunFailureError(
            "parse",
            error instanceof Error ? error.message : "could not construct Claude review artifact",
            { cause: error },
          ),
          modelConfig,
          started,
          [...completed, completedStage("investigation", investigation)],
        );
      }
      return verifyFindings(ctx, result, started, async request => {
        const dir = mkdtempSync(join(tmpdir(), "peregrine-verifier-"));
        try {
          return await runStage({
            ...request, run, ctx: { ...ctx, repoPath: dir }, stage: "verification",
            model: cfg.investigationModel, effort: "medium", lite: true, allowedTools: "",
            parse: value => value,
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }, plan.source);
    },
  };
}

function claudeFailureDetail(result: ExecResult): string {
  const raw = result.stderr || result.stdout;
  try {
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    const resultText = typeof parsed.result === "string" ? parsed.result : undefined;
    const errors = Array.isArray(parsed.errors) ? parsed.errors.join("; ") : undefined;
    return safeDiagnostic(resultText || errors || raw);
  } catch {
    return safeDiagnostic(raw);
  }
}

export const claudeEngine = createClaudeEngine();
