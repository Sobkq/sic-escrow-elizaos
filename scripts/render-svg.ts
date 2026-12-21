/**
 * Renders a demo transcript as a terminal-style SVG, so the README shows the
 * real run instead of a hand-drawn screenshot. Pure text in, SVG out: the
 * demos call it with their own transcript on a passing run, and the CLI
 * regenerates the file from a committed transcript:
 *
 *   npm run svg -- demo-transcript.log docs/demo.svg "npm run demo"
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type SvgOptions = { title?: string; fontSize?: number };

const DEFAULT_TITLE = "sic-escrow demo";
const BACKGROUND = "#282c34";
const TITLE_BAR = "#21252b";
const DEFAULT_FILL = "#abb2bf";

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
    return map[char] ?? char;
  });
}

/** Color by what the line is (assertion, negative path, balance, outcome), never by inventing text. */
function styleOf(line: string): { fill: string; bold: boolean } {
  if (line.includes("FAIL")) return { fill: "#e06c75", bold: true };
  if (line.startsWith("negative ")) return { fill: "#e5c07b", bold: false };
  if (line.startsWith("assert ")) return { fill: line.trimEnd().endsWith("OK") ? "#98c379" : "#e06c75", bold: false };
  if (line.startsWith("balances ")) return { fill: "#56b6c2", bold: false };
  if (line.startsWith("outcome:") || line.includes("ALL ASSERTIONS PASSED") || line.includes("ALL EDGE SCENARIOS PASSED")) {
    return { fill: "#98c379", bold: true };
  }
  if (line.startsWith("step ") || line.startsWith("scenario ")) return { fill: "#61afef", bold: false };
  return { fill: DEFAULT_FILL, bold: false };
}

export function transcriptToSvg(lines: string[], options: SvgOptions = {}): string {
  const title = options.title ?? DEFAULT_TITLE;
  const fontSize = options.fontSize ?? 13;
  const charWidth = fontSize * 0.6;
  const lineHeight = Math.round(fontSize * 1.6);
  const padding = 16;
  const titleHeight = 36;
  const columns = Math.max(40, ...lines.map((line) => line.length));
  const width = Math.ceil(padding * 2 + columns * charWidth);
  const height = titleHeight + padding * 2 + Math.max(lines.length, 1) * lineHeight;

  const body = lines.map((line, index) => {
    const { fill, bold } = styleOf(line);
    const y = titleHeight + padding + index * lineHeight + lineHeight - 5;
    return `    <text x="${padding}" y="${y}" fill="${fill}"${bold ? ' font-weight="bold"' : ""}>${escapeXml(line)}</text>`;
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace" font-size="${fontSize}">`,
    `  <rect width="${width}" height="${height}" rx="8" fill="${BACKGROUND}"/>`,
    `  <rect width="${width}" height="${titleHeight}" rx="8" fill="${TITLE_BAR}"/>`,
    `  <rect y="${titleHeight - 8}" width="${width}" height="8" fill="${TITLE_BAR}"/>`,
    `  <circle cx="18" cy="18" r="6" fill="#e06c75"/>`,
    `  <circle cx="38" cy="18" r="6" fill="#e5c07b"/>`,
    `  <circle cx="58" cy="18" r="6" fill="#98c379"/>`,
    `  <text x="76" y="22.5" fill="#9da5b4">${escapeXml(title)}</text>`,
    ...body,
    "</svg>",
    "",
  ].join("\n");
}

/** Reads a transcript file and writes the SVG; trailing blank lines are dropped. */
export function renderTranscriptFile(transcriptPath: string, svgPath: string, options: SvgOptions = {}): void {
  const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  mkdirSync(path.dirname(svgPath), { recursive: true });
  writeFileSync(svgPath, transcriptToSvg(lines, options));
}

function entryUrl(): string {
  const arg = process.argv[1];
  if (!arg) return "";
  return pathToFileURL(arg).href;
}

if (import.meta.url === entryUrl()) {
  const [input, output, ...title] = process.argv.slice(2);
  if (!input || !output) {
    console.error("usage: tsx scripts/render-svg.ts <transcript.log> <out.svg> [title]");
    process.exitCode = 1;
  } else {
    renderTranscriptFile(input, output, title.length > 0 ? { title: title.join(" ") } : {});
    console.log(`wrote ${output}`);
  }
}
