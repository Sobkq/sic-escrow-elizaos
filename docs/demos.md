# Demos

Both demos boot a fresh Anvil, deploy the unmodified upstream `script/DeployLocal.s.sol`, and drive real `sic-escrow-mcp` servers over stdio. They assert exact USDC balance deltas (sign included, zero tolerance) and USDC conservation, and end with `ALL ASSERTIONS PASSED` / `ALL EDGE SCENARIOS PASSED`.

## Requirements

- Node.js 24+ and npm (the demos are `tsx scripts/demo.ts` / `tsx scripts/demo-edge.ts` from this package). The scripts check the Node.js major at startup and fail with a clear message below 24.
- `git` in `PATH` and network access for the first `npm run setup:demo` only (it clones the upstream repository and its pinned Foundry dependencies). No network is needed after setup.
- Foundry (`anvil`, `forge`, `cast`) in `PATH` for `npm run demo` / `npm run demo:edge` - verified with 1.11.0. On Windows: `$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"`.
- The upstream checkout at `work/upstream/sic-escrow` relative to the repository root (the package root in a standalone clone) with Foundry deps under `lib/` (the deploy script is used as-is, never modified). `npm run setup:demo` bootstraps it - see below.
- No network access at demo time: `sic-escrow-mcp` is installed from `package-lock.json`, not fetched by `npx`.

Prereq summary: `setup:demo` = Node + git + network; `demo` / `demo:edge` = Node + Foundry (no network after setup).

