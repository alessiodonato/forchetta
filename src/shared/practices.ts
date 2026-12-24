import { compareVersions } from './system.ts';

// The best practices of Claude Code that a program can check in a folder, taken from the official documentation only
// (PLAN.md §44): what the daemon reads of the folder (daemon/practices.ts), the rules, and the brief of a session in plan
// mode that fixes what they found. Nothing here writes: the page shows the findings, and Claude changes the files once
// you approve its plan. No Node module here: the page and the demo use it too.

export const DOCS = {
  memory: 'https://code.claude.com/docs/en/memory',
  bestPractices: 'https://code.claude.com/docs/en/best-practices',
  permissions: 'https://code.claude.com/docs/en/permissions',
  settings: 'https://code.claude.com/docs/en/settings',
  modes: 'https://code.claude.com/docs/en/permission-modes',
  mcp: 'https://code.claude.com/docs/en/mcp',
  skills: 'https://code.claude.com/docs/en/skills',
  subagents: 'https://code.claude.com/docs/en/sub-agents',
  commands: 'https://code.claude.com/docs/en/commands',
} as const;

/** Lines of a CLAUDE.md past which, the docs say, it takes more context and is followed less. */
export const CLAUDE_MD_LINES = 200;
/** What the listing of skills keeps of description and when_to_use, unless skillListingMaxDescChars says otherwise. */
export const SKILL_DESCRIPTION_CHARS = 1536;
/** From this Claude Code, auto and bypassPermissions count only from your own settings. */
export const MODES_FROM_USER_ONLY = '2.1.257';
/** From this Claude Code, /skill-doctor shows what each skill costs and how often it runs. */
export const SKILL_DOCTOR = '2.1.252';

/**
 * The Claude Code the rules were last checked with, against the official documentation and its changelog. Each night
 * scripts/ci/practices-drift.mjs reads the changelog after it: once the lines it found are read and the rules changed
 * where they must, this moves to the newest version read.
 */
export const PRACTICES_CHECKED = '2.1.358';

/** The rules, by their id: each says, in PRACTICE_WATCH, what in the changelog of Claude Code concerns it. */
export const PRACTICE_IDS = ['claude-md-long', 'claude-md-missing', 'test-command', 'rules-at-launch', 'permission-no-effect', 'mode-no-effect', 'bypass', 'env-readable', 'local-in-git', 'mcp-secret', 'skill-description-long', 'agent-all-tools', 'tips'] as const;

/**
 * What the rules rest on, as the changelog of Claude Code would write it: a line of a version after PRACTICES_CHECKED
 * that matches is for the maintainer to read. Narrow on purpose: CLAUDE.md alone, subagents or auto mode are in many
 * lines of each version.
 */
