import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CoreNothingTyped, createHerdr } from "../pi-extension/herdr-subagents/herdr.ts";
import { install } from "../pi-extension/herdr-subagents/index.ts";
import { encode, parseInput } from "../pi-extension/herdr-subagents/messaging.ts";

async function until(condition: () => boolean) {
  const end = Date.now() + 3_000;
  while (!condition()) {
    assert.ok(Date.now() < end, "Timed out waiting for observable behavior");
    await delay(10);
  }
}

function harness(opts: { env?: NodeJS.ProcessEnv; gated?: Promise<void>; failSend?: boolean; slowSendMs?: number; rejected?: boolean; retained?: boolean } = {}) {
  const tools = new Map<string, any>();
  const events = new Map<string, (...args: any[]) => any>();
  const messages: any[] = [];
  const sends: { terminal: string; text: string }[] = [];
  const opens: any[] = [];
  const closed: string[] = [];
  const states = new Map<string, string>();
  let settledReads = 0;
  const session = {
    isIdle: () => true,
    sessionManager: { getSessionId: () => "parent-session" },
    hasUI: false, cwd: "/tmp", model: { provider: "syn", id: "model", reasoning: true }, thinkingLevel: "medium",
  };
  const herdr = createHerdr(async (bin, args, _timeout, signal) => {
    if (bin === "herdr-app" && args[0] === "ls") return { spaces: [{ id: "owner", machine: null, tabs: [
      { id: "my-tab", name: "My tab", active: true, terminals: [{ terminal: "t2c", pane: "parent-pane" }] },
      ...opens.map((o) => ({ id: o.tab, name: o.name, active: opts.retained ?? false, terminals: [{ terminal: o.terminal, pane: `p-${o.terminal}` }] })),
    ] }] };
    if (bin === "herdr-app" && args[1] === "tab.new") {
      await opts.gated;
      const open = { ...JSON.parse(args[2]), tab: `tab-${opens.length + 1}`, terminal: `t${opens.length + 10}` };
      opens.push(open);
      return open;
    }
    if (bin === "herdr-app" && args[1] === "pane.close") { closed.push(JSON.parse(args[2]).pane); return { ok: true }; }
    if (args[0] === "get") {
      const o = opens.find((open) => open.terminal === args[1]);
      const settled = sends.some((s) => s.terminal === args[1]);
      if (settled) settledReads++;
      return { address: args[1], argv: o.argv, state: "live", status: { app: "pi", state: states.get(args[1]) ?? "idle" }, turn: settled ? 1 : 0 };
    }
    if (args[0] === "send") {
      sends.push({ terminal: args.at(-2)!, text: args.at(-1)! });
      if (opts.slowSendMs) await delay(opts.slowSendMs, undefined, { signal });
      if (opts.rejected) throw new CoreNothingTyped();
      if (opts.failSend) throw new Error("ambiguous send timeout");
      return { started: false };
    }
    throw new Error(`Unexpected fixture command: ${bin} ${args[0]}`);
  });
  install({
    registerTool(tool: any) { tools.set(tool.name, tool); },
    on(name: string, handler: (...args: any[]) => any) { events.set(name, handler); },
    sendMessage(msg: unknown, options: unknown) { messages.push({ msg, options }); },
  } as any, herdr, opts.env ?? { HC_TERMINAL_ID: "t2c" });
  events.get("session_start")?.({}, session);
  return {
    session, events, messages, sends, opens, closed, states, tools,
    get settledReads() { return settledReads; },
    dispatch: (name: string, parallelReason = "Check the server", extra: Record<string, unknown> = {}) =>
      tools.get("herdr_subagent").execute("1", { name, task: "Review tests", parallelReason, ...extra }, undefined, undefined, session),
    stop: () => events.get("session_shutdown")?.({}, session),
    input: (text: string, ctx = session) => events.get("input")?.({ text, source: "interactive" }, ctx),
  };
}
function result(send: { terminal: string; text: string }, text: string, sender = send.terminal) {
  const { packet } = parseInput(`<hc from="t2c">${send.text}</hc>`)!;
  assert.equal(packet?.kind, "task");
  const { job, key } = packet!;
  return `<hc from="${sender}">${encode({ kind: "report", job, key, outcome: "completed", text })}</hc>`;
}

test("only an eligible parent gets dispatch and delegated workers cannot register parent tools", () => {
  assert.deepEqual([...harness({ env: {} }).tools.keys()], []);
  assert.deepEqual([...harness({ env: { HC_TERMINAL_ID: "t2c", PI_HERDR_SUBAGENT: "1" } }).tools.keys()], ["report_to_parent"]);
});

test("verified results are deduplicated and batched as one model follow-up, even after an ambiguous send", async (t) => {
  const h = harness({ failSend: true });
  t.after(h.stop);
  await assert.rejects(h.dispatch("Blank reason", " "), /parallelReason/);
  await Promise.all([h.dispatch("Test API"), h.dispatch("Review setup")]);
  await until(() => h.sends.length === 2);
  const [a, b] = h.sends;
  assert.equal(h.input(result(a, "Wrong sender", "t9")).action, "handled");
  assert.equal(h.input(result(a, "Wrong session"), { ...h.session, sessionManager: { getSessionId: () => "replacement" } }).action, "handled");
  assert.equal(h.input(result(a, "Wrong capability").replace(/"key":"[a-f0-9]+"/, `"key":"${"f".repeat(32)}"`)).action, "handled");
  assert.equal(h.input(result(a, "Alpha result")).action, "handled");
  assert.equal(h.input(result(a, "Do not duplicate")).action, "handled");
  assert.equal(h.input(result(b, "Beta result")).action, "handled");
  assert.equal(h.messages.length, 0);
  await until(() => h.messages.length === 1);
  assert.deepEqual(h.messages[0].options, { deliverAs: "followUp", triggerTurn: true });
  assert.match(h.messages[0].msg.content, /Alpha result/);
  assert.match(h.messages[0].msg.content, /Beta result/);
  assert.doesNotMatch(h.messages[0].msg.content, /Wrong|Do not duplicate|pi-herdr-subagent\/v1/);
  assert.equal(h.sends.length, 2);
  assert.equal(h.closed.length, 2);
  assert.ok(h.opens.every((o) => o.argv[o.argv.indexOf("--name") + 1] === o.name && o.argv.includes("syn/model") && o.argv.includes("medium")));
});

