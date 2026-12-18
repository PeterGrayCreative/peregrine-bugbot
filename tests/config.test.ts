import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadConfig, validateConfig } from "../src/config.js";
import type { PeregrineConfig } from "../src/types.js";

function config(): PeregrineConfig {
  return JSON.parse(readFileSync(resolve("peregrine.config.json"), "utf8")) as PeregrineConfig;
}

test("the checked-in config and plugin manifests are internally consistent", () => {
  const current = config();
  assert.doesNotThrow(() => validateConfig(current));
  assert.deepEqual(
    {
      breadthModel: current.runners.claude.breadthModel,
      breadthEffort: current.runners.claude.breadthEffort,
      investigationModel: current.runners.claude.investigationModel,
      investigationEffort: current.runners.claude.investigationEffort,
      investigationPromptMode: current.runners.claude.investigationPromptMode,
    },
    {
      breadthModel: "claude-sonnet-5",
      breadthEffort: "high",
      investigationModel: "claude-opus-5",
      investigationEffort: "high",
      investigationPromptMode: undefined,
    },
  );
  assert.deepEqual(
    {
      breadthModel: current.runners.codex.breadthModel,
      breadthEffort: current.runners.codex.breadthEffort,
      investigationModel: current.runners.codex.investigationModel,
      investigationEffort: current.runners.codex.investigationEffort,
      investigationPromptMode: current.runners.codex.investigationPromptMode,
    },
    {
      breadthModel: "gpt-5.6-luna",
      breadthEffort: "high",
      investigationModel: "gpt-5.6-sol",
      investigationEffort: "high",
      investigationPromptMode: undefined,
    },
  );
  const packageVersion = (
    JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }
  ).version;
  const lock = JSON.parse(readFileSync(resolve("package-lock.json"), "utf8")) as {
    version: string;
    packages: { "": { version: string } };
  };
  assert.equal(lock.version, packageVersion);
  assert.equal(lock.packages[""].version, packageVersion);
  for (const manifestPath of [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".cursor-plugin/plugin.json",
  ]) {
    const manifest = JSON.parse(readFileSync(resolve(manifestPath), "utf8")) as {
      name?: string;
      version?: string;
      skills?: string;
      agents?: string;
      commands?: string;
      userConfig?: object;
    };
    assert.equal(manifest.name, "peregrine");
    assert.equal(manifest.version, packageVersion);
    if (manifest.skills !== undefined) assert.equal(manifest.skills, "./skills/");
    if (manifestPath === ".claude-plugin/plugin.json") assert.equal(manifest.userConfig, undefined);
    if (manifestPath === ".cursor-plugin/plugin.json") {
      assert.equal(manifest.agents, "./cursor/agents/");
      assert.equal(manifest.commands, "./cursor/commands/");
    }
  }
  const invocationRouting = readFileSync(
    resolve("skills/invariant-first-pr-review/references/invocation-routing.md"),
    "utf8",
  );
  assert.match(invocationRouting, /gpt-5\.6-luna` \/ `high/);
  assert.match(invocationRouting, /gpt-5\.6-sol` \/ `high/);
  assert.match(invocationRouting, /claude-sonnet-5` \/ `high/);
  assert.match(invocationRouting, /claude-opus-5` \/ `high/);
  assert.match(invocationRouting, /composer-2\.5\[\]/);
  assert.match(invocationRouting, /grok-4\.6\[effort=xhigh\]/);

  const skill = readFileSync(
    resolve("skills/invariant-first-pr-review/SKILL.md"),
    "utf8",
  );
  const classicSkill = readFileSync(
    resolve("skills/invariant-first-pr-review/classic-review.md"),
    "utf8",
  );
  const orchestration = readFileSync(
    resolve("skills/invariant-first-pr-review/references/two-worker-orchestration.md"),
    "utf8",
  );
  const breadthPacket = readFileSync(
    resolve("skills/invariant-first-pr-review/references/breadth-worker-packet.md"),
    "utf8",
  );
  const investigationPacket = readFileSync(
    resolve("skills/invariant-first-pr-review/references/investigation-worker-packet.md"),
    "utf8",
  );
  const cursorBreadthAgent = readFileSync(
    resolve("cursor/agents/peregrine-breadth.md"),
    "utf8",
  );
  const cursorInvestigationAgent = readFileSync(
    resolve("cursor/agents/peregrine-investigation.md"),
    "utf8",
  );
  const cursorCommand = readFileSync(
    resolve("cursor/commands/peregrine-review.md"),
    "utf8",
  );
  assert.match(skill, /Perform the review directly as a single reviewer/);
  assert.match(skill, /^## Review method$/m);
  assert.match(skill, /--verify[\s\S]*references\/verify\.md/);
  assert.match(cursorCommand, /--verify/);
  const workflow = readFileSync(".github/workflows/review.yml", "utf8");
  assert.match(workflow, /verify:\s+description:[^\n]+\s+required: false\s+type: boolean\s+default: false/);
  assert.equal(workflow.match(/inputs\.verify && '--verify'/g)?.length, 2);
  assert.doesNotMatch(skill, /two-worker-orchestration|review-manifest\.sh|invocation-routing/);
  assert.match(classicSkill, /calling agent coordinates and renders; it does not perform either review pass/);
  assert.match(orchestration, /one breadth worker/);
  assert.match(orchestration, /one new investigation worker/);
  assert.match(orchestration, /Do not run them in parallel/);
  assert.match(orchestration, /must not replace[\s\S]*investigation itself/);
  assert.match(orchestration, /If the host cannot launch two separate workers at all, stop/);
  assert.match(breadthPacket, /PEREGRINE_ROLE: breadth-worker/);
  assert.match(investigationPacket, /PEREGRINE_ROLE: investigation-worker/);
  assert.match(breadthPacket, /must not invoke Peregrine, spawn/);
  assert.match(investigationPacket, /Do not invoke Peregrine,[\s\S]*spawn agents/);
  assert.match(cursorBreadthAgent, /model: composer-2\.5\[\]/);
  assert.match(cursorBreadthAgent, /readonly: true/);
  assert.match(cursorBreadthAgent, /is_background: false/);
  assert.match(cursorBreadthAgent, /PEREGRINE_ROLE: breadth-worker/);
  assert.match(cursorInvestigationAgent, /model: grok-4\.6\[effort=xhigh\]/);
  assert.match(cursorInvestigationAgent, /readonly: true/);
  assert.match(cursorInvestigationAgent, /is_background: false/);
  assert.match(cursorInvestigationAgent, /PEREGRINE_ROLE: investigation-worker/);
  assert.match(cursorCommand, /Perform the requested review directly using the `invariant-first-pr-review` skill/);
  assert.doesNotMatch(cursorCommand, /peregrine-breadth|peregrine-investigation/);
});

