import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CoreNothingTyped, type Herdr, type Peer, type Tab } from "./herdr.ts";
import { mentions, peerName, withPeers } from "./mentions.ts";
import { boundedReport, encode, type Packet, type Report } from "./messaging.ts";
import { MAX_TASK_CHARS, peerArgv, terminalAddress, terminalText } from "./policy.ts";

const Delegate = Type.Object({
  target: Type.Optional(Type.String({ description: "Terminal ID from a current @[name](pi:tID:token) mention" })),
  create: Type.Optional(Type.Object({
    name: Type.String({ minLength: 1, maxLength: 80 }),
    model: Type.Optional(Type.String({ minLength: 1, description: "Explicit user override: provider/id or unique model name" })),
    thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)),
  })),
  task: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS, description: "Only the self-contained assignment. Optional for a new idle tab." })),
});

export function resolveModel(ctx: ExtensionContext, override?: string) {
  if (override === undefined) {
    if (!ctx.model) throw new Error("Select a model before creating a Pi tab.");
    return ctx.model;
  }
  const query = override.trim().toLowerCase();
  if (!query) throw new Error("Specify a nonblank model.");
  const available = ctx.modelRegistry.getAvailable();
  const names = (m: typeof available[number]) => [`${m.provider}/${m.id}`, m.id, m.name].map(s => s.toLowerCase());
  const exact = available.filter(m => names(m).includes(query));
  const matches = exact.length ? exact : available.filter(m => names(m).some(s => s.includes(query)));
  if (!matches.length) throw new Error("Model unavailable. Choose an available provider/model ID.");
  if (matches.length !== 1) throw new Error(`Ambiguous model. Ask which provider/model: ${matches.slice(0, 6).map(m => `${m.provider}/${m.id}`).join(", ")}`);
  return matches[0];
}

function answer(ctx: ExtensionContext, prompt: string, aborted: boolean): Report | undefined {
  if (aborted) return boundedReport("failed", "Assignment interrupted.");
  const branch = ctx.sessionManager.getBranch();
  const last = branch.findLast(e => e.type === "message");
  const user = branch.findLast(e => e.type === "message" && e.message.role === "user");
  if (user?.type !== "message" || user.message.role !== "user") return;
  const content = user.message.content;
  const text = typeof content === "string" ? content : content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
  if (text !== prompt) return;
  if (last?.type === "message" && last.message.role === "assistant") {
    const message = last.message;
    const result = message.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
    if (message.stopReason === "stop" && result.trim()) return boundedReport("completed", result);
    if (message.stopReason === "length") return boundedReport("failed", `Output limit reached.\n${result}`);
  }
  return boundedReport("failed", "No final answer; inspect the Pi tab.");
}

