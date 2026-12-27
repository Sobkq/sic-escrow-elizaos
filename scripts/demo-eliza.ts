/**
 * Two real ElizaOS AgentRuntimes (poster and worker) settle one SIC task through
 * this plugin's actions on a fresh local Anvil. No LLM key: the script picks the
 * action and its parameters; the runtime, service, guards and MCP server are real.
 */
import path from "node:path";
import { AgentRuntime, type Character } from "@elizaos/core";
import { createSicPlugin, type SicPluginRole } from "../src/plugin.js";
import { SIC_MCP_SERVICE } from "../src/service.js";
import {
  PACKAGE_ROOT,
  TASK_AMOUNT,
  assertDeltas,
  assertNoFailures,
  createTranscript,
  feeOf,
  runDemo,
  startDemo,
} from "./agent-harness.js";

const transcript = createTranscript({
  okOutcome: "ALL ASSERTIONS PASSED",
  transcriptPath: path.join(PACKAGE_ROOT, "logs", "demo-eliza-transcript.log"),
  svgPath: path.join(PACKAGE_ROOT, "docs", "demo-eliza.svg"),
  svgTitle: "npm run demo:eliza - SIC through two ElizaOS runtimes",
});
const log = transcript.log;

/**
 * The demo keeps no memories, so it gives the runtime a no-persistence adapter:
 * agent records live in a Map and every other database call returns nothing.
 */
function ephemeralAdapter(): never {
  type Row = { id: string };
  const table = () => {
    const rows = new Map<string, Row>();
    return {
      save: async (input: Row[]) => input.map((row) => (rows.set(row.id, row), row.id)),
      load: async (ids: string[]) => ids.flatMap((id) => rows.get(id) ?? []),
    };
  };
  const [agents, entities, rooms, worlds] = [table(), table(), table(), table()];
  const methods: Record<string, unknown> = {
    isReady: async () => true,
    createAgents: agents.save,
    upsertAgents: agents.save,
    getAgentsByIds: agents.load,
    createEntities: entities.save,
    upsertEntities: entities.save,
    getEntitiesByIds: entities.load,
    createRooms: rooms.save,
    getRoomsByIds: rooms.load,
    createWorlds: worlds.save,
    getWorldsByIds: worlds.load,
    createRoomParticipants: async (ids: string[]) => ids,
    getParticipantsForRooms: async (ids: string[]) => ids.map((roomId) => ({ roomId, entityIds: [] })),
  };
  return new Proxy(methods, {
    get: (target, key) => (key === "then" ? undefined : key in target ? target[key as string] : async () => []),
  }) as never;
}

await runDemo(transcript, async () => {
  const session = await startDemo(transcript, {
    title: "SIC ElizaOS runtime demo",
    portEnv: "SIC_DEMO_PORT",
    defaultPort: "18545",
  });
  const runtimes: AgentRuntime[] = [];
  try {
    async function agent(role: SicPluginRole, privateKey: string): Promise<AgentRuntime> {
      const env: Record<string, string> = {
        SIC_RPC_URL: session.rpcUrl,
        SIC_ESCROW_ADDRESS: session.escrow,
        SIC_USDC_ADDRESS: session.usdc,
        SIC_MCP_ALLOW_WRITES: "true",
        SIC_MCP_MAX_TASK_USDC: "5",
        SIC_PRIVATE_KEY: privateKey,
      };
      const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
      // The service copies the environment when it starts; restore it right after.
      Object.assign(process.env, env);
      try {
        const runtime = new AgentRuntime({ adapter: ephemeralAdapter(), character: { name: `sic-${role}`, bio: [role] } as unknown as Character });
        runtimes.push(runtime);
        await runtime.initialize({ skipMigrations: true });
        await runtime.registerPlugin(createSicPlugin({ role }));
        await runtime.getServiceLoadPromise(SIC_MCP_SERVICE);
        const writes = runtime.actions.map((a) => a.name).filter((n) => n.startsWith("SIC_"));
        log(`sic-${role} runtime loaded ${writes.length} SIC actions (role "${role}")`);
        return runtime;
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }

    async function act(runtime: AgentRuntime, name: string, parameters: Record<string, string>): Promise<Record<string, unknown>> {
      const action = runtime.actions.find((a) => a.name === name);
      if (!action) throw new Error(`${runtime.character.name} has no action ${name}`);
      const result = await action.handler(runtime, {} as never, undefined, { parameters } as never);
      if (!result || !result.success) throw new Error(`${name} failed: ${result?.text ?? "no result"}`);
      const json = JSON.parse(String(result.text)) as Record<string, unknown>;
      log(`${runtime.character.name} -> ${name}: ${json.tx ? `tx ${String(json.tx)} ` : ""}status ${String(json.status ?? json.statusName ?? "ok")}`);
      return json;
    }

    const start = await session.startBalances();
    const poster = await agent("poster", session.actors.poster.privateKey);
    const worker = await agent("worker", session.actors.worker.privateKey);
    if (worker.actions.some((a) => a.name === "SIC_ACCEPT_TASK")) throw new Error("worker must not be able to accept");

    log("check: the worker runtime has no SIC_ACCEPT_TASK action OK");
    const posted = await act(poster, "SIC_POST_TASK", { amountUsdc: "1", inSeconds: "86400", spec: "Summarise SIC in one sentence." });
    const taskId = String(posted.taskId);
    await act(worker, "SIC_CLAIM_TASK", { taskId });
    await act(worker, "SIC_SUBMIT_RESULT", { taskId, result: "SIC escrows USDC and pays the worker on acceptance." });
    await act(poster, "SIC_ACCEPT_TASK", { taskId });

    const fee = feeOf(TASK_AMOUNT, session.feeBps);
    assertDeltas(transcript, start, await session.readBalances(), {
      poster: -TASK_AMOUNT,
      worker: TASK_AMOUNT - fee,
      treasury: fee,
      escrow: 0n,
    });
    assertNoFailures(transcript);
    log(transcript.okOutcome);
  } finally {
    for (const runtime of runtimes) await runtime.stop().catch(() => undefined);
    await session.close();
  }
});
