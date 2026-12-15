import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { frontmatter } from '../shared/frontmatter.ts';
import { dirname, homedir, isAbsolute, join, relative, slashes } from '../shared/fspath.ts';
import { claudeConfigDir } from '../shared/paths.ts';
import { type AgentFile, checkPractices, type McpServer, type MemoryFile, type PracticeSnapshot, type PracticesAnswer, type RuleFile, type SettingsFile, type SkillFile } from '../shared/practices.ts';
import { projectFolders } from './custom-agents.ts';
import { git } from './diffs.ts';
import { folderOf, inGitRepo } from './spawn.ts';

// What the rules of the best practices look at in a folder (shared/practices.ts), read where Claude Code reads it: the
// CLAUDE.md of the folder and of every folder above it but the root of the disk, yours in ~/.claude, the rules, the
// settings, .mcp.json, the skills and the subagents. Only reads, and only small files; git only to know what it
// ignores and where the other CLAUDE.md are. Run when the page asks, not on its own.

/** A file past this is not read: no CLAUDE.md or settings is that large. */
const MAX_BYTES = 2 * 1024 * 1024;
/** Of each CLAUDE.md, what is kept to find the commands it names. */
const TEXT_KEPT = 200 * 1024;
/** Files of a folder of rules, skills or agents, and how deep. */
const MAX_FILES = 200;
const MAX_DEPTH = 4;
/** The CLAUDE.md of subfolders: enough for any repository. */
const MAX_NESTED = 50;

