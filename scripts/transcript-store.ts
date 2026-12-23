/**
 * Publishes demo artifacts (transcript + SVG) only after a passing run, and as
 * one transaction: every file is staged to a temp sibling, the tracked files are
 * moved aside, and only then are the staged files renamed into place. Any
 * failure rolls the already-replaced files back from their backups, so a group
 * write never leaves a partial overwrite behind. A publish that was killed
 * between the two renames is repaired by the next one: the orphan backup is
 * restored before anything is written.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

export type Artifact = { path: string; content: string };

/** Filesystem seam: the real fs by default, a failing wrapper in tests. */
export type ArtifactFs = {
  mkdir(dir: string): void;
  writeFile(file: string, content: string): void;
  rename(from: string, to: string): void;
  remove(file: string): void;
  exists(file: string): boolean;
  list(dir: string): string[];
  mtime(file: string): number;
  /** Makes the renames in a directory durable; best effort where the platform cannot fsync a directory. */
  syncDir(dir: string): void;
};

/**
 * fsyncs a directory so completed renames survive a crash. Windows cannot open
 * a directory for fsync (EISDIR), and some filesystems refuse it (EINVAL), so
 * this is best effort: an already renamed artifact must not fail on it.
 */
function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // best effort: the rename itself is atomic even without the fsync
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const REAL_FS: ArtifactFs = {
  mkdir: (dir) => mkdirSync(dir, { recursive: true }),
  writeFile: (file, content) => writeFileSync(file, content),
  rename: (from, to) => renameSync(from, to),
  remove: (file) => rmSync(file, { force: true }),
  exists: (file) => existsSync(file),
  list: (dir) => readdirSync(dir),
  mtime: (file) => statSync(file).mtimeMs,
  syncDir: syncDirectory,
};

/** --no-write keeps tracked artifacts untouched; both demos take it from argv. */
export function artifactsEnabled(argv: readonly string[] = process.argv): boolean {
  return !argv.includes("--no-write");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Repairs what a killed publish left behind for one target. The commit
 * sequence is rename(target -> backup) then rename(staged -> target), so a
 * process killed in between leaves the target missing and the backup as the
 * only copy: the newest backup is renamed back, stale backups and the dead
 * run's staged temp files are removed. Called only by a run that is about to
 * publish, so a failed outcome still touches no tracked file.
 */
function recoverArtifact(fs: ArtifactFs, target: string): void {
  const dir = path.dirname(target);
  let siblings: string[];
  try {
    siblings = fs.list(dir);
  } catch {
    return; // no directory yet: nothing to recover
  }
  const base = path.basename(target);
  const ours = (name: string, suffix: string) => name.startsWith(`${base}.`) && name.endsWith(suffix);
  const backups = siblings.filter((name) => ours(name, ".bak"));
  if (backups.length > 0) {
    if (!fs.exists(target)) {
      // The newest backup holds the target that existed last.
      const newest = backups
        .map((name) => ({ name, at: fs.mtime(path.join(dir, name)) }))
        .sort((a, b) => a.at - b.at)
        .at(-1);
      if (newest) fs.rename(path.join(dir, newest.name), target);
    }
    for (const name of backups) {
      const file = path.join(dir, name);
      if (fs.exists(file)) fs.remove(file);
    }
    fs.syncDir(dir);
  }
  for (const name of siblings.filter((name) => ours(name, ".tmp"))) fs.remove(path.join(dir, name));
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
  for (const artifact of artifacts) recoverArtifact(fs, artifact.path);
  // The stamp names the temp and backup siblings: pid and time alone can
  // collide (two publishes in one millisecond), the random part cannot.
  const stamp = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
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
    // The renames are the commit point: fsync the directories before the
    // backups are deleted, so a crash afterwards cannot lose the target.
    const dirs = new Set(touched.map(({ target }) => path.dirname(target)));
    for (const dir of dirs) fs.syncDir(dir);
    for (const { backup } of touched) if (backup) fs.remove(backup);
    for (const dir of dirs) fs.syncDir(dir);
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
