import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { boundedReport, encode, parseInput } from "../pi-extension/herdr-subagents/messaging.ts";
import { displayName, normalizeTask, peerArgv, readRoute, terminalAddress, terminalText, workerArgv } from "../pi-extension/herdr-subagents/policy.ts";

const execFileAsync = promisify(execFile);
const route = { parent: "t2c", job: "bf32e758", key: "a".repeat(32), lease: "/private/lease" };

test("tab and Pi session share a descriptive, bounded title (POSIX launch contract)", () => {
  assert.equal(displayName("  Review\nAPI\u0007  ", route.job), "Review API · bf32e758");
  assert.throws(() => displayName("\u0007 ", route.job));
  const name = displayName(`API ${"x".repeat(100)}`, route.job);
  assert.ok(name.length < 50);
  const argv = workerArgv({ route, name, model: "fake/model", thinking: "high", extension: "/path with spaces/index.ts", fenced: true, tools: "read, bash, read", platform: "linux" });
  assert.equal(argv[0], "/usr/bin/env");
  assert.match(argv[6], /[\\/]fenced-bin[\\/]pi$/);
  const flag = (key: string) => argv[argv.indexOf(key) + 1];
  assert.equal(flag("--name"), name);
  assert.equal(flag("--model"), "fake/model");
  assert.equal(flag("--thinking"), "high");
  assert.equal(flag("--extension"), "/path with spaces/index.ts");
  assert.equal(flag("--tools"), "read,bash,report_to_parent");
  assert.deepEqual(readRoute(Object.fromEntries(argv.slice(1, 6).map((arg) => arg.split("=")))), route);
  assert.throws(() => workerArgv({ route, name, model: "fake/model", thinking: "high", extension: "/index.ts", fenced: false, tools: "-report_to_parent", platform: "linux" }), /allowlist/);
});

test("Windows launch uses Node launcher in-process, preserves route marker, and refuses unfenced fallback", async (t) => {
  const name = displayName("Review API", route.job);
  const peerArgs = peerArgv({
    name: "Design", model: "fake/model", thinking: "low", extension: "C:\\ext\\index.ts",
    fenced: false, offline: true, agentDir: "C:\\agent", platform: "win32",
    nodePath: "C:\\node\\node.exe", piEntrypoint: "C:\\pi\\cli.js",
  });
  assert.equal(peerArgs[0], "C:\\node\\node.exe");
  assert.match(peerArgs[1], /[\\/]launch\.mjs$/);
  assert.ok(peerArgs.includes("HERDR_AGENT=pi"));
  assert.ok(peerArgs.includes("PI_CODING_AGENT_DIR=C:\\agent"));
  assert.ok(peerArgs.includes("PI_OFFLINE=1"));
  assert.equal(peerArgs[peerArgs.indexOf("--") + 1], "C:\\pi\\cli.js");

  const workerArgs = workerArgv({
    route, name, model: "fake/model", thinking: "medium", extension: "C:\\ext\\index.ts",
    fenced: false, platform: "win32", nodePath: "C:\\node\\node.exe", piEntrypoint: "C:\\pi\\cli.js",
  });
  assert.ok(workerArgs.includes(`PI_HERDR_KEY=${route.key}`));
  assert.deepEqual(readRoute(Object.fromEntries(workerArgs.slice(2, 7).map((arg) => arg.split("=")))), route);
  assert.throws(() => peerArgv({
    name: "Design", model: "fake/model", thinking: "low", extension: "C:\\ext\\index.ts",
    fenced: true, platform: "win32", nodePath: "C:\\node\\node.exe", piEntrypoint: "C:\\pi\\cli.js",
  }), /Fence sandboxing is not supported on Windows/);
  // Only a Node script can follow `node launch.mjs`; a missing or non-script entrypoint fails closed.
  for (const piEntrypoint of ["C:\\pi\\pi.exe", "cli.js", ""]) {
    assert.throws(() => peerArgv({
      name: "Design", model: "fake/model", thinking: "low", extension: "C:\\ext\\index.ts",
      fenced: false, platform: "win32", nodePath: "C:\\node\\node.exe", piEntrypoint,
    }), /Pi CLI script/);
  }

  // Execute launch.mjs directly to verify env propagation and argv rewriting on all platforms.
  const dir = mkdtempSync(join(tmpdir(), "pi-herdr-launch-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "fake-pi.mjs");
  writeFileSync(entry, `console.log(JSON.stringify({ env: { sub: process.env.PI_HERDR_SUBAGENT, key: process.env.PI_HERDR_KEY, herdr: process.env.HERDR_AGENT, root: process.env.PI_MANAGED_INSTALL_ROOT }, argv: process.argv.slice(1) }));\n`);
  const execArgv = workerArgv({
    route, name, model: "fake/model", thinking: "low", extension: "/ext.ts",
    fenced: false, platform: "win32", nodePath: process.execPath, piEntrypoint: entry, managedInstallRoot: "C:\\pi\\install",
  });
  const { stdout } = await execFileAsync(execArgv[0], execArgv.slice(1), { timeout: 5_000 });
  const parsed = JSON.parse(stdout);
  // Pi's managed launcher sets PI_MANAGED_INSTALL_ROOT; the child must keep it (e.g. for updates).
  assert.deepEqual(parsed.env, { sub: "1", key: route.key, herdr: "pi", root: "C:\\pi\\install" });
  assert.equal(parsed.argv[0], entry);
  assert.equal(parsed.argv[parsed.argv.indexOf("--name") + 1], name);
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
  assert.equal(terminalText("\x1b[31mred\x1b[0m"), "red");
  assert.equal(normalizeTask("  a\r\nb  "), "a\nb");
  assert.equal(normalizeTask("a\rb"), undefined);
  assert.equal(normalizeTask("\x1b[31mred\x1b[0m"), undefined);
  assert.equal(normalizeTask("a\u202eb"), undefined);
  const forged = encode({ kind: "report", job: route.job, key: route.key, outcome: "blocked", text: "a".repeat(501) });
  assert.deepEqual(parseInput(`<hc from="t2c">${forged}</hc>`), {});
});
