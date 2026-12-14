import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadLiteProfile } from "../src/core/lite-profile.js";
import type { ReviewContext } from "../src/types.js";

function git(repo: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", input }).trim();
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "peregrine-lite-profile-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const previousHome = process.env.PEREGRINE_HOME;
  process.env.PEREGRINE_HOME = join(root, "home");
  t.after(() => {
    if (previousHome === undefined) delete process.env.PEREGRINE_HOME;
    else process.env.PEREGRINE_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Peregrine Tests"]);
  git(repo, ["config", "user.email", "peregrine-tests@example.invalid"]);
  const ctx: ReviewContext = {
    repoPath: repo,
    diffPath: join(root, "diff"),
    baseRef: "main",
    headRef: "HEAD",
    config: JSON.parse(readFileSync("peregrine.config.json", "utf8")),
  };
  const profile = join(repo, ".peregrine", "profile.md");
  const write = (path: string, value: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  };
  const commit = () => {
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "--allow-empty", "-m", "test"]);
  };
  return { root, repo, ctx, profile, write, commit };
}

test("Lite loads merge-base facts ahead of external fallback and skips classic lane configuration", async (t) => {
  const { repo, ctx, profile, write, commit } = fixture(t);
  write(profile, [
    "# Repository",
    "<!-- review-base: main -->",
    "## Canonical policies",
    "Use the shared authorizer.",
    "## Lane trigger extensions",
    "<!-- manifest-extend authorization content-pattern: broken[ -->",
    "## Custom lanes",
    "Custom review lane text.",
    "## Identifier scheme",
    "Use UUIDs.",
  ].join("\n"));
  const explicit = join(repo, "docs", "[literal]*.md");
  write(explicit, "Explicit base facts");
  commit();
  git(repo, ["switch", "-q", "-c", "feature"]);
  rmSync(profile);
  write(explicit, "Head-only replacement");
  commit();
  write(explicit, "Uncommitted replacement");
  const hash = git(repo, ["hash-object", "--stdin"], repo);
  write(join(process.env.PEREGRINE_HOME!, "profiles", hash, "profile.md"), "Fallback facts");
  assert.equal(await loadLiteProfile(ctx), "# Repository\n## Canonical policies\nUse the shared authorizer.\n## Identifier scheme\nUse UUIDs.");
  assert.equal(await loadLiteProfile({ ...ctx, profilePath: explicit }), "Explicit base facts");
});

test("Lite applies explicit external and trusted fallback precedence without loading head-only profiles", async (t) => {
  const { root, repo, ctx, profile, write, commit } = fixture(t);
  commit();
  git(repo, ["switch", "-q", "-c", "feature"]);
  write(profile, "Head-only facts");
  commit();
  assert.equal(await loadLiteProfile(ctx), "");
  const remote = "https://example.invalid/peregrine-test.git";
  git(repo, ["config", "remote.origin.url", remote]);
  const hash = git(repo, ["hash-object", "--stdin"], remote);
  write(join(process.env.PEREGRINE_HOME!, "profiles", hash, "profile.md"), "Fallback facts");
  assert.equal(await loadLiteProfile(ctx), "Fallback facts");
  const external = join(root, "external.md");
  write(external, "Explicit facts");
  assert.equal(await loadLiteProfile({ ...ctx, baseRef: undefined, profilePath: external }), "Explicit facts");
  await assert.rejects(loadLiteProfile({ ...ctx, profilePath: profile }), /missing from the merge base/);
  await assert.rejects(loadLiteProfile({ ...ctx, headRef: undefined, profilePath: profile }), /review refs were not supplied/);
  await assert.rejects(loadLiteProfile({ ...ctx, profilePath: join(root, "absent.md") }), /ENOENT/);
});

test("Lite rejects symbolic links, repository aliases, and Git metadata", async (t) => {
  const { root, repo, ctx, profile, write, commit } = fixture(t);
  write(profile, "Base facts");
  commit();
  const alias = join(root, "alias");
  symlinkSync(repo, alias, "dir");
  await assert.rejects(loadLiteProfile({ ...ctx, profilePath: join(alias, ".peregrine", "profile.md") }), /inside the repository/);
  await assert.rejects(loadLiteProfile({ ...ctx, profilePath: ".git/config" }), /invalid Lite review profile path/);
  const external = join(root, "external.md");
  write(external, "External facts");
  symlinkSync(external, join(root, "linked.md"));
  await assert.rejects(loadLiteProfile({ ...ctx, profilePath: join(root, "linked.md") }), /regular file/);
  git(repo, ["switch", "-q", "-c", "feature"]);
  rmSync(profile);
  symlinkSync(external, profile);
  await assert.rejects(loadLiteProfile(ctx), /symbolic links/);
  commit();
  rmSync(profile);
  await assert.rejects(loadLiteProfile({ ...ctx, baseRef: "HEAD" }), /symbolic links/);
});

test("Lite uses the checkout root when the review directory is a subdirectory", async (t) => {
  const { repo, ctx, profile, write, commit } = fixture(t);
  const subdirectory = join(repo, "src");
  write(join(subdirectory, "app.ts"), "export {};");
  write(profile, "Base facts");
  commit();
  git(repo, ["switch", "-q", "-c", "feature"]);
  write(profile, "Head-only replacement");
  commit();
  assert.equal(await loadLiteProfile({ ...ctx, repoPath: subdirectory }), "Base facts");
  assert.equal(await loadLiteProfile({ ...ctx, repoPath: subdirectory, profilePath: profile }), "Base facts");
});

test("Lite refuses oversized profiles both in Git and on disk", async (t) => {
  const { root, ctx, profile, write, commit } = fixture(t);
  const oversized = "a".repeat(64_000);
  write(profile, oversized);
  commit();
  await assert.rejects(loadLiteProfile(ctx), /exceeds its byte limit/);
  const external = join(root, "oversized.md");
  write(external, oversized);
  await assert.rejects(loadLiteProfile({ ...ctx, profilePath: external }), /exceeds its byte limit/);
});
