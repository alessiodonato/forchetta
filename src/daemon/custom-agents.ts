import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, fromOutside, join, resolve } from '../shared/fspath.ts';
import { type CustomAgent, CUSTOM_AGENT_NAME, type CustomAgents } from '../shared/custom-agents.ts';
import { frontmatter } from '../shared/frontmatter.ts';
import { claudeConfigDir } from '../shared/paths.ts';
import { folderOf } from './spawn.ts';

// The agents a new session can run as (`claude --agent <name>`), found where Claude Code looks for them: .claude/agents
// of the folder and of every folder above it up to the root of its repository, or up to the root of the disk out of a
// repository (the nearest wins), then yours in ~/.claude/agents; inside each, in subfolders too. A file counts with a `name` and a `description`, as for Claude Code.
// The agents of plugins and of managed settings are not here: claude still knows them, but the panel does not list them.

/** Enough for any folder of agents; more would be a folder that is not one. */
const MAX_FILES = 300;
const MAX_DEPTH = 6;
const MAX_BYTES = 256 * 1024;

/** The .md files under a folder of agents, in a stable order; none when it is not there. */
function agentFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return;
      const path = join(dir, entry.name);
      let kind: 'file' | 'dir' | undefined = entry.isFile() ? 'file' : entry.isDirectory() ? 'dir' : undefined;
      if (entry.isSymbolicLink()) {
        try {
          const target = statSync(path);
          kind = target.isFile() ? 'file' : target.isDirectory() ? 'dir' : undefined;
        } catch {
          kind = undefined;
        }
      }
      if (kind === 'dir' && depth < MAX_DEPTH && entry.name !== '.git') walk(path, depth + 1);
      else if (kind === 'file' && extname(entry.name).toLowerCase() === '.md') out.push(path);
    }
  };
  walk(root, 0);
  return out;
}

/** The agent of a file: undefined without a name or a description, or with a name claude could not take from here. */
export function readAgentFile(path: string, scope: CustomAgent['scope']): CustomAgent | undefined {
  try {
    if (statSync(path).size > MAX_BYTES) return undefined;
    const { field } = frontmatter(readFileSync(path, 'utf8'));
    const name = field('name');
    const description = field('description');
    if (!name || !description || !CUSTOM_AGENT_NAME.test(name)) return undefined;
    return { name, description, scope, path };
  } catch {
    return undefined;
  }
}

/**
 * The folders where Claude Code looks for the agents of a project: the folder, then each above it up to the root of its
 * repository; out of a repository, every one up to the root of the disk (seen with 2.1.335: a session in office/tax
 * runs as an agent of office/.claude/agents).
 */
export function projectFolders(cwd: string): string[] {
  const chain: string[] = [];
  for (let current = cwd; ; current = dirname(current)) {
    chain.push(current);
    if (existsSync(join(current, '.git')) || dirname(current) === current) return chain;
  }
}

/** The `agent` of the settings of Claude Code for a folder: its local settings, its settings, then yours. */
export function presetAgent(cwd: string, configDir = claudeConfigDir()): string | undefined {
  for (const file of [join(cwd, '.claude', 'settings.local.json'), join(cwd, '.claude', 'settings.json'), join(configDir, 'settings.json')]) {
    try {
      const agent: unknown = (JSON.parse(readFileSync(file, 'utf8')) as { agent?: unknown } | null)?.agent;
      if (typeof agent === 'string' && agent.trim()) return agent.trim().slice(0, 100);
    } catch {
      // Not there, or not JSON: the next one.
    }
  }
  return undefined;
}

export function listCustomAgents(asked: string, configDir = claudeConfigDir()): CustomAgents {
  const typed = asked.slice(0, 4096);
  const cwd = folderOf(typed);
  try {
    if (!cwd || !statSync(cwd).isDirectory()) return { asked: typed, agents: [] };
  } catch {
    return { asked: typed, agents: [] };
  }
  // As the folder of the session is kept: on Windows with the long names, not RUNNER~1, so that the two compare.
  const yours = fromOutside(resolve(configDir, 'agents'));
  const seen = new Map<string, CustomAgent>();
  const roots: { dir: string; scope: CustomAgent['scope'] }[] = [
    ...projectFolders(cwd)
      .map((folder) => join(folder, '.claude', 'agents'))
      .filter((dir) => fromOutside(resolve(dir)) !== yours)
      .map((dir) => ({ dir, scope: 'project' as const })),
    { dir: yours, scope: 'user' },
  ];
  for (const { dir, scope } of roots) {
    for (const file of agentFiles(dir)) {
      const agent = readAgentFile(file, scope);
      // The nearest wins, and those of a project win over yours.
      if (agent && !seen.has(agent.name)) seen.set(agent.name, agent);
    }
  }
  const agents = [...seen.values()].sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name, 'en') : a.scope === 'project' ? -1 : 1));
  const preset = presetAgent(cwd, configDir);
  return { asked: typed, agents, ...(preset ? { preset } : {}) };
}
