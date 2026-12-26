import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { CoreNothingTyped, createHerdr } from "../pi-extension/herdr-subagents/herdr.ts";
import { install } from "../pi-extension/herdr-subagents/index.ts";
import { withPeers } from "../pi-extension/herdr-subagents/mentions.ts";
import { encode, parseInput, type Packet } from "../pi-extension/herdr-subagents/messaging.ts";
import { resolveModel } from "../pi-extension/herdr-subagents/peers.ts";

const token = "123456abc123";
const mention = `@[API Review](pi:t2:${token})`;
const options = { signal: new AbortController().signal };
const peer = { space: "local", tab: "two", name: "API Review", terminal: "t2", state: "done", turn: 2, token };

test("@ offers distinct peers alongside untouched files and falls back on discovery failure", async () => {
  const file = { value: "@review.ts", label: "review.ts", trigger: "@" };
  const base = { prefix: "@rev", items: [file] };
  const current = { getSuggestions: async () => base, applyCompletion: () => { throw Error(); } };
  const picker = withPeers(current, async () => [peer, { ...peer, terminal: "t3" }]);
  const menu = await picker.getSuggestions(["ask @rev"], 0, 8, options);
  assert.deepEqual(menu?.items.map(i => i.value), [mention, mention.replace("t2:", "t3:"), file.value]);
  assert.equal(menu?.items[2], file);
  assert.equal(await withPeers(current, async () => { throw Error(); }).getSuggestions(["@rev"], 0, 4, options), base);

  // Failed discovery must not be cached as an empty list for 1.5s.
  let attempts = 0;
  const recovering = withPeers(current, async () => {
    if (++attempts === 1) throw Error("timeout");
    return [peer];
  });
  assert.equal(await recovering.getSuggestions(["@rev"], 0, 4, options), base);
  const recovered = await recovering.getSuggestions(["@rev"], 0, 4, options);
  assert.equal(attempts, 2);
  assert.deepEqual(recovered?.items.map(i => i.value), [mention, file.value]);
});

const models = ["one", "two"].map(provider => ({ provider, id: "test", name: "Test Model", reasoning: true }));
test("explicit model overrides require a unique available model", () => {
  const ctx = { model: models[0], modelRegistry: { getAvailable: () => models } } as any;
  assert.equal(resolveModel(ctx), models[0]);
  assert.equal(resolveModel(ctx, "two/test"), models[1]);
  assert.throws(() => resolveModel(ctx, "Test Model"), /Ambiguous/);
  assert.throws(() => resolveModel(ctx, "missing"), /unavailable/);
});

async function fixture() {
  const state = { self: "", token, status: "done", pid: 42, approved: true, peerSpace: "local", delivery: "ok", idle: true, turn: 0, failStart: false };
  let picker: AutocompleteProvider;
  const peerTab = { id: "two", name: "API Review", terminals: [{ terminal: "t2", pane: "p2", app: "pi" }] };
  const file = { value: "@review.ts", label: "review.ts", trigger: "@" };
  const events = new Map<string, Function[]>();
  const tools = new Map<string, any>();
  const branch: any[] = [];
  const opens: any[] = [];
  const sends: string[][] = [];
  const messages: string[] = [];
  const notifications: [string, string][] = [];
  const ctx = {
    cwd: "/tmp", hasUI: true, ui: {
      confirm: async () => state.approved,
      notify(msg: string, level: string) { notifications.push([msg, level]); },
      addAutocompleteProvider(wrap: (current: AutocompleteProvider) => AutocompleteProvider) {
        picker = wrap({ getSuggestions: async () => ({ prefix: "@rev", items: [file] }), applyCompletion: () => { throw Error(); } });
      },
    },
    sessionManager: { getSessionId: () => "current", getBranch: () => branch }, isIdle: () => state.idle,
    model: models[0], modelRegistry: { getAvailable: () => models }, thinkingLevel: "medium",
  };
  const herdr = createHerdr(async (bin, args) => {
    if (args[0] === "label") {
      if (state.failStart) throw Error("label failed");
      state.self = args[2].split(":")[1] ?? "";
      return {};
    }
    if (bin === "herdr-app" && args[0] === "ls") return { spaces: [
      { id: "local", tabs: [
        { id: "one", terminals: [{ terminal: "t1", pane: "p1", app: "pi" }] },
        ...(state.peerSpace === "local" ? [peerTab] : []),
      ] },
      { id: "other", name: "Other workspace", tabs: state.peerSpace === "other" ? [peerTab] : [] },
      { id: "remote", machine: "server", tabs: state.peerSpace === "remote" ? [peerTab] : [] },
    ] };
    if (args[1] === "tab.new") {
      opens.push(JSON.parse(args[2]));
      state.status = "idle";
      return { space: "local", tab: "two", terminal: "t2" };
    }
    if (args[0] === "get") return { address: args[1], turn: state.turn, state: "live", foreground: { pid: state.pid },
      status: { app: "pi", state: state.status }, labels: { "pi.peer.v1": `42:${state.token}` } };
    if (args[0] === "send") {
      sends.push(args);
      if (state.delivery === "not_sent") throw new CoreNothingTyped("status_mismatch", false);
      if (state.delivery === "timeout") throw new Error("timeout");
      return { started: state.delivery === "ok" };
    }
    throw Error("Unexpected lifecycle operation");
  });
  const env: NodeJS.ProcessEnv = { HC_TERMINAL_ID: "t1", PI_OFFLINE: "1", ...(process.platform === "win32" ? {} : { FENCE_SANDBOX: "1" }) };
  install({ on(name: string, fn: Function) { events.set(name, [...events.get(name) ?? [], fn]); },
    registerTool(tool: any) { tools.set(tool.name, tool); }, sendMessage(msg: any) { messages.push(msg.content); },
  } as any, herdr, env);
  async function fire(name: string, event: any = {}) {
    for (const fn of events.get(name) ?? []) {
      const result = await fn(event, ctx);
      if (result) return result;
    }
  }
  await fire("session_start");
  const input = (text: string, source = "interactive") => fire("input", { text, source });
  async function prompt(text: string, source?: string) {
    await input(text, source);
    await fire("before_agent_start", { messageType: "user", prompt: text });
  }
  const delegate = async (args: any = { target: "t2", task: "review only" }) =>
    (await tools.get("herdr_delegate").execute("1", args, undefined, undefined, ctx)).details;
  const packet = (p: Packet, sender = "t2") => input(`<hc from="${sender}">${encode(p)}</hc>`);
  const complete = () => picker.getSuggestions(["ask @rev"], 0, 8, options);
  return { state, opens, sends, messages, notifications, branch, tools, input, fire, prompt, delegate, packet, complete };
}