export const PRACTICE_WATCH: readonly { rules: readonly (typeof PRACTICE_IDS)[number][]; pattern: RegExp }[] = [
  { rules: ['claude-md-long', 'claude-md-missing', 'test-command'], pattern: /CLAUDE\.md\b.*\b(?:loads?|loaded|loading|launch|lines|size|imports?|ancestor|parent|subdirector|truncat)|\b(?:loads?|loaded|loading|launch|lines|size|imports?|ancestor|parent|subdirector|truncat)\w*\b.*\bCLAUDE\.md/i },
  { rules: ['rules-at-launch'], pattern: /\.claude\/rules|path-scoped rules?|`paths:?`/i },
  { rules: ['permission-no-effect'], pattern: /permission rules?\b.*\b(?:match|wildcard|glob|ignor|accept|skip)|\b(?:NotebookEdit|Write|Glob)\([^)]/i },
  { rules: ['mode-no-effect', 'bypass'], pattern: /\bdefaultMode\b.*\b(?:auto|bypass\w*|plan|manual|default|acceptEdits|dontAsk)\b|bypassPermissions|disableBypassPermissionsMode/ },
  { rules: ['env-readable'], pattern: /\.env\b.*\b(?:deny|permission)|\b(?:deny|permission)\w*\b.*\.env\b/i },
  { rules: ['local-in-git'], pattern: /(?:settings\.local\.json|CLAUDE\.local\.md)\b.*\b(?:git|ignor|commit|track)|\b(?:git|ignor|commit|track)\w*\b.*(?:settings\.local\.json|CLAUDE\.local\.md)/i },
  { rules: ['mcp-secret'], pattern: /\.mcp\.json\b.*(?:\$\{|variable|expan)|(?:\$\{|variable|expan).*\.mcp\.json/i },
  { rules: ['skill-description-long'], pattern: /skillListing|when_to_use|\bskills?\b.*\b(?:listing|descriptions?)\b.*\b(?:cut|truncat|limit|characters)/i },
  { rules: ['agent-all-tools'], pattern: /subagents?\b.*\btools\b.*\b(?:inherit|omit)|\b(?:inherit|omit)\w*\b.*\btools\b.*\bsubagents?/i },
  { rules: ['tips'], pattern: /\/(?:skill-doctor|fewer-permission-prompts)\b.*\b(?:remov|renam|replac|deprecat)|\b(?:remov|renam|replac|deprecat)\w*\b.*\/(?:skill-doctor|fewer-permission-prompts)/i },
];

/** The keys of the settings that the rules read, as paths in the schema of the settings; and the modes they name. */
export const PRACTICE_SETTINGS = ['permissions.allow', 'permissions.deny', 'permissions.ask', 'permissions.defaultMode', 'skillListingMaxDescChars'] as const;
export const PRACTICE_MODES = ['auto', 'bypassPermissions'] as const;

export type MemoryScope = 'project' | 'local' | 'ancestor' | 'user' | 'nested';

export interface MemoryFile {
  /** As the page shows it: relative to the folder, or with ~ for the home. */
  path: string;
  scope: MemoryScope;
  lines: number;
  /** Its text, in part, for the commands it names; not kept for the nested ones, which load later. */
  text?: string;
}

export interface RuleFile {
  path: string;
  scope: 'project' | 'user';
  lines: number;
  /** With `paths:`: it loads only when Claude works on the files it names. */
  scoped: boolean;
}

export interface SettingsFile {
  path: string;
  scope: 'project' | 'local' | 'user';
  allow: string[];
  deny: string[];
  ask: string[];
  defaultMode?: string;
  skillListingMaxDescChars?: number;
}

export interface McpServer {
  name: string;
  /** The fields with a credential written in them: "env.API_KEY", "headers.Authorization", "url". */
  secrets: string[];
}

export interface SkillFile {
  path: string;
  scope: 'project' | 'user';
  name: string;
  /** Characters of description and when_to_use together. */
  chars: number;
}

export interface AgentFile {
  path: string;
  scope: 'project' | 'user';
  name: string;
  /** It names its tools; without them it inherits every one. */
  tools: boolean;
}

export interface PracticeSnapshot {
  git: boolean;
  memory: MemoryFile[];
  rules: RuleFile[];
  settings: SettingsFile[];
  mcp?: { path: string; servers: McpServer[] };
  skills: SkillFile[];
  agents: AgentFile[];
  /** The .env files of the folder: .env, .env.local… (not .env.example and the like). */
  envFiles: string[];
  /** Files of yours in the folder that git does not ignore: CLAUDE.local.md, .claude/settings.local.json. */
  notIgnored: string[];
  /** How the project runs its tests, from its files: "pnpm test", "make test". */
  testCommands: string[];
}

export type PracticeLevel = 'warn' | 'info';

export interface PracticeFinding {
  id: string;
  level: PracticeLevel;
  title: string;
  /** Why it matters, and what to do. */
  detail: string;
  files: string[];
  /** The page of the official documentation it rests on. */
  source: string;
  /** For the session that fixes it: what to change. */
  fix: string;
}

export interface PracticeReport {
  /** The folder as it was asked, for the page that asked. */
  asked: string;
  at: number;
  findings: PracticeFinding[];
  /** The Claude Code the rules were checked for; undefined when its version is not known. */
  claude?: string;
}

/** What the daemon answers: the findings, or why it could not look. */
export type PracticesAnswer = PracticeReport | { asked: string; error: string };

/** A test runner named in a CLAUDE.md: then it says how to run the tests. */
const TEST_COMMAND =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|make\s+test|cargo\s+(?:test|nextest)|go\s+test|deno\s+(?:task\s+)?test|pytest|vitest|jest|mocha|rspec|phpunit|(?:mvn|gradle|gradlew|dotnet|swift|mix)\s+test)\b/i;

/** Write(…), NotebookEdit(…) and Glob(…) with a path other than *: accepted, and matched by nothing. */
const NEVER_MATCHES = /^(Write|NotebookEdit|Glob)\((?!\*\))[^)]+\)$/;

