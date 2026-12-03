import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Registry } from '../src/daemon/registry.ts';
import { claudeArgs, folderOf, spawnSession, startCommand } from '../src/daemon/spawn.ts';
import { which } from '../src/shared/config.ts';
import { paths, ROOT } from '../src/shared/paths.ts';
import { Tmux } from '../src/shared/tmux.ts';
import { recentFolders } from '../src/ui/NewSession.tsx';
import { newAgent } from '../src/daemon/state.ts';
import { outsideGitDir, sleep, tempDir } from './helpers.ts';

// A new session from the app: the folder, the first prompt, and the chain of the pane up to claude.

const temp = tempDir('spawn');
afterAll(() => temp.cleanup());

describe('the folder', () => {
  it('takes ~ and full paths, nothing relative', () => {
    expect(folderOf('~')).toBe(homedir());
    expect(folderOf('  ~/progetti/app/ ')).toBe(join(homedir(), 'progetti/app'));
    expect(folderOf('/tmp/../tmp/x')).toBe('/tmp/x');
    expect(folderOf('progetti/app')).toBeUndefined();
    expect(folderOf('   ')).toBeUndefined();
  });

  it('the panel offers the folders of the sessions known, the most recent first, once each', () => {
    const agent = (id: string, cwd: string, at: number) => ({ ...newAgent({ id, cwd, control: { kind: 'readonly', reason: 'fuori-tmux' } }, 0), lastEvent: { name: 'x', at } });
    expect(recentFolders([agent('a', '/p/uno', 1), agent('b', '/p/due', 3), agent('c', '/p/uno', 2)])).toEqual(['/p/due', '/p/uno']);
  });
});

describe('the command of the pane', () => {
  it('is the login shell, then forchetta-start, then claude', () => {
    expect(startCommand('/bin/zsh', '/F/bin/forchetta-start', '/u/.local/bin/claude')).toEqual(['/bin/zsh', '-l', '-i', '-c', "exec '/F/bin/forchetta-start' '/u/.local/bin/claude'"]);
    expect(startCommand('/bin/zsh', '/F/bin/forchetta-start', '/c', ['--model', 'haiku'])).toEqual(['/bin/zsh', '-l', '-i', '-c', "exec '/F/bin/forchetta-start' '/c' '--model' 'haiku'"]);
    expect(startCommand('/bin/zsh', "/F'x/bin/forchetta-start", '/c')).toBeUndefined();
    expect(startCommand('/bin/zsh', '/F/bin/forchetta-start', '/c', ["x'; rm -rf ~"])).toBeUndefined();
  });

  it('model, mode and worktree come from closed lists or a checked name', () => {
    expect(claudeArgs({})).toEqual({ args: [] });
    expect(claudeArgs({ model: 'haiku', mode: 'acceptEdits', worktree: 'prova-1' })).toEqual({ args: ['--model', 'haiku', '--permission-mode', 'acceptEdits', '--worktree', 'prova-1'] });
    expect(claudeArgs({ worktree: true })).toEqual({ args: ['--worktree'] });
    expect(claudeArgs({ model: 'gpt' })).toHaveProperty('error');
    expect(claudeArgs({ mode: 'bypassPermissions' })).toHaveProperty('error');
    expect(claudeArgs({ worktree: '../fuori' })).toHaveProperty('error');
    expect(claudeArgs({ agent: 'tax-advisor', model: 'sonnet' })).toEqual({ args: ['--model', 'sonnet', '--agent', 'tax-advisor'] });
    expect(claudeArgs({ agent: '' })).toEqual({ args: [] });
    for (const agent of ['plugin:reviewer', 'my agent', "it's", '-x', 42]) expect(claudeArgs({ agent })).toEqual({ error: 'invalid agent name' });
  });
});

