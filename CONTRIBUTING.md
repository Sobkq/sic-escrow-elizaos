# Contributing

Thanks for helping. This project is MIT licensed and contributions are accepted under the same license.

## Setup

- Node.js 24+ (the runtime dependency `@elizaos/core` requires `engines.node >= 24`) and npm.
- Foundry (`anvil`, `forge`, `cast`) in `PATH` only for the on-chain demos.

```bash
npm ci
npm test
npm run typecheck
npm run build
```

## Before opening a pull request

- `npm test` - unit tests use a mock MCP caller: no server, no chain, no keys.
- `npm run typecheck` and `npm run build` are clean.
- `npm pack --dry-run` lists `dist/`, `docs/`, `README.md`, `LICENSE` and `SECURITY.md`.
- If you touched the MCP client or the demo harness, the happy-path demo ends with `ALL ASSERTIONS PASSED` and the edge demo ends with `ALL EDGE SCENARIOS PASSED`:

```bash
npm run demo
npm run demo:edge
```

(The demos need Foundry in `PATH` and the upstream `sic-escrow` checkout with its Foundry deps.)

## Rules

- Never commit private keys, seed phrases, `.env` files or funded account secrets. Tests and demos use the mock caller or the public Foundry Anvil development keys only.
- Keep the plugin a thin wrapper: an action resolves the `sic_mcp` service and calls exactly one MCP tool. No signing, no key handling, and never override `SIC_MCP_ALLOW_WRITES` or `SIC_MAINNET` in the plugin.
- One focused change per pull request, Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Adding an action? Register it in `src/plugin.ts`, cover it with a mock-caller test, and add a row to the README action table.
- Windows note: the demos spawn `anvil`/`forge`/`cast` and the pinned local `sic-escrow-mcp` through the shell; keep paths and quoting cross-platform.

## Reporting security issues

See [SECURITY.md](SECURITY.md) - never in a public issue.