test("Claude and Codex marketplaces resolve Peregrine from the canonical repository", () => {
  const claude = JSON.parse(
    readFileSync(resolve(".claude-plugin/marketplace.json"), "utf8"),
  ) as {
    name: string;
    plugins: Array<{ name: string; source: string }>;
  };
  assert.equal(claude.name, "peregrine");
  assert.equal(claude.plugins.length, 1);
  assert.equal(claude.plugins[0]?.name, "peregrine");
  assert.equal(claude.plugins[0]?.source, "./");

  const codex = JSON.parse(
    readFileSync(resolve(".agents/plugins/marketplace.json"), "utf8"),
  ) as {
    name: string;
    plugins: Array<{
      name: string;
      source: { source: string; url: string; ref: string };
    }>;
  };
  assert.equal(codex.name, "peregrine");
  assert.equal(codex.plugins[0]?.name, "peregrine");
  assert.deepEqual(codex.plugins[0]?.source, {
    source: "url",
    url: "https://github.com/PeterGrayCreative/peregrine-bugbot.git",
    ref: "main",
  });
});

test("config validation rejects unknown runners, placeholders, and invalid effort", () => {
  const unknown = config();
  unknown.runner = "other" as PeregrineConfig["runner"];
  assert.throws(() => validateConfig(unknown), /runner.*claude, codex, mock/);

  const placeholder = config();
  placeholder.runners.codex.investigationModel = "TODO";
  assert.throws(() => validateConfig(placeholder), /non-empty configured string/);

  const effort = config();
  effort.runners.claude.breadthEffort = "impossible" as never;
  assert.throws(() => validateConfig(effort), /breadthEffort.*low, medium, high/);

  const promptMode = config();
  promptMode.runners.codex.investigationPromptMode = "unsafe" as never;
  assert.throws(() => validateConfig(promptMode), /investigationPromptMode.*legacy, method-packet, lite/);

  const turns = config();
  turns.runners.claude.maxTurns = 2.5;
  assert.throws(() => validateConfig(turns), /maxTurns.*integer/);
});

