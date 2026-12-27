// Real AgentRuntime settings: a character's SIC_* settings must reach the MCP
// child env and the client-side guards. No server, no chain, no keys - the
// runtime is ElizaOS's own AgentRuntime, not a stub.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AgentRuntime, type Character } from "@elizaos/core";
import { SicMcpService, sicMcpEnv } from "../src/service.js";
import { mockCaller } from "./mock.js";

const character = {
  name: "SIC runtime test",
  bio: ["runtime settings test"],
  settings: {
    SIC_MCP_MAX_TASK_USDC: "2",
    SIC_RPC_URL: "http://127.0.0.1:8545",
    UNRELATED_SETTING: "ignored",
  },
} as unknown as Character;

const KEY = `0x${"cd".repeat(32)}`;

function runtimeWith(settings: Record<string, unknown>): AgentRuntime {
  return new AgentRuntime({ character: { ...character, settings } as unknown as Character });
}

describe("real AgentRuntime settings", { concurrency: false }, () => {
  test("safe connection settings reach env; security controls from character settings are ignored", async () => {
    const runtime = new AgentRuntime({
      character: {
        ...character,
        settings: {
          SIC_MCP_MAX_TASK_USDC: "2",
          SIC_MCP_ALLOW_WRITES: "true",
          SIC_MAINNET: "true",
          SIC_RPC_URL: "http://127.0.0.1:8545",
          SIC_ESCROW_ADDRESS: "0x1111111111111111111111111111111111111111",
          UNRELATED_SETTING: "ignored",
        },
      } as unknown as Character,
    });

    const env = sicMcpEnv(runtime, { env: { SIC_MCP_ALLOW_WRITES: "false" } });
    // Connection config is allowed from settings.
    assert.equal(env.SIC_RPC_URL, "http://127.0.0.1:8545");
    assert.equal(env.SIC_ESCROW_ADDRESS, "0x1111111111111111111111111111111111111111");
    // Security controls from character settings are ignored.
    assert.equal(env.SIC_MCP_MAX_TASK_USDC, undefined);
    assert.equal(env.SIC_MAINNET, undefined);
    // Explicit options still win.
    assert.equal(env.SIC_MCP_ALLOW_WRITES, "false");
    assert.equal(env.UNRELATED_SETTING, undefined);

    const caller = mockCaller({ text: '{"dryRun":true}', isError: false });
    const service = new SicMcpService(runtime, caller, {
      env: { ...env, SIC_MCP_ALLOW_WRITES: "true" },
      chainId: async () => 31337,
    });
    await service.callTool("sic_post_task", { amountUsdc: "2.5" });
    assert.equal(caller.calls.length, 1);
  });

  test("overlapping keys: settings win over process.env, explicit options win over both (safe key)", () => {
    const NAME = "SIC_RPC_URL";
    const saved = process.env[NAME];
    process.env[NAME] = "http://process.example";
    try {
      const runtime = runtimeWith({ [NAME]: "http://settings.example" });
      assert.equal(sicMcpEnv(runtime)[NAME], "http://settings.example");
      assert.equal(sicMcpEnv(runtime, { env: { [NAME]: "http://options.example" } })[NAME], "http://options.example");
    } finally {
      if (saved === undefined) delete process.env[NAME];
      else process.env[NAME] = saved;
    }
  });

  test("a safe SIC_* setting nested in settings.extra reaches the guard env", () => {
    const runtime = runtimeWith({ extra: { SIC_RPC_URL: "http://extra.example" } });
    assert.equal(sicMcpEnv(runtime).SIC_RPC_URL, "http://extra.example");
  });

  test("the signing key is never read from character settings", () => {
    const saved = process.env.SIC_PRIVATE_KEY;
    delete process.env.SIC_PRIVATE_KEY;
    try {
      const runtime = runtimeWith({ SIC_PRIVATE_KEY: KEY });
      // The runtime itself can see the setting; the plugin refuses to read it.
      assert.equal(runtime.getSetting("SIC_PRIVATE_KEY"), KEY);
      assert.equal(sicMcpEnv(runtime).SIC_PRIVATE_KEY, undefined);
      // The MCP server's own environment is still the one place the key may come from.
      assert.equal(sicMcpEnv(runtime, { env: { SIC_PRIVATE_KEY: KEY } }).SIC_PRIVATE_KEY, KEY);
    } finally {
      if (saved === undefined) delete process.env.SIC_PRIVATE_KEY;
      else process.env.SIC_PRIVATE_KEY = saved;
    }
  });
});