/** An allow rule with a wildcard in the name of the tool and no server before it: skipped, it approves nothing. */
const skippedAllow = (rule: string): boolean => !rule.includes('(') && rule.includes('*') && !/^mcp__[^*]+__/.test(rule);

const atLeast = (claude: string | undefined, version: string): boolean => claude === undefined || compareVersions(claude, version) >= 0;

/** A CLAUDE.md of the project itself, or your own of it. */
const hasOwnMemory = (snapshot: PracticeSnapshot): boolean => snapshot.memory.some((file) => file.scope === 'project' || file.scope === 'local');

/** A CLAUDE.md loaded at launch names a test runner. */
const testsNamed = (snapshot: PracticeSnapshot): boolean => snapshot.memory.some((file) => file.scope !== 'nested' && TEST_COMMAND.test(file.text ?? ''));

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

type Rule = (snapshot: PracticeSnapshot, claude: string | undefined) => PracticeFinding[];

const RULES: Rule[] = [
  // The size of each CLAUDE.md.
  (snapshot) =>
    snapshot.memory
      .filter((file) => file.lines > CLAUDE_MD_LINES)
      .map((file) => ({
        id: 'claude-md-long',
        level: 'warn',
        title: `${file.path} has ${file.lines} lines`,
        detail: `The official target is under ${CLAUDE_MD_LINES} lines per file: a longer one takes more context and is followed less. Keep the commands, the conventions and what goes wrong; move what is about some files only into .claude/rules/, with a paths: field, and leave out what Claude can read from the code.`,
        files: [file.path],
        source: DOCS.memory,
        fix: `Bring ${file.path} under ${CLAUDE_MD_LINES} lines: keep commands, conventions and gotchas; move instructions about specific files into .claude/rules/*.md with a paths: frontmatter; drop what Claude can read from the code (architecture, file layout).`,
      })),
  // No CLAUDE.md for the project: with tests that no CLAUDE.md names, the line it should start with.
  (snapshot) => {
    if (hasOwnMemory(snapshot)) return [];
    const commands = testsNamed(snapshot) ? '' : snapshot.testCommands.map((command) => `\`${command}\``).join(', ');
    return [
      {
        id: 'claude-md-missing',
        level: commands ? 'warn' : 'info',
        title: 'No CLAUDE.md in this folder',
        detail: `/init writes one from the code. Keep it short: how to build and test, the conventions, what goes wrong.${commands ? ` Its most useful line, the official best practices say, is the command of the tests: here ${commands}.` : ''}`,
        files: [],
        source: commands ? DOCS.bestPractices : DOCS.memory,
        fix: `Write a short CLAUDE.md for this project (as /init would): the exact build, test, typecheck and lint commands${commands ? ` (the tests run with ${commands})` : ''}, how to run a single test, the conventions and the gotchas; nothing Claude can read from the code.`,
      },
    ];
  },
  // How to run the tests, in a CLAUDE.md that does not say it.
  (snapshot) => {
    if (snapshot.testCommands.length === 0 || !hasOwnMemory(snapshot) || testsNamed(snapshot)) return [];
    const loaded = snapshot.memory.filter((file) => file.scope !== 'nested');
    const commands = snapshot.testCommands.map((command) => `\`${command}\``).join(', ');
    return [
      {
        id: 'test-command',
        level: 'warn',
        title: 'CLAUDE.md does not say how to run the tests',
        detail: `The official best practices call it the most useful line of a CLAUDE.md: the exact command, and how to run a single test file. This project has ${commands}.`,
        files: loaded.filter((file) => file.scope === 'project').map((file) => file.path),
        source: DOCS.bestPractices,
        fix: `Add to CLAUDE.md how to confirm work in this repo: the test command (${commands}), how to run a single test file, and the typecheck and lint commands if the project has them.`,
      },
    ];
  },
  // Rules that load in every session.
  (snapshot) => {
    const always = snapshot.rules.filter((rule) => !rule.scoped);
    const lines = always.reduce((sum, rule) => sum + rule.lines, 0);
    if (lines <= CLAUDE_MD_LINES) return [];
    return [
      {
        id: 'rules-at-launch',
        level: 'info',
        title: `${plural(always.length, 'rule loads', 'rules load')} in every session (${lines} lines)`,
        detail: 'Rules without a paths: field load at launch, as CLAUDE.md does. Give one to those about some files only: they will load when Claude reads or edits those files.',
        files: always.map((rule) => rule.path),
        source: DOCS.memory,
        fix: 'Give a paths: frontmatter to the rules in .claude/rules/ that concern specific files, so that they load only when Claude works on those files.',
      },
    ];
  },
  // Permission rules that do nothing.
  (snapshot) => {
    const found: { file: string; rule: string; why: string }[] = [];
    for (const file of snapshot.settings) {
      for (const rule of [...file.allow, ...file.deny, ...file.ask]) {
        const never = NEVER_MATCHES.exec(rule);
        if (never) found.push({ file: file.path, rule, why: never[1] === 'Glob' ? 'use Read(…)' : 'use Edit(…)' });
      }
      for (const rule of file.allow) if (skippedAllow(rule)) found.push({ file: file.path, rule, why: 'skipped: name the server, as mcp__name__*' });
    }
    if (found.length === 0) return [];
    return [
      {
        id: 'permission-no-effect',
        level: 'warn',
        title: `${plural(found.length, 'permission rule has', 'permission rules have')} no effect`,
        detail: `${found.map((item) => `\`${item.rule}\` (${item.why})`).join('; ')}. Edit(…) rules cover every tool that edits files, Read(…) rules the ones that read and search; a wildcard in the name of a tool approves nothing.`,
        files: [...new Set(found.map((item) => item.file))],
        source: DOCS.permissions,
        fix: `Rewrite these permission rules, which Claude Code accepts but never matches: ${found.map((item) => `${item.rule} in ${item.file} (${item.why})`).join('; ')}.`,
      },
    ];
  },
  // Permission modes in the wrong file, or none at all.
  (snapshot, claude) => {
    const out: PracticeFinding[] = [];
    if (atLeast(claude, MODES_FROM_USER_ONLY)) {
      for (const file of snapshot.settings) {
        if (file.scope === 'user' || (file.defaultMode !== 'auto' && file.defaultMode !== 'bypassPermissions')) continue;
        out.push({
          id: 'mode-no-effect',
          level: 'warn',
          title: `defaultMode "${file.defaultMode}" in ${file.path} has no effect`,
          detail: 'From Claude Code 2.1.257, auto and bypassPermissions count only from your own settings (~/.claude/settings.json), or with --permission-mode for one session.',
          files: [file.path],
          source: DOCS.settings,
          fix: `Remove permissions.defaultMode "${file.defaultMode}" from ${file.path}, where Claude Code ignores it; if it is wanted, it belongs in the user settings or in --permission-mode.`,
        });
      }
    }
    for (const file of snapshot.settings) {
      if (file.scope !== 'user' || file.defaultMode !== 'bypassPermissions') continue;
      out.push({
        id: 'bypass',
        level: 'warn',
        title: 'Every session starts without permission checks',
        detail: 'The docs keep bypassPermissions for isolated machines, such as containers and VMs without internet. Auto mode lets the safe commands through and asks for the rest.',
        files: [file.path],
        source: DOCS.modes,
        fix: `In ${file.path}, replace permissions.defaultMode "bypassPermissions" with "auto", or remove it.`,
      });
    }
    return out;
  },
  // The secrets of .env.
  (snapshot) => {
    if (snapshot.envFiles.length === 0) return [];
    const denied = snapshot.settings.some((file) => file.deny.some((rule) => rule.startsWith('Read(') && rule.includes('.env')));
    if (denied) return [];
    return [
      {
        id: 'env-readable',
        level: 'warn',
        title: `Claude can read ${snapshot.envFiles.join(', ')}`,
        detail: 'The docs deny it in .claude/settings.json, with `"deny": ["Read(./.env)", "Read(./.env.*)"]` in permissions. A Read deny also stops edits of the same files.',
        files: snapshot.envFiles,
        source: DOCS.settings,
        fix: 'Add "Read(./.env)" and "Read(./.env.*)" to permissions.deny in .claude/settings.json.',
      },
    ];
  },
  // Your own files in the repository.
  (snapshot) =>
    snapshot.notIgnored.length === 0
      ? []
      : [
          {
            id: 'local-in-git',
            level: 'warn',
            title: `git does not ignore ${snapshot.notIgnored.join(', ')}`,
            detail: 'They hold your own preferences and permissions, not those of everyone who works on the repository: the docs add them to .gitignore.',
            files: snapshot.notIgnored,
            source: DOCS.memory,
            fix: `Add ${snapshot.notIgnored.join(' and ')} to .gitignore.`,
          },
        ],
  // Credentials written in .mcp.json.
  (snapshot) => {
    const servers = snapshot.mcp?.servers.filter((server) => server.secrets.length > 0) ?? [];
    if (!snapshot.mcp || servers.length === 0) return [];
    const where = servers.map((server) => `${server.name} (${server.secrets.join(', ')})`).join('; ');
    return [
      {
        id: 'mcp-secret',
        level: 'warn',
        title: `${snapshot.mcp.path} has credentials written in it`,
        detail: `${where}. With \${VAR} or \${VAR:-default} the value stays in your environment and out of the file; a server with your own credentials goes in the local scope.`,
        files: [snapshot.mcp.path],
        source: DOCS.mcp,
        fix: `In ${snapshot.mcp.path}, replace the credentials written in ${where} with \${VAR} references, and say in the plan which variables I must set.`,
      },
    ];
  },
  // Descriptions of skills that the listing cuts.
  (snapshot) => {
    const limit = snapshot.settings.map((file) => file.skillListingMaxDescChars).find((value) => value !== undefined) ?? SKILL_DESCRIPTION_CHARS;
    const long = snapshot.skills.filter((skill) => skill.chars > limit);
    if (long.length === 0) return [];
    return [
      {
        id: 'skill-description-long',
        level: 'info',
        title: `${plural(long.length, 'skill has its description', 'skills have their description')} cut in the listing`,
        detail: `Claude sees the first ${limit.toLocaleString('en')} characters of description and when_to_use: ${long.map((skill) => `${skill.name} (${skill.chars.toLocaleString('en')})`).join(', ')}. Put first what it is for and when to use it.`,
        files: long.map((skill) => skill.path),
        source: DOCS.skills,
        fix: `Shorten the description and when_to_use of these skills to under ${limit} characters, starting with what each is for and when to use it: ${long.map((skill) => skill.path).join(', ')}.`,
      },
    ];
  },
  // Subagents with every tool.
  (snapshot) => {
    const all = snapshot.agents.filter((agent) => agent.scope === 'project' && !agent.tools);
    if (all.length === 0) return [];
    return [
      {
        id: 'agent-all-tools',
        level: 'info',
        title: `${plural(all.length, 'subagent of .claude/agents has', 'subagents of .claude/agents have')} every tool`,
        detail: `Without a tools: field, a subagent inherits every tool of the session, MCP ones too: ${all.map((agent) => agent.name).join(', ')}. One that reviews or researches needs fewer, for example \`tools: Read, Grep, Glob\`.`,
        files: all.map((agent) => agent.path),
        source: DOCS.subagents,
        fix: `Give a tools: field with only what each needs to these subagents: ${all.map((agent) => agent.path).join(', ')}; ask me when a choice is unclear.`,
      },
    ];
  },
];