function readSmall(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

const lineCount = (text: string): number => (text === '' ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length);

/** A path as the page shows it: inside the folder relative to it, else with ~ for the home. */
function shownFrom(folder: string): (path: string) => string {
  const home = homedir();
  return (path) => {
    const inside = relative(folder, path);
    if (inside && !inside.startsWith('..') && !isAbsolute(inside)) return slashes(inside);
    return path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`) ? `~${slashes(path.slice(home.length))}` : slashes(path);
  };
}

/** The .md files under a folder, in a stable order; none when it is not there. */
function markdownFiles(root: string): string[] {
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
      if (entry.isDirectory() && depth < MAX_DEPTH) walk(path, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(path);
    }
  };
  walk(root, 0);
  return out;
}

function memoryFiles(folder: string, configDir: string, shown: (path: string) => string): MemoryFile[] {
  const out: MemoryFile[] = [];
  const add = (path: string, scope: MemoryFile['scope']): void => {
    const text = readSmall(path);
    if (text === undefined) return;
    out.push({ path: shown(path), scope, lines: lineCount(text), ...(scope === 'nested' ? {} : { text: text.slice(0, TEXT_KEPT) }) });
  };
  add(join(folder, 'CLAUDE.md'), 'project');
  add(join(folder, '.claude', 'CLAUDE.md'), 'project');
  add(join(folder, 'CLAUDE.local.md'), 'local');
  // Every folder above, as Claude Code reads them at launch; not the root of the disk, which it skips. Those up to the
  // root of the repository are of the project too: a session in packages/web has the CLAUDE.md of the monorepo.
  const repository = new Set(inGitRepo(folder) ? projectFolders(folder) : []);
  for (let dir = dirname(folder); dirname(dir) !== dir; dir = dirname(dir)) {
    add(join(dir, 'CLAUDE.md'), repository.has(dir) ? 'project' : 'ancestor');
    add(join(dir, 'CLAUDE.local.md'), repository.has(dir) ? 'local' : 'ancestor');
  }
  add(join(configDir, 'CLAUDE.md'), 'user');
  return out;
}

/** The CLAUDE.md of the subfolders that git knows, which Claude Code loads once it works in them. */
async function nestedMemory(folder: string, shown: (path: string) => string): Promise<MemoryFile[]> {
  const listed = await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(glob)**/CLAUDE.md'], folder);
  if (listed.code !== 0) return [];
  const top = new Set(['CLAUDE.md', '.claude/CLAUDE.md']);
  const out: MemoryFile[] = [];
  for (const name of [...new Set(listed.stdout.split('\0').filter(Boolean))]) {
    if (top.has(name) || out.length >= MAX_NESTED) continue;
    const text = readSmall(join(folder, name));
    if (text !== undefined) out.push({ path: shown(join(folder, name)), scope: 'nested', lines: lineCount(text) });
  }
  return out;
}

function ruleFiles(folder: string, configDir: string, shown: (path: string) => string): RuleFile[] {
  const read = (root: string, scope: RuleFile['scope']): RuleFile[] =>
    markdownFiles(root).flatMap((path) => {
      const text = readSmall(path);
      return text === undefined ? [] : [{ path: shown(path), scope, lines: lineCount(text), scoped: frontmatter(text).field('paths') !== undefined }];
    });
  return [...read(join(folder, '.claude', 'rules'), 'project'), ...read(join(configDir, 'rules'), 'user')];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 1000) : []);

function settingsFile(path: string, scope: SettingsFile['scope'], shown: (path: string) => string): SettingsFile | undefined {
  const text = readSmall(path);
  if (text === undefined) return undefined;
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    json = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const permissions = (json.permissions && typeof json.permissions === 'object' ? json.permissions : {}) as Record<string, unknown>;
  return {
    path: shown(path),
    scope,
    allow: strings(permissions.allow),
    deny: strings(permissions.deny),
    ask: strings(permissions.ask),
    ...(typeof permissions.defaultMode === 'string' ? { defaultMode: permissions.defaultMode.slice(0, 40) } : {}),
    ...(typeof json.skillListingMaxDescChars === 'number' && json.skillListingMaxDescChars > 0 ? { skillListingMaxDescChars: json.skillListingMaxDescChars } : {}),
  };
}

/** A field that holds a credential, by its name. */
const SECRET_NAME = /api[_-]?key|access[_-]?key|private[_-]?key|token|secret|passw(?:or)?d|bearer|cookie|credential|^authorization$|^auth$/i;
/** A value written in the file: not a reference to a variable, nor an address, a number or a yes/no. */
const written = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '' && !value.includes('${') && !/^(?:https?:\/\/\S+|true|false|\d+)$/i.test(value.trim());

function mcpServers(folder: string, shown: (path: string) => string): PracticeSnapshot['mcp'] {
  const path = join(folder, '.mcp.json');
  const text = readSmall(path);
  if (text === undefined) return undefined;
  let servers: unknown;
  try {
    servers = (JSON.parse(text) as { mcpServers?: unknown } | null)?.mcpServers;
  } catch {
    return { path: shown(path), servers: [] };
  }
  if (!servers || typeof servers !== 'object') return { path: shown(path), servers: [] };
  const out: McpServer[] = Object.entries(servers as Record<string, unknown>)
    .slice(0, 100)
    .map(([name, value]) => {
      const server = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
      const secrets: string[] = [];
      for (const field of ['env', 'headers']) {
        const map = server[field];
        if (!map || typeof map !== 'object') continue;
        for (const [key, entry] of Object.entries(map as Record<string, unknown>)) if (SECRET_NAME.test(key) && written(entry)) secrets.push(`${field}.${key}`);
      }
      if (typeof server.url === 'string' && !server.url.includes('${')) {
        try {
          for (const [key, entry] of new URL(server.url).searchParams) {
            if (SECRET_NAME.test(key) && written(entry)) {
              secrets.push('url');
              break;
            }
          }
        } catch {
          // Not an address: nothing to read in it.
        }
      }
      const args = strings(server.args);
      for (const [index, arg] of args.entries()) {
        const joined = /^--?([\w-]+)=(.+)$/.exec(arg);
        const alone = /^--?([\w-]+)$/.exec(arg);
        if ((joined && SECRET_NAME.test(joined[1]!) && written(joined[2])) || (alone && SECRET_NAME.test(alone[1]!) && written(args[index + 1]) && !args[index + 1]!.startsWith('-'))) {
          secrets.push('args');
          break;
        }
      }
      return { name: name.slice(0, 100), secrets };
    });
  return { path: shown(path), servers: out };
}

function skillFiles(folder: string, configDir: string, shown: (path: string) => string): SkillFile[] {
  const read = (root: string, scope: SkillFile['scope']): SkillFile[] => {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory())
      .slice(0, MAX_FILES)
      .flatMap((entry) => {
        const path = join(root, entry.name, 'SKILL.md');
        const text = readSmall(path);
        if (text === undefined) return [];
        const head = frontmatter(text, 100_000);
        const chars = (head.field('description') ?? '').length + (head.field('when_to_use') ?? '').length;
        return [{ path: shown(path), scope, name: (head.field('name') ?? entry.name).slice(0, 100), chars }];
      });
  };
  return [...read(join(folder, '.claude', 'skills'), 'project'), ...read(join(configDir, 'skills'), 'user')];
}

function agentFiles(folder: string, configDir: string, shown: (path: string) => string): AgentFile[] {
  const read = (root: string, scope: AgentFile['scope']): AgentFile[] =>
    markdownFiles(root).flatMap((path) => {
      const text = readSmall(path);
      if (text === undefined) return [];
      const head = frontmatter(text, 200);
      const name = head.field('name');
      // Without a name and a description it is not an agent for Claude Code.
      if (!name || !head.field('description')) return [];
      return [{ path: shown(path), scope, name: name.slice(0, 100), tools: head.field('tools') !== undefined }];
    });
  return [...projectFolders(folder).flatMap((dir) => read(join(dir, '.claude', 'agents'), 'project')), ...read(join(configDir, 'agents'), 'user')];
}

const ENV_FILE = /^\.env(?:\.[\w.-]+)?$/;
const ENV_SAMPLE = /\.(?:example|sample|template|dist|defaults?)$/i;

function envFiles(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && ENV_FILE.test(entry.name) && !ENV_SAMPLE.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .slice(0, 10);
  } catch {
    return [];
  }
}

/** Your own files of the folder that git does not ignore. */
async function notIgnored(folder: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of ['CLAUDE.local.md', '.claude/settings.local.json']) {
    if (!existsSync(join(folder, name))) continue;
    // 0: ignored; 1: not ignored; anything else (no git, a broken repository): nothing to say.
    if ((await git(['check-ignore', '-q', '--', name], folder)).code === 1) out.push(name);
  }
  return out;
}

/** How the project runs its tests, from its own files. */
export function testCommands(folder: string): string[] {
  const out: string[] = [];
  const has = (name: string): boolean => existsSync(join(folder, name));
  const pkg = readSmall(join(folder, 'package.json'));
  if (pkg !== undefined) {
    try {
      const test: unknown = (JSON.parse(pkg) as { scripts?: Record<string, unknown> } | null)?.scripts?.test;
      if (typeof test === 'string' && test.trim() && !/no test specified/i.test(test)) {
        const runner = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun run' : 'npm';
        out.push(`${runner} test`);
      }
    } catch {
      // Not JSON: no scripts to read.
    }
  }
  const make = ['Makefile', 'makefile', 'GNUmakefile'].map((name) => readSmall(join(folder, name))).find((text) => text !== undefined);
  if (make && /^test\s*:/m.test(make)) out.push('make test');
  if (has('Cargo.toml')) out.push('cargo test');
  if (has('go.mod')) out.push('go test ./...');
  const pyproject = readSmall(join(folder, 'pyproject.toml'));
  if ((pyproject && /pytest/.test(pyproject)) || has('pytest.ini') || has('conftest.py')) out.push('pytest');
  return out;
}

/** What the rules look at in a folder. */
export async function practiceSnapshot(folder: string, configDir: string = claudeConfigDir()): Promise<PracticeSnapshot> {
  const shown = shownFrom(folder);
  const inGit = inGitRepo(folder);
  const memory = memoryFiles(folder, configDir, shown);
  const settings = [
    settingsFile(join(folder, '.claude', 'settings.local.json'), 'local', shown),
    settingsFile(join(folder, '.claude', 'settings.json'), 'project', shown),
    settingsFile(join(configDir, 'settings.json'), 'user', shown),
  ].filter((file): file is SettingsFile => file !== undefined);
  const mcp = mcpServers(folder, shown);
  return {
    git: inGit,
    memory: inGit ? [...memory, ...(await nestedMemory(folder, shown))] : memory,
    rules: ruleFiles(folder, configDir, shown),
    settings,
    ...(mcp ? { mcp } : {}),
    skills: skillFiles(folder, configDir, shown),
    agents: agentFiles(folder, configDir, shown),
    envFiles: envFiles(folder),
    notIgnored: inGit ? await notIgnored(folder) : [],
    testCommands: testCommands(folder),
  };
}

export interface PracticesOptions {
  /** The Claude Code installed, when known. */
  claude?: () => string | undefined;
  configDir?: string;
  now?: () => number;
}

/** The findings of the best practices in a folder, for the page that asked; or why it could not look. */
export async function practicesOf(asked: string, options: PracticesOptions = {}): Promise<PracticesAnswer> {
  const typed = asked.slice(0, 4096);
  const folder = folderOf(typed);
  try {
    if (!folder || !statSync(folder).isDirectory()) return { asked: typed, error: 'not a folder of this computer' };
  } catch {
    return { asked: typed, error: 'not a folder of this computer' };
  }
  const snapshot = await practiceSnapshot(folder, options.configDir);
  const claude = options.claude?.();
  return { asked: typed, at: (options.now ?? Date.now)(), findings: checkPractices(snapshot, claude), ...(claude ? { claude } : {}) };
}
