# Security Policy

## Supported versions

The latest commit on `main` receives security fixes. The package has no npm release yet; once it is published, the latest release will be supported too.<!-- claim: security-supported-versions -->

## Reporting a vulnerability

Please do not open a public issue. Use GitHub private vulnerability reporting:

<https://github.com/Sobkq/sic-escrow-elizaos/security/advisories/new><!-- claim: security-advisory-url -->

Include the affected version or commit, what you did, what happened, and a minimal reproduction. Never include private keys, seed phrases, `.env` contents or funded account secrets - the public Foundry Anvil development keys are enough to reproduce demo issues.

You can expect an acknowledgement within 5 business days. We will agree on a fix and a disclosure date with you.

## Scope

The plugin is a thin MCP client wrapper and never holds keys. In scope: the action wrappers, the MCP client lifecycle, parameter validation, and anything that could

- make a write tool execute without the server-side `SIC_MCP_ALLOW_WRITES=true` opt-in,
- leak environment variables or keys into logs, errors or transcripts,
- bypass the Base mainnet guard (`SIC_MAINNET=true`).

Out of scope: the `sic-escrow-mcp` server and the SIC escrow contracts - report those at <https://github.com/siccfo/sic-escrow/security>. Issues that only affect the public Anvil development keys in the demos are not vulnerabilities.

## Safe defaults

- Read-only / dry-run unless the MCP server sets `SIC_MCP_ALLOW_WRITES=true` and has a signing key.
- Base mainnet only with `SIC_MAINNET=true`.
- Keys live in the MCP server environment, never in this plugin, its config, its logs or its tests.
