import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { practicesOf, practiceSnapshot, testCommands } from '../src/daemon/practices.ts';
import { checkPractices, CLAUDE_MD_LINES, DOCS, type PracticeSnapshot, practicesBrief, practiceTips } from '../src/shared/practices.ts';
import { NOT_SENT, Store } from '../src/ui/store.ts';
import { outsideGitDir } from './helpers.ts';

// The best practices of Claude Code that Forchetta checks in a folder (PLAN.md §44): only what the official
// documentation says, read where Claude Code reads it, and nothing written.

const temp = outsideGitDir('practices');
afterAll(() => temp.cleanup());

let count = 0;
/** A new folder with these files in it. */
function folder(files: Record<string, string> = {}): string {
  const dir = join(temp.dir, `f${++count}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });

const lines = (count: number): string => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');

const EMPTY: PracticeSnapshot = { git: false, memory: [], rules: [], settings: [], skills: [], agents: [], envFiles: [], notIgnored: [], testCommands: [] };
const snapshot = (parts: Partial<PracticeSnapshot>): PracticeSnapshot => ({ ...EMPTY, memory: [{ path: 'CLAUDE.md', scope: 'project', lines: 20, text: 'Run `pnpm test`.' }], ...parts });
const ids = (found: { id: string }[]): string[] => found.map((finding) => finding.id);

describe('the rules', () => {
  it('a CLAUDE.md over the official target of 200 lines, each file on its own', () => {
    const found = checkPractices(snapshot({ memory: [{ path: 'CLAUDE.md', scope: 'project', lines: CLAUDE_MD_LINES, text: 'pnpm test' }, { path: 'api/CLAUDE.md', scope: 'nested', lines: 340 }] }));
    expect(found).toEqual([expect.objectContaining({ id: 'claude-md-long', level: 'warn', title: 'api/CLAUDE.md has 340 lines', files: ['api/CLAUDE.md'], source: DOCS.memory })]);
  });

  it('no CLAUDE.md of the project: /init, as a hint; with tests that no CLAUDE.md names, a warning with their command', () => {
    const user = { path: '~/.claude/CLAUDE.md', scope: 'user' as const, lines: 5, text: '' };
    expect(checkPractices({ ...EMPTY, memory: [user] })).toEqual([expect.objectContaining({ id: 'claude-md-missing', level: 'info', source: DOCS.memory })]);
    expect(ids(checkPractices(snapshot({ memory: [{ path: 'CLAUDE.local.md', scope: 'local', lines: 3, text: '' }] })))).not.toContain('claude-md-missing');
    // Once, not twice: the missing file says the command, and no "CLAUDE.md does not say how to run the tests".
    const tests = checkPractices({ ...EMPTY, memory: [user], testCommands: ['pnpm test'] });
    expect(tests).toEqual([expect.objectContaining({ id: 'claude-md-missing', level: 'warn', source: DOCS.bestPractices })]);
    expect(tests[0]!.detail).toContain('`pnpm test`');
    expect(tests[0]!.fix).toContain('`pnpm test`');
    expect(checkPractices({ ...EMPTY, memory: [{ ...user, text: 'Run `make test` before you finish.' }], testCommands: ['make test'] })).toEqual([expect.objectContaining({ id: 'claude-md-missing', level: 'info' })]);
  });

  it('the command of the tests, which the project has and no CLAUDE.md loaded at launch names', () => {
    const missing = checkPractices(snapshot({ testCommands: ['pnpm test'], memory: [{ path: 'CLAUDE.md', scope: 'project', lines: 10, text: 'Use tabs.' }, { path: 'web/CLAUDE.md', scope: 'nested', lines: 5 }] }));
    expect(missing).toEqual([expect.objectContaining({ id: 'test-command', level: 'warn', files: ['CLAUDE.md'], source: DOCS.bestPractices })]);
    expect(missing[0]!.detail).toContain('`pnpm test`');
    // Named in yours, or with another runner: it is there.
    for (const text of ['Tests: `npx vitest run src/x.test.ts`', 'make test', 'run pytest -k name', 'npm run test']) {
      const own = { path: 'CLAUDE.md', scope: 'project' as const, lines: 3, text: 'Use tabs.' };
      expect(ids(checkPractices(snapshot({ testCommands: ['pnpm test'], memory: [own, { path: '~/.claude/CLAUDE.md', scope: 'user', lines: 4, text }] })))).toEqual([]);
    }
    // A project with no tests: nothing to say.
    expect(checkPractices(snapshot({ memory: [{ path: 'CLAUDE.md', scope: 'project', lines: 10, text: 'Use tabs.' }] }))).toEqual([]);
  });

  it('rules without paths: only when together they load more than a CLAUDE.md should', () => {
    const rule = (path: string, count: number, scoped = false) => ({ path, scope: 'project' as const, lines: count, scoped });
    expect(checkPractices(snapshot({ rules: [rule('.claude/rules/a.md', 120), rule('.claude/rules/b.md', 80), rule('.claude/rules/api.md', 900, true)] }))).toEqual([]);
    expect(checkPractices(snapshot({ rules: [rule('.claude/rules/a.md', 120), rule('.claude/rules/b.md', 81)] }))).toEqual([expect.objectContaining({ id: 'rules-at-launch', level: 'info', title: '2 rules load in every session (201 lines)' })]);
  });

  it('permission rules that Claude Code accepts and never matches, or skips', () => {
    const found = checkPractices(
      snapshot({
        settings: [
          { path: '.claude/settings.json', scope: 'project', allow: ['Write(docs/**)', 'Glob(src/**)', 'Write(*)', 'Edit(src/**)', 'mcp__*', '*', 'mcp__github__*', 'Bash(npm run *)'], deny: ['NotebookEdit(nb/**)'], ask: [] },
        ],
      }),
    );
    expect(ids(found)).toEqual(['permission-no-effect']);
    expect(found[0]!.title).toBe('5 permission rules have no effect');
    for (const rule of ['`Write(docs/**)` (use Edit(…))', '`Glob(src/**)` (use Read(…))', '`NotebookEdit(nb/**)` (use Edit(…))', '`mcp__*` (skipped', '`*` (skipped']) expect(found[0]!.detail).toContain(rule);
    for (const fine of ['Write(*)', 'Edit(src/**)', 'mcp__github__*', 'Bash(npm run *)']) expect(found[0]!.detail).not.toContain(`\`${fine}\``);
  });

  it('auto and bypassPermissions in the settings of a project: no effect from 2.1.257; bypass in yours: a warning', () => {
    const settings = [
      { path: '.claude/settings.json', scope: 'project' as const, allow: [], deny: [], ask: [], defaultMode: 'bypassPermissions' },
      { path: '.claude/settings.local.json', scope: 'local' as const, allow: [], deny: [], ask: [], defaultMode: 'auto' },
      { path: '~/.claude/settings.json', scope: 'user' as const, allow: [], deny: [], ask: [], defaultMode: 'bypassPermissions' },
    ];
    expect(ids(checkPractices(snapshot({ settings }), '2.1.347'))).toEqual(['mode-no-effect', 'mode-no-effect', 'bypass']);
    // Before 2.1.257 they took effect from any file.
    expect(ids(checkPractices(snapshot({ settings }), '2.1.256'))).toEqual(['bypass']);
    expect(ids(checkPractices(snapshot({ settings: [{ ...settings[2]!, defaultMode: 'auto' }] }), '2.1.347'))).toEqual([]);
  });

  it('.env readable, unless a Read deny covers it', () => {
    expect(checkPractices(snapshot({ envFiles: ['.env', '.env.local'] }))).toEqual([expect.objectContaining({ id: 'env-readable', title: 'Claude can read .env, .env.local', source: DOCS.settings })]);
    const denied = { path: '~/.claude/settings.json', scope: 'user' as const, allow: [], deny: ['Read(./.env)', 'Read(./.env.*)'], ask: [] };
    expect(checkPractices(snapshot({ envFiles: ['.env'], settings: [denied] }))).toEqual([]);
  });

  it('your own files that git does not ignore, credentials in .mcp.json, long descriptions of skills, subagents with every tool', () => {
    const found = checkPractices(
      snapshot({
        notIgnored: ['CLAUDE.local.md'],
        mcp: { path: '.mcp.json', servers: [{ name: 'api', secrets: ['env.API_KEY'] }, { name: 'docs', secrets: [] }] },
        skills: [
          { path: '.claude/skills/pdf/SKILL.md', scope: 'project', name: 'pdf', chars: 1536 },
          { path: '~/.claude/skills/long/SKILL.md', scope: 'user', name: 'long', chars: 2000 },
        ],
        agents: [
          { path: '.claude/agents/reviewer.md', scope: 'project', name: 'reviewer', tools: false },
          { path: '.claude/agents/writer.md', scope: 'project', name: 'writer', tools: true },
          { path: '~/.claude/agents/mine.md', scope: 'user', name: 'mine', tools: false },
        ],
      }),
    );
    expect(ids(found)).toEqual(['local-in-git', 'mcp-secret', 'skill-description-long', 'agent-all-tools']);
    expect(found[1]!.detail).toContain('api (env.API_KEY)');
    expect(found[2]!.detail).toContain('long (2,000)');
    expect(found[2]!.detail).not.toContain('pdf');
    expect(found[3]!.detail).toContain('reviewer');
    expect(found[3]!.detail).not.toContain('mine');
  });

  it('the limit of the listing of skills as the settings set it', () => {
    const skills = [{ path: '.claude/skills/a/SKILL.md', scope: 'project' as const, name: 'a', chars: 900 }];
    const settings = [{ path: '.claude/settings.json', scope: 'project' as const, allow: [], deny: [], ask: [], skillListingMaxDescChars: 800 }];
    expect(ids(checkPractices(snapshot({ skills, settings })))).toEqual(['skill-description-long']);
    expect(checkPractices(snapshot({ skills }))).toEqual([]);
  });

  it('the warnings come first', () => {
    const found = checkPractices({ ...EMPTY, envFiles: ['.env'] });
    expect(found.map((finding) => finding.level)).toEqual(['warn', 'info']);
  });

  it('the tips of Claude Code itself, as the installed version has them', () => {
    expect(practiceTips('2.1.347').join(' ')).toContain('/skill-doctor');
    expect(practiceTips('2.1.200').join(' ')).not.toContain('/skill-doctor');
    expect(practiceTips().join(' ')).toContain('/fewer-permission-prompts');
  });

  it('the brief of the session that fixes them: in plan mode, every finding, the documentation', () => {
    const found = checkPractices({ ...EMPTY, envFiles: ['.env'], testCommands: ['npm test'], memory: [{ path: 'CLAUDE.md', scope: 'project', lines: 250, text: '' }] });
    const brief = practicesBrief(found);
    expect(brief).toMatch(/^Forchetta checked the Claude Code setup of this project/);
    expect(brief).toContain('present the changes as a plan first, and edit only after I approve it');
    expect(brief).toContain('1. CLAUDE.md has 250 lines.');
    expect(brief).toContain('Read(./.env)');
    expect(brief).toContain('~/.claude apply to every project');
    for (const url of [DOCS.memory, DOCS.bestPractices, DOCS.settings]) expect(brief).toContain(url);
  });
});

describe('what is read of a folder', () => {
  it('the CLAUDE.md of the folder, of every folder above it, and yours; the rules with and without paths:', async () => {
    const config = folder({ 'CLAUDE.md': 'mine', 'rules/style.md': lines(3) });
    const parent = folder({ 'CLAUDE.md': lines(7) });
    const dir = join(parent, 'shop');
    mkdirSync(join(dir, '.claude', 'rules', 'api'), { recursive: true });
    writeFileSync(join(dir, 'CLAUDE.md'), `${lines(250)}\n`);
    writeFileSync(join(dir, 'CLAUDE.local.md'), 'my notes');
    writeFileSync(join(dir, '.claude', 'rules', 'general.md'), lines(4));
    writeFileSync(join(dir, '.claude', 'rules', 'api', 'handlers.md'), '---\npaths:\n  - "src/api/**/*.ts"\n---\nUse zod.\n');
    const seen = await practiceSnapshot(dir, config);
    expect(seen.memory).toContainEqual({ path: 'CLAUDE.md', scope: 'project', lines: 250, text: expect.stringContaining('line 250') });
    expect(seen.memory).toContainEqual({ path: 'CLAUDE.local.md', scope: 'local', lines: 1, text: 'my notes' });
    expect(seen.memory).toContainEqual({ path: expect.stringMatching(/f\d+\/CLAUDE\.md$/), scope: 'ancestor', lines: 7, text: expect.any(String) });
    expect(seen.memory).toContainEqual({ path: expect.stringMatching(/CLAUDE\.md$/), scope: 'user', lines: 1, text: 'mine' });
    expect(seen.rules).toEqual([
      { path: '.claude/rules/api/handlers.md', scope: 'project', lines: 5, scoped: true },
      { path: '.claude/rules/general.md', scope: 'project', lines: 4, scoped: false },
      { path: expect.stringMatching(/rules\/style\.md$/), scope: 'user', lines: 3, scoped: false },
    ]);
    expect(seen.git).toBe(false);
  });

  it('the settings, .mcp.json, the skills, the subagents and the .env files', async () => {
    const config = folder({ 'settings.json': JSON.stringify({ permissions: { deny: ['Read(./.env)'], defaultMode: 'auto' } }) });
    const dir = folder({
      '.claude/settings.json': JSON.stringify({ permissions: { allow: ['Write(docs/**)', 7], defaultMode: 'bypassPermissions' }, skillListingMaxDescChars: 1000 }),
      '.claude/settings.local.json': '{ not json',
      '.mcp.json': JSON.stringify({
        mcpServers: {
          api: { command: 'npx', args: ['server', '--token', 'abc123'], env: { API_KEY: 'sk-live-1', REGION: 'eu', TOKEN_URL: 'https://auth.example.com' } },
          safe: { type: 'http', url: 'https://example.com/mcp?region=eu', headers: { Authorization: 'Bearer ${API_TOKEN}' } },
          leaky: { type: 'http', url: 'https://example.com/mcp?api_key=xyz' },
        },
      }),
      '.claude/skills/pdf/SKILL.md': `---\nname: pdf\ndescription: ${'d'.repeat(1200)}\nwhen_to_use: ${'w'.repeat(400)}\n---\nBody\n`,
      '.claude/skills/notes.md': 'not a skill folder',
      '.claude/agents/reviewer.md': '---\nname: reviewer\ndescription: Reviews\n---\n',
      '.claude/agents/writer.md': '---\nname: writer\ndescription: Writes\ntools: Read, Edit\n---\n',
      '.claude/agents/draft.md': '---\nname: draft\n---\nno description',
      '.env': 'A=1',
      '.env.local': 'B=2',
      '.env.example': 'A=',
    });
    const seen = await practiceSnapshot(dir, config);
    expect(seen.settings).toEqual([
      { path: '.claude/settings.json', scope: 'project', allow: ['Write(docs/**)'], deny: [], ask: [], defaultMode: 'bypassPermissions', skillListingMaxDescChars: 1000 },
      { path: expect.stringMatching(/settings\.json$/), scope: 'user', allow: [], deny: ['Read(./.env)'], ask: [], defaultMode: 'auto' },
    ]);
    expect(seen.mcp).toEqual({
      path: '.mcp.json',
      servers: [
        { name: 'api', secrets: ['env.API_KEY', 'args'] },
        { name: 'safe', secrets: [] },
        { name: 'leaky', secrets: ['url'] },
      ],
    });
    expect(seen.skills).toEqual([{ path: '.claude/skills/pdf/SKILL.md', scope: 'project', name: 'pdf', chars: 1600 }]);
    expect(seen.agents).toEqual([
      { path: '.claude/agents/reviewer.md', scope: 'project', name: 'reviewer', tools: false },
      { path: '.claude/agents/writer.md', scope: 'project', name: 'writer', tools: true },
    ]);
    expect(seen.envFiles).toEqual(['.env', '.env.local']);
  });

  it('how the project runs its tests', () => {
    expect(testCommands(folder({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), 'pnpm-lock.yaml': '' }))).toEqual(['pnpm test']);
    expect(testCommands(folder({ 'package.json': JSON.stringify({ scripts: { test: 'jest' } }), 'bun.lock': '' }))).toEqual(['bun run test']);
    expect(testCommands(folder({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }))).toEqual([]);
    expect(testCommands(folder({ Makefile: 'build:\n\tcc x.c\ntest: build\n\t./x\n', 'go.mod': 'module x' }))).toEqual(['make test', 'go test ./...']);
    expect(testCommands(folder({ 'pyproject.toml': '[tool.pytest.ini_options]\n', 'Cargo.toml': '[package]' }))).toEqual(['cargo test', 'pytest']);
  });

  it('in a repository: the CLAUDE.md of subfolders, and your files that git does not ignore', async () => {
    const config = folder();
    const repo = folder({ 'CLAUDE.md': 'top', 'api/CLAUDE.md': lines(12), 'web/deep/CLAUDE.md': lines(3), 'CLAUDE.local.md': 'mine', '.claude/settings.local.json': '{}' });
    git(repo, 'init', '-q');
    // Not your global excludes, where Claude Code adds .claude/settings.local.json itself the first time it writes one.
    git(repo, 'config', 'core.excludesFile', join(repo, '.git', 'no-excludes'));
    let seen = await practiceSnapshot(repo, config);
    expect(seen.git).toBe(true);
    expect(seen.memory.filter((file) => file.scope === 'nested')).toEqual([
      { path: 'api/CLAUDE.md', scope: 'nested', lines: 12 },
      { path: 'web/deep/CLAUDE.md', scope: 'nested', lines: 3 },
    ]);
    expect(seen.notIgnored).toEqual(['CLAUDE.local.md', '.claude/settings.local.json']);
    writeFileSync(join(repo, '.gitignore'), 'CLAUDE.local.md\n.claude/settings.local.json\n');
    seen = await practiceSnapshot(repo, config);
    expect(seen.notIgnored).toEqual([]);
    // A session in a package of a monorepo: the CLAUDE.md at the root of the repository is of the project.
    mkdirSync(join(repo, 'packages', 'web'), { recursive: true });
    const inside = await practiceSnapshot(join(repo, 'packages', 'web'), config);
    expect(inside.memory).toContainEqual({ path: expect.stringMatching(/f\d+\/CLAUDE\.md$/), scope: 'project', lines: 1, text: 'top' });
    expect(checkPractices(inside).map((finding) => finding.id)).not.toContain('claude-md-missing');
  });
});

