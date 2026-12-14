import { constants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { nonSensitiveEnvironment } from "../security/provider-env.js";
import type { ReviewContext } from "../types.js";
import { exec } from "../util/exec.js";
import { isRepoRelativePath, resolveProfilePath } from "./manifest.js";

const MAX_PROFILE_BYTES = 32_000;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Load bounded profile facts for Lite without running the classic manifest. */
export async function loadLiteProfile(ctx: ReviewContext): Promise<string> {
  const workingDirectory = realpathSync(ctx.repoPath);
  const environment = {
    ...nonSensitiveEnvironment(),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
  };
  const checkout = await exec("git", ["rev-parse", "--show-toplevel"], {
    cwd: workingDirectory,
    env: environment,
    inheritEnv: false,
    timeoutMs: 5000,
    maximumOutputBytes: 4096,
  });
  if (checkout.timedOut || checkout.outputLimitExceeded
    || (checkout.code !== 0 && !checkout.stderr.startsWith("fatal: not a git repository"))) {
    throw new Error("unable to determine the checkout root for Lite review profile");
  }
  const repoRoot = checkout.code === 0 ? realpathSync(checkout.stdout.replace(/\r?\n$/, "")) : workingDirectory;
  const repositorySubdirectory = relative(repoRoot, workingDirectory);
  if (!isRepoRelativePath(repositorySubdirectory)) throw new Error("review directory is outside its Git checkout");
  const git = async (args: string[], maximumOutputBytes = 4096) => {
    const result = await exec("git", ["--literal-pathspecs", ...args], {
      cwd: repoRoot,
      env: environment,
      inheritEnv: false,
      timeoutMs: 5000,
      maximumOutputBytes,
    });
    if (result.outputLimitExceeded) throw new Error("Lite review profile exceeds its byte limit or is invalid UTF-8");
    if (result.code !== 0 || result.timedOut) throw new Error("unable to read Lite review profile from Git");
    return result.stdout;
  };
  const readSnapshot = async (path: string): Promise<string | undefined> => {
    if (!ctx.baseRef || !ctx.headRef) return undefined;
    const verified = await Promise.all([ctx.baseRef, ctx.headRef].map(async (ref) => {
      const id = (await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
      if (!GIT_OBJECT_ID.test(id)) throw new Error("invalid commit for Lite review profile");
      return id;
    }));
    let tree = (await git(["merge-base", ...verified])).trim();
    if (!GIT_OBJECT_ID.test(tree)) throw new Error("invalid merge base for Lite review profile");

    const components = path.split(sep);
    for (const [index, component] of components.entries()) {
      const entry = await git(["ls-tree", "-z", tree, "--", component]);
      if (entry === "") return undefined;
      const [mode, type, object] = entry.slice(0, entry.indexOf("\t")).split(" ");
      const isFile = index === components.length - 1;
      const valid = isFile
        ? type === "blob" && (mode === "100644" || mode === "100755")
        : type === "tree" && mode === "040000";
      if (!valid || !GIT_OBJECT_ID.test(object ?? "")) {
        throw new Error("Lite review profile must be a regular file with no symbolic links");
      }
      tree = object!;
    }
    return git(["cat-file", "blob", tree], MAX_PROFILE_BYTES);
  };

  if (ctx.profilePath) {
    assertSafeProfilePath(ctx.profilePath);
    const requested = resolve(ctx.repoPath, ctx.profilePath);
    const lexicalRelative = relative(resolve(ctx.repoPath), requested);
    const parents = repositorySubdirectory.split(sep).filter(Boolean).map(() => "..");
    const lexicalRoot = resolve(ctx.repoPath, ...parents);
    const rootRelative = relative(lexicalRoot, requested);
    let selection = requested;
    if (isRepoRelativePath(lexicalRelative)) {
      selection = resolve(workingDirectory, lexicalRelative);
    } else if (isRepoRelativePath(rootRelative) && realpathSync(lexicalRoot) === repoRoot) {
      selection = resolve(repoRoot, rootRelative);
    }
    const profilePath = (await resolveProfilePath({ ...ctx, repoPath: repoRoot, profilePath: selection }, async () => false))!;
    if (!isRepoRelativePath(relative(repoRoot, selection))) return profileFacts(await readExternalProfile(profilePath, repoRoot));
    const path = relative(repoRoot, profilePath);
    if (!path) throw new Error("Lite review profile must be a regular file");
    const snapshot = await readSnapshot(path);
    if (snapshot === undefined) throw new Error("explicit Lite review profile is missing from the merge base or review refs were not supplied");
    return profileFacts(snapshot);
  }

  let snapshot: string | undefined;
  const profilePath = await resolveProfilePath({
    ...ctx,
    repoPath: workingDirectory === repoRoot ? ctx.repoPath : repoRoot,
  }, async (path) => {
    snapshot = await readSnapshot(path);
    return snapshot !== undefined;
  });
  if (snapshot !== undefined) return profileFacts(snapshot);
  return profilePath ? profileFacts(await readExternalProfile(profilePath, repoRoot)) : "";
}

function assertSafeProfilePath(path: string): void {
  if (path.includes("\0") || path.split(/[\\/]/).some((component) => component.toLowerCase() === ".git")) {
    throw new Error("invalid Lite review profile path");
  }
}

async function readExternalProfile(path: string, repoRoot: string): Promise<string> {
  assertSafeProfilePath(path);
  const physicalPath = join(realpathSync(dirname(path)), basename(path));
  assertSafeProfilePath(physicalPath);
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (isRepoRelativePath(relative(repoRoot, realpathSync(parent)))) {
      throw new Error("external Lite review profile points inside the repository");
    }
  }
  const selected = lstatSync(physicalPath);
  if (!selected.isFile()) throw new Error("external Lite review profile must be a regular file");
  const file = await open(physicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || selected.ino !== stat.ino || selected.dev !== stat.dev) {
      throw new Error("external Lite review profile changed while opening");
    }
    const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_PROFILE_BYTES) throw new Error("Lite review profile exceeds its byte limit");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    await file.close();
  }
}

function profileFacts(profile: string): string {
  let omittedSection = false;
  return profile.split("\n").filter((line) => {
    const text = line.trim();
    if (text.startsWith("## ") || text.startsWith("# ")) {
      const heading = text.toLowerCase();
      omittedSection = heading === "## lane trigger extensions" || heading === "## custom lanes";
    }
    return !omittedSection && !["<!-- manifest-extend ", "<!-- review-base:", "<!-- peregrine-profile-version:"]
      .some((prefix) => text.startsWith(prefix));
  }).join("\n").trim();
}
