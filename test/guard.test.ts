import { describe, expect, it } from 'vitest';
import type { GuardHold } from '../src/shared/agent.ts';
import { changesWorkingTree, gitCommands, Guard, HOLD_AFTER_TURN_MS, hookOutput, shellCommands, targetFile } from '../src/daemon/guard.ts';
import { type Agent, type HookPayload, newAgent } from '../src/daemon/state.ts';
import { MACHINE } from '../src/shared/machine.ts';

// The guard: a session that holds a file in its turn, another that is stopped, and git commands that would change
// the files under another session.

const REPO = '/p/shop';
const OTHER_REPO = '/p/shop-wt';
/** A worktree of a member of a team, under the repository; and a repository on Windows. */
const NESTED = `${REPO}/.claude/worktrees/m`;
const WIN_REPO = 'C:/Users/me/shop';
const REPOS = [NESTED, REPO, OTHER_REPO, WIN_REPO];

function setup(options: { files?: boolean; git?: boolean } = {}) {
  let now = 1_000_000;
  const agents: Agent[] = [];
  const touched: string[] = [];
  const freed: Array<{ waiter: string; files: GuardHold[]; by: string }> = [];
  const writes = new Map<string, Array<{ path: string; at: number; repo?: string }>>();
  const guard = new Guard({
    agents: () => agents,
    repoOf: (dir) => REPOS.find((repo) => dir === repo || dir.startsWith(`${repo}/`)),
    writesOf: (id) => writes.get(id) ?? [],
    enabled: () => ({ files: options.files ?? true, git: options.git ?? true }),
    touch: (agent) => touched.push(agent.id),
    onFree: (waiter, files, by) => freed.push({ waiter: waiter.id, files, by: by.id }),
    now: () => now,
  });
  const add = (id: string, cwd = REPO, state: Agent['state'] = 'working'): Agent => {
    const agent = newAgent({ id, cwd, control: { kind: 'tmux', session: `fk-${id}` }, state }, now);
    agents.push(agent);
    return agent;
  };
  /** A write that went through: what the daemon tells the guard and the conflicts. */
  const write = (agent: Agent, path: string): void => {
    guard.wrote(agent, path);
    writes.set(agent.id, [...(writes.get(agent.id) ?? []), { path, at: now, repo: path.startsWith(REPO) ? REPO : undefined }]);
  };
  const edit = (agent: Agent, file: string, id?: string) =>
    guard.decide(agent, { hook_event_name: 'PreToolUse', session_id: agent.id, tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' }, ...(id ? { tool_use_id: id } : {}) });
  const bash = (agent: Agent, command: string, id?: string) =>
    guard.decide(agent, { hook_event_name: 'PreToolUse', session_id: agent.id, tool_name: 'Bash', tool_input: { command }, ...(id ? { tool_use_id: id } : {}) });
  const event = (agent: Agent, payload: Partial<HookPayload> & { hook_event_name: string }): void => guard.hook(agent, { session_id: agent.id, ...payload });
  return { guard, add, write, edit, bash, event, touched, freed, agents, advance: (ms: number) => (now += ms) };
}

describe('the file of a tool', () => {
  it('is the file it writes, made absolute; nothing for the tools that write none', () => {
    expect(targetFile('Edit', { file_path: 'src/a.ts' }, REPO)).toBe(`${REPO}/src/a.ts`);
    expect(targetFile('Write', { file_path: '/x/../y/b.ts' }, REPO)).toBe('/y/b.ts');
    expect(targetFile('NotebookEdit', { notebook_path: 'n.ipynb' }, REPO)).toBe(`${REPO}/n.ipynb`);
    expect(targetFile('Read', { file_path: 'src/a.ts' }, REPO)).toBeUndefined();
    expect(targetFile('Edit', { file_path: 'a.ts' }, undefined)).toBeUndefined();
  });
});

describe('files', () => {
  it('stops a session from editing a file another one is changing in its turn, and says why to Claude', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    alpha.team = { label: 'billing-api' };
    t.write(alpha, `${REPO}/src/api.ts`);
    const decision = t.edit(beta, `${REPO}/src/api.ts`);
    expect(decision?.decision).toBe('deny');
    expect(decision?.reason).toContain(`"billing-api", another Claude Code session on this ${MACHINE}, is changing src/api.ts`);
    expect(decision?.reason).toContain('You will be told when the file is free.');
    expect(hookOutput(decision!)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision!.reason } });
    // Both boxes say it.
    expect(beta.heldBack).toEqual([{ file: 'src/api.ts', path: `${REPO}/src/api.ts`, with: 'alpha', withName: 'billing-api', since: expect.any(Number) }]);
    expect(alpha.holding).toEqual([{ file: 'src/api.ts', path: `${REPO}/src/api.ts`, with: 'beta', withName: 'shop', since: expect.any(Number) }]);
    expect(t.touched).toEqual(expect.arrayContaining(['alpha', 'beta']));
  });

  it('lets through another file, the same session, and the same file in another worktree', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    const gamma = t.add('gamma', OTHER_REPO);
    t.write(alpha, `${REPO}/src/api.ts`);
    expect(t.edit(beta, `${REPO}/src/other.ts`)).toBeUndefined();
    expect(t.edit(alpha, `${REPO}/src/api.ts`)).toBeUndefined();
    expect(t.edit(gamma, `${OTHER_REPO}/src/api.ts`)).toBeUndefined();
    expect(beta.heldBack).toBeUndefined();
  });

  it('holds the file from the moment the write is let through: of two at the same moment, the second is stopped', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    // Both ask before either has written: alpha is answered first.
    expect(t.edit(alpha, `${REPO}/src/api.ts`, 'a1')).toBeUndefined();
    const decision = t.edit(beta, `${REPO}/src/api.ts`, 'b1');
    expect(decision?.decision).toBe('deny');
    expect(decision?.reason).toContain(`"shop", another Claude Code session on this ${MACHINE}, is changing src/api.ts`);
    expect(beta.heldBack).toEqual([expect.objectContaining({ file: 'src/api.ts', with: 'alpha' })]);
    // The write of alpha goes through: it holds the file as any write, until its turn ends.
    t.write(alpha, `${REPO}/src/api.ts`);
    t.event(alpha, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'a1' });
    expect(t.freed).toEqual([]);
    expect(t.edit(beta, `${REPO}/src/api.ts`, 'b2')?.decision).toBe('deny');
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    expect(t.freed).toEqual([{ waiter: 'beta', by: 'alpha', files: [expect.objectContaining({ file: 'src/api.ts' })] }]);
    expect(t.edit(beta, `${REPO}/src/api.ts`, 'b3')).toBeUndefined();
  });

  it('a write that fails lets go the file it claimed, and the session that waited is told', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.edit(alpha, `${REPO}/a.ts`, 'a1');
    expect(t.edit(beta, `${REPO}/a.ts`, 'b1')?.decision).toBe('deny');
    // Another call of alpha that ends changes nothing.
    t.event(alpha, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'a0' });
    expect(t.edit(beta, `${REPO}/a.ts`, 'b2')?.decision).toBe('deny');
    t.event(alpha, { hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_use_id: 'a1' });
    expect(t.freed).toEqual([{ waiter: 'beta', by: 'alpha', files: [expect.objectContaining({ file: 'a.ts' })] }]);
    expect(beta.heldBack).toBeUndefined();
    expect(t.edit(beta, `${REPO}/a.ts`, 'b3')).toBeUndefined();
  });

  it('a write that fails keeps a file the session already wrote in its turn', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    t.edit(alpha, `${REPO}/a.ts`, 'a2');
    t.event(alpha, { hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_use_id: 'a2' });
    expect(t.edit(beta, `${REPO}/a.ts`, 'b1')?.decision).toBe('deny');
  });

  it('a write stopped claims nothing; one stopped by a later check lets go what it claimed', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    expect(t.edit(beta, `${REPO}/a.ts`, 'b1')?.decision).toBe('deny');
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    // beta was stopped: alpha, in a new turn, is not stopped by it.
    alpha.state = 'working';
    expect(t.edit(alpha, `${REPO}/a.ts`, 'a1')).toBeUndefined();
    // A command of beta let through, then stopped by a check after (a commit: daemon/main.ts).
    const payload = { hook_event_name: 'PreToolUse', session_id: 'beta', tool_name: 'Bash', tool_input: { command: 'echo x > notes.md' }, tool_use_id: 'b2' };
    expect(t.guard.decide(beta, payload)).toBeUndefined();
    expect(t.edit(alpha, `${REPO}/notes.md`, 'a2')?.decision).toBe('deny');
    t.guard.stopped(beta, payload);
    expect(t.edit(alpha, `${REPO}/notes.md`, 'a3')).toBeUndefined();
  });

  it('a claim lasts as a write does: to the end of the turn, two minutes after it between turns', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.edit(alpha, `${REPO}/a.ts`, 'a1');
    t.edit(alpha, `${REPO}/b.ts`, 'a2');
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    expect(t.edit(beta, `${REPO}/a.ts`, 'b1')).toBeUndefined();
    // A subagent in the background, between turns.
    t.edit(alpha, `${REPO}/c.ts`, 'a3');
    expect(t.edit(beta, `${REPO}/c.ts`, 'b2')?.decision).toBe('deny');
    t.advance(HOLD_AFTER_TURN_MS);
    expect(t.edit(beta, `${REPO}/c.ts`, 'b3')).toBeUndefined();
  });

  it('frees the file at the end of the turn, and tells the session that waited', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/api.ts`);
    t.edit(beta, `${REPO}/src/api.ts`);
    // A subagent that stops does not end the turn.
    t.event(alpha, { hook_event_name: 'Stop', agent_id: 'sub-1' });
    expect(t.edit(beta, `${REPO}/src/api.ts`)?.decision).toBe('deny');
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    expect(t.freed).toEqual([{ waiter: 'beta', by: 'alpha', files: [expect.objectContaining({ file: 'src/api.ts', withName: 'shop' })] }]);
    expect(beta.heldBack).toBeUndefined();
    expect(alpha.holding).toBeUndefined();
    expect(t.edit(beta, `${REPO}/src/api.ts`)).toBeUndefined();
  });

  it('frees it on an error, a /clear, the end of the session', () => {
    for (const end of [{ hook_event_name: 'StopFailure' }, { hook_event_name: 'SessionStart', source: 'clear' }, { hook_event_name: 'SessionEnd' }]) {
      const t = setup();
      const alpha = t.add('alpha');
      const beta = t.add('beta');
      t.write(alpha, `${REPO}/a.ts`);
      expect(t.edit(beta, `${REPO}/a.ts`)?.decision).toBe('deny');
      t.event(alpha, end);
      alpha.state = 'idle';
      expect(t.edit(beta, `${REPO}/a.ts`)).toBeUndefined();
    }
  });

  it('between turns, holds a file written in the background for two minutes only', () => {
    const t = setup();
    const alpha = t.add('alpha', REPO, 'idle');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    expect(t.edit(beta, `${REPO}/a.ts`)?.decision).toBe('deny');
    t.advance(HOLD_AFTER_TURN_MS);
    expect(t.edit(beta, `${REPO}/a.ts`)).toBeUndefined();
    expect(beta.heldBack).toBeUndefined();
  });

  it('an ended session holds nothing, and waits for nothing', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    t.edit(beta, `${REPO}/a.ts`);
    beta.state = 'ended';
    t.guard.ended(beta);
    expect(beta.heldBack).toBeUndefined();
    expect(alpha.holding).toBeUndefined();
    const gamma = t.add('gamma');
    alpha.state = 'ended';
    t.guard.ended(alpha);
    expect(t.edit(gamma, `${REPO}/a.ts`)).toBeUndefined();
  });

  it('let through from the box: both go on that file until the turn ends', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    t.edit(beta, `${REPO}/a.ts`);
    expect(t.guard.letThrough('beta', `${REPO}/a.ts`)).toBe(true);
    expect(beta.heldBack?.[0]?.letThrough).toBe(true);
    expect(t.edit(beta, `${REPO}/a.ts`)).toBeUndefined();
    t.write(beta, `${REPO}/a.ts`);
    // More writes of beta, and alpha after beta wrote it last: no stop.
    expect(t.edit(beta, `${REPO}/a.ts`)).toBeUndefined();
    expect(t.edit(alpha, `${REPO}/a.ts`)).toBeUndefined();
    // The end of the turn of alpha closes it, and tells beta nothing more: it went on already.
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    expect(beta.heldBack).toBeUndefined();
    expect(t.guard.letThrough('beta', `${REPO}/a.ts`)).toBe(false);
  });

  it('a session that wrote the file anyway (the hook ran late) no longer waits for it', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    t.edit(beta, `${REPO}/a.ts`);
    t.write(beta, `${REPO}/a.ts`);
    expect(beta.heldBack).toBeUndefined();
    expect(alpha.holding).toBeUndefined();
  });

  it('turned off in the configuration, it says nothing', () => {
    const t = setup({ files: false });
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    expect(t.edit(beta, `${REPO}/a.ts`)).toBeUndefined();
  });
});

describe('files written by a shell command', () => {
  it('stops a command that writes a file another session holds, as an edit would be', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/api.ts`);
    for (const command of ["sed -i '' 's/retry/retries/' src/api.ts", 'echo "export {}" >> src/api.ts', "cat > src/api.ts <<'EOF'\nconst a = 1; // it's > b\nEOF", 'cd src && tee api.ts < /tmp/x']) {
      const decision = t.bash(beta, command);
      expect(decision?.decision, command).toBe('deny');
      expect(decision?.reason).toContain(`this command changes src/api.ts, and "shop", another Claude Code session on this ${MACHINE}, is changing src/api.ts`);
      expect(decision?.reason).toContain('with an edit or with a command');
    }
    expect(beta.heldBack).toEqual([expect.objectContaining({ file: 'src/api.ts', with: 'alpha' })]);
    expect(alpha.holding).toEqual([expect.objectContaining({ file: 'src/api.ts', with: 'beta' })]);
  });

  it('lets through a command that only reads it, writes another file, or a > in quotes', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/api.ts`);
    for (const command of ['cat src/api.ts', "sed -n '1,9p' src/api.ts", "grep '>' src/api.ts", 'echo x > src/other.ts', 'npm test > /tmp/test.log 2>&1']) {
      // npm test gets the note before tests, which stops nothing.
      expect(t.bash(beta, command)?.decision, command).toBeUndefined();
    }
  });

  it('a pattern or a folder taken away counts for the held files it covers', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/api.ts`);
    expect(t.bash(beta, "sed -i '' 's/a/b/' src/*.ts")?.decision).toBe('deny');
    expect(t.bash(beta, 'rm -rf src')?.decision).toBe('deny');
    expect(t.bash(beta, 'mv src/api.ts src/client.ts')?.decision).toBe('deny');
    expect(t.bash(beta, "sed -i '' 's/a/b/' test/*.ts")).toBeUndefined();
    expect(t.bash(beta, 'rm -rf dist')).toBeUndefined();
  });

  it('frees, lets through and turns off like the edits', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/a.ts`);
    expect(t.bash(beta, 'echo x > a.ts')?.decision).toBe('deny');
    expect(t.guard.letThrough('beta', `${REPO}/a.ts`)).toBe(true);
    expect(t.bash(beta, 'echo x > a.ts')).toBeUndefined();
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    expect(t.bash(beta, 'echo x > a.ts')).toBeUndefined();

    const off = setup({ files: false });
    const one = off.add('one');
    const two = off.add('two');
    off.write(one, `${REPO}/a.ts`);
    expect(off.bash(two, 'echo x > a.ts')).toBeUndefined();
  });

  it('a command claims the files it writes before it runs; not those outside the folder, nor a pattern', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    expect(t.bash(alpha, 'npm run gen > src/types.ts 2> /tmp/gen.log', 'a1')).toBeUndefined();
    expect(t.edit(beta, `${REPO}/src/types.ts`, 'b1')?.decision).toBe('deny');
    expect(t.bash(beta, 'echo x >> src/types.ts', 'b2')?.decision).toBe('deny');
    expect(t.bash(beta, 'echo x > /tmp/gen.log', 'b3')).toBeUndefined();
    t.bash(alpha, "sed -i '' 's/a/b/' test/*.ts", 'a2');
    expect(t.edit(beta, `${REPO}/test/a.ts`, 'b4')).toBeUndefined();
    // The command ran: what it wrote is held as any write.
    t.write(alpha, `${REPO}/src/types.ts`);
    t.event(alpha, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'a1' });
    expect(t.edit(beta, `${REPO}/src/types.ts`, 'b5')?.decision).toBe('deny');
  });

  it('a formatter that would rewrite files others hold is stopped, with all of them in one answer', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    const gamma = t.add('gamma');
    gamma.team = { label: 'billing-api' };
    t.write(alpha, `${REPO}/src/api.ts`);
    t.write(alpha, `${REPO}/src/client.ts`);
    t.write(gamma, `${REPO}/test/api.test.ts`);
    const decision = t.bash(beta, 'npx prettier --write .');
    expect(decision?.decision).toBe('deny');
    expect(decision?.reason).toBe(
      `Forchetta: this command would reformat src/api.ts, src/client.ts, test/api.test.ts, and other Claude Code sessions on this ${MACHINE} ("shop", "billing-api") are changing them in the turns they are working on now. ` +
        'Run it only on the files you changed yourself, leaving those files out, or end your turn saying that you are waiting for them. You will be told when they are free.',
    );
    expect(beta.heldBack?.map((hold) => hold.file).sort()).toEqual(['src/api.ts', 'src/client.ts', 'test/api.test.ts']);
    // On its own files, or a folder nobody holds, it goes; a check never stops.
    expect(t.bash(beta, 'npx prettier --write src/other.ts docs')).toBeUndefined();
    expect(t.bash(beta, 'npx prettier --check .')).toBeUndefined();
    expect(t.bash(beta, 'ruff format test')?.reason).toContain(`would reformat test/api.test.ts, and "billing-api", another Claude Code session on this ${MACHINE}, is changing it in the turn it is working on now.`);
    // It claims nothing: what it will rewrite is not known.
    expect(t.bash(beta, 'pnpm format', 'b1')?.decision).toBe('deny');
    alpha.state = 'idle';
    t.event(alpha, { hook_event_name: 'Stop' });
    gamma.state = 'idle';
    t.event(gamma, { hook_event_name: 'Stop' });
    expect(t.bash(beta, 'pnpm format', 'b2')).toBeUndefined();
    expect(t.edit(alpha, `${REPO}/src/api.ts`, 'a1')).toBeUndefined();
  });

  it('a session that wrote the file with a command holds it, and stops the edits of the others', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    // What the daemon does with the PostToolUse of the Bash command of alpha (daemon/main.ts, shellWrittenFiles).
    t.write(alpha, `${REPO}/src/api.ts`);
    expect(t.edit(beta, `${REPO}/src/api.ts`)?.decision).toBe('deny');
  });
});

describe('reading a shell line', () => {
  it('splits it into simple commands, with quotes taken away', () => {
    expect(shellCommands(`cd "my dir" && git commit -m 'a; b' | cat; echo x\\ y`)).toEqual([['cd', 'my dir'], ['git', 'commit', '-m', 'a; b'], ['cat'], ['echo', 'x y']]);
    expect(shellCommands(`echo "open`)).toBeUndefined();
  });

  it('finds every git command, with the folder it runs in', () => {
    expect(gitCommands('git checkout main', REPO)).toEqual([{ sub: 'checkout', args: ['main'], dir: REPO, text: 'git checkout main' }]);
    expect(gitCommands('cd sub && GIT_TRACE=1 git -C ../other --no-pager stash', REPO)).toEqual([{ sub: 'stash', args: [], dir: '/p/shop/other', text: 'git stash' }]);
    expect(gitCommands('git --work-tree=/q status && /usr/bin/git pull', REPO).map((command) => [command.sub, command.dir])).toEqual([
      ['status', '/q'],
      ['pull', REPO],
    ]);
    expect(gitCommands('npm test && echo git checkout', REPO)).toEqual([]);
  });

  it('knows which git commands change the files of the folder', () => {
    const changes = (line: string): boolean => gitCommands(line, REPO).some(changesWorkingTree);
    for (const line of ['git checkout main', 'git checkout -- src/a.ts', 'git switch dev', 'git reset --hard', 'git stash', 'git stash pop', 'git clean -fd', 'git restore a.ts', 'git pull', 'git rebase main', 'git merge dev', 'git cherry-pick abc'])
      expect([line, changes(line)]).toEqual([line, true]);
    for (const line of ['git status', 'git log', 'git diff', 'git commit -m x', 'git checkout -b new', 'git switch -c new', 'git reset', 'git reset --soft HEAD~1', 'git stash list', 'git clean -n', 'git restore --staged a.ts', 'git push', 'git fetch'])
      expect([line, changes(line)]).toEqual([line, false]);
  });
});

