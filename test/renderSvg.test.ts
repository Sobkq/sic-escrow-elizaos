// Renderer tests: the SVG must contain the real transcript text (escaped), not
// a hand-drawn summary. Pure function, no filesystem.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { transcriptToSvg } from "../scripts/render-svg.js";

describe("transcriptToSvg", { concurrency: false }, () => {
  test("renders every transcript line", () => {
    const lines = ["SIC two-agent Anvil demo", "step post: poster calls sic_post_task", "ALL ASSERTIONS PASSED"];
    const svg = transcriptToSvg(lines);
    for (const line of lines) assert.ok(svg.includes(line), line);
  });

  test("escapes XML special characters instead of breaking the SVG", () => {
    const svg = transcriptToSvg(["revert <InvalidStatus> & 'quoted' \"double\""]);
    assert.ok(svg.includes("&lt;InvalidStatus&gt;"));
    assert.ok(svg.includes("&amp;"));
    assert.ok(svg.includes("&apos;quoted&apos;"));
    assert.ok(svg.includes("&quot;double&quot;"));
    assert.ok(!svg.includes("<InvalidStatus>"));
  });

  test("colors real outcome lines: OK green, FAIL red, negative path yellow", () => {
    const svg = transcriptToSvg([
      "assert poster delta: expected -1.000000 got -1.000000 OK",
      "assert worker delta: expected 0.995000 got 0.994000 FAIL",
      "negative claim own task: reverted in claimTask",
    ]);
    assert.match(svg, /fill="#98c379"[^>]*>assert poster delta/);
    assert.match(svg, /fill="#e06c75"[^>]*>assert worker delta/);
    assert.match(svg, /fill="#e5c07b"[^>]*>negative claim own task/);
  });

  test("width grows with the longest line and the title is shown", () => {
    const short = transcriptToSvg(["a"], { title: "npm run demo" });
    const long = transcriptToSvg(["a".repeat(200)], { title: "npm run demo" });
    const width = (svg: string) => Number(svg.match(/width="(\d+)"/)?.[1] ?? "0");
    assert.ok(width(long) > width(short));
    assert.ok(short.includes("npm run demo"));
  });
});
