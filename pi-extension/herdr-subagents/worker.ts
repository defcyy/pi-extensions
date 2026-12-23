import { existsSync, rmdirSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Herdr } from "./herdr.ts";
import { boundedReport, encode, parseInput, type Report } from "./messaging.ts";
import { REPORT_TOOL, readRoute } from "./policy.ts";

export function registerWorker(pi: ExtensionAPI, herdr: Pick<Herdr, "send">, env: NodeJS.ProcessEnv): void {
  const route = readRoute(env);
  const controller = new AbortController();
  let assignment: { session: string; cutoff: string | null } | undefined;
  let proposal: Report | undefined;
  let attempted = false;
  const managed = () => !!route && existsSync(route.lease) && !controller.signal.aborted;

  pi.on("input", (event, ctx) => {
    const input = parseInput(event.text);
    if (!input) {
      // A human prompt takes ownership. Never forward that conversation.
      if (route && event.source === "interactive") {
        controller.abort();
        try { rmdirSync(route.lease); } catch { /* Already revoked or unavailable. */ }
      }
      return;
    }
    const packet = input.packet;
    if (event.source !== "interactive" || !route || !managed() || assignment ||
        input.sender !== route.parent || packet?.kind !== "task" || packet.job !== route.job || packet.key !== route.key) {
      return { action: "handled" };
    }
    assignment = { session: ctx.sessionManager.getSessionId(), cutoff: ctx.sessionManager.getLeafId() };
    return { action: "transform", text: `Assigned task:\n${packet.text}` };
  });

  pi.registerTool({
    name: REPORT_TOOL, label: "Report to Parent",
    description: "Report a blocker or propose independent work. Normal final answers are forwarded automatically.",
    parameters: Type.Object({
      status: StringEnum(["blocked", "handover"] as const),
      message: Type.String({ minLength: 1, maxLength: 1_000 }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (!managed() || assignment?.session !== ctx.sessionManager.getSessionId() || attempted || proposal) {
        throw new Error("No active worker assignment can accept a report.");
      }
      const report = boundedReport(params.status, params.message);
      if (!report.text) throw new Error("Report cannot be blank.");
      proposal = report;
      return { content: [{ type: "text", text: "Report recorded. End the turn." }], details: {} };
    },
  });

  function finalReport(ctx: ExtensionContext, aborted: boolean): Report {
    if (aborted) return boundedReport("failed", "Worker was interrupted.");
    if (proposal) return proposal;
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.id === assignment?.cutoff) break;
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      if (entry.message.stopReason !== "stop" && entry.message.stopReason !== "length") break;
      const text = entry.message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (entry.message.stopReason === "length") {
        return { ...boundedReport("failed", `Output limit reached; incomplete answer.\n${text}`), sessionFile };
      }
      if (text.trim()) return boundedReport("completed", text, sessionFile);
      break; // Do not report intermediate text as the final answer.
    }
    return boundedReport("failed", "No final answer was produced; inspect the worker tab.");
  }

  pi.on("agent_settled", (event, ctx) => {
    if (!route || !managed() || attempted || assignment?.session !== ctx.sessionManager.getSessionId()) return;
    attempted = true;
    const packet = encode({ kind: "report", job: route.job, key: route.key, ...finalReport(ctx, event.aborted) });
    // A handled input does not start a model turn. Core can return 'not
    // started' or time out after delivery; never retry an ambiguous send.
    void herdr.send(route.parent, packet, controller.signal, false, managed).catch(() => {
      if (managed() && ctx.hasUI) ctx.ui.notify("Worker report delivery unconfirmed; see the named Pi session.", "warning");
    });
  });
  pi.on("session_before_switch", () => ({ cancel: managed() }));
  pi.on("session_before_fork", () => ({ cancel: managed() }));
  pi.on("session_shutdown", () => { controller.abort(); });
}