/** What the rules find in a folder, the warnings first. */
export function checkPractices(snapshot: PracticeSnapshot, claude?: string): PracticeFinding[] {
  const found = RULES.flatMap((rule) => rule(snapshot, claude));
  return [...found.filter((finding) => finding.level === 'warn'), ...found.filter((finding) => finding.level === 'info')];
}

/** What Claude Code itself offers next to these rules, as the installed version has it. */
export function practiceTips(claude?: string): string[] {
  return [
    ...(atLeast(claude, SKILL_DOCTOR) ? ['/skill-doctor shows what each skill costs in context and how often it runs.'] : []),
    '/fewer-permission-prompts proposes an allowlist from the commands you approve most.',
  ];
}

/** The first prompt of a session in plan mode that fixes the findings: Claude proposes, you approve, then it edits. */
export function practicesBrief(findings: readonly PracticeFinding[]): string {
  const lines = findings.map((finding, index) => `${index + 1}. ${finding.title}. ${finding.fix}`);
  const sources = [...new Set(findings.map((finding) => finding.source))];
  return [
    'Forchetta checked the Claude Code setup of this project against the official documentation and found what follows. Fix it: present the changes as a plan first, and edit only after I approve it.',
    '',
    ...lines,
    '',
    'Files under ~/.claude apply to every project: change them only if the plan says so and I agree.',
    `Documentation: ${sources.join(' ')}`,
  ].join('\n');
}
