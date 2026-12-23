import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  appendSiteFilter,
  assertHttpUrl,
  assertSupportedContentType,
  clipContent,
  createThrottle,
  DEFAULT_FETCH_LIMIT,
  MAX_FETCH_LIMIT,
  githubHeaders,
  githubSearchUrl,
  duckDuckGoSearchUrl,
  isDuckDuckGoChallenge,
  normalizeFetchedContent,
  parseDuckDuckGoResults,
  type SearchResult,
} from "./web.ts";

import { requestText, fetchJson, githubItems } from "./http.ts";
import { budgetResults, parseSerperResults, searchConfiguration, serperRequest } from "./search.ts";

const Recency = Type.Enum(["day", "week", "month", "year"], { type: "string" });
const RepoSort = Type.Enum(["best-match", "stars", "updated"], { type: "string" });
const IssueState = Type.Enum(["open", "closed", "all"], { type: "string" });
const IssueType = Type.Enum(["issue", "pr", "all"], { type: "string" });
const IssueSort = Type.Enum(["best-match", "updated", "comments", "created"], { type: "string" });

const DEFAULT_RESULTS = 5;
const searchFields = {
  query: Type.String({ minLength: 1 }),
  numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: DEFAULT_RESULTS })),
};
const WebSearchParams = Type.Object({
  ...searchFields,
  site: Type.Optional(Type.String({ minLength: 1, description: "Domain, e.g. react.dev" })),
  recency: Type.Optional(Recency),
});
const GithubRepoSearchParams = Type.Object({
  ...searchFields,
  language: Type.Optional(Type.String({ minLength: 1 })),
  sort: Type.Optional(RepoSort),
});
const GithubIssueSearchParams = Type.Object({
  ...searchFields,
  repo: Type.Optional(Type.String({ minLength: 3, description: "owner/repository" })),
  state: Type.Optional(IssueState),
  type: Type.Optional(IssueType),
  sort: Type.Optional(IssueSort),
});
const FetchUrlParams = Type.Object({
  url: Type.String({ minLength: 1 }),
  offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_FETCH_LIMIT, default: DEFAULT_FETCH_LIMIT })),
});

type WebSearchInput = Static<typeof WebSearchParams>;
type GithubRepoSearchInput = Static<typeof GithubRepoSearchParams>;
type GithubIssueSearchInput = Static<typeof GithubIssueSearchParams>;
type FetchUrlInput = Static<typeof FetchUrlParams>;

async function githubSearch(
  kind: "repositories" | "issues", query: string,
  { sort, numResults = DEFAULT_RESULTS }: GithubRepoSearchInput | GithubIssueSearchInput,
  signal?: AbortSignal,
) {
  if (!query.trim()) throw new Error("query cannot be blank.");
  const url = new URL(githubSearchUrl(kind, query, numResults));
  if (sort && sort !== "best-match") url.searchParams.set("sort", sort);
  const payload = await fetchJson(url.toString(), { headers: githubHeaders() }, signal, "GitHub search");
  return githubItems(payload, kind).slice(0, numResults);
}

function normalizeRepo(value: string): string {
  const repo = value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("repo must use the owner/repository form.");
  return repo;
}

// One DuckDuckGo request at a time, spaced out: parallel bursts trigger its bot challenge.
const DUCKDUCKGO_MIN_INTERVAL_MS = 1_500;

const DUCKDUCKGO_CHALLENGE_MESSAGE =
  "DuckDuckGo rate-limited this IP with a bot challenge; retrying now will not help and the block usually lasts several minutes. " +
  "Stop issuing web_search calls for now. Use github_issue_search / github_repo_search for GitHub content, or fetch_url on a known documentation URL.";

