import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verificationSource } from "../src/core/verification-source.js";
import type { ReviewContext } from "../src/types.js";

const range = (path: string, start = 1, end = start) => ({ path, start, end, search: "" });
const search = (path: string, term: string) => ({ path, start: 0, end: 0, search: term });

test("verification reads bounded ranges and literal matches from the pinned review commits", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "peregrine-verify-source-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const write = (path: string, value: string) => {
    const target = join(repo, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "fixture");
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Peregrine Tests");
  git("config", "user.email", "peregrine-tests@example.invalid");
  write("src/main.ts", "base\n");
  commit();
  git("switch", "-qc", "feature");
  write("src/main.ts", "head\nneedle.* abc\nneedle.* def\n");
  write("src/looks[like]*glob.ts", "literal path\n");
  write("src/ignored.ts", "needle.* ignored\n");
  write("src/another.ts", "needle.* omitted\n");
  write("src/.env.local", "needle.* sensitive filename\n");
  write("src/secret-holder.ts", "token = 'abcd1234efgh5678'\nneedle.* sensitive content\n");
  write("-literal.ts", "-literal term\n");
  write("src/binary.ts", "needle.* binary\0\n");
  symlinkSync("main.ts", join(repo, "src", "symlink.ts"));
  git("add", ".");
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "main")},src/gitlink`);
  git("commit", "-qm", "feature");
  git("switch", "-q", "main");
  write("src/main.ts", "base tip\n");
  commit();
  write("src/main.ts", "dirty working tree\n");
  write(".gitattributes", "src/main.ts -diff\n");
  write("src/untracked.ts", "needle.* untracked\n");

  const ctx: ReviewContext = {
    repoPath: join(repo, "src"),
    diffPath: join(repo, "diff"),
    baseRef: "main",
    headRef: "feature",
    ignoredFiles: ["src/another.ts"],
    config: JSON.parse(readFileSync("peregrine.config.json", "utf8")),
  };
  ctx.config.filters.ignorePaths = ["**/ignored.ts"];
  const deadline = Date.now() + 30_000;
  const read = await verificationSource(ctx, deadline);
  git("branch", "-f", "feature", "main");
  assert.deepEqual(await read(range("src/main.ts"), "base", 5), [{ path: "src/main.ts", line: 1, text: "base" }]);
  assert.deepEqual(await read(range("src/main.ts", 2, 500), "head", 1), [
    { path: "src/main.ts", line: 2, text: "needle.* abc" },
    { path: "src/main.ts", line: 3, text: "needle.* def" },
  ]);
  const matches = [
    { path: "src/main.ts", line: 2, text: "needle.* abc" },
    { path: "src/main.ts", line: 3, text: "needle.* def" },
  ];
  assert.deepEqual(await read(search("src", "needle.*"), "head", 1), matches);
  assert.equal(await read(search("src", "needle.*"), "head", 16, true), undefined);
  assert.deepEqual(await read(search("", "needle.*"), "head", 8), matches);
  assert.deepEqual(await read(search("src/main.ts", "needle.*"), "head", 8), matches);
  assert.deepEqual(await read(search("", "needle." + "[a-z]"), "head", 8), []);
  assert.deepEqual(await read(search("src/looks[like]*glob.ts", "literal path"), "head", 8), [
    { path: "src/looks[like]*glob.ts", line: 1, text: "literal path" },
  ]);
  assert.deepEqual(await read(search("-literal.ts", "-literal term"), "head", 8), [
    { path: "-literal.ts", line: 1, text: "-literal term" },
  ]);

  for (const path of [
    "", "/", "/src/main.ts", "../src/main.ts", "src/../src/main.ts", "src\\main.ts",
    "src/.git/config", ":(glob)src/*.ts", "src/main.ts\0", "src/symlink.ts", "src/gitlink", "src/untracked.ts",
    "src/ignored.ts", "src/another.ts", "src/.env.local", "src/secret-holder.ts", "src/binary.ts",
  ]) {
    assert.equal(await read(range(path), "head", 5), undefined, path);
  }
  assert.equal(await read(range("src/main.ts", 0, 2), "head", 5), undefined);
  const missing = await verificationSource({ ...ctx, headRef: "--help" }, deadline);
  assert.equal(await missing(range("src/main.ts"), "base", 5), undefined);
  const expired = await verificationSource(ctx, Date.now() - 1);
  assert.equal(await expired(range("src/main.ts"), "head", 5), undefined);
});
