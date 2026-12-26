import { fuzzyFilter, type AutocompleteProvider } from "@earendil-works/pi-tui";
import type { Peer } from "./herdr.ts";
import { clip, terminalText } from "./policy.ts";

export function mentions(text: string) {
  const targets = new Map<string, string>();
  for (const match of text.matchAll(/@\[[^\]\r\n]+\]\(pi:(t[0-9a-z]{1,32}):([a-f0-9]{12})\)/g)) {
    targets.set(match[1], match[2]);
  }
  return targets;
}

export function peerName(name: string) {
  return clip(terminalText(name).replace(/[\[\]]/g, "").replace(/\s+/g, " ").trim(), 80);
}

export function withPeers(current: AutocompleteProvider, discover: () => Promise<Peer[]>): AutocompleteProvider {
  let cache: { until: number; peers: Promise<Peer[]> } | undefined;
  return {
    triggerCharacters: current.triggerCharacters,
    async getSuggestions(lines, line, col, options) {
      const files = current.getSuggestions(lines, line, col, options);
      const prefix = lines[line]?.slice(0, col).match(/(?:^|\s)(@[^\s@/"\[]*)$/)?.[1];
      if (!prefix) return files;
      if (!cache || cache.until <= Date.now()) {
        const pending = discover().catch(() => {
          if (cache?.peers === pending) cache = undefined;
          return [];
        });
        cache = { until: Date.now() + 1500, peers: pending };
      }
      const [base, peers] = await Promise.all([files, cache.peers]);
      if (options.signal.aborted || (base && base.prefix !== prefix)) return base;
      const agents = fuzzyFilter(peers, prefix.slice(1), p => `${p.name} ${p.sessionName ?? ""} ${p.terminal}`)
        .slice(0, 8).map(p => {
          const label = peerName(p.sessionName || p.name) || p.terminal;
          const tab = peerName(p.name);
          const space = peerName(p.spaceName ?? "");
          const description = ["Pi", p.state, p.terminal, tab !== label ? tab : "", space].filter(Boolean).join(" · ");
          return { label, description, value: `@[${label}](pi:${p.terminal}:${p.token})` };
        });
      return agents.length ? { prefix, items: [...agents, ...(base?.items ?? [])] } : base;
    },
    applyCompletion: (...args) => current.applyCompletion(...args),
    shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
  };
}