test("a busy parent batches staggered reports and defers cleanup until submission", async (t) => {
  const h = harness();
  t.after(h.stop);
  h.events.get("agent_start")!();
  for (const name of ["First", "Second"]) {
    await h.dispatch(name);
    await until(() => h.sends.length === h.opens.length);
    h.input(result(h.sends.at(-1)!, name));
    await delay(400);
    assert.equal(h.messages.length, 0);
    assert.deepEqual(h.closed, []);
  }
  h.events.get("agent_settled")!();
  await until(() => h.closed.length === 2);
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0].msg.content, /First[\s\S]+Second/);
});

test("parent compaction without agent_start suspends a settled worker's report deadline", async (t) => {
  const h = harness();
  t.after(h.stop);
  h.session.isIdle = () => false;
  await h.dispatch("Delayed reply");
  // Let the supervisor observe a settled worker before advancing past the report window.
  await until(() => h.settledReads === 1);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 100_000);
  await until(() => h.settledReads === 2);
  h.session.isIdle = () => true;
  h.input(result(h.sends[0], "After compaction"));
  await until(() => h.messages.length === 1);
  assert.match(h.messages[0].msg.content, /After compaction/);
  assert.equal(h.sends.length, 1);
});

test("definitive assignment rejection fails promptly without closing or resending", async (t) => {
  const h = harness({ rejected: true });
  t.after(h.stop);
  await h.dispatch("Denied");
  await until(() => h.messages.length === 1);
  assert.match(h.messages[0].msg.content, /failed/);
  assert.equal(h.sends.length, 1);
  assert.deepEqual(h.closed, []);
});

test("pending launches reserve capacity; shutdown consumes stale input and revokes leases without closing worker tabs", async (t) => {
  let unlock!: () => void;
  const h = harness({ gated: new Promise<void>((resolve) => { unlock = resolve; }), retained: true });
  t.after(h.stop);
  const pending = Array.from({ length: 4 }, (_, i) => h.dispatch(`Test ${i}`));
  await assert.rejects(h.dispatch("Fifth"), /At most 4/);
  unlock();
  await Promise.all(pending);
  await until(() => h.sends.length === 4);
  const leases = h.opens.map((o) => o.argv.find((part: string) => part.startsWith("PI_HERDR_LEASE=")).split("=")[1]);
  assert.ok(leases.every(existsSync));
  h.stop();
  assert.ok(leases.every((name) => !existsSync(name)));
  assert.equal(h.input(result(h.sends[0], "Stale")).action, "handled");
  await delay(330);
  assert.equal(h.messages.length, 0);
  assert.deepEqual(h.closed, []);
});

test("report arriving during a slow hc send is delivered promptly without waiting for send timeout", async (t) => {
  const h = harness({ slowSendMs: 5_000, failSend: true });
  t.after(h.stop);
  await h.dispatch("Fast worker");
  await until(() => h.sends.length === 1);
  const start = Date.now();
  h.input(result(h.sends[0], "Quick answer"));
  await until(() => h.messages.length === 1);
  assert.ok(Date.now() - start < 3_500, "Report should not wait on the 5 s hc send");
  assert.match(h.messages[0].msg.content, /Quick answer/);
});

test("blocked flush while parent is busy does not prematurely close completed workers before agent_settled", async (t) => {
  const h = harness();
  t.after(h.stop);
  h.events.get("agent_start")!();
  await h.dispatch("Alpha");
  await h.dispatch("Beta");
  await until(() => h.sends.length === 2);
  h.input(result(h.sends[0], "Alpha done"));
  await delay(2_000); // Past the 1.2 s batching window.
  assert.equal(h.messages.length, 0);
  assert.deepEqual(h.closed, []);

  h.states.set("t11", "blocked");
  await until(() => h.messages.length === 1);
  assert.match(h.messages[0].msg.content, /Beta[\s\S]+blocked/);
  assert.doesNotMatch(h.messages[0].msg.content, /Alpha done/);
  assert.deepEqual(h.closed, []);

  h.events.get("agent_settled")!();
  await until(() => h.messages.length === 2 && h.closed.length === 1);
  assert.match(h.messages[1].msg.content, /Alpha done/);
  assert.deepEqual(h.closed, ["p-t10"]);
});

test("herdr_subagent validates thinking, task control chars, and explicit cwd up front while accepting CRLF", async (t) => {
  const h = harness();
  t.after(h.stop);
  await assert.rejects(h.dispatch("Bad thinking", "Work", { thinking: "max" }), /Unsupported thinking level/);
  await assert.rejects(h.dispatch("Bad task", "Work", { task: "Check \u001b[31mred\u001b[0m" }), /valid task/);
  await assert.rejects(h.dispatch("Bad cwd", "Work", { cwd: "definitely-nonexistent-subdir-xyz" }), /Working directory does not exist/);
  await h.dispatch("CRLF task", "Work", { task: "Line 1\r\nLine 2" });
  await until(() => h.sends.length === 1);
  const pkt = parseInput(`<hc from="t2c">${h.sends[0].text}</hc>`)!.packet!;
  assert.equal(pkt.text, "Line 1\nLine 2");
});
