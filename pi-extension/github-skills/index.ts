import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GITHUB_SKILLS_DIR = join(".github", "skills");

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Existing `.github/skills` directories from `cwd` upward, nearest first.
 *
 * Mirrors Pi's own `.agents/skills` discovery: inside a git repository the
 * walk stops at the repository root; outside one it continues to the
 * filesystem root. Nearest-first ordering matters because Pi keeps the first
 * skill found when names collide.
 */
export function findGithubSkillDirs(cwd: string): string[] {
  const found: string[] = [];
  let dir = resolve(cwd);
  while (true) {
    const candidate = join(dir, GITHUB_SKILLS_DIR);
    if (isDirectory(candidate)) found.push(candidate);
    if (existsSync(join(dir, ".git"))) break; // Directory or worktree/submodule file.
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

export default function githubSkills(pi: ExtensionAPI) {
  pi.on("resources_discover", (event, ctx) => {
    // Honor an explicit "don't trust" decision like Pi does for project
    // skills. Folders without Pi-specific project resources count as trusted,
    // so Copilot-only repositories load without a prompt.
    if (!ctx.isProjectTrusted()) return {};
    const skillPaths = findGithubSkillDirs(event.cwd);
    return skillPaths.length > 0 ? { skillPaths } : {};
  });
}
