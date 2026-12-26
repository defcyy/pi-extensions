import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { registerWorker } from "../pi-extension/herdr-subagents/worker.ts";
import { encode, parseInput } from "../pi-extension/herdr-subagents/messaging.ts";

function harness(stopReason = "stop") {
  const handlers = new Map<string, (...args: any[]) => any>();
  const sends: { terminal: string; text: string }[] = [];
  let tool: any;
  const lease = mkdtempSync(join(tmpdir(), "pi-herdr-lease-test-"));
  const fields = { job: "ab89ef12", key: "b".repeat(32) };
  const ctx = {
    hasUI: false,
    sessionManager: {
      getSessionId: () => "worker-session",
      getLeafId: () => "start",
      getSessionFile: () => "/sessions/Review API.jsonl",
      getBranch: () => [
        { id: "start", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Unrelated old turn" }] } },
        { id: "end", type: "message", message: { role: "assistant", stopReason, content: [
          { type: "text", text: "Named result " + "a".repeat(2_200) }, { type: "thinking", thinking: "private" },
        ] } },
      ],
    },
  };
  registerWorker({
    on(name: string, fn: (...args: any[]) => any) { handlers.set(name, fn); },
    registerTool(value: unknown) { tool = value; },
  } as any, { async send(terminal, text) { sends.push({ terminal, text }); } }, {
    PI_HERDR_PARENT: "t2c", PI_HERDR_JOB_ID: fields.job, PI_HERDR_KEY: fields.key, PI_HERDR_LEASE: lease,
  });
  return {
    ctx, handlers, sends, tool, lease,
    input: (from = "t2c") => handlers.get("input")!({ source: "interactive", text: `<hc from="${from}">${encode({ kind: "task", text: "Check API", ...fields })}</hc>` }, ctx),
    settle: (aborted = false) => handlers.get("agent_settled")!({ aborted }, ctx),
    cleanup: () => { if (existsSync(lease)) rmdirSync(lease); },
  };
}

test("worker runs only the verified assignment and forwards its final answer once, not its session history", async (t) => {
  const h = harness();
  t.after(h.cleanup);
  assert.equal(h.input("t2d").action, "handled");
  h.settle();
  assert.equal(h.sends.length, 0);
  assert.deepEqual(h.input(), { action: "transform", text: "Assigned task:\nCheck API" });
  assert.equal(h.input().action, "handled");
  h.settle();
  h.settle();
  await setImmediate();
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].terminal, "t2c");
  const { packet } = parseInput(`<hc from="t2e">${h.sends[0].text}</hc>`)!;
  assert.equal(packet?.kind, "report");
  if (packet?.kind !== "report") return;
  assert.equal(packet.outcome, "completed");
  assert.equal(packet.text.length, 2_000);
  assert.match(packet.text, /^Named result /);
  assert.doesNotMatch(packet.text, /private|Unrelated old turn/);
  assert.equal(packet.sessionFile, "/sessions/Review API.jsonl");
});

test("interactive takeover revokes the assignment without forwarding the user's turn", (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.input();
  assert.equal(h.handlers.get("session_before_switch")!().cancel, true);
  assert.equal(h.handlers.get("input")!({ source: "interactive", text: "User request" }, h.ctx), undefined);
  assert.equal(h.handlers.get("session_before_switch")!().cancel, false);
  assert.equal(existsSync(h.lease), false);
  h.settle();
  assert.deepEqual(h.sends, []);
});

test("a model length limit leaves an incomplete result with a session reference", (t) => {
  const h = harness("length");
  t.after(h.cleanup);
  h.input();
  h.settle();
  const packet = parseInput(`<hc from="t2e">${h.sends[0].text}</hc>`)?.packet;
  assert.ok(packet?.kind === "report");
  assert.equal(packet.outcome, "failed");
  assert.equal(packet.sessionFile, "/sessions/Review API.jsonl");
});

test("handover is just a bounded report, and revoking a lease stops a later worker from sending", async (t) => {
  const h = harness();
  const stale = harness();
  t.after(h.cleanup);
  t.after(stale.cleanup);
  h.input();
  await h.tool.execute("1", { status: "handover", message: "Propose separate coverage review" }, undefined, undefined, h.ctx);
  h.settle();
  await setImmediate();
  assert.equal(h.sends.length, 1);
  const handover = parseInput(`<hc from="t2e">${h.sends[0].text}</hc>`)?.packet;
  assert.ok(handover?.kind === "report");
  assert.equal(handover.outcome, "handover");
  assert.equal(handover.sessionFile, "/sessions/Review API.jsonl");
  stale.input();
  stale.cleanup();
  stale.settle();
  assert.deepEqual(stale.sends, []);
});
