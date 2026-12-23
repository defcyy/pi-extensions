# Pi Extensions

Extensions for [Pi](https://pi.dev): delegate work to other Pi sessions in Herdr App, research the web and GitHub, and reuse repository skills written for GitHub Copilot.

## Extensions

| Extension | What it does | Requirements |
| --- | --- | --- |
| [Herdr Subagents](pi-extension/herdr-subagents/README.md) | Mention a Pi peer with `@`, create a persistent Pi tab, or delegate to one-shot workers in background tabs. | A local Herdr App tab with `herdr-app` and `hc` on `PATH`; keep Core notes enabled. |
| [Web Search](pi-extension/web-search/README.md) | Search the web, find GitHub repos and issues/PRs, and fetch pages as readable text. | No API key by default. Serper and authenticated GitHub access are optional. |
| [GitHub Skills](pi-extension/github-skills/README.md) | Load existing `.github/skills` into Pi, including as `/skill:<name>` commands. | A project with skills in `.github/skills`. |

## Install

Install the package from GitHub:

```sh
pi install git:github.com/defcyy/pi-extensions
```

Run `/reload` in an open Pi session to load the extensions. For Herdr peer discovery, load the extension in both the sending and receiving sessions. Web Search and GitHub Skills do not require Herdr.

Pi extensions run with your user permissions. Review the source before installing, and review any repository skills you load.

## Try it

- **Delegate:** In Herdr App, type `@`, select a Pi peer, and ask it to review the tests for missing cases. Selecting a peer alone sends nothing.
- **Research:** Ask Pi to find a recent GitHub issue and fetch the relevant documentation. Start with the default provider; see [Web Search configuration](pi-extension/web-search/README.md#configuration) for optional credentials.
- **Reuse a skill:** Open Pi in a project with `.github/skills/<name>/SKILL.md` and run `/skill:<name>`.

## Development

From the repository root, install dependencies and load any one extension for the current Pi invocation:

```sh
pnpm install

# Pick one:
pi -e ./pi-extension/herdr-subagents/index.ts
pi -e ./pi-extension/web-search/index.ts
pi -e ./pi-extension/github-skills/index.ts
```

Run the automated checks:

```sh
pnpm test
pnpm typecheck
```

Extension-specific setup and behavior live in the READMEs linked above. See the [Herdr Subagents architecture](pi-extension/herdr-subagents/docs/architecture.md) for details on messaging, lifecycle, and cleanup.
