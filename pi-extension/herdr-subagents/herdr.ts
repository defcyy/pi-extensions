import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { routeMarker, terminalAddress } from "./policy.ts";

const exec = promisify(execFile);
export type Run = (bin: string, args: string[], timeout: number, signal?: AbortSignal) => Promise<unknown>;

export const SETTLED_STATES = new Set(["idle", "done", "error"]);

export class CoreNothingTyped extends Error {
  readonly retryable: boolean;
  constructor(message = "Core confirmed that no input was typed.", retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}

// Core's terminal.send refuses status_mismatch (--if unmet) and blocked (without --force)
// before typing any input. Neither is retried automatically.
export function coreRejectedBeforeTyping(code: unknown, stderr: string | undefined, terminal: string): "retryable" | "definitive" | false {
  if (typeof code !== "number" || !stderr) return false;
  try {
    const error = JSON.parse(stderr)?.error;
    if (error?.kind === "status_mismatch" || error?.kind === "blocked") return "definitive";
    if (code === 5 && error?.kind === "unavailable" && error.hint === `nothing was typed; check hc read ${terminal}, then retry`) {
      return "retryable";
    }
    return false;
  } catch { return false; }
}

export const runJson: Run = async (bin, args, timeout, signal) => {
  try {
    const { stdout } = await exec(bin, args, { timeout, signal, maxBuffer: 512 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    signal?.throwIfAborted();
    // execFile errors can contain argv, including the private routing capability.
    const info = error as { code?: string | number; killed?: boolean; stderr?: string };
    const rejected = bin === "hc" && args[0] === "send" && coreRejectedBeforeTyping(info.code, info.stderr, args.at(-2)!);
    if (rejected) {
      throw new CoreNothingTyped("Core confirmed that no input was typed.", rejected === "retryable");
    }
    const detail = info.code === "ENOENT" ? "not installed or not on PATH" : info.killed ? "timed out" : "failed";
    throw new Error(`${bin} ${args.slice(0, bin === "herdr-app" && args[0] === "do" ? 2 : 1).join(" ")} ${detail}.`);
  }
};

interface View {
  space: string;
  spaceName?: string;
  tab: string;
  name: string | null;
  active: boolean;
  machine: string | null;
  terminals: { terminal: string; pane: string; app?: string; name?: string }[];
}
export interface Tab { space: string; tab: string; terminal: string; name: string }
export interface OwnedTab extends Tab { key: string }
export interface Peer extends Tab { token: string; state: string; turn: number; sessionName?: string; spaceName?: string }
const PEER_LABEL = "pi.peer.v1";
export interface Terminal { state: "live" | "finished"; status?: { app: string; state: string }; turn: number }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected Herdr response.");
  return value as Record<string, unknown>;
}
function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Unexpected Herdr layout.");
  return value.map(record);
}
function id(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Herdr did not return an ID.");
  return value;
}

const SHELL = /^(?:powershell|pwsh|cmd|bash|sh|zsh|fish|nu|dash|ksh)(?:\.exe)?$/i;
const basename = (path: string) => path.split(/[\\/]/).pop() ?? "";
function foreground(info: Record<string, unknown>): Record<string, unknown> | undefined {
  return info.foreground && typeof info.foreground === "object" && !Array.isArray(info.foreground)
    ? info.foreground as Record<string, unknown> : undefined;
}

// Core reports the root's direct child as foreground. When a shell root (e.g. Herdr's
// Windows `powershell.exe -NoExit` wrapper) is its own foreground, Pi has exited even
// though Core keeps showing Pi's last status.
export function shellInForeground(info: Record<string, unknown>): boolean {
  const root = Array.isArray(info.argv) ? info.argv[0] : undefined;
  return typeof root === "string" && SHELL.test(basename(root)) &&
    typeof info.pid === "number" && foreground(info)?.pid === info.pid;
}

// The foreground PID that identifies this Pi in its peer label. A wrapper such as
// `cmd.exe /c pi.cmd` exits with Pi; an interactive shell could outlive it, so fall back.
export function advertisedPid(info: Record<string, unknown>, self = process.pid): number {
  const fg = foreground(info);
  const pid = fg?.pid;
  if (pid === self || shellInForeground(info) || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return self;
  const argv = Array.isArray(fg?.argv) ? fg.argv.filter((a): a is string => typeof a === "string") : [];
  const name = typeof fg?.name === "string" ? fg.name : argv[0];
  if (!name) return self;
  if (!SHELL.test(basename(name))) return pid;
  const oneShot = argv.some(a => /^[-/]c(?:ommand)?$/i.test(a)) && !argv.some(a => /^(?:-noexit|\/k)$/i.test(a));
  return oneShot ? pid : self;
}

export function createHerdr(run: Run = runJson) {
  const app = (args: string[], signal?: AbortSignal) => run("herdr-app", args, 8_000, signal);
  const hc = (args: string[], signal?: AbortSignal, timeout = 8_000) => run("hc", args, timeout, signal);
  const command = (action: string, args: object, signal?: AbortSignal) => app(["do", action, JSON.stringify(args)], signal);

  function hasRouteMarker(argv: unknown[], key: string): boolean {
    const marker = routeMarker(key);
    if (argv.includes(marker)) return true;
    // Herdr App on Windows wraps tab.new argv into `powershell.exe -NoExit -Command "& '...' 'PI_HERDR_KEY=...' ..."`.
    const [root, tail] = [argv[0], argv.at(-1)];
    return typeof root === "string" && /^powershell\.exe$/i.test(basename(root)) && argv.includes("-Command") &&
      typeof tail === "string" && tail.includes(`'${marker}'`);
  }

  async function layout(signal?: AbortSignal): Promise<View[]> {
    return list(record(await app(["ls"], signal)).spaces).flatMap((space) => list(space.tabs).map((tab) => ({
      space: id(space.id), tab: id(tab.id), spaceName: typeof space.name === "string" ? space.name : undefined,
      machine: typeof space.machine === "string" ? space.machine : null,
      name: typeof tab.name === "string" ? tab.name : null,
      active: tab.active !== false, // Unknown focus is not safe for auto-cleanup.
      terminals: list(tab.terminals).map((entry) => ({ terminal: id(entry.terminal), pane: id(entry.pane),
        app: typeof entry.app === "string" ? entry.app : undefined, name: typeof entry.name === "string" ? entry.name : undefined })),
    })));
  }

  async function get(owned: OwnedTab, signal?: AbortSignal): Promise<Terminal> {
    const result = record(await hc(["get", owned.terminal, "--json"], signal));
    if (result.address !== owned.terminal || !Array.isArray(result.argv) || !hasRouteMarker(result.argv, owned.key)) {
      throw new Error("Herdr terminal no longer matches the worker launch.");
    }
    if ((result.state !== "live" && result.state !== "finished") || typeof result.turn !== "number") {
      throw new Error("Invalid Herdr terminal state.");
    }
    const status = result.status == null ? undefined : record(result.status);
    if (status && (status.app !== "pi" || typeof status.state !== "string")) {
      throw new Error("Herdr terminal no longer reports Pi status.");
    }
    // A shell back in the foreground means Pi exited, though Core keeps its last status.
    if (shellInForeground(result)) return { state: "finished", turn: result.turn };
    return { state: result.state, status: status && { app: "pi", state: status.state as string }, turn: result.turn };
  }

  async function pane(owned: OwnedTab, automatic: boolean, signal?: AbortSignal): Promise<string | undefined> {
    const view = (await layout(signal)).find((tab) => tab.tab === owned.tab && tab.space === owned.space && !tab.machine);
    if (!view || (automatic && (view.name !== owned.name || view.active || view.terminals.length !== 1))) return;
    return view.terminals.find((entry) => entry.terminal === owned.terminal)?.pane;
  }

  function localSpace(views: View[], terminal: string) {
    const found = views.filter((view) => view.terminals.some((t) => t.terminal === terminal));
    if (found.length !== 1 || found[0].machine) throw new Error("Pi must be in a local Herdr App tab. Standalone Core and Herdr TUI are not supported.");
    return found[0].space;
  }

  async function openTab(space: string, name: string, folder: string, argv: string[], signal?: AbortSignal): Promise<Tab> {
    const result = record(await command("tab.new", { space, name, folder, argv, focus: false }, signal));
    if (result.space !== space || !terminalAddress(result.terminal)) throw new Error("Unexpected Herdr tab; leaving it untouched.");
    return { space, tab: id(result.tab), terminal: result.terminal, name };
  }

  async function peers(self: string, target?: string, signal?: AbortSignal): Promise<Peer[]> {
    const views = await layout(signal);
    const space = localSpace(views, self);
    const candidates = views.filter(v => !v.machine)
      .sort((a, b) => Number(b.space === space) - Number(a.space === space))
      .flatMap(v => v.terminals
        .filter(t => t.app === "pi" && terminalAddress(t.terminal) && t.terminal !== self && (!target || target === t.terminal))
        .map(t => ({ space: v.space, spaceName: v.spaceName, tab: v.tab, terminal: t.terminal,
          name: v.name || t.name || t.terminal, sessionName: t.name })));
    const results = await Promise.all(candidates.map(async (tab): Promise<Peer | undefined> => {
      const info = record(await hc(["get", tab.terminal, "--json"], signal));
      if (info.address !== tab.terminal || info.state !== "live" || typeof info.turn !== "number" || !info.status || !info.labels) return;
      const status = record(info.status);
      const label = record(info.labels)[PEER_LABEL];
      // Core labels survive the program that set them. Require the advertising Pi process too.
      const match = typeof label === "string" && /^(\d+):([a-f0-9]{12})$/.exec(label);
      if (!match || foreground(info)?.pid !== Number(match[1]) || shellInForeground(info) ||
          status.app !== "pi" || typeof status.state !== "string") return;
      return { ...tab, state: status.state, turn: info.turn, token: match[2] };
    }).map(p => p.catch(() => undefined)));
    return results.filter((p): p is Peer => !!p);
  }

  return {
    peers, openTab,
    async advertise(self: string, token: string) {
      let pid = process.pid;
      if (token) {
        // Use the foreground PID Core observes so one-shot wrappers (pi.cmd, npx, mise) match peers().
        try { pid = advertisedPid(record(await hc(["get", self, "--json"]))); }
        catch { /* Fall back to process.pid if self lookup fails. */ }
      }
      await hc(["label", self, `${PEER_LABEL}=${token ? `${pid}:${token}` : ""}`, "--json"]);
    },
    async parentSpace(terminal: string, signal?: AbortSignal) {
      return localSpace(await layout(signal), terminal);
    },
    async open(space: string, name: string, folder: string, argv: string[], key: string, signal?: AbortSignal): Promise<OwnedTab> {
      return { ...await openTab(space, name, folder, argv, signal), key };
    },
    get,
    async wait(owned: OwnedTab, seconds: number, signal: AbortSignal) {
      const result = record(await hc(["wait", owned.terminal, "--json", "--timeout", String(seconds)], signal, (seconds + 5) * 1_000));
      if (result.terminal !== owned.terminal) throw new Error("Herdr wait returned a different terminal.");
    },
    async sendPeer(peer: Peer, text: string, signal: AbortSignal) {
      if (!terminalAddress(peer.terminal) || !SETTLED_STATES.has(peer.state)) throw new CoreNothingTyped("Peer is not ready.", false);
      // Core keeps settled Pi sessions in `done` or `error`, but --if accepts only idle/working.
      // The receiving hook also enforces session identity and Pi idleness before inference.
      const guard = peer.state === "idle" ? ["--if", "idle"] : [];
      const ack = record(await hc(["send", "--json", ...guard, peer.terminal, text], signal, 90_000));
      return ack.started === true;
    },
    async send(terminal: string, text: string, signal: AbortSignal, idleOnly = false, canSend: () => boolean | Promise<boolean> = () => true) {
      if (!terminalAddress(terminal)) throw new Error("Invalid Herdr terminal address.");
      const attempt = async () => {
        if (!await canSend()) return;
        if (!idleOnly) {
          const to = record(await hc(["get", terminal, "--json"], signal));
          if (to.address !== terminal || to.state !== "live" || to.status == null || record(to.status).app !== "pi" || shellInForeground(to)) {
            throw new Error("Parent terminal is no longer running Pi.");
          }
        }
        // `started: false` can still mean the input hook received and consumed it.
        if (await canSend()) await hc(["send", "--json", ...(idleOnly ? ["--if", "idle"] : []), terminal, text], signal, 90_000);
      };
      try { await attempt(); }
      catch (error) {
        if (idleOnly || !(error instanceof CoreNothingTyped) || !error.retryable) throw error;
        // A wait timeout is a progress check, not a failed delivery.
        while (await canSend()) {
          const ready = record(await hc(["wait", terminal, "--json", "--timeout", "45"], signal, 50_000));
          if (ready.terminal !== terminal) throw error;
          if (ready.reason === "timeout" && ready.status === "working") continue;
          if (!SETTLED_STATES.has(String(ready.status ?? ""))) throw error;
          return attempt(); // A second rejection propagates; never retry it.
        }
      }
    },
    async focus(owned: OwnedTab, signal?: AbortSignal) {
      await get(owned, signal);
      const target = await pane(owned, false, signal);
      if (!target) throw new Error("Worker no longer occupies its original tab.");
      if (record(await command("pane.focus", { pane: target }, signal)).ok !== true) throw new Error("Herdr did not confirm focus.");
    },
    async interrupt(owned: OwnedTab, signal?: AbortSignal) {
      if ((await get(owned, signal)).state !== "live" || !await pane(owned, false, signal)) throw new Error("Worker is no longer live in its tab.");
      await hc(["interrupt", owned.terminal, "--json"], signal, 15_000);
    },
    async close(owned: OwnedTab, automatic: boolean, signal?: AbortSignal) {
      const terminal = await get(owned, signal);
      if (automatic && (terminal.state !== "live" || terminal.turn !== 1 || !["idle", "done"].includes(terminal.status?.state ?? ""))) return false;
      const target = await pane(owned, automatic, signal);
      if (!target) return false;
      // Close only the owned pane; if there is also a mod pane invisible in ls,
      // it is preserved. Closing the last pane removes the dedicated tab.
      return record(await command("pane.close", { pane: target }, signal)).ok === true;
    },
  };
}

export type Herdr = ReturnType<typeof createHerdr>;