All keys in the demos are public Foundry Anvil development keys (#0 deployer, #1 treasury, #2 arbiter, #3 poster, #4 worker); the demos refuse any chain other than 31337.

## Quickstart

From this package's root (see Requirements for the `setup:demo` vs `demo` prereqs):

```bash
npm ci
npm run setup:demo   # one-time: upstream checkout + pinned Foundry deps (needs network)
npm run demo         # demo command (one command, after setup; needs Foundry, no network)
```

### What `npm run setup:demo` does

1. Clones `https://github.com/siccfo/sic-escrow` (depth 1) into `work/upstream/sic-escrow` when that checkout is missing.
2. Reads `foundry.lock` from the checkout and installs every dependency whose `lib/<name>` is missing or empty - a partially populated `lib/` is completed, not skipped as a whole.
3. Clones each pin by its tag (shallow) or its rev. `forge install` alone is not used: with a lockfile and an empty `lib/` it is a no-op.
4. If a pin cannot be reproduced from the lock (a tag/rev clone fails, or the tag resolves to a different rev than the lock pins), `setup:demo` fails with a clear error instead of installing an unpinned ref.

It is idempotent: with the checkout and every dependency present it does nothing. The pins come from the upstream `foundry.lock`, never from this package.

Both demos accept `--no-write` (`npm run demo -- --no-write`): every assertion still runs, but the tracked transcripts and SVGs are left untouched - use it when you do not want artifact churn in `git status`. The demos are not run in CI (they need Foundry and the upstream checkout); CI runs typecheck, the unit and invariant suites, build, `smoke:mcp`, and a package-content assertion on the Node matrix, plus a separate consumer-smoke job (and a narrow Windows typecheck+unit job).

## What this proves / does not prove

**Proves (MCP + contract E2E):** a real `sic-escrow-mcp` server process per signer driving real transactions against unmodified upstream contracts on a fresh Anvil - exact USDC deltas (zero tolerance), USDC conservation, and negative paths whose revert cause is verified independently. The MCP only reports `The contract function "X" reverted.`, so the harness reproduces the call with `cast call` and matches the decoded error (e.g. `InvalidStatus(2)`): a revert without a reason fails the demo instead of passing.

**Does not prove:** this script calls the MCP server directly, without an ElizaOS runtime (`npm run demo:eliza` covers that path, scripted, with no LLM). The ElizaOS plugin layer is proven by `npm test` (action/runtime/script layer, mock MCP), `npm run test:invariants` (guards/spend/redaction/mainnet-gate invariants, mock MCP / real-runtime invariants), and `npm run smoke:mcp` (real pinned MCP 15-tool surface over stdio, `tools/list` only, after `npm run build`).

## Two-agent happy path

`npm run demo` starts a fresh Anvil (chain 31337), deploys the unmodified upstream script, starts **two** `sic-escrow-mcp` servers (the version pinned in `package.json`) with separate signer keys (poster and worker), and settles one 1 USDC task: `post -> claim -> submit -> accept`. It also shows two negative paths (poster claiming their own task, accept before submit) and asserts exact USDC deltas (poster `-1.000000`, worker `+0.995000`, treasury `+0.005000`, escrow `0`). It writes `logs/demo-transcript.log` (versions, tx hashes, exact deltas). Override the Anvil port with `SIC_DEMO_PORT`.<!-- claim: demo-usdc-deltas -->

## Edge-scenario demo

`npm run demo:edge` uses the same harness but walks the lifecycle branches a happy path never reaches. It starts a fresh Anvil (port 18546, `SIC_DEMO_EDGE_PORT` to override), deploys the unmodified upstream script, and runs **three** `sic-escrow-mcp` signers (poster #3, worker #4, arbiter #2). Each scenario is its own task, and each asserts exact USDC deltas (zero tolerance, sign included) plus USDC conservation:

| Scenario | What it proves | Exact deltas |
|---|---|---|
| dispute -> resolve | worker disputes a submission; the arbiter settles at 60% | poster `-0.600000`, worker `+0.597000`, treasury `+0.003000`, escrow `0` |
| finalize | poster never accepts; after the review window anyone finalizes and the worker is paid | poster `-1.000000`, worker `+0.995000`, treasury `+0.005000`, escrow `0` |
| refund | deadline passes with no claim; the full escrow returns to the poster | all `0` (the 1 USDC lock is asserted mid-scenario) |
| cancel | poster cancels an unclaimed task; the full escrow returns | all `0` (the 1 USDC lock is asserted mid-scenario) |

Chain time is moved with `evm_increaseTime` + `evm_mine` (the 3-day review window and short task deadlines), so the finalize/refund branches are real transactions, not mocks. It also asserts the reverts that guard each branch (resolve before dispute, resolve by a non-arbiter, finalize before the review window, refund while submitted, dispute after the review window, refund before the deadline, cancel by a non-poster) and writes `logs/demo-edge-transcript.log` with versions, tx hashes and exact deltas.<!-- claim: demo-usdc-deltas -->

## Visual demo

Both transcripts are rendered to SVG from the real run - no hand-drawn screenshot. A passing `npm run demo` / `npm run demo:edge` rewrites the transcripts and the images as one transaction (staged temp files, backups and a rollback, so a failed run never leaves a partial overwrite); pass `--no-write` to skip it. `npm run svg -- logs/demo-transcript.log docs/demo.svg "npm run demo - SIC two-agent Anvil demo"` regenerates one from a committed transcript, and the committed SVGs are checked against the committed transcripts (a stale image fails `npm test`), as are the negative lines of every published transcript checked against the format the current harness emits (a transcript from an older harness fails too).<!-- claim: demo-svg-fresh --><!-- claim: demo-transcript-format -->

![Two-agent Anvil demo: post, claim, submit, accept with exact USDC deltas](demo.svg)

![Edge-scenario demo: dispute/resolve, finalize, refund, cancel](demo-edge.svg)

## CI

`.github/workflows/ci.yml` runs three jobs. The `test` job (matrix Node 24/26) runs `npm ci`, `npm run typecheck`, `npm test`, `npm run test:invariants` (all `test/invariants/*.test.ts`: spend-cap/ledger, settle, mainnet-gate/redaction and real-runtime invariants, including negative-control/mutant cases), `npm run build`, `npm run smoke:mcp` (live pinned-MCP `tools/list` against the built `dist/`), then asserts the package content (`npm pack --dry-run --json` must contain `dist/plugin.js`, `dist/plugin.d.ts`, `README.md`, `LICENSE` and `SECURITY.md`). The `consumer-smoke` job runs `npm ci` and `npm run test:consumer` (network/registry-required; not for offline review): it packs the plugin, installs the tarball together with `sic-escrow-mcp` (from the registry in CI - the local fallback is disabled there - at exactly the version the plugin pins) in a clean temporary project, imports the package and starts the MCP service through its public API. The `windows` job runs `npm run typecheck` and `npm test` on Node 24.<!-- claim: ci-steps -->

Matrix rationale: `@elizaos/core` - a peer dependency (installed for tests through devDependencies) imported by `src/service.ts` - declares `engines.node >= 24`, so Node 20/22 are unsupported legs and were dropped. The matrix is Node 24 (the declared floor and oldest LTS) and Node 26 (the current LTS line, used for local verification); this package's own `engines` mirrors the floor (`>=24`).<!-- claim: node-floor-24 -->

The workflow uses no secrets. The unit tests use a mock MCP caller; the separate `consumer-smoke` job does start the real `sic-escrow-mcp` server - in a clean temporary project, with no chain, no keys and no `SIC_*` environment. CI also runs `npm run smoke:mcp` in the `test` job (after `npm run build`); a manual local run needs a build first (`dist/mcp.js`) and writes `logs/mcp-smoke.log`, which is gitignored, so a run leaves no repository churn.

CI is green on GitHub (Node 24 and Node 26): [CI #16 (dd71f85, success)](https://github.com/Sobkq/sic-escrow-elizaos/actions/runs/51444371931) passed the matrix `test` job on both Node legs (`npm ci`, `npm run typecheck`, `npm test`, `npm run test:invariants`, `npm run build`, `npm run smoke:mcp`, package-content assertion), plus the separate `consumer-smoke` job (`npm run test:consumer`) and the `windows` job (typecheck + unit tests).<!-- claim: ci-green-node-24-26 -->
