# Demos

Both demos boot a fresh Anvil, deploy the unmodified upstream `script/DeployLocal.s.sol`, and drive real `sic-escrow-mcp` servers over stdio. They assert exact USDC balance deltas (sign included, zero tolerance) and USDC conservation, and end with `ALL ASSERTIONS PASSED` / `ALL EDGE SCENARIOS PASSED`.

## Requirements

- Node.js 24+ and npm (the demos are `tsx scripts/demo.ts` / `tsx scripts/demo-edge.ts` from this package). The scripts check the Node.js major at startup and fail with a clear message below 24.
- Foundry (`anvil`, `forge`, `cast`) in `PATH` - verified with 1.11.0. On Windows: `$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"`.
- `git` in `PATH` and network access for the first `npm run setup:demo` (it clones the upstream repository and its Foundry dependencies). `npm run demo` itself needs no network.
- The upstream checkout at `work/upstream/sic-escrow` relative to the **repository root** (a standalone clone: the package root itself; inside the monorepo: the root above `local/integrations/elizaos`) with Foundry deps under `lib/` (the deploy script is used as-is, never modified). `npm run setup:demo` bootstraps it - see below.
- No network access at demo time: `sic-escrow-mcp` is installed from `package-lock.json`, not fetched by `npx`.

All keys in the demos are public Foundry Anvil development keys (#0 deployer, #1 treasury, #2 arbiter, #3 poster, #4 worker); the demos refuse any chain other than 31337.

## Quickstart

From this package's root (after `npm ci`; needs Foundry, git and network for the first setup - see above):

```bash
npm ci
npm run setup:demo   # first time only: upstream checkout + pinned Foundry deps
npm run demo
# inside the sic-escrow monorepo: npm run demo --prefix local/integrations/elizaos
```

### What `npm run setup:demo` does

1. Clones `https://github.com/siccfo/sic-escrow` (depth 1) into `work/upstream/sic-escrow` when that checkout is missing.
2. Reads `foundry.lock` from the checkout and installs every dependency whose `lib/<name>` is missing or empty - a partially populated `lib/` is completed, not skipped as a whole.
3. Clones each pin by its tag (shallow) or its rev. `forge install` alone is not used: with a lockfile and an empty `lib/` it is a no-op.
4. If a pin cannot be reproduced from the lock (the tag clone fails and the rev clone fails), it prints a `WARNING` and installs the default branch instead (accepted risk: that dependency then floats). A tag that clones successfully but resolves to a different rev than the lock pins fails the setup instead of silently floating.

It is idempotent: with the checkout and every dependency present it does nothing. The pins come from the upstream `foundry.lock`, never from this package.

Both demos accept `--no-write` (`npm run demo -- --no-write`): every assertion still runs, but the tracked transcripts and SVGs are left untouched - use it in CI or when you do not want artifact churn in `git status`.

## What the demos prove - and what they do not

The demos prove the **MCP server + deployed contract** wiring end to end: one real `sic-escrow-mcp` process per signer, real transactions on a fresh Anvil, exact USDC deltas and conservation, and negative paths whose revert cause is verified independently. The MCP only reports `The contract function "X" reverted.`, so the harness reproduces the call with `cast call` and matches the decoded error (e.g. `InvalidStatus(2)`): a revert without a reason fails the demo instead of passing.

They do not exercise the ElizaOS plugin itself (actions, guards, redaction, spend caps) - the plugin test suite (`npm test`) covers that.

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

Both transcripts are rendered to SVG from the real run - no hand-drawn screenshot. A passing `npm run demo` / `npm run demo:edge` rewrites the transcripts and the images as one transaction (staged temp files, backups and a rollback, so a failed run never leaves a partial overwrite); pass `--no-write` to skip it. `npm run svg -- logs/demo-transcript.log docs/demo.svg "npm run demo - SIC two-agent Anvil demo"` regenerates one from a committed transcript, and the committed SVGs are checked against the committed transcripts (a stale image fails `npm test`).<!-- claim: demo-svg-fresh -->

![Two-agent Anvil demo: post, claim, submit, accept with exact USDC deltas](demo.svg)

![Edge-scenario demo: dispute/resolve, finalize, refund, cancel](demo-edge.svg)

## CI

`.github/workflows/ci.yml` runs two jobs. The `test` job (matrix Node 24/26) runs `npm ci`, `npm run typecheck`, `npm test`, `npm run test:invariants` (the I1-I19 spend-cap, ledger, mainnet-gate and redaction invariants from `test/invariants/`) and `npm run build`, then asserts the package content (`npm pack --dry-run --json` must contain `dist/plugin.js`, `dist/plugin.d.ts`, `README.md`, `LICENSE` and `SECURITY.md`). The `consumer-smoke` job runs `npm ci` and `npm run test:consumer`: it packs the plugin, installs the tarball together with `sic-escrow-mcp` (from the registry in CI - the local fallback is disabled there - at exactly the version the plugin pins) in a clean temporary project, imports the package and starts the MCP service through its public API.<!-- claim: ci-steps -->

Matrix rationale: `@elizaos/core` - a peer dependency (installed for tests through devDependencies) imported by `src/service.ts` - declares `engines.node >= 24`, so Node 20/22 are unsupported legs and were dropped. The matrix is Node 24 (the declared floor and oldest LTS) and Node 26 (the current LTS line, used for local verification); this package's own `engines` mirrors the floor (`>=24`).<!-- claim: node-floor-24 -->

The workflow uses no secrets. The unit tests use a mock MCP caller; the separate `consumer-smoke` job does start the real `sic-escrow-mcp` server - in a clean temporary project, with no chain, no keys and no `SIC_*` environment. The manual `npm run smoke:mcp` stays out of CI because it writes `logs/mcp-smoke.log`. The workflow assumes this directory is the repository root (the package's own repo).

CI is green on GitHub for both Node 24 and Node 26 (see the Actions page: https://github.com/Sobkq/sic-escrow-elizaos/actions): every step of both jobs (`npm ci`, `npm run typecheck`, `npm test`, `npm run test:invariants`, `npm run build`, package-content assertion, `npm run test:consumer`) passed on both legs.<!-- claim: ci-green-node-24-26 -->
