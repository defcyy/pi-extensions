import type { AssistantMessage } from "@earendil-works/pi-ai";
import { clip, MAX_TASK_CHARS, REPORT_BUDGET, terminalAddress, terminalText, type Outcome } from "./policy.ts";

const PREFIX = "pi-herdr-subagent/v1 ";
export type Report = { outcome: Outcome; text: string; sessionFile?: string };
export type Packet = { job: string; key: string } & (
  { kind: "task"; text: string } | { kind: "peer"; from: string; to: string; text: string } | ({ kind: "report" } & Report)
);

export function encode(packet: Packet): string {
  return PREFIX + JSON.stringify(packet);
}

// Core uses interactive input, not a privileged event. Consume stale/malformed
// protocol input too, but only a job capability + matching sender can act on it.
export function parseInput(text: string): { sender?: string; packet?: Packet } | undefined {
  // Reserve protocol input even if Core changes the sender tag or truncates a frame.
  if (!/^\s*(?:<hc\b[^>]*>\s*)?pi-herdr-subagent\//.test(text)) return;
  const match = /^<hc from="([^"\s]+)(?: [a-z0-9_-]{1,32})?">([\s\S]*)<\/hc>$/.exec(text);
  const payload = match ? match[2] : text;
  if (!payload.startsWith(PREFIX)) return {};
  const sender = match?.[1];
  if (!terminalAddress(sender) || payload.length > 80_000) return {};
  try {
    const data = JSON.parse(payload.slice(PREFIX.length));
    if (!data || typeof data.job !== "string" || !/^[a-f0-9]{8}$/.test(data.job) ||
        typeof data.key !== "string" || !/^[a-f0-9]{32}$/.test(data.key) ||
        typeof data.text !== "string" || !data.text.trim()) return {};
    const fields = { job: data.job, key: data.key };
    if (data.kind === "task" && data.text.length <= MAX_TASK_CHARS) {
      return { sender, packet: { ...fields, kind: "task", text: data.text } };
    }
    if (data.kind === "peer" && data.text.length <= MAX_TASK_CHARS &&
        typeof data.from === "string" && /^[a-f0-9]{12}$/.test(data.from) &&
        typeof data.to === "string" && /^[a-f0-9]{12}$/.test(data.to)) {
      return { sender, packet: { ...fields, kind: "peer", from: data.from, to: data.to, text: data.text } };
    }
    if (data.kind === "report" && typeof data.outcome === "string" && Object.hasOwn(REPORT_BUDGET, data.outcome)) {
      const outcome: Outcome = data.outcome;
      const text = terminalText(data.text).trim();
      if (text && data.text.length <= REPORT_BUDGET[outcome]) {
        const sessionFile = typeof data.sessionFile === "string" ? clip(terminalText(data.sessionFile).replace(/\n/g, " "), 512) : undefined;
        return { sender, packet: { ...fields, kind: "report", outcome, text, sessionFile } };
      }
    }
  } catch {
    // Never send invalid protocol input to the model.
  }
  return {};
}

// Only one-shot workers supply a session path. Never forward reasoning or tool calls.
export function assistantReport(message: AssistantMessage | undefined, sessionFile?: string): Report {
  if (message?.stopReason === "stop" || message?.stopReason === "length") {
    const text = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    if (message.stopReason === "length") {
      return { ...boundedReport("failed", `Output limit reached; incomplete answer.\n${text}`), sessionFile };
    }
    if (text.trim()) return boundedReport("completed", text, sessionFile);
  }
  return boundedReport("failed", "No final answer; inspect the Pi tab.");
}

// A handover always links its session so the parent can pick up the full context.
export function boundedReport(outcome: Outcome, text: string, sessionFile?: string): Report {
  const clean = terminalText(text).trim();
  const link = sessionFile && (outcome === "handover" || clean.length > REPORT_BUDGET[outcome]);
  return {
    outcome,
    text: clip(clean, REPORT_BUDGET[outcome]),
    sessionFile: link ? clip(terminalText(sessionFile).replace(/\n/g, " "), 512) : undefined,
  };
}
