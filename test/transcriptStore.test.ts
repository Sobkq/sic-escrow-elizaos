// Atomic artifact publishing: a failed demo run must never touch the tracked
// transcript/SVG, and a passing run replaces both only after every write was
// staged to a temp sibling. A failure during the final renames rolls the group
// back, so there is never a partial overwrite. Filesystem tests run in a
// throwaway temp dir.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { artifactsEnabled, publishArtifacts, type ArtifactFs } from "../scripts/transcript-store.js";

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

/** Real filesystem, except rename fails when `failOn` says so (the transaction seam). */
function failingFs(failOn: (from: string, to: string) => boolean): ArtifactFs {
  return {
    mkdir: (dir) => mkdirSync(dir, { recursive: true }),
    writeFile: (file, content) => writeFileSync(file, content),
    rename: (from, to) => {
      if (failOn(from, to)) throw new Error("simulated rename failure");
      renameSync(from, to);
    },
    remove: (file) => rmSync(file, { force: true }),
    exists: (file) => existsSync(file),
  };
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

  test("--no-write disables artifact writes", () => {
    assert.equal(artifactsEnabled([]), true);
    assert.equal(artifactsEnabled(["--other"]), true);
    assert.equal(artifactsEnabled(["--no-write"]), false);
  });
});
