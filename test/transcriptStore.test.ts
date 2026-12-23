// Atomic artifact publishing: a failed demo run must never touch the tracked
// transcript/SVG, and a passing run replaces both only after every write was
// staged to a temp sibling. A failure during the final renames rolls the group
// back, so there is never a partial overwrite; a process killed between the
// renames is recovered from its backup by the next run. Filesystem tests run in
// a throwaway temp dir.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { artifactsEnabled, publishArtifacts, recoverArtifacts, type ArtifactFs } from "../scripts/transcript-store.js";
import { runDemo, type Transcript } from "../scripts/agent-harness.js";

const OK = "ALL ASSERTIONS PASSED";

function workspace(t: { after: (fn: () => void) => void }): { dir: string; transcript: string; svg: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sic-transcript-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, "demo-transcript.log");
  const svg = path.join(dir, "docs", "demo.svg");
  mkdirSync(path.dirname(svg), { recursive: true });
  writeFileSync(transcript, "GOOD RUN\n");
  writeFileSync(svg, "<svg>good</svg>");
  return { dir, transcript, svg };
}

/** The real filesystem with selected operations overridden (the transaction seam). */
function wrappingFs(overrides: Partial<ArtifactFs> = {}): ArtifactFs {
  return {
    mkdir: (dir) => mkdirSync(dir, { recursive: true }),
    writeFile: (file, content) => writeFileSync(file, content),
    rename: (from, to) => renameSync(from, to),
    remove: (file) => rmSync(file, { force: true }),
    exists: (file) => existsSync(file),
    list: (dir) => readdirSync(dir),
    mtime: (file) => statSync(file).mtimeMs,
    syncFile: () => {},
    syncDir: () => {},
    ...overrides,
  };
}

/** Real filesystem, except rename fails when `failOn` says so (the transaction seam). */
function failingFs(failOn: (from: string, to: string) => boolean): ArtifactFs {
  return wrappingFs({
    rename: (from, to) => {
      if (failOn(from, to)) throw new Error("simulated rename failure");
      renameSync(from, to);
    },
  });
}

type FakeEntry = { content: string; durable: boolean; mtime: number };

/** In-memory fs that models power loss: un-fsynced content is gone when the power goes. */
function durableFs(): {
  fs: ArtifactFs;
  seed(file: string, content: string): void;
  read(file: string): string | undefined;
  powerLoss(): void;
} {
  const files = new Map<string, FakeEntry>();
  let clock = 0;
  const put = (file: string, entry: { content: string; durable: boolean }): void => {
    files.set(file, { ...entry, mtime: ++clock });
  };
  const fs: ArtifactFs = {
    mkdir: () => {},
    writeFile: (file, content) => put(file, { content, durable: false }),
    syncFile: (file) => {
      const entry = files.get(file);
      if (entry) entry.durable = true;
    },
    rename: (from, to) => {
      const entry = files.get(from);
      if (!entry) throw new Error(`rename: ${from} does not exist`);
      files.delete(from);
      put(to, entry);
    },
    remove: (file) => {
      files.delete(file);
    },
    exists: (file) => files.has(file),
    list: (dir) => [...files.keys()].filter((file) => path.dirname(file) === dir).map((file) => path.basename(file)),
    mtime: (file) => files.get(file)?.mtime ?? 0,
    syncDir: () => {},
  };
  return {
    fs,
    seed: (file, content) => put(file, { content, durable: true }),
    read: (file) => files.get(file)?.content,
    powerLoss: () => {
      for (const [file, entry] of files) if (!entry.durable) files.set(file, { ...entry, content: "" });
    },
  };
}

/** Runs a real publish in a child that kills itself at the chosen point, leaving the crash window behind. */
function crashPublish(dir: string, transcript: string, svg: string, mode: "after-backup" | "after-install"): void {
  const script = path.join(dir, `crash-${mode}.ts`);
  const moduleUrl = new URL("../scripts/transcript-store.ts", import.meta.url).href;
  writeFileSync(
    script,
    `import { publishArtifacts } from ${JSON.stringify(moduleUrl)};
import * as fs from "node:fs";
const transcript = ${JSON.stringify(transcript)};
const seam = {
  mkdir: (dir: string) => fs.mkdirSync(dir, { recursive: true }),
  writeFile: (file: string, content: string) => fs.writeFileSync(file, content),
  rename: (from: string, to: string) => {
    fs.renameSync(from, to);
    const mode = ${JSON.stringify(mode)};
    if (mode === "after-backup" && to.startsWith(transcript + ".") && to.endsWith(".bak")) process.kill(process.pid, "SIGKILL");
    if (mode === "after-install" && to === transcript && from.endsWith(".tmp")) process.kill(process.pid, "SIGKILL");
  },
  remove: (file: string) => fs.rmSync(file, { force: true }),
  exists: (file: string) => fs.existsSync(file),
  list: (dir: string) => fs.readdirSync(dir),
  mtime: (file: string) => fs.statSync(file).mtimeMs,
  syncFile: () => {},
  syncDir: () => {},
};
publishArtifacts("OK", "OK", [{ path: transcript, content: "NEW RUN\\n" }, { path: ${JSON.stringify(svg)}, content: "<svg>new</svg>" }], seam);
`,
  );
  const child = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8", timeout: 120_000 });
  assert.notEqual(child.status, 0, `the publishing process was killed (stdout: ${child.stdout}, stderr: ${child.stderr})`);
}