describe('git', () => {
  it('reads the git of a here-document for a shell, not the one in a text; and the git after a text with an apostrophe', () => {
    const t = setup();
    t.add('alpha');
    const beta = t.add('beta');
    expect(t.bash(beta, "cat > notes.md <<'EOF'\nThen run\ngit checkout main\nEOF")).toBeUndefined();
    expect(t.bash(beta, "git commit -m \"$(cat <<'EOF'\nUndo it with\ngit reset --hard\nEOF\n)\"")).toBeUndefined();
    expect(t.bash(beta, "bash <<'EOF'\ngit checkout main\nEOF")?.decision).toBe('ask');
    expect(t.bash(beta, "cat > notes.md <<'EOF'\nit's done\nEOF\ngit checkout main")?.decision).toBe('ask');
  });

  it('asks before a git command that changes the files under another session', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta', REPO, 'idle');
    alpha.team = { label: 'billing-api' };
    t.write(alpha, `${REPO}/src/api.ts`);
    t.advance(4 * 60_000);
    const decision = t.bash(beta, 'git stash && git checkout main');
    expect(decision?.decision).toBe('ask');
    expect(decision?.reason).toBe('Forchetta: "billing-api", another Claude Code session, works in this same folder (it changed src/api.ts 4 min ago). "git stash" changes the files under it.');
  });

  it('asks too when the other one works there now and wrote nothing yet', () => {
    const t = setup();
    t.add('alpha');
    const beta = t.add('beta');
    expect(t.bash(beta, 'git reset --hard')?.reason).toContain('(it is working there now)');
  });

  it('says nothing for a git that changes no file, another folder, a session idle there for an hour, or when turned off', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta', OTHER_REPO);
    t.write(alpha, `${REPO}/a.ts`);
    expect(t.bash(beta, 'git checkout main')).toBeUndefined();
    expect(t.bash(beta, `git -C ${REPO} log`)).toBeUndefined();
    expect(t.bash(beta, `git -C ${REPO} checkout main`)?.decision).toBe('ask');
    alpha.state = 'idle';
    t.advance(60 * 60_000);
    expect(t.bash(beta, `git -C ${REPO} checkout main`)).toBeUndefined();

    const off = setup({ git: false });
    off.add('alpha');
    expect(off.bash(off.add('beta'), 'git reset --hard')).toBeUndefined();
  });
});

