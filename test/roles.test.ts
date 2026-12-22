// Role presets: each role is a strict subset of the 15-action plugin, every
// write action belongs to exactly one role, and the default stays unchanged.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createSicPlugin, sicPlugin, type SicPluginRole } from "../src/plugin.js";

const names = (role?: SicPluginRole): string[] =>
  (createSicPlugin(role ? { role } : {}).actions ?? []).map((action) => action.name);

const READ_ONLY = ["SIC_READ_TASK", "SIC_LIST_TASKS", "SIC_QUOTE", "SIC_CONFIG", "SIC_PREVIEW_RESOLVE"];

describe("role-scoped plugin", { concurrency: false }, () => {
  test("default sicPlugin and createSicPlugin() keep the 15 actions", () => {
    assert.equal((sicPlugin.actions ?? []).length, 15);
    assert.deepEqual(names(), names("all"));
    assert.deepEqual(new Set(names("all")), new Set((sicPlugin.actions ?? []).map((action) => action.name)));
  });

  test("read-only exposes only the 5 read actions", () => {
    assert.deepEqual(names("read-only"), READ_ONLY);
  });

  test("worker has 8 actions: read plus claim, submit and dispute", () => {
    const actions = names("worker");
    assert.equal(actions.length, 8);
    for (const expected of ["SIC_CLAIM_TASK", "SIC_SUBMIT_RESULT", "SIC_DISPUTE_TASK"]) {
      assert.ok(actions.includes(expected), expected);
    }
    for (const forbidden of ["SIC_POST_TASK", "SIC_ACCEPT_TASK", "SIC_RESOLVE_DISPUTE", "SIC_FINALIZE_TASK"]) {
      assert.ok(!actions.includes(forbidden), forbidden);
    }
  });

  test("poster has 12 actions: read plus the poster-side lifecycle", () => {
    const actions = names("poster");
    assert.equal(actions.length, 12);
    for (const expected of ["SIC_POST_TASK", "SIC_ASSIGN_WORKER", "SIC_ACCEPT_TASK", "SIC_DISPUTE_TASK", "SIC_REFUND_TASK", "SIC_CANCEL_TASK", "SIC_FINALIZE_TASK"]) {
      assert.ok(actions.includes(expected), expected);
    }
    for (const forbidden of ["SIC_CLAIM_TASK", "SIC_SUBMIT_RESULT", "SIC_RESOLVE_DISPUTE"]) {
      assert.ok(!actions.includes(forbidden), forbidden);
    }
  });

  test("arbiter has 6 actions: read plus resolve", () => {
    const actions = names("arbiter");
    assert.equal(actions.length, 6);
    assert.deepEqual(actions.filter((name) => !READ_ONLY.includes(name)), ["SIC_RESOLVE_DISPUTE"]);
  });

  test("dispute is shared by poster and worker (NotParty allows both parties)", () => {
    assert.ok(names("poster").includes("SIC_DISPUTE_TASK"));
    assert.ok(names("worker").includes("SIC_DISPUTE_TASK"));
    assert.ok(!names("arbiter").includes("SIC_DISPUTE_TASK"));
  });

  test("every write action is covered by a role and only dispute is shared", () => {
    const reads = new Set(READ_ONLY);
    const writes = names("all").filter((name) => !reads.has(name));
    const assigned = [...names("poster"), ...names("worker"), ...names("arbiter")].filter((name) => !reads.has(name));
    const counts = new Map<string, number>();
    for (const name of assigned) counts.set(name, (counts.get(name) ?? 0) + 1);
    assert.equal(writes.length, 10);
    assert.deepEqual([...counts.keys()].sort(), [...writes].sort());
    assert.deepEqual([...counts].filter(([, count]) => count > 1).map(([name]) => name), ["SIC_DISPUTE_TASK"]);
  });

  test("every role registers the MCP service", () => {
    for (const role of ["read-only", "poster", "worker", "arbiter", "all"] as SicPluginRole[]) {
      assert.equal(createSicPlugin({ role }).services?.[0]?.serviceType, "sic_mcp", role);
    }
  });

  test("an unknown role throws instead of exposing every action", () => {
    assert.throws(() => createSicPlugin({ role: "admin" as SicPluginRole }), /Unknown SIC plugin role "admin"/);
  });
});
