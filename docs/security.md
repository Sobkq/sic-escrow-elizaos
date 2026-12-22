# Security

- Read-only and dry-run by default: the plugin never sets `SIC_MCP_ALLOW_WRITES`, `SIC_PRIVATE_KEY` or `SIC_MAINNET`; it only forwards configuration. Without `SIC_MCP_ALLOW_WRITES=true` and a signing key on the MCP server, write tools return a dry-run preview and send no transaction.
- Client-side defense in depth: every call through the plugin's `sic_mcp` service is guarded before it reaches the MCP server - only the 15 known `sic_*` tools, a per-task spend cap on `sic_post_task` (`SIC_MCP_MAX_TASK_USDC`, default 5 USDC), a cumulative spend cap (`SIC_MCP_MAX_TOTAL_USDC`, default 10 USDC), a Base mainnet gate for write tools (chain 8453 requires `SIC_MAINNET=true`), and redaction of secret env values from result text and error messages.
- Amounts: both `amount` and `amountUsdc` are checked; an amount that is present but cannot be parsed is refused (fail closed).
- Cumulative spend: every successful, non-dry-run `sic_post_task` counts toward `SIC_MCP_MAX_TOTAL_USDC`; a dry run or a failed call does not. With `SIC_SPEND_LEDGER=<file>` the total is an append-only JSONL ledger (write + fsync) and is re-read on start, so a restart keeps the running total. A ledger that exists but cannot be parsed refuses to spend: an unreadable total is treated as exhausted, never as zero.
- Mainnet gate: an unreadable chain id fails closed - a write is never sent blind, and the chain-id RPC call has its own timeout (`SIC_RPC_TIMEOUT_MS`, default 15 s).
- Redaction boundary: values of secret-looking env names (`*PRIVATE*`, `*SECRET*`, `*TOKEN*`, `*API_KEY*`, `*PASSWORD*`...) and any 64-hex **env value** are hidden wherever they appear; names ending in `_KEY`, `_TOKEN`, `_SECRET` or `_PRIVATE_KEY` are secret whatever the value length; endpoint URLs (`SIC_RPC_URL`...) keep only their origin - the host stays for diagnosis, path and query are dropped because they often embed an API key. Matching covers the raw value, its 0x-less form and its URL-encoded/URL-decoded forms, and the path/query parts of endpoint URLs are matched as standalone secrets too.
- Redaction limits: only values that come from the environment are redacted - an arbitrary 64-hex string in MCP output is not a secret unless it equals an env value. Values shorter than 8 characters are only matched as whole tokens (a bare substring match would mangle every word), and a one-character value cannot be redacted.
- Private keys live only in the MCP server environment - never in this plugin, its config, its logs or its tests.
- The MCP child process gets only `SIC_*` variables plus a small system allowlist (PATH, home, temp, locale) - never the agent's whole environment.
- The server refuses tasks above `SIC_MCP_MAX_TASK_USDC` (default 5 USDC) and above the on-chain per-task/TVL caps.
- Base mainnet (chain 8453) needs an explicit `SIC_MAINNET=true`.
- Tests use a mock MCP caller and a fake fetch only: no server, no chain, no keys. The guards (allowlist, spend caps, mainnet gate, redaction) have their own suites in `test/guards.test.ts` and `test/spend.test.ts`.

To allow writes (demo on Anvil only):

```bash
SIC_MCP_ALLOW_WRITES=true
SIC_PRIVATE_KEY=0x...   # an Anvil account; never commit it
```

Found a vulnerability? See [SECURITY.md](../SECURITY.md) - please don't open a public issue.
