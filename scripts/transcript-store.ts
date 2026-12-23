/**
 * Publishes demo artifacts (transcript + SVG) only after a passing run, and as
 * one transaction: every file is written to a temp sibling and its CONTENT is
 * fsynced there, the tracked files are moved aside, and only then are the
 * staged files renamed into place. Any failure rolls the already-replaced
 * files back from their backups, so a group write never leaves a partial
 * overwrite behind.
 *
 * Durability is honest about the platform: content fsync happens before any
 * rename, so a power loss can never leave a renamed target empty. The renames
 * themselves are fsynced only where a directory can be opened (POSIX); Windows
 * cannot fsync a directory, so there the rename durability is best effort.
 *
 * Recovery is per GROUP (transcript + SVG together), not per file: a publish
 * killed between the renames is either rolled back to old-old or completed to
 * new-new, never left as a mixed pair. Staging files still owned by a live
 * process are left alone, so parallel runs do not delete each other's work.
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
  /** fsyncs one file's content, so a later rename can never expose an empty file after a power loss. */
  syncFile(file: string): void;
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

/** fsyncs a file's content through a writable handle (Windows needs write access to flush). */
function syncFile(file: string): void {
  const fd = openSync(file, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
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
  syncFile,
  syncDir: syncDirectory,
};

/** --no-write keeps tracked artifacts untouched; both demos take it from argv. */
export function artifactsEnabled(argv: readonly string[] = process.argv): boolean {
  return !argv.includes("--no-write");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when the process exists; EPERM means it exists but belongs to another user. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Staging = { name: string; pid?: number; mtime: number };

/** The owner pid encoded in a staging name (`<base>.<pid>-<time>-<rand><suffix>`), if any. */
function stagingPid(name: string, base: string): number | undefined {
  const match = name.slice(base.length + 1).match(/^(\d+)-/);
  return match ? Number(match[1]) : undefined;
}

type TargetStaging = { target: string; dir: string; base: string; backups: Staging[]; temps: Staging[] };

/**
 * Repairs what a killed publish left behind for one artifact GROUP. A publish
 * commits by renaming every target to a backup and every staged temp into
 * place, so the group's state is decided once, not file by file:
 * - a missing target with a backup means the commit was killed mid-way: every
 *   backup is restored, so the group is old-old again;
 * - otherwise, if backups exist, the commit had finished its renames: a target
 *   that still has staged content (no backup of its own yet) is completed from
 *   its newest temp, so the group is new-new;
 * - leftovers of runs that are gone are removed; staging of a live process is
 *   never touched (a parallel run owns it).
 * Called by every publish attempt (passing or not), so abandoned staging is
 * cleaned up even when the current run fails.
 */
export function recoverArtifacts(
  fs: ArtifactFs,
  targets: readonly string[],
  isAlive: (pid: number) => boolean = processAlive,
): void {
  const found: TargetStaging[] = [];
  for (const target of targets) {
    const dir = path.dirname(target);
    const base = path.basename(target);
    let siblings: string[];
    try {
      siblings = fs.list(dir);
    } catch {
      continue; // no directory yet: nothing to recover
    }
    const ours = siblings.filter((name) => name.startsWith(`${base}.`));
    const entry = (name: string): Staging => ({ name, pid: stagingPid(name, base), mtime: fs.mtime(path.join(dir, name)) });
    found.push({
      target,
      dir,
      base,
      backups: ours.filter((name) => name.endsWith(".bak")).map(entry),
      temps: ours.filter((name) => name.endsWith(".tmp")).map(entry),
    });
  }
  const live = (staging: Staging): boolean => staging.pid !== undefined && isAlive(staging.pid);
  if (found.some((entry) => [...entry.backups, ...entry.temps].some(live))) return;

  const newest = (staging: Staging[]): Staging | undefined => [...staging].sort((a, b) => a.mtime - b.mtime).at(-1);
  const midCommit = found.some((entry) => entry.backups.length > 0 && !fs.exists(entry.target));
  if (midCommit) {
    for (const entry of found) {
      const backup = newest(entry.backups);
      if (backup) fs.rename(path.join(entry.dir, backup.name), entry.target);
    }
  } else if (found.some((entry) => entry.backups.length > 0)) {
    for (const entry of found) {
      const temp = entry.backups.length === 0 ? newest(entry.temps) : undefined;
      if (temp) fs.rename(path.join(entry.dir, temp.name), entry.target);
    }
  }
  for (const entry of found) {
    const leftovers = [...entry.backups, ...entry.temps];
    for (const staging of leftovers) {
      const file = path.join(entry.dir, staging.name);
      if (fs.exists(file)) fs.remove(file);
    }
    if (leftovers.length > 0) fs.syncDir(entry.dir);
  }
}

/**
 * Writes all artifacts when `outcome` equals `okOutcome`; returns false (and
 * publishes nothing) otherwise. Abandoned staging is recovered first either
 * way. Throws when a write fails; targets already replaced in this call are
 * restored from their backups first.
 */
export function publishArtifacts(
  outcome: string,
  okOutcome: string,
  artifacts: Artifact[],
  fs: ArtifactFs = REAL_FS,
): boolean {
  recoverArtifacts(fs, artifacts.map((artifact) => artifact.path));
  if (outcome !== okOutcome) return false;
  // The stamp names the temp and backup siblings: pid and time alone can
  // collide (two publishes in one millisecond), the random part cannot.
  const stamp = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const staged: { temp: string; target: string }[] = [];
  const touched: { target: string; backup?: string; installed: boolean }[] = [];
  try {
    for (const artifact of artifacts) {
      fs.mkdir(path.dirname(artifact.path));
      // Registered before the write: a failed write or fsync still removes its temp.
      const temp = `${artifact.path}.${stamp}.tmp`;
      staged.push({ temp, target: artifact.path });
      fs.writeFile(temp, artifact.content);
      // The content is durable before it can be renamed into place.
      fs.syncFile(temp);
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

/**
 * Writes a failed run's output next to the tracked transcript
 * (`<target>.failed.log`), content fsynced: a failure leaves durable evidence
 * on disk instead of only console text. It never touches the tracked file.
 * Returns the path written.
 */
export function writeFailedLog(target: string, content: string, fs: ArtifactFs = REAL_FS): string {
  const file = `${target}.failed.log`;
  fs.mkdir(path.dirname(file));
  fs.writeFile(file, content);
  fs.syncFile(file);
  return file;
}
