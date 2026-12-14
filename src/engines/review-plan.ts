import { join } from "node:path";
import { loadLiteProfile } from "../core/lite-profile.js";
import { prepareReviewManifest } from "../core/manifest.js";
import { compileInvestigatorMethodPacket } from "../core/method-packet.js";
import { bundledSkillDir } from "../core/paths.js";
import { buildBreadthPrompt, buildInvestigationPrompt, buildLitePrompt } from "../core/prompt.js";
import { RunFailureError } from "../core/run-failure.js";
import { assertNoSecrets, safeDiagnostic } from "../security/secrets.js";
import type { ReviewContext } from "../types.js";
import type { exec } from "../util/exec.js";

/** Both adapters choose the same review method before launching a provider. */
export async function prepareReviewPlan(ctx: ReviewContext, runner: "claude" | "codex", run: typeof exec) {
  const cfg = ctx.config.runners[runner];
  const mode = cfg.investigationPromptMode ?? "lite";
  const investigator = `${cfg.investigationModel}/${cfg.investigationEffort}`;
  try {
    const assets = ctx.evaluationIsolation;
    const skillDir = assets
      ? join(assets.providerAssetsRoot, "skills", cfg.skillName)
      : bundledSkillDir(cfg.skillName);
    if (mode === "lite") {
      const profile = await loadLiteProfile(ctx);
      assertNoSecrets(profile, "Lite review profile");
      const prompt = buildLitePrompt(ctx, skillDir, profile);
      return {
        lite: true,
        modelConfig: `lite:${investigator}`,
        investigationPrompt: () => prompt,
      } as const;
    }

    const manifest = await prepareReviewManifest(ctx, cfg.skillName);
    const methodPacket = mode === "method-packet"
      ? await compileInvestigatorMethodPacket({ skillDir, ctx, manifest, run })
      : undefined;
    const providerSkill = assets?.runProvider ? join("/opt/peregrine/skills", cfg.skillName) : skillDir;
    const breadth = `${cfg.breadthModel}/${cfg.breadthEffort}`;
    const stage = runner === "codex" ? "pass" : "process";
    return {
      lite: false,
      modelConfig: `${breadth}->${investigator}`,
      manifest: manifest.available ? manifest.output : manifest.reason,
      methodPacket,
      breadthPrompt: buildBreadthPrompt(ctx, providerSkill, manifest),
      investigationPrompt: (ledger?: string) => buildInvestigationPrompt(
        ctx, providerSkill,
        `A separate ${breadth} breadth ${stage} produced the ledger below. Investigate and adjudicate on ${investigator}.`,
        ledger, manifest, methodPacket,
      ),
    } as const;
  } catch (error) {
    const detail = safeDiagnostic(error instanceof Error ? error.message : String(error));
    const label = mode === "method-packet" ? "investigator method packet" : `${mode} review`;
    throw new RunFailureError("configuration", `${runner} ${label} unavailable: ${detail}`, { cause: error });
  }
}
