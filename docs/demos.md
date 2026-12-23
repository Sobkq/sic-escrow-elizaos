# Demos

Both demos boot a fresh Anvil, deploy the unmodified upstream `script/DeployLocal.s.sol`, and drive real `sic-escrow-mcp` servers over stdio. They assert exact USDC balance deltas (sign included, zero tolerance) and USDC conservation, and end with `ALL ASSERTIONS PASSED` / `ALL EDGE SCENARIOS PASSED`.

## Requirements

- Node.js 24+ and npm (the demos are `tsx scripts/demo.ts` / `tsx scripts/demo-edge.ts` from this package).
- Foundry (`anvil`, `forge`, `cast`) in `PATH`. On Windows: `$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"`.
- The upstream checkout at `work/upstream/sic-escrow` with Foundry deps under `lib/` (the deploy script is used as-is, never modified). `npm run setup:demo` bootstraps it: it clones `https://github.com/siccfo/sic-escrow` when missing and runs `forge install` when `lib/` is empty; it does nothing when both exist.
- No network access at demo time: `sic-escrow-mcp` is installed from `package-lock.json`, not fetched by `npx`.

All keys in the demos are public Foundry Anvil development keys (#0 deployer, #1 treasury, #2 arbiter, #3 poster, #4 worker); the demos refuse any chain other than 31337.

## Quickstart

One command, from this package's root (after `npm ci`; needs Foundry - see above):

```bash
npm run setup:demo   # only if work/upstream/sic-escrow or its lib/ is missing
npm run demo
# inside the sic-escrow monorepo: npm run demo --prefix local/integrations/elizaos
```

Both demos accept `--no-write` (`npm run demo -- --no-write`): every assertion still runs, but the tracked transcripts and SVGs are left untouched - use it in CI or when you do not want artifact churn in `git status`.

## Two-agent happy path

`npm run demo` starts a fresh Anvil (chain 31337), deploys the unmodified upstream script, starts **two** `sic-escrow-mcp@0.1.0` servers with separate signer keys (poster and worker), and settles one 1 USDC task: `post -> claim -> submit -> accept`. It also shows two negative paths (accept before submit, poster claiming their own task) and asserts exact USDC deltas (poster `-1.000000`, worker `+0.995000`, treasury `+0.005000`, escrow `0`). It writes `logs/demo-transcript.log` (versions, tx hashes, exact deltas). Override the Anvil port with `SIC_DEMO_PORT`.<!-- claim: demo-usdc-deltas -->

## Edge-scenario demo

`npm run demo:edge` uses the same harness but walks the lifecycle branches a happy path never reaches. It starts a fresh Anvil (port 18546, `SIC_DEMO_EDGE_PORT` to override), deploys the unmodified upstream script, and runs **three** `sic-escrow-mcp@0.1.0` signers (poster #3, worker #4, arbiter #2). Each scenario is its own task, and each asserts exact USDC deltas (zero tolerance, sign included) plus USDC conservation:

| Scenario | What it proves | Exact deltas |
|---|---|---|
| dispute -> resolve | worker disputes a submission; the arbiter settles at 60% | poster `-0.600000`, worker `+0.597000`, treasury `+0.003000`, escrow `0` |
| finalize | poster never accepts; after the review window anyone finalizes and the worker is paid | poster `-1.000000`, worker `+0.995000`, treasury `+0.005000`, escrow `0` |
| refund | deadline passes with no claim; the full escrow returns to the poster | all `0` (the 1 USDC lock is asserted mid-scenario) |
| cancel | poster cancels an unclaimed task; the full escrow returns | all `0` (the 1 USDC lock is asserted mid-scenario) |

Chain time is moved with `evm_increaseTime` + `evm_mine` (the 3-day review window and short task deadlines), so the finalize/refund branches are real transactions, not mocks. It also asserts the reverts that guard each branch (resolve before dispute, resolve by a non-arbiter, finalize before the review window, refund while submitted, dispute after the review window, refund before the deadline, cancel by a non-poster) and writes `logs/demo-edge-transcript.log` with versions, tx hashes and exact deltas.<!-- claim: demo-usdc-deltas -->

## Visual demo

Both transcripts are rendered to SVG from the real run - no hand-drawn screenshot. A passing `npm run demo` / `npm run demo:edge` rewrites the transcripts and the images as one transaction (staged temp files, backups and a rollback, so a failed run never leaves a partial overwrite); pass `--no-write` to skip it. `npm run svg -- logs/demo-transcript.log docs/demo.svg "npm run demo"` regenerates one from a committed transcript.

![Two-agent Anvil demo: post, claim, submit, accept with exact USDC deltas](demo.svg)

![Edge-scenario demo: dispute/resolve, finalize, refund, cancel](demo-edge.svg)

## CI

`.github/workflows/ci.yml` runs `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and a package-content assertion (`npm pack --dry-run --json` must contain `dist/plugin.js`, `dist/plugin.d.ts`, `README.md`, `LICENSE` and `SECURITY.md`).<!-- claim: ci-steps -->

Matrix rationale: `@elizaos/core` - a peer dependency (installed for tests through devDependencies) imported by `src/service.ts` - declares `engines.node >= 24`, so Node 20/22 are unsupported legs and were dropped. The matrix is Node 24 (the declared floor and oldest LTS) and Node 26 (the current LTS line, used for local verification); this package's own `engines` mirrors the floor (`>=24`).<!-- claim: node-floor-24 -->

The workflow uses no secrets and never starts `sic-escrow-mcp` (the unit tests use a mock MCP caller); the smoke test stays manual because it starts the real server - `npm run smoke:mcp` writes `logs/mcp-smoke.log`. The workflow assumes this directory is the repository root (the package's own repo).

CI is green on GitHub for both Node 24 and Node 26 (see the Actions page: https://github.com/Sobkq/sic-escrow-elizaos/actions): every step (`npm ci`, `npm run typecheck`, `npm test`, `npm run build`, package-content assertion) passed on both legs.<!-- claim: ci-green-node-24-26 -->