describe("publishArtifacts (demo transcript + SVG)", { concurrency: false }, () => {
  test("a failed run leaves the tracked transcript and SVG untouched", (t) => {
    const { transcript, svg } = workspace(t);
    const written = publishArtifacts("FAILED: anvil was not found in PATH", OK, [
      { path: transcript, content: "FAILED RUN\n" },
      { path: svg, content: "<svg>failed</svg>" },
    ]);
    assert.equal(written, false);
    assert.equal(readFileSync(transcript, "utf8"), "GOOD RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>good</svg>");
    assert.deepEqual(readdirSync(path.dirname(transcript)).sort(), ["demo-transcript.log", "docs"]);
    assert.deepEqual(readdirSync(path.dirname(svg)), ["demo.svg"]);
  });

  test("a passing run replaces both files after staging", (t) => {
    const { transcript, svg } = workspace(t);
    const written = publishArtifacts(OK, OK, [
      { path: transcript, content: "NEW RUN\n" },
      { path: svg, content: "<svg>new</svg>" },
    ]);
    assert.equal(written, true);
    assert.equal(readFileSync(transcript, "utf8"), "NEW RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>new</svg>");
    assert.deepEqual(readdirSync(path.dirname(transcript)).sort(), ["demo-transcript.log", "docs"]);
    assert.deepEqual(readdirSync(path.dirname(svg)), ["demo.svg"]);
  });

  test("a staging failure publishes nothing and leaves no temp files", (t) => {
    const { dir, transcript } = workspace(t);
    const blockedParent = path.join(dir, "blocked");
    writeFileSync(blockedParent, "not a directory");
    assert.throws(() =>
      publishArtifacts(OK, OK, [
        { path: transcript, content: "NEW RUN\n" },
        { path: path.join(blockedParent, "demo.svg"), content: "<svg>new</svg>" },
      ]),
    );
    assert.equal(readFileSync(transcript, "utf8"), "GOOD RUN\n");
    assert.deepEqual(readdirSync(dir).sort(), ["blocked", "demo-transcript.log", "docs"]);
  });

  test("a rename failure rolls the group back: no partial overwrite, no temp or backup leftovers", (t) => {
    const { dir, transcript, svg } = workspace(t);
    const fs = failingFs((from, to) => to === svg && from.endsWith(".tmp"));
    assert.throws(
      () =>
        publishArtifacts(
          OK,
          OK,
          [
            { path: transcript, content: "NEW RUN\n" },
            { path: svg, content: "<svg>new</svg>" },
          ],
          fs,
        ),
      /simulated rename failure/,
    );
    assert.equal(readFileSync(transcript, "utf8"), "GOOD RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>good</svg>");
    assert.deepEqual(readdirSync(dir).sort(), ["demo-transcript.log", "docs"]);
    assert.deepEqual(readdirSync(path.dirname(svg)), ["demo.svg"]);
  });

  test("a publish killed between the renames is recovered from its backup by the next run", (t) => {
    const { dir, transcript } = workspace(t);
    // A real child process publishes until rename(target -> backup) is done and
    // then kills itself - no exception, no rollback: exactly the crash window.
    const script = path.join(dir, "crash.ts");
    const moduleUrl = new URL("../scripts/transcript-store.ts", import.meta.url).href;
    writeFileSync(
      script,
      `import { publishArtifacts } from ${JSON.stringify(moduleUrl)};
import * as fs from "node:fs";
const target = ${JSON.stringify(transcript)};
const seam = {
  mkdir: (dir: string) => fs.mkdirSync(dir, { recursive: true }),
  writeFile: (file: string, content: string) => fs.writeFileSync(file, content),
  rename: (from: string, to: string) => {
    fs.renameSync(from, to);
    if (to.endsWith(".bak")) process.kill(process.pid, "SIGKILL");
  },
  remove: (file: string) => fs.rmSync(file, { force: true }),
  exists: (file: string) => fs.existsSync(file),
  list: (dir: string) => fs.readdirSync(dir),
  mtime: (file: string) => fs.statSync(file).mtimeMs,
  syncFile: () => {},
  syncDir: () => {},
};
publishArtifacts("OK", "OK", [{ path: target, content: "CRASHED RUN\\n" }], seam);
`,
    );
    const child = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8", timeout: 120_000 });
    assert.notEqual(child.status, 0, `the publishing process was killed (stdout: ${child.stdout}, stderr: ${child.stderr})`);
    assert.equal(existsSync(transcript), false, "the crash left the target renamed away");
    const backup = readdirSync(dir).find((name) => name.startsWith("demo-transcript.log.") && name.endsWith(".bak"));
    assert.ok(backup, "the backup survived the crash");
    assert.equal(readFileSync(path.join(dir, backup), "utf8"), "GOOD RUN\n");

    const renames: { from: string; to: string }[] = [];
    const written = publishArtifacts(
      OK,
      OK,
      [{ path: transcript, content: "NEW RUN\n" }],
      wrappingFs({
        rename: (from, to) => {
          renames.push({ from, to });
          renameSync(from, to);
        },
      }),
    );
    assert.equal(written, true);
    assert.equal(readFileSync(transcript, "utf8"), "NEW RUN\n");
    assert.ok(
      renames.some(({ from, to }) => from.endsWith(".bak") && to === transcript),
      "the orphan backup was restored before publishing",
    );
    assert.deepEqual(readdirSync(dir).filter((name) => name !== "crash.ts").sort(), ["demo-transcript.log", "docs"], "no leftovers");
  });

  test("the renames are fsynced: every artifact directory is synced", (t) => {
    const { dir, transcript, svg } = workspace(t);
    const synced: string[] = [];
    const written = publishArtifacts(
      OK,
      OK,
      [
        { path: transcript, content: "NEW RUN\n" },
        { path: svg, content: "<svg>new</svg>" },
      ],
      wrappingFs({ syncDir: (directory) => synced.push(directory) }),
    );
    assert.equal(written, true);
    assert.ok(synced.includes(dir), "the transcript directory is synced");
    assert.ok(synced.includes(path.join(dir, "docs")), "the SVG directory is synced");
  });

  test("the staged content is fsynced before the rename that commits it", (t) => {
    const { transcript, svg } = workspace(t);
    const synced: string[] = [];
    const renamedTemps: { from: string; syncedBefore: boolean }[] = [];
    const written = publishArtifacts(
      OK,
      OK,
      [
        { path: transcript, content: "NEW RUN\n" },
        { path: svg, content: "<svg>new</svg>" },
      ],
      wrappingFs({
        syncFile: (file) => synced.push(file),
        rename: (from, to) => {
          if (from.endsWith(".tmp")) renamedTemps.push({ from, syncedBefore: synced.includes(from) });
          renameSync(from, to);
        },
      }),
    );
    assert.equal(written, true);
    assert.equal(renamedTemps.length, 2);
    for (const { from, syncedBefore } of renamedTemps) assert.equal(syncedBefore, true, `${from} was renamed without fsyncing its content`);
  });

  test("power loss cannot empty a published group: content is durable before the rename", () => {
    const transcriptPath = path.join("demo", "demo-transcript.log");
    const svgPath = path.join("demo", "docs", "demo.svg");
    const durable = durableFs();
    durable.seed(transcriptPath, "GOOD RUN\n");
    durable.seed(svgPath, "<svg>good</svg>");
    const written = publishArtifacts(
      OK,
      OK,
      [
        { path: transcriptPath, content: "NEW RUN\n" },
        { path: svgPath, content: "<svg>new</svg>" },
      ],
      durable.fs,
    );
    assert.equal(written, true);
    durable.powerLoss();
    // Without the content fsync the rename survives but the data does not.
    assert.equal(durable.read(transcriptPath), "NEW RUN\n");
    assert.equal(durable.read(svgPath), "<svg>new</svg>");
    // A run after the power loss still sees one consistent group.
    recoverArtifacts(durable.fs, [transcriptPath, svgPath]);
    assert.equal(durable.read(transcriptPath), "NEW RUN\n");
    assert.equal(durable.read(svgPath), "<svg>new</svg>");
  });

  test("a failed run still cleans abandoned staging and repairs a killed commit", (t) => {
    const { dir, transcript } = workspace(t);
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    assert.ok(typeof dead === "number");
    renameSync(transcript, `${transcript}.${dead}-1-abcd.bak`);
    writeFileSync(`${transcript}.${dead}-2-abcd.tmp`, "STAGED\n");
    const written = publishArtifacts("FAILED: boom", OK, [{ path: transcript, content: "NEW RUN\n" }]);
    assert.equal(written, false);
    assert.equal(readFileSync(transcript, "utf8"), "GOOD RUN\n", "the orphan backup was restored");
    assert.deepEqual(readdirSync(dir).sort(), ["demo-transcript.log", "docs"]);
  });

  test("recovery is per group: a killed commit is completed for every artifact", (t) => {
    const { dir, transcript, svg } = workspace(t);
    crashPublish(dir, transcript, svg, "after-install");
    // The crash left a mixed pair: new transcript, old SVG with its staged content.
    assert.equal(readFileSync(transcript, "utf8"), "NEW RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>good</svg>");
    recoverArtifacts(wrappingFs(), [transcript, svg]);
    assert.equal(readFileSync(transcript, "utf8"), "NEW RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>new</svg>", "the group is completed together, never left mixed");
    assert.deepEqual(readdirSync(dir).filter((name) => !name.startsWith("crash-")).sort(), ["demo-transcript.log", "docs"]);
  });

  test("recovery is per group: a missing target rolls the whole pair back", (t) => {
    const { dir, transcript, svg } = workspace(t);
    crashPublish(dir, transcript, svg, "after-backup");
    assert.equal(existsSync(transcript), false);
    assert.equal(readFileSync(svg, "utf8"), "<svg>good</svg>");
    recoverArtifacts(wrappingFs(), [transcript, svg]);
    assert.equal(readFileSync(transcript, "utf8"), "GOOD RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>good</svg>");
    assert.deepEqual(readdirSync(dir).filter((name) => !name.startsWith("crash-")).sort(), ["demo-transcript.log", "docs"]);
  });

  test("a parallel publish never deletes another run's staging", (t) => {
    const { dir, transcript, svg } = workspace(t);
    let nested = false;
    const outerFs = wrappingFs({
      writeFile: (file, content) => {
        writeFileSync(file, content);
        if (!nested && file.startsWith(transcript) && file.endsWith(".tmp")) {
          nested = true;
          // A second run publishes the same group while the first is mid-staging.
          const inner = publishArtifacts(OK, OK, [
            { path: transcript, content: "OTHER RUN\n" },
            { path: svg, content: "<svg>other</svg>" },
          ]);
          assert.equal(inner, true);
        }
      },
    });
    const written = publishArtifacts(
      OK,
      OK,
      [
        { path: transcript, content: "NEW RUN\n" },
        { path: svg, content: "<svg>new</svg>" },
      ],
      outerFs,
    );
    assert.equal(written, true);
    // The outer run commits last: its group wins whole, and no staging is left.
    assert.equal(readFileSync(transcript, "utf8"), "NEW RUN\n");
    assert.equal(readFileSync(svg, "utf8"), "<svg>new</svg>");
    assert.deepEqual(readdirSync(dir).sort(), ["demo-transcript.log", "docs"]);
  });

  test("stamps never collide: two publishes in the same millisecond use distinct temp and backup names", (t) => {
    const { transcript } = workspace(t);
    const temps: string[] = [];
    const backups: string[] = [];
    const recordingFs = () =>
      wrappingFs({
        writeFile: (file, content) => {
          temps.push(file);
          writeFileSync(file, content);
        },
        rename: (from, to) => {
          if (to !== transcript) backups.push(to);
          renameSync(from, to);
        },
      });
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      publishArtifacts(OK, OK, [{ path: transcript, content: "one\n" }], recordingFs());
      publishArtifacts(OK, OK, [{ path: transcript, content: "two\n" }], recordingFs());
    } finally {
      Date.now = realNow;
    }
    assert.equal(temps.length, 2);
    assert.equal(backups.length, 2);
    assert.notEqual(temps[0], temps[1], "same pid and millisecond, still a distinct temp");
    assert.notEqual(backups[0], backups[1], "same pid and millisecond, still a distinct backup");
  });

  test("--no-write disables artifact writes", () => {
    assert.equal(artifactsEnabled([]), true);
    assert.equal(artifactsEnabled(["--other"]), true);
    assert.equal(artifactsEnabled(["--no-write"]), false);
  });
});

describe("runDemo: a failing publish never masks the run error", { concurrency: false }, () => {
  function stubTranscript(flush: () => void): Transcript {
    return { lines: [], failures: [], okOutcome: "OK", log: () => {}, flush };
  }

  test("a flush that throws keeps the body error as the outcome", async (t) => {
    const previous = process.exitCode;
    t.after(() => {
      process.exitCode = previous;
    });
    // Must resolve, not reject with the flush error: the run already failed.
    await runDemo(stubTranscript(() => {
      throw new Error("publish exploded");
    }), async () => {
      throw new Error("boom");
    });
    assert.equal(process.exitCode, 1);
  });

  test("a flush that throws after a passing run is surfaced", async (t) => {
    const previous = process.exitCode;
    t.after(() => {
      process.exitCode = previous;
    });
    await assert.rejects(
      () =>
        runDemo(stubTranscript(() => {
          throw new Error("publish exploded");
        }), async () => {}),
      /publish exploded/,
    );
  });
});
