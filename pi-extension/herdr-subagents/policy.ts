import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

export const MAX_CONCURRENT_JOBS = 4;
export const MAX_TASK_CHARS = 12_000;
export const REPORT_BUDGET = { completed: 2_000, failed: 1_000, blocked: 500, handover: 1_000 } as const;
export type Outcome = keyof typeof REPORT_BUDGET;
export const REPORT_TOOL = "report_to_parent";

export function terminalAddress(value: unknown): value is string {
  return typeof value === "string" && /^t[0-9a-z]{1,32}$/.test(value);
}

export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function normalizeTask(raw: string): string | undefined {
  const text = raw.replaceAll("\r\n", "\n").trim();
  if (!text || text.length > MAX_TASK_CHARS || text !== terminalText(text)) return;
  return text;
}

export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

export function displayName(title: string, id: string): string {
  const label = terminalText(title.replace(/\s+/g, " ")).trim();
  if (!label) throw new Error("name must contain a short descriptive title.");
  return `${clip(label, 32)} · ${id}`;
}

export interface Route {
  parent: string;
  job: string;
  key: string;
  lease: string;
}

export function readRoute(env: NodeJS.ProcessEnv): Route | undefined {
  const { PI_HERDR_PARENT: parent, PI_HERDR_JOB_ID: job, PI_HERDR_KEY: key, PI_HERDR_LEASE: lease } = env;
  if (terminalAddress(parent) && job && /^[a-f0-9]{8}$/.test(job) && key && /^[a-f0-9]{32}$/.test(key) && lease) {
    return { parent, job, key, lease };
  }
}

export function routeMarker(key: string): string {
  return `PI_HERDR_KEY=${key}`;
}

interface Launch {
  name: string; model: string; thinking: string; extension: string; fenced: boolean;
  agentDir?: string; offline?: boolean;
  platform?: NodeJS.Platform; nodePath?: string; piEntrypoint?: string; managedInstallRoot?: string;
}

function posixArgv(options: Launch, extraEnv: string[], baseEnv: string[], piArgs: string[]): string[] {
  const launcher = options.fenced ? fileURLToPath(new URL("./fenced-bin/pi", import.meta.url)) : "pi";
  return ["/usr/bin/env", ...extraEnv, ...baseEnv, launcher, ...piArgs];
}

// Windows has no /usr/bin/env, and pi.cmd cannot be spawned directly. Run the current
// Pi CLI script under the current Node, as Pi's managed launcher (pi-launcher.js) does.
function win32Argv(options: Launch, extraEnv: string[], baseEnv: string[], piArgs: string[]): string[] {
  if (options.fenced) throw new Error("Fence sandboxing is not supported on Windows; refusing unfenced fallback.");
  const entrypoint = options.piEntrypoint ?? process.argv[1];
  if (!entrypoint || !win32.isAbsolute(entrypoint) || !/\.[cm]?[jt]s$/i.test(entrypoint)) {
    throw new Error("Cannot locate the Pi CLI script for a Windows launch; run Pi with Node.");
  }
  const root = options.managedInstallRoot ?? process.env.PI_MANAGED_INSTALL_ROOT;
  const launcher = fileURLToPath(new URL("./launch.mjs", import.meta.url));
  return [options.nodePath ?? process.execPath, launcher, ...extraEnv, "HERDR_AGENT=pi", ...baseEnv,
    ...(root ? [`PI_MANAGED_INSTALL_ROOT=${root}`] : []), "--", entrypoint, ...piArgs];
}

function buildArgv(options: Launch, extraEnv: string[] = [], extraPiArgs: string[] = []): string[] {
  const baseEnv = [
    ...(options.agentDir ? [`PI_CODING_AGENT_DIR=${options.agentDir}`] : []),
    ...(options.offline ? ["PI_OFFLINE=1"] : []),
  ];
  const piArgs = [
    "--name", options.name, "--model", options.model, "--thinking", options.thinking,
    "--extension", options.extension, ...extraPiArgs,
  ];
  const build = (options.platform ?? process.platform) === "win32" ? win32Argv : posixArgv;
  return build(options, extraEnv, baseEnv, piArgs);
}

export function peerArgv(options: Launch): string[] {
  return buildArgv(options);
}

export function workerArgv(options: Launch & { route: Route; tools?: string }): string[] {
  const { route } = options;
  const extraEnv = [
    "PI_HERDR_SUBAGENT=1", `PI_HERDR_PARENT=${route.parent}`,
    `PI_HERDR_JOB_ID=${route.job}`, routeMarker(route.key), `PI_HERDR_LEASE=${route.lease}`,
  ];
  const extraPiArgs = [
    "--append-system-prompt",
    `You are a one-shot worker. Do not delegate. Return concise findings, changes, checks and blockers. Use ${REPORT_TOOL} only to report a blocker or propose independent work to the parent.`,
  ];
  if (options.tools) {
    const tools = options.tools.split(",").map((name) => name.trim()).filter(Boolean);
    // A removal-only list is not an allowlist and can disable our report tool.
    if (!tools.length || tools.some((name) => /^[+-]/.test(name))) throw new Error("tools must be a comma-separated allowlist.");
    extraPiArgs.push("--tools", [...new Set([...tools, REPORT_TOOL])].join(","));
  }
  return buildArgv(options, extraEnv, extraPiArgs);
}