export default function webSearch(pi: ExtensionAPI) {
  const throttleDuckDuckGo = createThrottle(DUCKDUCKGO_MIN_INTERVAL_MS);
  let challengedUntil = 0;

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web. Use site instead of site: in query. Prefer GitHub tools for repositories, issues and PRs.",
    parameters: WebSearchParams,
    async execute(_toolCallId, params: WebSearchInput, signal) {
      const query = appendSiteFilter(params.query, params.site);
      if (!query.trim()) throw new Error("query cannot be blank.");
      const { provider, apiKey } = searchConfiguration();
      const count = params.numResults ?? DEFAULT_RESULTS;
      let results: SearchResult[];
      let text = "";
      if (provider === "serper") {
        const payload = await fetchJson("https://google.serper.dev/search", {
          method: "POST",
          headers: { "X-API-KEY": apiKey!, "Content-Type": "application/json" },
          body: JSON.stringify(serperRequest(query, count, params.recency)),
        }, signal, "Serper search");
        results = parseSerperResults(payload).slice(0, count);
      } else {
        results = await throttleDuckDuckGo(async () => {
          if (Date.now() < challengedUntil) {
            throw new Error(`${DUCKDUCKGO_CHALLENGE_MESSAGE} Cooldown: ${Math.ceil((challengedUntil - Date.now()) / 1000)} seconds remaining.`);
          }
          const fetched = await requestText(
            duckDuckGoSearchUrl({ query, recency: params.recency }),
            { headers: { Accept: "text/html" } }, signal, "DuckDuckGo search",
          );
          text = fetched.text;
          if (isDuckDuckGoChallenge(fetched.response.status, text)) {
            challengedUntil = Date.now() + 5 * 60_000;
            throw new Error(DUCKDUCKGO_CHALLENGE_MESSAGE);
          }
          return parseDuckDuckGoResults(text).slice(0, count);
        }, signal);
      }
      if (results.length === 0) {
        if (provider === "duckduckgo" && !/class=["'][^"']*\bno-results\b/i.test(text)) {
          throw new Error("DuckDuckGo returned a page without recognizable result markup; its HTML format may have changed.");
        }
        return {
          content: [{ type: "text", text: "No results found. Try fewer or broader terms, or drop site/recency." }],
          details: { query, provider, results, truncated: false },
        };
      }
      const output = budgetResults(results, (result, index) =>
        `${index + 1}. ${result.title}\n${result.url}\n${result.snippet}`);
      return { content: [{ type: "text", text: output.text }], details: { query, provider, results: output.results, truncated: output.truncated } };
    },
  });

  pi.registerTool({
    name: "github_repo_search",
    label: "GitHub Repository Search",
    description: "Search GitHub repositories by name, topic or keyword.",
    parameters: GithubRepoSearchParams,
    async execute(_toolCallId, params: GithubRepoSearchInput, signal) {
      const query = `${params.query.trim()}${params.language?.trim() ? ` language:${params.language.trim()}` : ""}`;
      const items = await githubSearch("repositories", query, params, signal);
      const results = items.map((item: any) => ({
        fullName: item.full_name,
        description: item.description ?? "",
        url: item.html_url,
        stars: item.stargazers_count ?? 0,
        language: item.language ?? undefined,
        updatedAt: item.updated_at ?? undefined,
        homepage: item.homepage || undefined,
      }));
      const output = budgetResults(results, (result, index) =>
        `${index + 1}. ${result.fullName} · ★ ${result.stars}${result.language ? ` · ${result.language}` : ""}\n${result.url}\n${result.description}`);
      return { content: [{ type: "text", text: output.text || "No repositories found." }], details: { query, results: output.results, truncated: output.truncated } };
    },
  });

  pi.registerTool({
    name: "github_issue_search",
    label: "GitHub Issue Search",
    description: "Search GitHub issues and pull requests. Quote exact errors.",
    parameters: GithubIssueSearchParams,
    async execute(_toolCallId, params: GithubIssueSearchInput, signal) {
      const qualifiers = [
        params.repo ? `repo:${normalizeRepo(params.repo)}` : "",
        params.state && params.state !== "all" ? `is:${params.state}` : "",
        params.type && params.type !== "all" ? `is:${params.type}` : "",
      ].filter(Boolean);
      const query = [params.query.trim(), ...qualifiers].filter(Boolean).join(" ");
      const items = await githubSearch("issues", query, params, signal);
      const results = items.map((item: any) => ({
        title: item.title,
        url: item.html_url,
        repository: item.repository_url?.replace("https://api.github.com/repos/", "") ?? "",
        number: item.number,
        state: item.state,
        kind: item.pull_request ? "pull request" : "issue",
        comments: item.comments ?? 0,
        updatedAt: item.updated_at,
      }));
      const output = budgetResults(results, (result, index) =>
        `${index + 1}. ${result.repository}#${result.number} · ${result.kind} · ${result.state} · ${result.comments} comments\n${result.title}\n${result.url}`);
      return { content: [{ type: "text", text: output.text || "No issues or pull requests found." }], details: { query, results: output.results, truncated: output.truncated } };
    },
  });

  pi.registerTool({
    name: "fetch_url",
    label: "Fetch URL",
    description: "Fetch readable HTTP(S) text. Offset and limit count characters.",
    parameters: FetchUrlParams,
    async execute(_toolCallId, params: FetchUrlInput, signal) {
      const requestedUrl = assertHttpUrl(params.url).toString();
      const { response, text, truncated: bodyTruncated } = await requestText(
        requestedUrl,
        { headers: { Accept: "text/html, text/plain, application/json, */*;q=0.1" }, redirect: "follow" },
        signal,
        "Fetch",
        assertSupportedContentType,
      );
      const finalUrl = assertHttpUrl(response.url).toString();
      const contentType = response.headers.get("content-type");
      const normalized = normalizeFetchedContent(contentType, text);
      const clipped = clipContent(normalized.content, params.offset, params.limit);
      const truncated = bodyTruncated || clipped.truncated;
      const heading = [normalized.title, finalUrl, contentType].filter(Boolean).join("\n");
      const suffix = clipped.truncated
        ? `\n\n[Continue with offset=${clipped.nextOffset}.]`
        : bodyTruncated ? "\n\n[Response read limit reached; fetch a more specific URL.]" : "";
      return {
        content: [{ type: "text", text: `${heading}\n\n${clipped.content}${suffix}` }],
        details: { url: finalUrl, title: normalized.title, contentType, truncated, nextOffset: clipped.nextOffset },
      };
    },
  });
}
