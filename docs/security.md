# Security

- Read-only and dry-run by default: the plugin never sets `SIC_MCP_ALLOW_WRITES`, `SIC_PRIVATE_KEY` or `SIC_MAINNET`; it only forwards configuration. Without `SIC_MCP_ALLOW_WRITES=true` and a signing key on the MCP server, write tools return a dry-run preview and send no transaction.
- Client-side defense in depth: every call through the plugin's `sic_mcp` service is guarded before it reaches the MCP server - only the 15 known `sic_*` tools, a per-task spend cap on `sic_post_task` (`SIC_MCP_MAX_TASK_USDC`, default 5 USDC), a cumulative spend cap (`SIC_MCP_MAX_TOTAL_USDC`, default 10 USDC), a Base mainnet gate for write tools (chain 8453 requires `SIC_MAINNET=true`), and redaction of secret env values from result text and error messages.<!-- claim: actions-15 --><!-- claim: max-task-default-5 --><!-- claim: max-total-default-10 --><!-- claim: mainnet-chain-id-8453 -->
- Amounts: both `amount` and `amountUsdc` are checked; an amount that is present but cannot be parsed is refused (fail closed).
- Cumulative spend: every successful, non-dry-run `sic_post_task` counts toward `SIC_MCP_MAX_TOTAL_USDC`; a dry run (the only proven no-send) does not.<!-- claim: success-settles-reservation --><!-- claim: dryrun-releases-reservation --> A `dryRun: true` result releases the amount only on a clean call: `isError` is checked first, so a result that carries both `dryRun: true` and `isError` keeps the amount counted - a failed call's body is not proof that nothing was sent.<!-- claim: iserror-wins-over-dryrun --> Any `isError` does not free the amount: it can arrive after the transaction was sent, so the reservation stays counted as unknown until an operator reconciles the ledger.<!-- claim: iserror-keeps-reservation --> A transport error keeps it counted too.<!-- claim: transport-error-keeps-reservation --> With `SIC_SPEND_LEDGER=<file>` the total is an append-only JSONL ledger (write + fsync) and is re-read on start, so a restart keeps the running total. A ledger that exists but cannot be parsed refuses to spend: an unreadable total is treated as exhausted, never as zero.
- Mainnet gate: an unreadable chain id fails closed - a write is never sent blind, and the chain-id RPC call has its own timeout (`SIC_RPC_TIMEOUT_MS`, default 15 s; a value that is not a positive number below the Node timer limit keeps 15 s).<!-- claim: rpc-timeout-15s -->
- Redaction boundary: values of secret-looking env names (`*PRIVATE*`, `*SECRET*`, `*TOKEN*`, `*API_KEY*`, `*PASSWORD*`...) and any 64-hex **env value** are hidden wherever they appear;<!-- claim: redact-64hex-env-value --> names ending in `_KEY`, `_TOKEN`, `_SECRET` or `_PRIVATE_KEY` are secret whatever the value length; endpoint URLs (`SIC_RPC_URL`...) keep only their origin - the host stays for diagnosis, path and query are dropped because they often embed an API key.<!-- claim: redact-endpoint-origin --> Matching covers the raw value, its 0x-less form and its URL-encoded/URL-decoded forms, and the path/query parts of endpoint URLs are matched as standalone secrets too. `AUTH` is a secret name only as its own segment, so `GIT_AUTHOR_NAME` is not a credential.<!-- claim: redact-auth-not-author --><!-- claim: redact-auth-secret -->
- Redaction limits: only values that come from the environment are redacted - an arbitrary 64-hex string in MCP output is not a secret unless it equals an env value.<!-- claim: redact-64hex-not-env --> Values shorter than 8 characters are only matched as whole tokens (a bare substring match would mangle every word), and a one-character value cannot be redacted.<!-- claim: redact-short-whole-token -->
- Private keys live only in the MCP server environment - never in this plugin, its config, its logs or its tests: a `SIC_PRIVATE_KEY` in the ElizaOS character settings is ignored, only the MCP server's own environment can carry it.<!-- claim: private-key-not-from-settings -->
- The MCP child process gets only `SIC_*` variables plus a small system allowlist (PATH, home, temp, locale) - never the agent's whole environment.
- The server refuses tasks above `SIC_MCP_MAX_TASK_USDC` (default 5 USDC) and above the on-chain per-task/TVL caps.
- Base mainnet (chain 8453) needs an explicit `SIC_MAINNET=true`.<!-- claim: mainnet-chain-id-8453 -->
- Tests use a mock MCP caller and a fake fetch only: no server, no chain, no keys. The guards (allowlist, spend caps, mainnet gate, redaction) have their own suites in `test/guards.test.ts` and `test/spend.test.ts`.

## Spend ledger lock - accepted risks

Concurrent writers on one `SIC_SPEND_LEDGER` serialize on `<ledger>.lock` (create-exclusive, owner `{pid, token, ts}`, atomic rename to break a dead holder's lock). The remaining risks are accepted and documented here instead of being hidden:

- PID reuse: a crashed holder's pid can be reused by an unrelated live process. The lock is then never taken over by age; a waiter fails closed after 35 s naming the pid. Recovery: verify the holder is gone, then remove the lock file by hand.
- Windows paths: the lock is identified by the literal path string. A different case, a long path (> 260 chars) or a network share can name the same file as a different lock, so two processes could bypass each other. Use one canonical path for all writers.
- Symlinks: the path is not canonicalized; a symlinked ledger directory gives two processes two different locks.
- No directory fsync: ledger and lock contents are fsynced, but the directory entry is not (Windows cannot fsync a directory). A crash right after the first write can lose the file name even though the data was flushed.
- Unreadable lock: a lock whose owner cannot be read (a crash between create and owner write, EPERM/EACCES, an IO error) is never broken automatically, because a live holder may own it. The wait fails closed after 35 s and the error asks the operator to remove the file once the holder is proven dead.
- Clock skew: the wait deadline runs on the monotonic clock, so wall-clock jumps neither extend nor cut the wait short. The owner timestamp `ts` is wall-clock and appears only in messages.

To allow writes (demo on Anvil only):

```bash
SIC_MCP_ALLOW_WRITES=true
SIC_PRIVATE_KEY=0x...   # an Anvil account; never commit it
```

Found a vulnerability? See [SECURITY.md](../SECURITY.md) - please don't open a public issue.
