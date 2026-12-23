import { fileURLToPath } from "node:url";

export const MAX_CONCURRENT_JOBS = 4;
export const MAX_TASK_CHARS = 12_000;
export const REPORT_BUDGET = { completed: 2_000, failed: 1_000, blocked: 500, handover: 1_000 } as const;
export type Outcome = keyof typeof REPORT_BUDGET;
export const REPORT_TOOL = "report_to_parent";

export function terminalAddress(value: unknown): value is string {
  return typeof value === "string" && /^t[0-9a-z]{1,32}$/.test(value);
}

export function terminalText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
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
}

export function peerArgv(options: Launch): string[] {
  const launcher = options.fenced ? fileURLToPath(new URL("./fenced-bin/pi", import.meta.url)) : "pi";
  const args = [
    "/usr/bin/env",
    ...(options.agentDir ? [`PI_CODING_AGENT_DIR=${options.agentDir}`] : []),
    ...(options.offline ? ["PI_OFFLINE=1"] : []),
    launcher, "--name", options.name, "--model", options.model, "--thinking", options.thinking,
    "--extension", options.extension,
  ];
  return args;
}

export function workerArgv(options: Launch & { route: Route; tools?: string }): string[] {
  const { route } = options;
  const [env, ...launch] = peerArgv(options);
  const args = [env, "PI_HERDR_SUBAGENT=1", `PI_HERDR_PARENT=${route.parent}`,
    `PI_HERDR_JOB_ID=${route.job}`, routeMarker(route.key), `PI_HERDR_LEASE=${route.lease}`,
    ...launch, "--append-system-prompt",
    `You are a one-shot worker. Do not delegate. Return concise findings, changes, checks and blockers. Use ${REPORT_TOOL} only to report a blocker or propose independent work to the parent.`,
  ];
  if (options.tools) {
    const tools = options.tools.split(",").map((name) => name.trim()).filter(Boolean);
    // A removal-only list is not an allowlist and can disable our report tool.
    if (!tools.length || tools.some((name) => /^[+-]/.test(name))) throw new Error("tools must be a comma-separated allowlist.");
    args.push("--tools", [...new Set([...tools, REPORT_TOOL])].join(","));
  }
  return args;
}