test("provider-scoped environment overrides cannot change the other provider", () => {
  const dir = mkdtempSync(join(tmpdir(), "peregrine-config-test-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(config()));
  const previousRunner = process.env.PEREGRINE_RUNNER;
  const previousClaudeBreadthEffort = process.env.PEREGRINE_CLAUDE_BREADTH_EFFORT;
  const previousModel = process.env.PEREGRINE_CODEX_INVESTIGATION_MODEL;
  const previousClaudeMaxTurns = process.env.PEREGRINE_CLAUDE_MAX_TURNS;
  const previousCodexTimeout = process.env.PEREGRINE_CODEX_TIMEOUT_MS;
  try {
    process.env.PEREGRINE_RUNNER = "codex";
    process.env.PEREGRINE_CLAUDE_BREADTH_EFFORT = "xhigh";
    process.env.PEREGRINE_CODEX_INVESTIGATION_MODEL = "codex-test-model";
    process.env.PEREGRINE_CLAUDE_MAX_TURNS = "55";
    process.env.PEREGRINE_CODEX_TIMEOUT_MS = "123456";
    const loaded = loadConfig(path);
    assert.equal(loaded.runner, "codex");
    assert.equal(loaded.runners.claude.breadthEffort, "xhigh");
    assert.equal(loaded.runners.claude.maxTurns, 55);
    assert.equal(loaded.runners.codex.investigationModel, "codex-test-model");
    assert.equal(loaded.runners.codex.timeoutMs, 123456);
    assert.equal(loaded.runners.claude.investigationModel, config().runners.claude.investigationModel);
  } finally {
    if (previousRunner === undefined) delete process.env.PEREGRINE_RUNNER;
    else process.env.PEREGRINE_RUNNER = previousRunner;
    if (previousClaudeBreadthEffort === undefined) delete process.env.PEREGRINE_CLAUDE_BREADTH_EFFORT;
    else process.env.PEREGRINE_CLAUDE_BREADTH_EFFORT = previousClaudeBreadthEffort;
    if (previousModel === undefined) delete process.env.PEREGRINE_CODEX_INVESTIGATION_MODEL;
    else process.env.PEREGRINE_CODEX_INVESTIGATION_MODEL = previousModel;
    if (previousClaudeMaxTurns === undefined) delete process.env.PEREGRINE_CLAUDE_MAX_TURNS;
    else process.env.PEREGRINE_CLAUDE_MAX_TURNS = previousClaudeMaxTurns;
    if (previousCodexTimeout === undefined) delete process.env.PEREGRINE_CODEX_TIMEOUT_MS;
    else process.env.PEREGRINE_CODEX_TIMEOUT_MS = previousCodexTimeout;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema version 1 configs default to the single review and accept prior modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "peregrine-config-compat-"));
  const path = join(dir, "config.json");
  const legacy = JSON.parse(JSON.stringify(config())) as {
    runners: {
      claude: Partial<PeregrineConfig["runners"]["claude"]>;
      codex: Partial<PeregrineConfig["runners"]["codex"]>;
    };
  };
  delete legacy.runners.claude.breadthEffort;
  delete legacy.runners.claude.investigationPromptMode;
  delete legacy.runners.codex.investigationPromptMode;
  try {
    writeFileSync(path, JSON.stringify(legacy));
    const loaded = loadConfig(path);
    assert.equal(loaded.runners.claude.breadthEffort, "high");
    assert.equal(loaded.runners.claude.investigationPromptMode, "lite");
    assert.equal(loaded.runners.codex.investigationPromptMode, "lite");

    legacy.runners.claude.investigationPromptMode = "lite";
    writeFileSync(path, JSON.stringify(legacy));
    assert.equal(loadConfig(path).runners.claude.investigationPromptMode, "lite");
    legacy.runners.claude.investigationPromptMode = "legacy";
    legacy.runners.codex.investigationPromptMode = "legacy";
    writeFileSync(path, JSON.stringify(legacy));
    const explicitLegacy = loadConfig(path);
    assert.equal(explicitLegacy.runners.claude.investigationPromptMode, "legacy");
    assert.equal(explicitLegacy.runners.codex.investigationPromptMode, "legacy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pricing catalogs require dated, provider-specific contracts", () => {
  const priced = config();
  priced.pricing = {
    schemaVersion: 1,
    version: "test-v1",
    pricingAsOf: "2026-09-02",
    currency: "USD",
    contracts: [{
      provider: "anthropic",
      model: "claude-test",
      reasoningOutputBilling: "included-in-output",
      assumptions: ["test only"],
      tiers: [{
        id: "default",
        baseInputPerMillionUsd: 1,
        cacheWriteInputPerMillionUsd: 2,
        cacheReadInputPerMillionUsd: 0.5,
        outputPerMillionUsd: 4,
      }],
    }],
  };
  assert.doesNotThrow(() => validateConfig(priced));
  priced.pricing.pricingAsOf = "today";
  assert.throws(() => validateConfig(priced), /pricingAsOf/);
});

test("GitHub model jobs require separate opt-ins and eligible PRs while CI stays automatic", () => {
  const workflow = (name: string) => readFileSync(`.github/workflows/${name}.yml`, "utf8");
  const auto = workflow("review");
  const mention = workflow("mention");
  assert.match(auto, /analyze:\s+if: >\s+vars\.PEREGRINE_AUTO_REVIEW == 'true' &&/);
  assert.match(auto, /github\.event_name == 'pull_request' &&/);
  assert.match(auto, /pull_request\.state == 'open' &&/);
  assert.match(auto, /pull_request\.draft == false &&/);
  assert.match(auto, /head\.repo\.full_name == github\.repository &&/);
  assert.match(auto, /head\.repo\.fork == false/);
  assert.match(mention, /deep-review:\s+if: >\s+vars\.PEREGRINE_MENTION_REVIEW == 'true' &&/);
  assert.match(mention, /github\.event\.issue\.pull_request &&/);
  assert.match(mention, /comment\.body == '@peregrine-bugbot' &&/);
  assert.match(mention, /\["OWNER","MEMBER","COLLABORATOR"\].*comment\.author_association/);
  assert.match(mention, /\.state == "open" and \.draft == false and\s+\.head\.repo\.full_name == \$repo and \.head\.repo\.fork == false/);
  assert.equal(mention.match(/if: steps\.pr\.outputs\.head_sha != '' && env\.PEREGRINE_RUNNER/g)?.length, 2);
  assert.match(mention, /if: needs\.deep-review\.outputs\.head_sha != ''/);
  for (const review of [auto, mention]) {
    const pins = [...review.matchAll(/repository: PeterGrayCreative\/peregrine-bugbot\s+ref: ([0-9a-f]{40})/g)];
    assert.equal(pins.length, 2);
    assert.equal(new Set(pins.map(match => match[1])).size, 1);
    const post = review.split("\n  post:")[1];
    assert.ok(post);
    assert.doesNotMatch(post, /API_KEY/);
  }
  assert.match(workflow("ci"), /on:\s+pull_request:/);
  assert.doesNotMatch(workflow("ci"), /PEREGRINE_(AUTO|MENTION)_REVIEW/);
});

test("the review workflow labels every cost provenance state", () => {
  const workflow = readFileSync(resolve(".github/workflows/review.yml"), "utf8");
  for (const label of ["provider-reported", "estimated", "mixed-source", "unattributed", "mock"]) {
    assert.match(workflow, new RegExp(`"${label}"`));
  }
  assert.ok(!workflow.includes('- cost: $\\(.usage.costUsd // "n/a")'));
});
