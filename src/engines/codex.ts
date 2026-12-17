import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBreadthResult } from "../core/breadth-result.js";
import { schemaPath } from "../core/paths.js";
import { prepareReviewPlan } from "./review-plan.js";
import { verifyFindings } from "../core/verification.js";
import { buildEngineResult, parseLiteReviewPayload, parseReviewPayload } from "../core/review-result.js";
import { applyUsageCost } from "../core/pricing.js";
import { RunFailureError, runFailureKind, runFailureTelemetry } from "../core/run-failure.js";
import { codexUsageFromEvents, combineUsage, sha256 } from "../core/telemetry.js";
import type { CodexEffort, EngineResult, ReviewContext, StageTelemetry, Usage } from "../types.js";
import { type ExecResult, exec } from "../util/exec.js";
import type { Engine } from "./engine.js";
import { assertNoSecrets, safeDiagnostic } from "../security/secrets.js";
import { isolatedProviderEnvironment, providerEnvironment } from "../security/provider-env.js";

type ExecFunction = typeof exec;

interface CodexStageResult {
  output: string;
  usage: Usage;
  durationMs: number;
  events: unknown[];
  malformedEventLines: number;
  model: string;
  promptSha256: string;
}

async function runStage(args: {
  run: ExecFunction;
  ctx: ReviewContext;
  model: string;
  effort: CodexEffort;
  schema: string;
  output: string;
  prompt: string;
  untrustedModelText?: string;
  timeoutMs: number;
  stage: StageTelemetry["stage"];
  lite?: boolean;
}): Promise<CodexStageResult> {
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
        "--ignore-rules",
        "--config", "project_doc_max_bytes=0",
        "--config", "project_doc_fallback_filenames=[]",
        "--config", `projects.${JSON.stringify(args.ctx.evaluationIsolation.runProvider ? "/workspace" : args.ctx.repoPath)}.trust_level="untrusted"`,
      ]
    : [];
  const neutralReadMcp = args.ctx.evaluationIsolation?.neutralReadMcp;
  const neutralToolArgs = neutralReadMcp
    ? [
        "--disable", "shell_tool",
        "--disable", "unified_exec",
        "--config", `mcp_servers.${neutralReadMcp.serverName}.url=${JSON.stringify(neutralReadMcp.url)}`,
        "--config", `mcp_servers.${neutralReadMcp.serverName}.enabled_tools=${JSON.stringify(neutralReadMcp.enabledTools)}`,
        "--config", `mcp_servers.${neutralReadMcp.serverName}.required=true`,
      ]
    : [];
  const result = await (args.ctx.evaluationIsolation?.runProvider ?? args.run)(
    "codex",
    [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      ...isolationArgs,
      ...neutralToolArgs,
      ...(args.stage === "verification" ? [
        "--ignore-rules", "--skip-git-repo-check", "--disable", "shell_tool",
        "--disable", "unified_exec", "--disable", "multi_agent", "--disable", "apps",
        "--config", 'web_search="disabled"', "--config", "project_doc_max_bytes=0",
      ] : []),
      "--strict-config",
      "--sandbox",
      "read-only",
      "--model",
      args.model,
      "--config",
      `model_reasoning_effort=${JSON.stringify(args.effort)}`,
      "--cd",
      args.ctx.repoPath,
      "--output-schema",
      args.schema,
      "--output-last-message",
      args.output,
      "--json",
      "--color",
      "never",
      "-",
    ],
    {
      cwd: args.ctx.repoPath,
      timeoutMs: args.timeoutMs,
      stdin: args.prompt,
      env: args.ctx.evaluationIsolation
        ? isolatedProviderEnvironment("codex", args.ctx.evaluationIsolation.providerHome)
        : providerEnvironment("codex"),
      inheritEnv: false,
    },
  );
  const parsedEvents = parseCodexEvents(result.stdout);
  const observedUsage = applyUsageCost(
    codexUsageFromEvents(parsedEvents.events, args.prompt, {
      completeEventStream: !result.timedOut && result.code === 0 && parsedEvents.malformedEventLines === 0,
    }),
    args.model,
    args.ctx.config.pricing,
  );
  const stageTelemetry = (): StageTelemetry => ({
    stage: args.stage,
    model: args.model,
    promptSha256: sha256(args.prompt),
    usage: observedUsage,
    durationMs: Date.now() - started,
    completed: false,
  });
  if (result.timedOut) {
    throw codexStageFailure("timeout", withCleanupDetail(
      `codex ${args.model} stage timed out after ${args.timeoutMs}ms`, result,
    ), stageTelemetry());
  }
  if (result.code !== 0) {
    throw codexStageFailure(
      "provider",
      withCleanupDetail(
        `codex ${args.model} stage exited with code ${result.code}: ${safeDiagnostic(result.stderr || result.stdout, 500)}`,
        result,
      ),
      stageTelemetry(),
    );
  }

  // Containment cleanup is part of the security boundary. Check it before
  // touching the provider-owned output path so a missing, malformed, or
  // racing output cannot mask a surviving container. Usage derived from the
  // already-captured stdout event stream remains safe to retain.
  if (result.cleanupErrors?.length) {
    throw new RunFailureError(
      "configuration",
      `codex ${args.model} stage completed but containment cleanup failed: ${result.cleanupErrors.join("; ")}`,
      {
        telemetry: {
          ...singleCodexStageFailure(args.model, stageTelemetry()),
          containmentCleanupFailed: true,
        },
      },
    );
  }

  if (args.stage === "verification" && (parsedEvents.malformedEventLines || observedUsage.toolCalls !== 0
      || (parsedEvents.events.at(-1) as { type?: string } | undefined)?.type !== "turn.completed")) {
    throw codexStageFailure("provider", "codex verification did not complete", stageTelemetry());
  }
  if (args.lite) {
    for (let i = parsedEvents.events.length - 1; i >= 0; i--) {
      const type = (parsedEvents.events[i] as { type?: unknown } | null)?.type;
      if (type === "turn.completed") break;
      if (type === "turn.failed") {
        throw codexStageFailure("provider", "codex reported an unsuccessful review", stageTelemetry());
      }
    }
  }
  let output: string;
  try {
    output = args.ctx.evaluationIsolation?.readProviderOutput
      ? args.ctx.evaluationIsolation.readProviderOutput(args.output)
      : readFileSync(args.output, "utf8");
  } catch {
    throw new RunFailureError(
      "parse",
      `codex ${args.model} stage did not write its structured output file`,
      { telemetry: singleCodexStageFailure(args.model, stageTelemetry()) },
    );
  }
  return {
    output,
    usage: observedUsage,
    durationMs: Date.now() - started,
    events: parsedEvents.events,
    malformedEventLines: parsedEvents.malformedEventLines,
    model: args.model,
    promptSha256: sha256(args.prompt),
  };
}