test("@ finds advertised Pi sessions in other local spaces and keeps file suggestions", async () => {
  const h = await fixture();
  h.state.peerSpace = "other";
  const menu = await h.complete();
  assert.deepEqual(menu?.items.map(i => i.value), [mention, "@review.ts"]);
  assert.match(menu!.items[0].description!, /Other workspace/);
  assert.equal(h.sends.length, 0);
  await h.prompt(`Ask ${mention} to review`);
  assert.equal((await h.delegate()).status, "sent");
  const incoming = await h.packet({ kind: "peer", from: token, to: h.state.self, key: "4".repeat(32), job: "87654321", text: "Review" });
  assert.equal(incoming.action, "transform");
});

test("@ excludes remote spaces and terminals without a current advertisement", async () => {
  for (const peer of ["remote", "stale", "unadvertised"]) {
    const h = await fixture();
    h.state.peerSpace = peer === "remote" ? "remote" : "other";
    if (peer === "stale") h.state.pid++;
    if (peer === "unadvertised") h.state.token = "";
    const menu = await h.complete();
    assert.deepEqual(menu?.items.map(i => i.value), ["@review.ts"], peer);
    await h.prompt(mention);
    await assert.rejects(h.delegate());
    assert.equal(h.sends.length, 0);
  }
});

test("persistent tabs require confirmation, inherit launch defaults, and have no worker marker or cleanup", async () => {
  const h = await fixture();
  const create = { name: "API Review" };
  await h.prompt("Open a tab");
  h.state.approved = false;
  await assert.rejects(h.delegate({ create }));
  assert.equal(h.opens.length, 0);
  h.state.approved = true;
  assert.equal((await h.delegate({ create })).status, "created");
  assert.equal(h.sends.length, 0);
  const { space, focus, name, folder, argv } = h.opens[0];
  assert.deepEqual([space, focus, name, folder], ["local", false, create.name, "/tmp"]);
  assert.equal(argv[argv.indexOf("--name") + 1], name);
  assert.equal(argv[argv.indexOf("--model") + 1], "one/test");
  assert.equal(argv[argv.indexOf("--thinking") + 1], "medium");
  const expectedLauncher = process.platform === "win32" ? /[\\/]launch\.mjs$/ : /[\\/]fenced-bin[\\/]pi$/;
  assert.ok(argv.includes("PI_OFFLINE=1") && argv.some((v: string) => expectedLauncher.test(v)));
  assert.doesNotMatch(argv.join(" "), /PI_HERDR_|--append-system-prompt/);
  await h.delegate({ create: { ...create, model: "two/test", thinking: "low" }, task: "review" });
  assert.match(h.opens[1].argv.join(" "), /--model two\/test --thinking low/);
  assert.ok(h.sends[0].includes("--if"));
  await h.fire("session_shutdown");
  assert.equal(h.state.self, "");
});

test("only a current local mention permits sending; reject stale, absent, busy or blocked peers", async () => {
  const h = await fixture();
  await h.prompt(mention, "extension");
  await assert.rejects(h.delegate());
  await h.prompt(`<hc from="t3">${mention}</hc>`);
  await assert.rejects(h.delegate());
  await h.prompt(mention);
  await assert.rejects(h.delegate({ target: "t1", task: "self" }));
  h.state.token = "111111111111";
  await assert.rejects(h.delegate());
  h.state.token = token;
  h.state.pid++;
  await assert.rejects(h.delegate());
  h.state.pid--;
  h.state.peerSpace = "unattached";
  await assert.rejects(h.delegate());
  h.state.peerSpace = "local";
  h.state.status = "working";
  assert.equal((await h.delegate()).status, "busy");
  h.state.status = "blocked";
  assert.equal((await h.delegate()).status, "blocked");
  await h.fire("agent_settled");
  await assert.rejects(h.delegate());
  assert.equal(h.sends.length, 0);
});

