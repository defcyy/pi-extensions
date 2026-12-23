import assert from "node:assert/strict";
import test from "node:test";
import { CoreNothingTyped, coreRejectedBeforeTyping, createHerdr, type Run } from "../pi-extension/herdr-subagents/herdr.ts";

const worker = { space: "sp-owner", tab: "tb-worker", terminal: "t2c", name: "Review · abcdef00", key: "synthetic" };

function fixture() {
  const workerTab = { id: worker.tab, name: worker.name, active: false, terminals: [{ terminal: worker.terminal, pane: "p-owned" }] };
  const spaces = [
    { id: "sp-unrelated", machine: null, tabs: [{ id: "tb-seen", active: true, terminals: [{ terminal: "t9", pane: "p9" }] }] },
    { id: worker.space, machine: null, tabs: [workerTab, { id: "tb-parent", active: true, terminals: [{ terminal: "t2b", pane: "p-parent" }] }] },
  ];
  const terminal = { address: worker.terminal, argv: ["env", `PI_HERDR_KEY=${worker.key}`, "pi"], state: "live", status: { app: "pi", state: "idle" }, turn: 0 };
  const calls: [string, string[]][] = [];
  const run: Run = async (bin, args) => {
    calls.push([bin, args]);
    if (bin === "herdr-app" && args[0] === "ls") return { spaces };
    if (bin === "herdr-app" && args[1] === "tab.new") return { space: worker.space, tab: worker.tab, terminal: worker.terminal };
    if (bin === "herdr-app" && args[1] === "pane.close") return { ok: true };
    if (bin === "hc" && args[0] === "get") return terminal;
    throw new Error("Unexpected command in fixture");
  };
  return { herdr: createHerdr(run), calls, terminal, workerTab };
}

test("open a background tab in the caller's space, never the focused space", async () => {
  const { herdr, calls } = fixture();
  const space = await herdr.parentSpace("t2b");
  const argv = ["pi", "--name", `A title with ' " and $`];
  assert.deepEqual(await herdr.open(space, worker.name, "/cwd with spaces", argv, worker.key), worker);
  const [bin, args] = calls[1];
  assert.equal(bin, "herdr-app");
  assert.deepEqual(args.slice(0, 2), ["do", "tab.new"]);
  assert.deepEqual(JSON.parse(args[2]), { space: worker.space, name: worker.name, folder: "/cwd with spaces", argv, focus: false });
  await assert.rejects(herdr.parentSpace("t0"), /local Herdr App tab/);
});

test("automatic cleanup never uses tab.close and retains focused or modified tabs", async () => {
  const { herdr, calls, workerTab, terminal } = fixture();
  terminal.turn = 1;
  workerTab.active = true;
  assert.equal(await herdr.close(worker, true), false);
  workerTab.active = false;
  workerTab.terminals.push({ terminal: "t3", pane: "p-user" });
  assert.equal(await herdr.close(worker, true), false);
  workerTab.terminals.pop();
  workerTab.name = "Renamed by user";
  assert.equal(await herdr.close(worker, true), false);
  workerTab.name = worker.name;
  terminal.status.state = "working";
  assert.equal(await herdr.close(worker, true), false);
  assert.equal(calls.some(([, args]) => args[0] === "do"), false);
  terminal.status.state = "done";
  terminal.turn = 2;
  assert.equal(await herdr.close(worker, true), false);
  terminal.turn = 1;
  assert.equal(await herdr.close(worker, true), true);
  assert.deepEqual(calls.at(-1), ["herdr-app", ["do", "pane.close", '{"pane":"p-owned"}']]);
});

test("a terminal with changed launch identity cannot be controlled", async () => {
  const { herdr, calls, terminal } = fixture();
  terminal.argv = ["pi"];
  await assert.rejects(herdr.close(worker, false), /no longer matches/);
  await assert.rejects(herdr.interrupt(worker), /no longer matches/);
  await assert.rejects(herdr.focus(worker), /no longer matches/);
  assert.ok(calls.every(([, args]) => args[0] === "get"));
});

test("native reports are not submitted into a shell or forced through a prompt", async () => {
  const calls: string[][] = [];
  let status: unknown = null;
  const herdr = createHerdr(async (_bin, args) => {
    calls.push(args);
    return args[0] === "get" ? { address: "t2c", state: "live", status } : { started: false };
  });
  const signal = new AbortController().signal;
  await assert.rejects(herdr.send("t2c", "report", signal), /no longer running Pi/);
  assert.equal(calls.length, 1);
  status = { app: "pi", state: "working" };
  await herdr.send("t2c", "report", signal);
  assert.deepEqual(calls.at(-1), ["send", "--json", "t2c", "report"]);
  await herdr.send("t2c", "task", signal, true);
  assert.deepEqual(calls.at(-1), ["send", "--json", "--if", "idle", "t2c", "task"]);
});

test("a report waits for the parent and retries once only when Core confirms nothing was typed", async () => {
  const rejection = JSON.stringify({ error: { kind: "unavailable", hint: "nothing was typed; check hc read t2c, then retry" } });
  assert.ok(coreRejectedBeforeTyping(5, rejection, "t2c"));
  assert.equal(coreRejectedBeforeTyping(5, rejection, "t2x"), false);
  assert.equal(coreRejectedBeforeTyping(5, JSON.stringify({ error: { kind: "unavailable" } }), "t2c"), false);
  assert.equal(coreRejectedBeforeTyping("ETIMEDOUT", rejection, "t2c"), false);
  const signal = new AbortController().signal;
  for (const mode of ["confirmed", "ambiguous", "revoked", "still unavailable", "blocked"] as const) {
    const calls: string[] = [];
    let revoked = false;
    let sends = 0;
    const herdr = createHerdr(async (_bin, [cmd]) => {
      calls.push(cmd);
      if (cmd === "get") return { address: "t2c", state: "live", status: { app: "pi", state: "working" } };
      if (cmd === "wait") {
        revoked = mode === "revoked";
        return { terminal: "t2c", ended: true, status: mode === "blocked" ? "blocked" : "done" };
      }
      if (++sends === 2 && mode !== "still unavailable") return { started: false };
      throw mode === "ambiguous" ? new Error("timed out") : new CoreNothingTyped("nothing typed");
    });
    const result = herdr.send("t2c", "report", signal, false, () => !revoked);
    if (["ambiguous", "still unavailable", "blocked"].includes(mode)) await assert.rejects(result);
    else await result;
    assert.deepEqual(calls, mode === "ambiguous" ? ["get", "send"] : mode === "blocked" || mode === "revoked" ?
      ["get", "send", "wait"] : ["get", "send", "wait", "get", "send"]);
  }
});

test("working check-ins beyond 90 seconds do not consume a report retry", async () => {
  let waits = 0, sends = 0;
  const herdr = createHerdr(async (_bin, [cmd]) => {
    if (cmd === "get") return { address: "t2c", state: "live", status: { app: "pi" } };
    if (cmd === "wait") {
      if (++waits <= 3) return { terminal: "t2c", reason: "timeout", status: "working" };
      return { terminal: "t2c", reason: "status", status: "done" };
    }
    if (++sends === 1) throw new CoreNothingTyped();
    return { started: false };
  });
  await herdr.send("t2c", "report", new AbortController().signal);
  assert.equal(waits, 4);
  assert.equal(sends, 2);
});
