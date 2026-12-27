// Consumer smoke: pack the plugin, install the tarball together with
// sic-escrow-mcp in a clean temporary project, then import the package and
// start the MCP service through its public API (`sicPlugin.services`).
//
// This is the only check that sees the package as a consumer does: npm may
// hoist `sic-escrow-mcp` to the project root, so a hard-coded
// `<plugin>/node_modules` path works in the dev checkout and fails here.
//
// Hermetic by construction: own temp dir, no SIC_* secrets in the environment,
// every tarball lives in the temp dir and the dir is removed in `finally`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = path.resolve(packageRoot, "..", "..", "..");
const SIC_MCP_PACKAGE = "sic-escrow-mcp";

/** Env for every child: the system basics npm/node need, never SIC_* settings or secrets. */
function minimalEnv() {
  const keep = [
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "OS",
    "LANG",
    "LC_ALL",
    "SHELL",
    "USER",
    "LOGNAME",
    "TZ",
  ];
  const env = {};
  for (const name of keep) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

/** Shell-safe argument quoting for the one string command passed to the shell. */
function quote(arg) {
  if (/^[A-Za-z0-9_@./:=+-]+$/.test(arg)) return arg;
  if (process.platform === "win32") return `"${arg.replace(/"/g, '""')}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Runs one command through the shell (npm is npm.cmd on Windows).
 * Returns stdout when `capture` is set, so npm's --json output can be parsed.
 */
function run(command, args, cwd, { capture = false, shell = true } = {}) {
  const line = shell ? [command, ...args.map(quote)].join(" ") : [command, ...args].join(" ");
  console.log(`$ ${line}`);
  const options = {
    cwd,
    env: minimalEnv(),
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  };
  // Direct spawn for a real executable (node): no shell means no quote mangling.
  const result = shell ? spawnSync(line, { ...options, shell: true }) : spawnSync(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`command failed with exit ${result.status}: ${line}`);
  }
  return result.stdout ?? "";
}

/** Packs a directory and returns the tarball path (npm --json keeps stdout parseable). */
function pack(dir, destination) {
  const stdout = run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", destination], dir, {
    capture: true,
  });
  const [packed] = JSON.parse(stdout);
  return path.join(destination, packed.filename);
}

/** Version of sic-escrow-mcp pinned by the plugin manifest. */
function pinnedMcpVersion() {
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const spec = manifest.dependencies?.[SIC_MCP_PACKAGE] ?? "";
  return spec.replace(/^[^0-9]*/, "") || "latest";
}

/**
 * Exact @elizaos/core version the dev tree resolves (package-lock.json). A range
 * would let the consumer smoke install a newer core than dev, so it would test
 * a different dependency tree than the one this repo runs.
 */
function lockedElizaosVersion() {
  const lock = JSON.parse(readFileSync(path.join(packageRoot, "package-lock.json"), "utf8"));
  const version = lock.packages?.["node_modules/@elizaos/core"]?.version;
  if (typeof version !== "string" || version === "") {
    throw new Error("@elizaos/core is not pinned in package-lock.json.");
  }
  return version;
}

/**
 * Local sic-escrow-mcp source when the registry does not have it: the installed
 * dependency first, then any copy under work/upstream (found by manifest name).
 */
function localMcpPackage() {
  const installed = path.join(packageRoot, "node_modules", SIC_MCP_PACKAGE);
  if (existsSync(path.join(installed, "package.json"))) return installed;
  const upstream = path.join(repoRoot, "work", "upstream");
  if (existsSync(upstream)) {
    for (const entry of readdirSync(upstream, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name !== "package.json") continue;
      const manifestPath = path.join(entry.parentPath ?? entry.path, entry.name);
      try {
        if (JSON.parse(readFileSync(manifestPath, "utf8")).name === SIC_MCP_PACKAGE) {
          return path.dirname(manifestPath);
        }
      } catch {
        // Not valid JSON: keep looking.
      }
    }
  }
  return null;
}

const version = pinnedMcpVersion();
const tmp = mkdtempSync(path.join(os.tmpdir(), "sic-consumer-"));
let failed = false;
try {
  const consumer = path.join(tmp, "consumer");
  mkdirSync(consumer);

  // Fresh dist/ so the tarball contains the code under test, not a stale build.
  run("npm", ["run", "build"], packageRoot);
  const pluginTarball = pack(packageRoot, tmp);
  console.log(`plugin tarball: ${path.basename(pluginTarball)}`);

  let mcpSpec;
  let mcpSource;
  try {
    run("npm", ["view", `${SIC_MCP_PACKAGE}@${version}`, "version"], consumer, { capture: true });
    mcpSpec = `${SIC_MCP_PACKAGE}@${version}`;
    mcpSource = "registry";
  } catch {
    const local = localMcpPackage();
    if (!local) throw new Error(`${SIC_MCP_PACKAGE}@${version} is not in the registry and no local copy exists.`);
    // In CI the smoke must prove the published package, never a locally packed copy:
    // a local fallback there would hide a version that consumers cannot install.
    if (process.env.CI === "true" || process.env.SIC_CONSUMER_REQUIRE_REGISTRY === "true") {
      throw new Error(`${SIC_MCP_PACKAGE}@${version} is not in the registry; the local fallback is disabled in CI.`);
    }
    console.log(`${SIC_MCP_PACKAGE}@${version} not in the registry: packing ${local}`);
    mcpSpec = pack(local, tmp);
    mcpSource = "local tarball";
  }

  // The plugin's peer dependency must be present like in a real ElizaOS app,
  // at the exact version the dev lock resolves (not a range: the smoke must
  // exercise the same core the repo's tests run against).
  const elizaosVersion = lockedElizaosVersion();
  writeFileSync(
    path.join(consumer, "package.json"),
    `${JSON.stringify(
      {
        name: "sic-consumer-smoke",
        version: "0.0.0",
        private: true,
        type: "module",
        dependencies: { "@elizaos/core": elizaosVersion },
      },
      null,
      2,
    )}\n`,
  );

  // No overrides from our manifest apply here: exactly what a consumer gets.
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", pluginTarball, mcpSpec], consumer);

  // Print and verify the resolved core version: a silent range would hide
  // that the smoke tested a different tree than dev.
  const installedCore = JSON.parse(readFileSync(path.join(consumer, "node_modules", "@elizaos", "core", "package.json"), "utf8"));
  if (installedCore.version !== elizaosVersion) {
    throw new Error(`consumer installed @elizaos/core@${installedCore.version}, but package-lock.json pins ${elizaosVersion}.`);
  }
  console.log(`@elizaos/core@${installedCore.version} installed in the consumer (from package-lock.json)`);

  const nested = path.join(consumer, "node_modules", "@sic", "plugin-elizaos", "node_modules", SIC_MCP_PACKAGE);
  if (existsSync(nested)) {
    throw new Error(`${SIC_MCP_PACKAGE} was nested under the plugin (${nested}); the smoke would not prove hoisting.`);
  }
  // Whatever the source, the consumer must run exactly the version the plugin pins.
  const installedMcp = JSON.parse(readFileSync(path.join(consumer, "node_modules", SIC_MCP_PACKAGE, "package.json"), "utf8"));
  if (installedMcp.version !== version) {
    throw new Error(`consumer installed ${SIC_MCP_PACKAGE}@${installedMcp.version}, but the plugin pins ${version}.`);
  }
  console.log(`${SIC_MCP_PACKAGE}@${version} installed in the consumer from: ${mcpSource}`);

  writeFileSync(
    path.join(consumer, "smoke.mjs"),
    `import { sicPlugin } from "@sic/plugin-elizaos";

const services = sicPlugin.services ?? [];
if (services.length === 0) throw new Error("plugin exposes no services");
const runtime = { character: {}, getSetting: () => undefined };
const service = await services[0].start(runtime);
if (!service) throw new Error("MCP service did not start");
await service.stop();
console.log("consumer smoke OK: package imported, MCP service started and stopped");
`,
  );
  run(process.execPath, ["smoke.mjs"], consumer, { shell: false });
  console.log("CONSUMER SMOKE OK");
} catch (error) {
  failed = true;
  console.error(`CONSUMER SMOKE FAILED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