// Research harnesses may reuse the exact Codex CLI, telemetry, and failure
// boundary without changing the production engine's orchestration contract.
export { runStage as runCodexStage };

function withCleanupDetail(message: string, result: ExecResult): string {
  return result.cleanupErrors?.length
    ? `${message}; containment cleanup failed: ${result.cleanupErrors.join("; ")}`
    : message;
}

export function parseCodexEvents(stdout: string): { events: unknown[]; malformedEventLines: number } {
  let malformedEventLines = 0;
  const events = stdout.split("\n").filter((line) => line.trim().length > 0).flatMap((line) => {
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      malformedEventLines++;
      return [];
    }
  });
  return { events, malformedEventLines };
}

function singleCodexStageFailure(modelConfig: string, stage: StageTelemetry) {
  return { engine: "codex" as const, modelConfig, usage: stage.usage, durationMs: stage.durationMs, stages: [stage] };
}

function codexStageFailure(kind: "timeout" | "provider", message: string, stage: StageTelemetry): RunFailureError {
  return new RunFailureError(kind, message, { telemetry: singleCodexStageFailure(stage.model, stage) });
}

function codexStage(stage: StageTelemetry["stage"], result: CodexStageResult, completed: boolean): StageTelemetry {
  return { stage, model: result.model, promptSha256: result.promptSha256, usage: result.usage, durationMs: result.durationMs, completed };
}

