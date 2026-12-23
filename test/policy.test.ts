import assert from "node:assert/strict";
import test from "node:test";
import { boundedReport, encode, parseInput } from "../pi-extension/herdr-subagents/messaging.ts";
import { displayName, readRoute, terminalAddress, workerArgv } from "../pi-extension/herdr-subagents/policy.ts";

const route = { parent: "t2c", job: "bf32e758", key: "a".repeat(32), lease: "/private/lease" };

test("tab and Pi session share a descriptive, bounded title", () => {
  assert.equal(displayName("  Review\nAPI\u0007  ", route.job), "Review API · bf32e758");
  assert.throws(() => displayName("\u0007 ", route.job));
  const name = displayName(`API ${"x".repeat(100)}`, route.job);
  assert.ok(name.length < 50);
  const argv = workerArgv({ route, name, model: "fake/model", thinking: "high", extension: "/path with spaces/index.ts", fenced: true, tools: "read, bash, read" });
  assert.match(argv[6], /\/fenced-bin\/pi$/);
  const flag = (key: string) => argv[argv.indexOf(key) + 1];
  assert.equal(flag("--name"), name);
  assert.equal(flag("--model"), "fake/model");
  assert.equal(flag("--thinking"), "high");
  assert.equal(flag("--extension"), "/path with spaces/index.ts");
  assert.equal(flag("--tools"), "read,bash,report_to_parent");
  assert.deepEqual(readRoute(Object.fromEntries(argv.slice(1, 6).map((arg) => arg.split("=")))), route);
  assert.throws(() => workerArgv({ route, name, model: "fake/model", thinking: "high", extension: "/index.ts", fenced: false, tools: "-report_to_parent" }), /allowlist/);
});

test("valid Core envelopes round-trip; ambiguous or unframed protocol input never reaches the model", () => {
  const packet = { kind: "task" as const, job: route.job, key: route.key, text: "Line one\n<\/hc>\nLine two" };
  assert.deepEqual(parseInput(`<hc from="t2c audit-1">${encode(packet)}</hc>`), { sender: "t2c", packet });
  assert.deepEqual(parseInput(encode(packet)), {});
  assert.deepEqual(parseInput('<hc from="t2c">pi-herdr-subagent/v1 {</hc>'), {});
  assert.deepEqual(parseInput(`<hc from="t2c">${encode(packet)}`), {});
  assert.deepEqual(parseInput(`<hc sender="t2c">${encode(packet)}</hc>`), {});
  assert.deepEqual(parseInput(`  <hc from="t2c">pi-herdr-subagent/v2 {}</hc>`), {});
  assert.equal(parseInput("Explain pi-herdr-subagent/v1 packets"), undefined);
  assert.equal(parseInput('<hc from="t2c">Regular note</hc>'), undefined);
  assert.equal(parseInput("Unrelated input"), undefined);
  assert.equal(terminalAddress("t2c"), true);
  assert.equal(terminalAddress("remote/t2c"), false);
});

test("report budgets strip controls, preserve Unicode, and include the named session only for clipped text", () => {
  const report = boundedReport("blocked", "\u0007" + "x".repeat(498) + "🌍more", "/sessions/Worker.jsonl");
  assert.equal(report.text, "x".repeat(498) + "…");
  assert.equal(report.sessionFile, "/sessions/Worker.jsonl");
  assert.equal(boundedReport("completed", "Fine", "/sessions/Worker.jsonl").sessionFile, undefined);
  const forged = encode({ kind: "report", job: route.job, key: route.key, outcome: "blocked", text: "a".repeat(501) });
  assert.deepEqual(parseInput(`<hc from="t2c">${forged}</hc>`), {});
});
