import { nonSensitiveEnvironment } from "../security/provider-env.js";
import { assertNoSecrets } from "../security/secrets.js";
import type { ReviewContext } from "../types.js";
import { exec } from "../util/exec.js";
import { globMatches } from "./diff.js";

export interface SourceQuery { path: string; start: number; end: number; search: string }

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_CAPTURE_BYTES = 512 * 1024;
const SENSITIVE_COMPONENT = /^(?:\.|\.\.|\.git|\.env(?:\..*)?|\.aws|\.ssh|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

function hasSecrets(value: string): boolean {
  try {
    assertNoSecrets(value, "verification source");
    return false;
  } catch {
    return true;
  }
}

/** Resolve immutable review snapshots and read bounded evidence from their trees. */
export async function verificationSource(ctx: ReviewContext, deadline: number) {
  const environment = nonSensitiveEnvironment();
  for (const name of Object.keys(environment)) {
    if (name.startsWith("GIT_")) delete environment[name];
  }
  Object.assign(environment, {
    GIT_ALLOW_PROTOCOL: "",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  });
  let cwd = ctx.repoPath;
  async function git(args: string[], grepCommit?: string): Promise<string | undefined> {
    const remaining = deadline - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return undefined;
    const result = await exec("git", ["--literal-pathspecs", "-c", "core.attributesFile=/dev/null", ...args], {
      cwd,
      env: grepCommit ? { ...environment, GIT_ATTR_SOURCE: grepCommit } : environment,
      inheritEnv: false,
      timeoutMs: Math.min(remaining, 5000),
      maximumOutputBytes: MAX_CAPTURE_BYTES,
    });
    if (result.timedOut || result.outputLimitExceeded || Date.now() >= deadline) return undefined;
    if (grepCommit && result.code === 1 && !result.stderr && !result.stdout) return "";
    return result.code === 0 ? result.stdout : undefined;
  }
  async function resolveCommit(ref?: string) {
    if (!ref || ref.includes("\0")) return undefined;
    const commit = (await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]))?.trim();
    return commit && OBJECT_ID.test(commit) ? commit : undefined;
  }

  const root = await git(["rev-parse", "--show-toplevel"]);
  if (root) cwd = root.replace(/\n$/, "");
  const [baseTip, head] = root ? await Promise.all([resolveCommit(ctx.baseRef), resolveCommit(ctx.headRef)]) : [];
  const base = baseTip && head ? (await git(["merge-base", baseTip, head]))?.trim() : undefined;
  const ignored = new Set(ctx.ignoredFiles);
  const patterns = ctx.config.filters.ignorePaths;

  function safePath(path: string) {
    if (!path || /[\\:\x00-\x1f\x7f]/.test(path) || hasSecrets(path)) return false;
    const components = path.split("/");
    if (components.some((component) => !component || SENSITIVE_COMPONENT.test(component))) return false;
    return !components.some((_, index) => {
      const prefix = components.slice(0, index + 1).join("/");
      return ignored.has(prefix) || patterns.some((pattern) => globMatches(pattern, prefix));
    });
  }

  async function treeEntry(commit: string, path: string) {
    const raw = await git(["ls-tree", "-z", "--full-tree", commit, "--", path]);
    const entry = /^(100644 blob|100755 blob|040000 tree) ([a-f0-9]+)\t([^\0]+)\0$/.exec(raw ?? "");
    if (!entry || entry[3] !== path || !OBJECT_ID.test(entry[2]!)) return undefined;
    return { mode: entry[1], object: entry[2]! };
  }

  async function readBlob(commit: string, path: string) {
    const entry = await treeEntry(commit, path);
    if (!entry || entry.mode === "040000 tree") return undefined;
    const blob = await git(["cat-file", "blob", entry.object]);
    if (blob === undefined || blob.includes("\0") || hasSecrets(blob)) return undefined;
    return blob ? blob.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  }

  return async (query: SourceQuery, revision: "base" | "head", maxLines: number, exactFile = false) => {
    const { path, start, end, search } = query;
    if (!base || !OBJECT_ID.test(base) || !head || !Number.isSafeInteger(maxLines) || maxLines < 1
      || typeof path !== "string" || (path !== "" && !safePath(path))
      || typeof search !== "string" || /[\0\r\n]/.test(search) || hasSecrets(search)) return undefined;
    const commit = revision === "base" ? base : head;
    if (!search) {
      if (!path || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return undefined;
      const lines = await readBlob(commit, path);
      return lines?.slice(start - 1, Math.min(end, start + maxLines))
        .map((text, index) => ({ path, line: start + index, text }));
    }
    if (start !== 0 || end !== 0) return undefined;
    if (exactFile && !path) return undefined;
    if (path) {
      const entry = await treeEntry(commit, path);
      if (!entry || (exactFile && entry.mode === "040000 tree")) return undefined;
    }
    const matches = await git([
      "-c", "grep.recurseSubmodules=false", "grep", "-I", "-F", "-n", "-z", "--no-column", "--no-color",
      "--full-name", "--no-textconv", "-e", search, commit, "--", ...(path ? [path] : []),
    ], commit);
    if (matches === undefined) return undefined;

    const rows: Array<{ path: string; line: number; text: string }> = [];
    const blobs = new Map<string, string[] | undefined>();
    const records = /([^\0]+)\0([1-9]\d*)\0([^\n]*)\n/g;
    let offset = 0;
    for (const match of matches.matchAll(records)) {
      if (match.index !== offset || !match[1]?.startsWith(`${commit}:`)) return undefined;
      offset += match[0].length;
      const file = match[1].slice(commit.length + 1);
      if (!safePath(file) || (path && file !== path && !file.startsWith(`${path}/`))) continue;
      if (!blobs.has(file)) {
        if (blobs.size >= 32) return undefined;
        blobs.set(file, await readBlob(commit, file));
      }
      const line = Number(match[2]);
      const text = blobs.get(file)?.[line - 1];
      if (text === undefined || text !== match[3]?.replace(/\r$/, "")) continue;
      rows.push({ path: file, line, text });
      if (rows.length > maxLines) return rows;
    }
    return offset === matches.length && Date.now() < deadline ? rows : undefined;
  };
}