export function registerPeers(pi: ExtensionAPI, herdr: Herdr, env: NodeJS.ProcessEnv, self: string,
  queue: (name: string, report: Report) => void) {
  let token = "";
  let lifetime = new AbortController();
  let localInput: string | undefined;
  let request: { targets: Map<string, string> } | undefined;
  // Keep the tool restriction until settlement even if takeover cancels the reply.
  let delegated = false;
  let inputRevision = 0;
  let incoming: { sender: string; packet: Extract<Packet, { kind: "peer" }>; prompt: string } | undefined;
  const outgoing = new Map<string, { peer: Peer; key: string; expires: number }>();
  const seen = new Set<string>();
  const lookup = async (target: string, signal: AbortSignal) => {
    const peers = await herdr.peers(self, target, signal);
    return peers.length === 1 ? peers[0] : undefined;
  };

  pi.on("session_start", async (_, ctx) => {
    if (!ctx.hasUI) return;
    lifetime = new AbortController();
    token = randomBytes(6).toString("hex");
    try {
      await herdr.parentSpace(self, lifetime.signal);
      await herdr.advertise(self, token);
    } catch { token = ""; return; }
    ctx.ui.addAutocompleteProvider(current => withPeers(current, () => herdr.peers(self, undefined, AbortSignal.timeout(800))));
  });
  pi.on("session_shutdown", async () => {
    lifetime.abort();
    localInput = request = incoming = undefined;
    delegated = false;
    outgoing.clear();
    seen.clear();
    const advertised = !!token;
    token = "";
    if (advertised) await herdr.advertise(self, "").catch(() => {});
  });

  pi.on("before_agent_start", event => {
    request = event.messageType === "user" && event.prompt === localInput ? { targets: mentions(event.prompt) } : undefined;
    localInput = undefined;
    if (event.messageType !== "user" || event.prompt !== incoming?.prompt) incoming = undefined;
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "custom") request = incoming = undefined;
  });
  pi.on("agent_settled", (event, ctx) => {
    request = undefined;
    delegated = false;
    const assignment = incoming;
    incoming = undefined;
    if (!assignment) return;
    const { sender, packet, prompt } = assignment;
    const report = answer(ctx, prompt, event.aborted);
    if (!report) return;
    const { signal } = lifetime;
    const reply = encode({ kind: "report", key: packet.key, job: packet.job, ...report });
    const stillCurrent = async () => !signal.aborted && (await lookup(sender, signal))?.token === packet.from;
    void herdr.send(sender, reply, signal, false, stillCurrent).catch(() => {
      if (!signal.aborted) ctx.ui.notify("Peer reply delivery unconfirmed.", "warning");
    });
  });

  async function accept(sender: string, packet: Extract<Packet, { kind: "peer" }>, ctx: ExtensionContext) {
    const handled = { action: "handled" as const };
    const { signal } = lifetime;
    const revision = inputRevision;
    const available = () => !signal.aborted && !delegated && !seen.has(packet.key) && ctx.isIdle();
    if (!token || packet.to !== token || !available()) return handled;
    const source = await lookup(sender, signal).catch(() => undefined);
    if (revision !== inputRevision || source?.token !== packet.from || !available()) return handled;
    seen.add(packet.key);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
    localInput = request = undefined;
    delegated = true;
    const prompt = `Peer assignment from ${sender}. Do not delegate. Your final answer is returned automatically.\n${packet.text}`;
    incoming = { sender, packet, prompt };
    return { action: "transform" as const, text: prompt };
  }

  async function ready(tab: Tab, signal: AbortSignal) {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const peer = await lookup(tab.terminal, signal);
      if (peer) {
        if (peer.tab !== tab.tab || peer.space !== tab.space || peer.turn !== 0 || peer.state === "blocked") break;
        if (peer.state === "idle") return peer;
      }
      await delay(500, undefined, { signal });
    }
    throw new Error(`Created ${tab.name} (${tab.terminal}) but readiness not confirmed. Left open; assignment not sent.`);
  }

  pi.registerTool({
    name: "herdr_delegate", label: "Delegate to Pi",
    description: "Send a focused assignment to a mentioned Pi session OR create a persistent user-managed Pi tab. Never closes tabs. Replies arrive automatically.",
    promptGuidelines: ["Use herdr_delegate only when the user asks to delegate to a mentioned Pi or explicitly create a persistent agent. A mention alone is not a request. Choose target OR create. Do not forward the conversation. Never poll or retry uncertain delivery."],
    parameters: Delegate,
    async execute(_, params, cancel, _update, ctx) {
      const grant = request;
      if (!token || !grant || delegated) throw new Error("Peer delegation requires a current local user request.");
      const signal = cancel ? AbortSignal.any([cancel, lifetime.signal]) : lifetime.signal;
      const check = () => {
        signal.throwIfAborted();
        if (grant !== request) throw new Error("User request changed; delegation cancelled.");
      };
      check();
      const { target, create } = params;
      const task = params.task?.trim();
      if ((target !== undefined) === !!create || (params.task !== undefined && (!task || task.length > MAX_TASK_CHARS || task !== terminalText(task)))) {
        throw new Error("Choose exactly one target or create, and provide valid task text.");
      }
      let peer: Peer;
      if (create) {
        const name = peerName(create.name);
        if (!name) throw new Error("A session name is required.");
        const model = resolveModel(ctx, create.model);
        const modelId = `${model.provider}/${model.id}`;
        const thinking = create.thinking ?? ctx.thinkingLevel ?? "off";
        if (!getSupportedThinkingLevels(model).includes(thinking)) throw new Error(`Unsupported thinking level ${thinking} for ${modelId}. Specify a supported level.`);
        if (!ctx.hasUI || !await ctx.ui.confirm("Create persistent Pi tab?", `${name} · ${modelId} · ${thinking}\n${task ?? "No initial assignment"}`)) throw new Error("Creation not approved.");
        const space = await herdr.parentSpace(self, signal);
        check();
        const argv = peerArgv({ name, model: modelId, thinking, fenced: env.FENCE_SANDBOX === "1",
          offline: env.PI_OFFLINE === "1", agentDir: resolve(ctx.cwd, getAgentDir()), extension: fileURLToPath(new URL("./index.ts", import.meta.url)) });
        const tab = await herdr.openTab(space, name, ctx.cwd, argv, signal);
        peer = await ready(tab, signal);
      } else {
        if (!task || !terminalAddress(target) || target === self || !grant.targets.has(target)) throw new Error("Mention an existing peer and specify its assignment.");
        const current = await lookup(target, signal);
        if (!current || current.token !== grant.targets.get(target)) throw new Error("Peer unavailable or changed. Select it again with @.");
        peer = current;
      }
      check();
      const job = randomBytes(4).toString("hex");
      const result = (status: string) => {
        const details = { agent: peerName(peer.name), target: peer.terminal, created: !!create, status, ...(task ? { id: job } : {}) };
        return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
      };
      if (!task) return result("created");
      if (peer.state !== "idle" && peer.state !== "done") return result(peer.state === "blocked" ? "blocked" : "busy");
      for (const [id, entry] of outgoing) if (entry.expires < Date.now()) outgoing.delete(id);
      const key = randomBytes(16).toString("hex");
      outgoing.set(job, { peer, key, expires: Date.now() + 86_400_000 });
      grant.targets.delete(peer.terminal);
      try {
        const started = await herdr.sendPeer(peer, encode({ kind: "peer", from: token, to: peer.token, job, key, text: task }), signal);
        return result(started ? "sent" : "unknown");
      } catch (error) {
        if (!(error instanceof CoreNothingTyped)) return result("unknown");
        outgoing.delete(job);
        return result("not sent");
      }
    },
  });

  return {
    assigned: () => delegated,
    ordinaryInput(text: string, interactive: boolean) {
      inputRevision++;
      request = incoming = undefined;
      localInput = interactive && !/^\s*<hc\b/.test(text) ? text : undefined;
    },
    accept,
    receive(sender: string, packet: Extract<Packet, { kind: "report" }>) {
      const found = outgoing.get(packet.job);
      if (!found || found.key !== packet.key || found.peer.terminal !== sender) return;
      outgoing.delete(packet.job);
      if (found.expires >= Date.now()) queue(peerName(found.peer.name), { outcome: packet.outcome, text: packet.text });
    },
  };
}