describe('what a command could change unseen (the measurement of daemon/unseen.ts)', () => {
  it('heldIn: the files other live sessions hold in a folder, with their holder, at most so many', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/a.ts`);
    t.write(alpha, `${REPO}/src/b.ts`);
    t.write(alpha, `${OTHER_REPO}/c.ts`);
    t.write(beta, `${REPO}/src/own.ts`);
    expect(t.guard.heldIn(REPO, beta, 10).map((one) => [one.file, one.holder.id])).toEqual([
      [`${REPO}/src/a.ts`, 'alpha'],
      [`${REPO}/src/b.ts`, 'alpha'],
    ]);
    expect(t.guard.heldIn(REPO, beta, 1)).toHaveLength(1);
    // Out of its turn, a file stays held only for a while.
    alpha.state = 'idle';
    t.advance(HOLD_AFTER_TURN_MS + 1);
    expect(t.guard.heldIn(REPO, beta, 10)).toEqual([]);
  });

  it('heldIn: also a write let through that has not run yet; not the files of another working tree under the folder', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    const member = t.add('member', NESTED);
    expect(t.edit(alpha, `${REPO}/src/claimed.ts`, 'toolu_c')).toBeUndefined();
    t.write(member, `${NESTED}/src/a.ts`);
    expect(t.guard.heldIn(REPO, beta, 10).map((one) => [one.file, one.holder.id])).toEqual([[`${REPO}/src/claimed.ts`, 'alpha']]);
    expect(t.guard.heldIn(NESTED, beta, 10).map((one) => one.file)).toEqual([`${NESTED}/src/a.ts`]);
  });

  it('heldIn in a folder that is no repository: its own files, not those of a repository under it; / and Windows', () => {
    const t = setup();
    const alpha = t.add('alpha', '/p');
    const beta = t.add('beta', '/p');
    t.write(alpha, '/p/notes.txt');
    t.write(alpha, `${REPO}/src/a.ts`);
    t.write(alpha, `${WIN_REPO}/src/b.ts`);
    expect(t.guard.heldIn('/p', beta, 10).map((one) => one.file)).toEqual(['/p/notes.txt']);
    expect(t.guard.heldIn('/', beta, 10).map((one) => one.file)).toEqual(['/p/notes.txt']);
    expect(t.guard.heldIn(WIN_REPO, beta, 10).map((one) => one.file)).toEqual([`${WIN_REPO}/src/b.ts`]);
  });

  it('wroteSince: the write of a session you let through on a file another one holds', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/a.ts`);
    const since = t.advance(1000);
    expect(t.edit(beta, `${REPO}/src/a.ts`, 'toolu_1')?.decision).toBe('deny');
    expect(t.guard.wroteSince(`${REPO}/src/a.ts`, since)).toBe(false);
    expect(t.guard.letThrough('beta', `${REPO}/src/a.ts`)).toBe(true);
    expect(t.edit(beta, `${REPO}/src/a.ts`, 'toolu_2')).toBeUndefined();
    expect(t.guard.wroteSince(`${REPO}/src/a.ts`, since)).toBe(true);
  });

  it('wroteSince: a write seen since a time, by anyone, or one let through that has not run yet', () => {
    const t = setup();
    const alpha = t.add('alpha');
    const beta = t.add('beta');
    t.write(alpha, `${REPO}/src/a.ts`);
    const since = t.advance(1000);
    expect(t.guard.wroteSince(`${REPO}/src/a.ts`, since)).toBe(false);
    t.write(alpha, `${REPO}/src/a.ts`);
    expect(t.guard.wroteSince(`${REPO}/src/a.ts`, since)).toBe(true);
    // Let through and not run yet: it explains a change too, whenever it was let through.
    expect(t.edit(beta, `${REPO}/src/new.ts`, 'toolu_1')).toBeUndefined();
    expect(t.guard.wroteSince(`${REPO}/src/new.ts`, t.advance(5000))).toBe(true);
    expect(t.guard.wroteSince(`${REPO}/src/none.ts`, 0)).toBe(false);
    // Its turn ended, the file is free: the write seen is still known.
    t.event(alpha, { hook_event_name: 'Stop' });
    expect(t.guard.heldIn(REPO, beta, 10)).toEqual([]);
    expect(t.guard.wroteSince(`${REPO}/src/a.ts`, since)).toBe(true);
  });
});