describe('spawnSession', () => {
  const tmux = new Tmux(which('tmux') ?? 'tmux', join(temp.dir, 'tmux.sock'), join(ROOT, 'config', 'tmux.conf'));
  const log = () => {};

  it('a worktree needs a folder in a git repository', async () => {
    const registry = new Registry();
    const plain = outsideGitDir('spawn');
    expect(await spawnSession({ tmux, registry, claude: '/c', log }, { cwd: plain.dir, worktree: true })).toMatchObject({ ok: false, error: expect.stringContaining('git repository') });
    plain.cleanup();
    registry.dispose();
  });

  it('refuses a folder that is not there, a file, a missing claude, a prompt too long', async () => {
    const registry = new Registry();
    const file = join(temp.dir, 'file.txt');
    writeFileSync(file, 'x');
    expect(await spawnSession({ tmux, registry, claude: '/c', log }, { cwd: join(temp.dir, 'non-c-e') })).toMatchObject({ ok: false, error: expect.stringContaining('does not exist') });
    expect(await spawnSession({ tmux, registry, claude: '/c', log }, { cwd: file })).toMatchObject({ ok: false, error: expect.stringContaining('is not a folder') });
    expect(await spawnSession({ tmux, registry, claude: '/c', log }, { cwd: 'relativa' })).toMatchObject({ ok: false });
    expect(await spawnSession({ tmux, registry, claude: undefined, log }, { cwd: temp.dir })).toMatchObject({ ok: false });
    expect(await spawnSession({ tmux, registry, claude: '/c', log }, { cwd: temp.dir, prompt: 'x'.repeat(20_001) })).toMatchObject({ ok: false });
    expect(registry.agents.size).toBe(0);
    registry.dispose();
  });

  it('starts claude in the folder, in tmux, with the first prompt as one argument, whatever it holds', async () => {
    const home = join(temp.dir, 'home');
    const work = join(temp.dir, 'progetto');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    const out = join(temp.dir, 'argomenti.txt');
    // The fake claude writes what it got: the number of arguments, each one, the folder, the prompt variable.
    const fake = join(temp.dir, 'claude-finto');
    writeFileSync(
      fake,
      `#!/bin/sh\n{ printf '%s\\n' "$#"; for a in "$@"; do printf '[%s]\\n' "$a"; done; pwd; printf 'variabile:%s\\n' "\${FORCHETTA_PROMPT-assente}"; printf 'agente:%s\\n' "$FORCHETTA_AGENT"; } > '${out}'\nsleep 1\n`,
      { mode: 0o755 },
    );
    const registry = new Registry();
    const prompt = `fai "questo"; poi $(rm -rf /) e 'quello'\nseconda riga;`;
    mkdirSync(join(work, '.git'), { recursive: true });
    const result = await spawnSession({ tmux, registry, claude: fake, log, shell: '/bin/bash', env: { PATH: '/usr/bin:/bin', HOME: home }, watchMs: 400 }, { cwd: work, prompt: `-${prompt}`, model: 'haiku', worktree: true });
    expect(result.ok).toBe(true);
    const agentId = (result as { agentId: string }).agentId;
    expect(registry.agents.get(agentId)).toMatchObject({ cwd: work, control: { kind: 'tmux' } });
    for (let round = 0; round < 150; round++) {
      try {
        if (readFileSync(out, 'utf8').includes('agente:')) break;
      } catch {
        // Not yet.
      }
      await sleep(100);
    }
    const lines = readFileSync(out, 'utf8').trimEnd().split('\n');
    // The options first, then "--", then the prompt as one argument, even when it starts with "-".
    expect(lines[0]).toBe('5');
    expect(lines.slice(1, 5)).toEqual(['[--model]', '[haiku]', '[--worktree]', '[--]']);
    expect(lines.slice(5, 7).join('\n')).toBe(`[-${prompt}]`);
    expect(lines.slice(7)).toEqual([work, 'variabile:assente', `agente:${agentId}`]);
    // The env file with the prompt in it is gone before claude starts.
    expect(existsSync(join(paths.runDir, `${agentId}.env`))).toBe(false);
    registry.dispose();
  });

  it('a member of a team gets its system prompt and its name as whole arguments, before the prompt', async () => {
    const out = join(temp.dir, 'membro.txt');
    const fake = join(temp.dir, 'claude-membro');
    writeFileSync(
      fake,
      `#!/bin/sh\n{ printf '%s\\n' "$#"; for a in "$@"; do printf '[%s]\\n' "$a"; done; printf 'variabili:%s|%s\\n' "\${FORCHETTA_SYSTEM_PROMPT-assente}" "\${FORCHETTA_NAME-assente}"; } > '${out}'\nsleep 1\n`,
      { mode: 0o755 },
    );
    const registry = new Registry();
    const system = `You are "tester"; it's $(whoami) and \`date\`\nsecond line`;
    const team = { label: 'tester', group: 'checkout', crew: 'c1', talk: 'twoway' as const };
    const result = await spawnSession(
      { tmux, registry, claude: fake, log, shell: '/bin/bash', env: { PATH: '/usr/bin:/bin', HOME: join(temp.dir, 'home') }, watchMs: 400, teamMcp: { command: '/n/node', args: ['/F/team-mcp.js'] } },
      { cwd: temp.dir, prompt: 'go', model: 'haiku' },
      { system, name: 'tester', team, teamTools: ['team', 'ask_lead'], pluginDir: '/F/var/skills/agents/c1/tester' },
    );
    expect(result.ok).toBe(true);
    // Its place in the team is there before the session says hello.
    expect(registry.agents.get((result as { agentId: string }).agentId)?.team).toEqual(team);
    for (let round = 0; round < 150; round++) {
      try {
        if (readFileSync(out, 'utf8').includes('variabili:')) break;
      } catch {
        // Not yet.
      }
      await sleep(100);
    }
    const lines = readFileSync(out, 'utf8').trimEnd().split('\n');
    const agentId = (result as { agentId: string }).agentId;
    const mcpFile = join(paths.crewMcp, `${agentId}.json`);
    expect(lines[0]).toBe('14');
    expect(lines.slice(1, 4)).toEqual(['[--model]', '[haiku]', '[--append-system-prompt]']);
    expect(lines.slice(4, 6).join('\n')).toBe(`[${system}]`);
    // Its skills, a plugin for this session only; the tools of its team: its MCP configuration, allowed without
    // asking; "--" closes the options that take several values.
    expect(lines.slice(6, 16)).toEqual(['[--name]', '[tester]', '[--plugin-dir]', '[/F/var/skills/agents/c1/tester]', '[--mcp-config]', `[${mcpFile}]`, '[--allowedTools]', '[mcp__forchetta]', '[--]', '[go]']);
    expect(lines[16]).toBe('variabili:assente|assente');
    expect(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers.forchetta.env).toEqual({ FORCHETTA_AGENT: agentId, FORCHETTA_VAR: paths.varDir, FORCHETTA_TEAM_TOOLS: 'team,ask_lead' });
    expect(statSync(mcpFile).mode & 0o777).toBe(0o600);
    rmSync(mcpFile, { force: true });
    registry.dispose();
  });

  it('a claude that ends at once is reported, with the hint for a worktree', async () => {
    const quick = join(temp.dir, 'claude-esce');
    writeFileSync(quick, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    mkdirSync(join(temp.dir, 'repo', '.git'), { recursive: true });
    const registry = new Registry();
    // The pane goes through a login shell, and macOS checks a new script the first time it runs: on a busy Mac
    // that takes seconds. The watch ends as soon as the pane closes, so a long one costs nothing when all is well.
    const result = await spawnSession(
      { tmux, registry, claude: quick, log, shell: '/bin/bash', env: { PATH: '/usr/bin:/bin', HOME: join(temp.dir, 'home') }, watchMs: 15_000 },
      { cwd: join(temp.dir, 'repo'), worktree: true },
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('already trust') });
    registry.dispose();
  });

  it('with no prompt, claude gets no argument', async () => {
    const out = join(temp.dir, 'senza.txt');
    const fake = join(temp.dir, 'claude-senza');
    writeFileSync(fake, `#!/bin/sh\nprintf '%s' "$#" > '${out}'\nsleep 1\n`, { mode: 0o755 });
    const registry = new Registry();
    const result = await spawnSession({ tmux, registry, claude: fake, log, shell: '/bin/bash', env: { PATH: '/usr/bin:/bin', HOME: join(temp.dir, 'home') }, watchMs: 400 }, { cwd: temp.dir, prompt: '   ' });
    expect(result.ok).toBe(true);
    for (let round = 0; round < 150; round++) {
      try {
        if (readFileSync(out, 'utf8') !== '') break;
      } catch {
        // Not yet.
      }
      await sleep(100);
    }
    expect(readFileSync(out, 'utf8')).toBe('0');
    registry.dispose();
  });

  it('a session not in a team gets the tools of templates, only reading allowed; a member that executes only gets none', async () => {
    const out = join(temp.dir, 'modelli.txt');
    const fake = join(temp.dir, 'claude-modelli');
    writeFileSync(fake, `#!/bin/sh\n{ for a in "$@"; do printf '[%s]\\n' "$a"; done; printf 'fine\\n'; } >> '${out}'\nsleep 1\n`, { mode: 0o755 });
    const registry = new Registry();
    const options = { tmux, registry, claude: fake, log, shell: '/bin/bash', env: { PATH: '/usr/bin:/bin', HOME: join(temp.dir, 'home') }, watchMs: 400, teamMcp: { command: '/n/node', args: ['/F/team-mcp.js'] } };
    const plain = await spawnSession(options, { cwd: temp.dir });
    const waitFor = async (count: number) => {
      for (let round = 0; round < 150; round++) {
        try {
          if (readFileSync(out, 'utf8').split('fine').length > count) return;
        } catch {
          // Not yet.
        }
        await sleep(100);
      }
    };
    await waitFor(1);
    const executes = await spawnSession(options, { cwd: temp.dir }, { name: 'writer', teamTools: [] });
    await waitFor(2);
    expect(plain.ok && executes.ok).toBe(true);
    const plainId = (plain as { agentId: string }).agentId;
    const mcpFile = join(paths.crewMcp, `${plainId}.json`);
    const [first, second] = readFileSync(out, 'utf8').split('fine\n');
    expect(first!.trimEnd().split('\n')).toEqual(['[--mcp-config]', `[${mcpFile}]`, '[--allowedTools]', '[mcp__forchetta__list_team_templates]']);
    expect(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers.forchetta.env.FORCHETTA_TEAM_TOOLS).toBe('list_team_templates,save_team_template');
    expect(second!.trimEnd().split('\n')).toEqual(['[--name]', '[writer]']);
    expect(existsSync(join(paths.crewMcp, `${(executes as { agentId: string }).agentId}.json`))).toBe(false);
    rmSync(mcpFile, { force: true });
    registry.dispose();
  });
});