describe('the answer of the daemon', () => {
  it('the findings of a folder, for the Claude Code installed; or why it could not look', async () => {
    const dir = folder({ '.env': 'A=1' });
    const answer = await practicesOf(dir, { configDir: folder(), claude: () => '2.1.347', now: () => 42 });
    expect(answer).toEqual({ asked: dir, at: 42, findings: [expect.objectContaining({ id: 'env-readable' }), expect.objectContaining({ id: 'claude-md-missing' })], claude: '2.1.347' });
    expect(await practicesOf(join(dir, 'nowhere'))).toEqual({ asked: join(dir, 'nowhere'), error: 'not a folder of this computer' });
    expect(await practicesOf('relative/path')).toEqual({ asked: 'relative/path', error: 'not a folder of this computer' });
  });
});

describe('the page', () => {
  const hello = { type: 'hello' as const, now: 1, agents: [], settings: { replace: 'lru' as const, arricurdaiNotes: false } };

  it('asks for a folder, keeps the answer of the last folder asked only, and says when it did not go', async () => {
    const store = new Store();
    store.apply(hello);
    const sent: unknown[] = [];
    store.send = (message) => (sent.push(message), true);
    store.checkPractices('~/old');
    store.checkPractices('~/shop');
    expect(sent).toEqual([
      { type: 'checkPractices', folder: '~/old' },
      { type: 'checkPractices', folder: '~/shop' },
    ]);
    expect(store.state.practices).toEqual({ asked: '~/shop', busy: true });
    store.apply({ type: 'practices', now: 2, asked: '~/old', at: 2, findings: [] });
    expect(store.state.practices?.busy).toBe(true);
    const finding = checkPractices({ ...EMPTY, envFiles: ['.env'] })[0]!;
    store.apply({ type: 'practices', now: 3, asked: '~/shop', at: 3, findings: [finding], claude: '2.1.347' });
    expect(store.state.practices).toEqual({ asked: '~/shop', busy: false, ok: true, report: { asked: '~/shop', at: 3, findings: [finding], claude: '2.1.347' } });
    store.checkPractices('~/gone');
    store.apply({ type: 'practices', now: 4, asked: '~/gone', error: 'not a folder of this computer' });
    expect(store.state.practices).toEqual({ asked: '~/gone', busy: false, ok: false, error: 'not a folder of this computer' });
    // With the daemon away: "not sent", not "Checking…" for ever.
    store.send = () => (store.notSent(), false);
    store.checkPractices('~/shop');
    await Promise.resolve();
    expect(store.state.practices).toMatchObject({ asked: '~/shop', busy: false, ok: false, error: NOT_SENT });
  });

  it('opens the panel for a folder, and a new session in plan mode with the brief', () => {
    const store = new Store();
    store.requestPractices('/Users/you/shop');
    expect(store.state.panelRequest).toEqual({ which: 'practices', at: expect.any(Number), folder: '/Users/you/shop' });
    store.requestSession({ folder: '/Users/you/shop', mode: 'plan', prompt: 'brief' });
    expect(store.state.panelRequest).toEqual({ which: 'new', at: expect.any(Number), preset: { folder: '/Users/you/shop', mode: 'plan', prompt: 'brief' } });
  });
});