test("completed sessions can be reused, only the assignment travels, and replies are accepted once", async () => {
  const h = await fixture();
  await h.prompt(`private context; ask ${mention} to review`);
  assert.equal((await h.delegate()).status, "sent");
  const sent = h.sends[0];
  assert.ok(!sent.includes("--force") && !sent.includes("--if"));
  const packet = parseInput(`<hc from="t1">${sent.at(-1)}</hc>`)!.packet!;
  assert.equal(packet.text, "review only");
  const report = { kind: "report", job: packet.job, key: packet.key, outcome: "completed", text: "received" } as const;
  await h.packet({ ...report, text: "wrong sender" }, "t9");
  await h.packet(report);
  await h.packet({ ...report, text: "duplicate" });
  await h.fire("agent_settled");
  await delay(350);
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /received/);
  assert.doesNotMatch(h.messages[0], /duplicate|wrong sender/);
  for (const delivery of ["timeout", "uncertain"]) {
    h.state.delivery = delivery;
    await h.prompt(mention);
    assert.equal((await h.delegate()).status, "unknown");
    await assert.rejects(h.delegate());
  }
  assert.equal(h.sends.length, 3);
});

test("a truncated peer reply includes only visible text and never a session path", async () => {
  const h = await fixture();
  const { text } = await h.packet({ kind: "peer", from: token, to: h.state.self, key: "3".repeat(32), job: "12345678", text: "Review" });
  await h.fire("before_agent_start", { messageType: "user", prompt: text });
  h.branch.push({ type: "message", message: { role: "user", content: text } },
    { type: "message", message: { role: "assistant", stopReason: "length", content: [
      { type: "thinking", thinking: "private" }, { type: "text", text: "partial findings" },
    ] } });
  await h.fire("agent_settled");
  await delay(0);
  const report = parseInput(`<hc from="t1">${h.sends[0].at(-1)}</hc>`)!.packet;
  assert.equal(report?.kind, "report");
  assert.equal(report.outcome, "failed");
  assert.match(report.text, /partial findings/);
  assert.doesNotMatch(report.text, /private/);
  assert.equal(report.sessionFile, undefined);
});

test("incoming assignments cannot delegate, duplicate, or forward later human conversations", async () => {
  const h = await fixture();
  const packet = { kind: "peer", from: token, to: h.state.self, key: "1".repeat(32), job: "12345678", text: mention } as const;
  h.state.idle = false;
  assert.equal((await h.packet(packet)).action, "handled");
  h.state.idle = true;
  const { text } = await h.packet(packet);
  await h.fire("before_agent_start", { messageType: "user", prompt: text });
  await assert.rejects(h.delegate());
  await assert.rejects(h.tools.get("herdr_subagent").execute("1", {}, undefined, undefined, {}), /cannot launch/);
  h.branch.push({ type: "message", message: { role: "user", content: text } },
    { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  await h.fire("agent_settled");
  await delay(0);
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0].at(-1)!, /answer/);
  assert.equal((await h.packet(packet)).action, "handled");
  await h.prompt("private later turn");
  await h.fire("agent_settled");
  assert.equal((await h.packet({ ...packet, key: "2".repeat(32) })).action, "transform");
  await h.input("take over");
  await h.fire("agent_settled");
  await delay(0);
  assert.equal(h.sends.length, 1);
});

test("idle create skips ready wait, settled error peers accept tasks, CRLF is normalized, status_mismatch reports not sent, and startup failure notifies", async () => {
  const h = await fixture();
  // Create without task succeeds even if user immediately takes over the new tab (turn > 0).
  h.state.turn = 1;
  await h.prompt("Open Design tab");
  assert.equal((await h.delegate({ create: { name: "Design" } })).status, "created");
  assert.equal(h.sends.length, 0);

  // Settled error peer is accepted (not falsely reported as busy) and CRLF task text is normalized.
  h.state.status = "error";
  await h.prompt(`Ask ${mention}`);
  assert.equal((await h.delegate({ target: "t2", task: "Line 1\r\nLine 2" })).status, "sent");
  const sentPkt = parseInput(`<hc from="t1">${h.sends[0].at(-1)}</hc>`)!.packet!;
  assert.equal(sentPkt.text, "Line 1\nLine 2");

  // Definitive status_mismatch returns not sent rather than unknown.
  h.state.status = "idle";
  h.state.delivery = "not_sent";
  await h.prompt(`Ask ${mention}`);
  assert.equal((await h.delegate({ target: "t2", task: "Try idle" })).status, "not sent");

  // Startup advertisement failure warns the user instead of failing silently.
  h.state.failStart = true;
  await h.fire("session_start");
  assert.ok(h.notifications.some(([msg, level]) => level === "warning" && /Peer delegation unavailable/.test(msg)));
});