function wrapCodexFailure(error: unknown, modelConfig: string, started: number, completed: StageTelemetry[]): RunFailureError {
  const failureTelemetry = runFailureTelemetry(error);
  const partial = failureTelemetry?.stages ?? [];
  const stages = [...completed, ...partial];
  const telemetry = stages.length === 0
    ? undefined
    : {
        engine: "codex" as const,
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
  return new RunFailureError(runFailureKind(error), error instanceof Error ? error.message : "codex review failed", {
    cause: error,
    ...(telemetry ? { telemetry } : {}),
  });
}

export function createCodexEngine(
  run: ExecFunction = exec,
  removeTemp: typeof rmSync = rmSync,
): Engine {
  return {
    name: "codex",
    async review(ctx: ReviewContext): Promise<EngineResult> {
      const cfg = ctx.config.runners.codex;
      const started = Date.now();
      const plan = await prepareReviewPlan(ctx, "codex", run, started);
      const { modelConfig, methodPacket } = plan;
      const outDir = mkdtempSync(join(
        ctx.evaluationIsolation?.providerOutputRoot ?? tmpdir(),
        "peregrine-codex-",
      ));
      let outcome: EngineResult | undefined;
      let failure: unknown;
      let observedStages: StageTelemetry[] = [];
      try {
        let breadth: CodexStageResult | undefined;
        let breadthPayload;
        if (!plan.lite) {
          const breadthOutput = join(outDir, "breadth.json");
          const breadthTimeout = Math.min(300_000, Math.floor(cfg.timeoutMs * 0.35));
          try {
            breadth = await runStage({
              run,
              ctx,
              model: cfg.breadthModel,
              effort: cfg.breadthEffort,
              schema: ctx.evaluationIsolation
                ? join(ctx.evaluationIsolation.providerAssetsRoot, "schemas", "breadth-result.schema.json")
                : schemaPath("breadth-result"),
              output: breadthOutput,
              prompt: plan.breadthPrompt,
              timeoutMs: breadthTimeout,
              stage: "breadth",
            });
          } catch (error) {
            throw wrapCodexFailure(error, modelConfig, started, []);
          }
          try {
            breadthPayload = parseBreadthResult(JSON.parse(breadth.output), "codex breadth output");
            assertNoSecrets(breadthPayload, "codex breadth output");
            observedStages = [codexStage("breadth", breadth, true)];
          } catch (error) {
            throw wrapCodexFailure(
              new RunFailureError("parse", "codex breadth stage returned invalid structured JSON", { cause: error }),
              modelConfig,
              started,
              [codexStage("breadth", breadth, false)],
            );
          }
        }
        const elapsed = Date.now() - started;
        const remaining = cfg.timeoutMs - elapsed;
        if (remaining <= 0) {
          throw wrapCodexFailure(
            new RunFailureError("timeout", `codex review exhausted its ${cfg.timeoutMs}ms timeout`),
            modelConfig,
            started,
            observedStages,
          );
        }
        const schema = plan.lite ? "lite-review-result" : "review-result";
        const reviewOutput = join(outDir, "review.json");
        const breadthText = JSON.stringify(breadthPayload);
        let investigation: CodexStageResult;
        try {
          investigation = await runStage({
            run,
            ctx,
            model: cfg.investigationModel,
            effort: cfg.investigationEffort,
            schema: ctx.evaluationIsolation
              ? join(ctx.evaluationIsolation.providerAssetsRoot, "schemas", `${schema}.schema.json`)
              : schemaPath(schema),
            output: reviewOutput,
            prompt: plan.investigationPrompt(breadthText),
            lite: plan.lite,
            untrustedModelText: breadthText,
            timeoutMs: remaining,
            stage: "investigation",
          });
        } catch (error) {
          throw wrapCodexFailure(error, modelConfig, started, observedStages);
        }

        let rawPayload: unknown;
        try {
          rawPayload = JSON.parse(investigation.output);
        } catch (error) {
          throw wrapCodexFailure(
            new RunFailureError("parse", "codex investigation returned invalid structured JSON", { cause: error }),
            modelConfig,
            started,
            [...observedStages, codexStage("investigation", investigation, false)],
          );
        }
        let payload;
        try {
          payload = (plan.lite ? parseLiteReviewPayload : parseReviewPayload)(rawPayload, "codex review output");
          observedStages.push(codexStage("investigation", investigation, true));
        } catch (error) {
          throw wrapCodexFailure(
            new RunFailureError(
              "parse",
              error instanceof Error ? error.message : "codex investigation returned invalid structured output",
              { cause: error },
            ),
            modelConfig,
            started,
            [...observedStages, codexStage("investigation", investigation, false)],
          );
        }
        try {
          outcome = buildEngineResult({
            engine: "codex",
            modelConfig,
            ctx,
            payload,
            usage: breadth ? combineUsage(breadth.usage, investigation.usage) : investigation.usage,
            durationMs: Date.now() - started,
            raw: {
              ...(breadth ? {
                manifest: plan.manifest,
                breadth: {
                  output: breadthPayload,
                  model: breadth.model,
                  promptSha256: breadth.promptSha256,
                  usage: breadth.usage,
                  durationMs: breadth.durationMs,
                  malformedEventLines: breadth.malformedEventLines,
                },
              } : { mode: "lite" }),
              investigation: {
                output: rawPayload,
                model: investigation.model,
                promptSha256: investigation.promptSha256,
                usage: investigation.usage,
                durationMs: investigation.durationMs,
                malformedEventLines: investigation.malformedEventLines,
                ...(methodPacket ? {
                  methodCoreSha256: methodPacket.stableCoreSha256,
                  methodSourceSha256: methodPacket.sourceSha256,
                } : {}),
              },
            },
          });
        } catch (error) {
          throw wrapCodexFailure(
            new RunFailureError(
              "parse",
              error instanceof Error ? error.message : "codex could not construct the review artifact",
              { cause: error },
            ),
            modelConfig,
            started,
            observedStages,
          );
        }
        outcome = await verifyFindings(ctx, outcome, started, async request => {
          const dir = mkdtempSync(join(outDir, "verify-"));
          const schema = join(dir, "verification.schema.json");
          writeFileSync(schema, request.schema);
          const stage = await runStage({
            run, ctx: { ...ctx, repoPath: dir }, stage: "verification", model: cfg.investigationModel,
            effort: "medium", schema, output: join(dir, "answer.json"),
            prompt: request.prompt, timeoutMs: request.timeoutMs, lite: true,
          });
          observedStages.push(codexStage("verification", stage, true));
          try {
            return { output: JSON.parse(stage.output), usage: stage.usage };
          } catch {
            throw new RunFailureError("parse", "Invalid verification JSON", {
              telemetry: singleCodexStageFailure(stage.model, codexStage("verification", stage, false)),
            });
          }
        }, plan.source);
      } catch (error) {
        failure = error;
      }
      try {
        removeTemp(outDir, { recursive: true, force: true });
      } catch (cleanupError) {
        const stages = runFailureTelemetry(failure)?.stages ?? observedStages;
        const prior = failure instanceof Error ? failure.message : "provider stages completed";
        throw wrapCodexFailure(
          new RunFailureError(
            failure === undefined ? "configuration" : runFailureKind(failure),
            safeDiagnostic(
              `${prior}; codex temporary-output cleanup also failed: ${
                cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
              }`,
              1000,
            ),
            { cause: cleanupError },
          ),
          modelConfig,
          started,
          stages,
        );
      }
      if (failure !== undefined) throw failure;
      if (!outcome) throw new Error("codex review produced no result");
      return outcome;
    },
  };
}

export const codexEngine = createCodexEngine();
