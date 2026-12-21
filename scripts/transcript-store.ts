/**
 * Publishes demo artifacts (transcript + SVG) only after a passing run, and as
 * one transaction: every file is staged to a temp sibling, the tracked files are
 * moved aside, and only then are the staged files renamed into place. Any
 * failure rolls the already-replaced files back from their backups, so a group
 * write never leaves a partial overwrite behind.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type Artifact = { path: string; content: string };

/** Filesystem seam: the real fs by default, a failing wrapper in tests. */
export type ArtifactFs = {
  mkdir(dir: string): void;
  writeFile(file: string, content: string): void;
  rename(from: string, to: string): void;
  remove(file: string): void;
  exists(file: string): boolean;
};

const REAL_FS: ArtifactFs = {
  mkdir: (dir) => mkdirSync(dir, { recursive: true }),
  writeFile: (file, content) => writeFileSync(file, content),
  rename: (from, to) => renameSync(from, to),
  remove: (file) => rmSync(file, { force: true }),
  exists: (file) => existsSync(file),
};

/** --no-write keeps tracked artifacts untouched; both demos take it from argv. */
export function artifactsEnabled(argv: readonly string[] = process.argv): boolean {
  return !argv.includes("--no-write");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Writes all artifacts when `outcome` equals `okOutcome`; returns false (and
 * writes nothing) otherwise. Throws when a write fails; targets already
 * replaced in this call are restored from their backups first.
 */
export function publishArtifacts(
  outcome: string,
  okOutcome: string,
  artifacts: Artifact[],
  fs: ArtifactFs = REAL_FS,
): boolean {
  if (outcome !== okOutcome) return false;
  const stamp = `${process.pid}-${Date.now()}`;
  const staged: { temp: string; target: string }[] = [];
  const touched: { target: string; backup?: string; installed: boolean }[] = [];
  try {
    for (const artifact of artifacts) {
      fs.mkdir(path.dirname(artifact.path));
      const temp = `${artifact.path}.${stamp}.tmp`;
      fs.writeFile(temp, artifact.content);
      staged.push({ temp, target: artifact.path });
    }
    for (const { temp, target } of staged) {
      const backup = fs.exists(target) ? `${target}.${stamp}.bak` : undefined;
      if (backup) fs.rename(target, backup);
      const entry = { target, backup, installed: false };
      touched.push(entry);
      fs.rename(temp, target);
      entry.installed = true;
    }
    for (const { backup } of touched) if (backup) fs.remove(backup);
    return true;
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const { target, backup, installed } of touched.reverse()) {
      try {
        if (installed) fs.remove(target);
        if (backup) fs.rename(backup, target);
      } catch (rollbackError) {
        rollbackErrors.push(`${target}: ${message(rollbackError)}`);
      }
    }
    if (rollbackErrors.length > 0) throw new Error(`${message(error)}; rollback failed for ${rollbackErrors.join(", ")}`);
    throw error;
  } finally {
    for (const { temp } of staged) fs.remove(temp);
  }
}
