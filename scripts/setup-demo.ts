/**
 * Bootstraps the demo prerequisites so a fresh clone can run `npm run demo`:
 * clones the upstream sic-escrow checkout into <repo>/work/upstream/sic-escrow
 * when it is missing and installs the Foundry dependencies pinned in its
 * foundry.lock. `forge install` alone is not enough: with a lockfile and an
 * empty lib/ it is a no-op, and it skips a partially populated lib/.
 * Idempotent: only missing pieces are installed.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  FOUNDRY_DEP_REPOS,
  REPO_ROOT,
  UPSTREAM_REPO,
  UPSTREAM_REV,
  UPSTREAM_ROOT,
  assertPinned,
  isInstalledDir,
  missingDeps,
  parseFoundryLock,
  requireNode,
  requireTool,
  run,
  type FoundryDep,
} from "./agent-harness.js";

const lib = path.join(UPSTREAM_ROOT, "lib");
const lockPath = path.join(UPSTREAM_ROOT, "foundry.lock");

function revMatches(expected: string, actual: string): boolean {
  const e = expected.trim().toLowerCase();
  const a = actual.trim().toLowerCase();
  if (!e || !a) return false;
  // Full 40-char hash: compare exactly. Shorter: accept a prefix match.
  if (e.length === 40 && a.length === 40) return e === a;
  return e.startsWith(a) || a.startsWith(e);
}

async function verifyInstalledDep(dep: FoundryDep, target: string): Promise<void> {
  const label = `Foundry dependency "${dep.name}" (${target})`;
  const { stdout: headOut } = await run("git", ["-C", target, "rev-parse", "HEAD"], { timeoutMs: 120_000 });
  const head = headOut.trim();
  if (dep.rev) {
    if (!revMatches(dep.rev, head)) {
      throw new Error(
        `${label} is checked out at ${head}, but foundry.lock pins rev ${dep.rev}. ` +
          `Refusing to continue (pinned dependency drift). Remove the directory and re-run setup:demo to reinstall the pinned rev.`,
      );
    }
    return;
  }
  if (dep.tag) {
    let tagCommit: string;
    try {
      const { stdout } = await run("git", ["-C", target, "rev-parse", "--verify", `refs/tags/${dep.tag}^{commit}`], { timeoutMs: 120_000 });
      tagCommit = stdout.trim();
    } catch {
      try {
        const { stdout } = await run("git", ["-C", target, "rev-parse", "--verify", `refs/tags/${dep.tag}`], { timeoutMs: 120_000 });
        tagCommit = stdout.trim();
      } catch (error) {
        throw new Error(
          `${label} has only a tag pin (${dep.tag}) but the tag cannot be resolved locally: ${error instanceof Error ? error.message : String(error)}. ` +
            `Refusing to continue (cannot confirm pinned dependency). Remove the directory and re-run setup:demo.`,
        );
      }
    }
    if (!revMatches(tagCommit, head)) {
      throw new Error(
        `${label} is checked out at ${head}, but tag ${dep.tag} resolves to ${tagCommit}. ` +
          `Refusing to continue (pinned dependency drift). Remove the directory and re-run setup:demo to reinstall the pinned tag.`,
      );
    }
    return;
  }
  throw new Error(
    `${label} has no reproducible pin in foundry.lock (tag/rev missing); refusing to trust an unpinned existing dependency.`,
  );
}

/** Installs one pinned dep with plain git: tag first (shallow), then the pinned rev. Fails hard when the pin cannot be reproduced. */
async function installDep(dep: FoundryDep): Promise<void> {
  const url = FOUNDRY_DEP_REPOS[dep.name];
  const target = path.join(lib, dep.name);
  if (!url) {
    throw new Error(`No known repository for Foundry dependency "${dep.name}" (${target}); cannot install the pinned dependency.`);
  }
  if (dep.tag) {
    const pin = dep.rev ? `${dep.tag} (${dep.rev})` : dep.tag;
    console.log(`installing ${dep.name}@${pin} - pinned by foundry.lock`);
    let cloned = false;
    try {
      await run("git", ["clone", "--depth", "1", "--branch", dep.tag, url, target], { timeoutMs: 600_000 });
      cloned = true;
    } catch {
      const next = dep.rev ? "trying the pinned rev" : "no pinned rev available";
      console.warn(`WARNING: could not clone ${dep.name} at tag ${dep.tag}; ${next}.`);
      rmSync(target, { recursive: true, force: true });
    }
    if (cloned) {
      // A tag can move: the checkout must match the rev the lock pins, not just the tag name.
      try {
        const { stdout } = await run("git", ["-C", target, "rev-parse", "HEAD"], { timeoutMs: 120_000 });
        assertPinned(dep, stdout);
        return;
      } catch (error) {
        rmSync(target, { recursive: true, force: true });
        if (!dep.rev) throw error;
        console.warn(`WARNING: ${dep.name} tag ${dep.tag} did not match pinned rev; trying the pinned rev.`);
      }
    }
  }
  if (dep.rev) {
    console.log(`installing ${dep.name}@${dep.rev} - pinned by foundry.lock`);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await run("git", ["clone", url, target], { timeoutMs: 600_000 });
        await run("git", ["-C", target, "checkout", dep.rev], { timeoutMs: 120_000 });
        return;
      } catch (error) {
        lastError = error;
        rmSync(target, { recursive: true, force: true });
        // First attempt may fail because target existed in a bad state; retry once on a clean path.
      }
    }
    throw new Error(
      `Foundry dependency "${dep.name}" could not be installed at the pinned rev ${dep.rev} (${target}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
  throw new Error(
    `Foundry dependency "${dep.name}" has no reproducible pin in foundry.lock (tag/rev missing or unreachable); refusing to install an unpinned ref.`,
  );
}

requireNode();
await requireTool("git");

if (existsSync(UPSTREAM_ROOT)) {
  const gitDir = path.join(UPSTREAM_ROOT, ".git");
  if (!existsSync(gitDir) || !existsSync(lockPath)) {
    throw new Error(
      `upstream checkout at ${UPSTREAM_ROOT} looks incomplete (missing .git or foundry.lock). Delete that directory and rerun npm run setup:demo.`,
    );
  }
  const origin = (await run("git", ["-C", UPSTREAM_ROOT, "remote", "get-url", "origin"], { cwd: REPO_ROOT, timeoutMs: 30_000 })).stdout.trim();
  const normalized = origin.replace(/\.git$/i, "").replace(/\/+$/, "");
  let originOk = false;
  try {
    const u = new URL(normalized);
    originOk = (u.hostname.toLowerCase() === "github.com" || u.hostname.toLowerCase() === "www.github.com") && u.pathname.toLowerCase() === "/siccfo/sic-escrow";
  } catch {
    originOk = /^git@github\.com:siccfo\/sic-escrow$/i.test(normalized);
  }
  if (!originOk) {
    throw new Error(
      `upstream checkout at ${UPSTREAM_ROOT} points to unexpected origin (${origin}); expected ${UPSTREAM_REPO}. Delete that directory and rerun npm run setup:demo.`,
    );
  }
  console.log(`upstream checkout already present (${UPSTREAM_ROOT})`);
} else {
  console.log(`cloning ${UPSTREAM_REPO} -> ${UPSTREAM_ROOT}`);
  try {
    await run("git", ["clone", "--depth", "1", UPSTREAM_REPO, UPSTREAM_ROOT], { cwd: REPO_ROOT, timeoutMs: 600_000 });
  } catch (error) {
    rmSync(UPSTREAM_ROOT, { recursive: true, force: true });
    throw error;
  }
}

const upstreamHead = (await run("git", ["-C", UPSTREAM_ROOT, "rev-parse", "HEAD"], { timeoutMs: 30_000 })).stdout.trim();
if (upstreamHead !== UPSTREAM_REV) {
  console.log(`checking out pinned upstream commit ${UPSTREAM_REV}`);
  await run("git", ["-C", UPSTREAM_ROOT, "fetch", "--depth", "1", "origin", UPSTREAM_REV], { timeoutMs: 600_000 });
  await run("git", ["-C", UPSTREAM_ROOT, "checkout", "--detach", UPSTREAM_REV], { timeoutMs: 120_000 });
}

if (!existsSync(lockPath)) {
  throw new Error(`foundry.lock is missing (${lockPath}); cannot install pinned Foundry dependencies.`);
}
const deps = parseFoundryLock(JSON.parse(readFileSync(lockPath, "utf8")));
if (deps.length === 0) {
  throw new Error(`foundry.lock contains no pinned Foundry dependencies (${lockPath}); cannot install demo prerequisites.`);
}
// Fresh clone: the upstream checkout has no lib/ until we create it.
mkdirSync(lib, { recursive: true });
const missing = missingDeps(lib, deps);
for (const dep of deps) {
  const target = path.join(lib, dep.name);
  if (isInstalledDir(target)) {
    await verifyInstalledDep(dep, target);
    console.log(`ok ${dep.name} (pin verified)`);
  } else {
    await installDep(dep);
  }
}
if (missing.length === 0) {
  console.log(`demo prerequisites already present (${UPSTREAM_ROOT})`);
} else {
  console.log("setup:demo done");
}
