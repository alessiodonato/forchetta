import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { listCustomAgents, presetAgent, projectFolders, readAgentFile } from '../src/daemon/custom-agents.ts';
import { frontmatter } from '../src/shared/frontmatter.ts';
import { agentsFor, chosenAgent } from '../src/ui/NewSession.tsx';
import { outsideGitDir } from './helpers.ts';

// The agents of .claude/agents a new session can run as: where Claude Code finds them, which ones count, which wins.

const temp = outsideGitDir('custom-agents');
afterAll(() => temp.cleanup());

const agentFile = (dir: string, file: string, head: string): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `---\n${head}\n---\n\nYou are an agent.\n`);
};

describe('the frontmatter', () => {
  it('reads the fields, quoted or in a block, and keeps the text under it', () => {
    const read = frontmatter('---\nname: secretary\ndescription: >\n  Keeps the diary\n  and the mail\ntools: Read, Grep\n---\nYou keep the diary.\n');
    expect([read.field('name'), read.field('description'), read.field('tools'), read.field('model')]).toEqual(['secretary', 'Keeps the diary and the mail', 'Read, Grep', undefined]);
    expect(read.body).toBe('You keep the diary.\n');
    expect(read.found).toBe(true);
    expect(frontmatter('No frontmatter here.')).toMatchObject({ body: 'No frontmatter here.', found: false });
    expect(frontmatter('---\nname: "a \\"b\\""\n---\n').field('name')).toBe('a "b"');
  });
});

describe('an agent file', () => {
  const dir = join(temp.dir, 'files');

  it('counts with a name and a description, as for Claude Code', () => {
    agentFile(dir, 'ok.md', 'name: tax-advisor\ndescription: Answers questions on taxes');
    agentFile(dir, 'no-description.md', 'name: half');
    agentFile(dir, 'no-name.md', 'description: Documentation, not an agent');
    expect(readAgentFile(join(dir, 'ok.md'), 'project')).toEqual({ name: 'tax-advisor', description: 'Answers questions on taxes', scope: 'project', path: join(dir, 'ok.md') });
    expect(readAgentFile(join(dir, 'no-description.md'), 'project')).toBeUndefined();
    expect(readAgentFile(join(dir, 'no-name.md'), 'project')).toBeUndefined();
    expect(readAgentFile(join(dir, 'missing.md'), 'project')).toBeUndefined();
  });

  it('not with a name claude could not take from here', () => {
    agentFile(dir, 'colon.md', 'name: plugin:reviewer\ndescription: x');
    agentFile(dir, 'spaces.md', 'name: my agent\ndescription: x');
    agentFile(dir, 'quote.md', "name: \"it's\"\ndescription: x");
    for (const file of ['colon.md', 'spaces.md', 'quote.md']) expect(readAgentFile(join(dir, file), 'user')).toBeUndefined();
  });
});

describe('the agents of a folder', () => {
  const repo = join(temp.dir, 'repo');
  const app = join(repo, 'packages', 'app');
  const config = join(temp.dir, 'config');

  it('from the folder up to the root of its repository, in subfolders too, then yours; the nearest wins', () => {
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(app, { recursive: true });
    agentFile(join(repo, '.claude', 'agents'), 'secretary.md', 'name: secretary\ndescription: Keeps the diary (repo)');
    agentFile(join(repo, '.claude', 'agents', 'ops'), 'sysadmin.md', 'name: sysadmin\ndescription: Looks after the servers');
    agentFile(join(app, '.claude', 'agents'), 'secretary.md', 'name: secretary\ndescription: Keeps the diary (app)');
    agentFile(join(app, '.claude', 'agents'), 'README.txt', 'name: not-markdown\ndescription: x');
    agentFile(join(config, 'agents'), 'mine.md', 'name: tax-advisor\ndescription: Answers questions on taxes');
    agentFile(join(config, 'agents'), 'shadowed.md', 'name: sysadmin\ndescription: Mine, but the project has one');
    // Above the repository: not Claude Code's for this folder.
    agentFile(join(temp.dir, '.claude', 'agents'), 'outside.md', 'name: outside\ndescription: x');

    expect(projectFolders(app)).toEqual([app, join(repo, 'packages'), repo]);
    const list = listCustomAgents(app, config);
    expect(list.asked).toBe(app);
    expect(list.agents.map((agent) => [agent.name, agent.scope, agent.description])).toEqual([
      ['secretary', 'project', 'Keeps the diary (app)'],
      ['sysadmin', 'project', 'Looks after the servers'],
      ['tax-advisor', 'user', 'Answers questions on taxes'],
    ]);
    expect(list.preset).toBeUndefined();
  });

  it('out of a repository, from every folder above it, as Claude Code does', () => {
    // An office with its agents, and a folder of its own for the work of each.
    const office = join(temp.dir, 'office');
    const tax = join(office, 'tax', 'returns');
    agentFile(join(office, '.claude', 'agents'), 'coordinator.md', 'name: coordinator\ndescription: Hands out the work');
    agentFile(join(office, '.claude', 'agents'), 'tax-advisor.md', 'name: tax-advisor\ndescription: Answers on taxes (office)');
    agentFile(join(office, 'tax', '.claude', 'agents'), 'tax-advisor.md', 'name: tax-advisor\ndescription: Answers on taxes (tax)');
    mkdirSync(tax, { recursive: true });
    const folders = projectFolders(tax);
    expect(folders.slice(0, 3)).toEqual([tax, join(office, 'tax'), office]);
    expect(folders.at(-1)).toBe(dirname(folders.at(-1)!));
    // Other folders above the one of the test can have agents too: only those of the office are looked at here. By name: on
    // Windows the paths can come back with the long names of folders given with short ones (RUNNER~1).
    const found = listCustomAgents(tax, join(temp.dir, 'no-config')).agents.filter((agent) => agent.name === 'coordinator' || agent.name === 'tax-advisor');
    expect(found.map((agent) => [agent.name, agent.description])).toEqual([
      ['coordinator', 'Hands out the work'],
      ['tax-advisor', 'Answers on taxes (tax)'],
    ]);
  });

  it('yours once, when the folder is the one that holds them', () => {
    const home = join(temp.dir, 'home');
    agentFile(join(home, '.claude', 'agents'), 'mine.md', 'name: mine\ndescription: x');
    // On Windows the folder of the test can come with a short name (RUNNER~1), and the folder of the session with the long one.
    expect(listCustomAgents(home, join(home, '.claude')).agents.filter((agent) => agent.name !== 'outside').map((agent) => [agent.name, agent.scope])).toEqual([['mine', 'user']]);
  });

  it('follows a linked folder of agents', () => {
    const shared = join(temp.dir, 'shared-agents');
    agentFile(shared, 'linked.md', 'name: linked\ndescription: x');
    const linked = join(temp.dir, 'linked-project');
    mkdirSync(join(linked, '.claude'), { recursive: true });
    symlinkSync(shared, join(linked, '.claude', 'agents'));
    expect(listCustomAgents(linked, join(temp.dir, 'no-config')).agents.map((agent) => agent.name).filter((name) => name !== 'outside')).toEqual(['linked']);
  });

  it('nothing for a folder that is not there, or not written in full', () => {
    expect(listCustomAgents(join(temp.dir, 'nowhere'), config)).toEqual({ asked: join(temp.dir, 'nowhere'), agents: [] });
    expect(listCustomAgents('relative/path', config)).toEqual({ asked: 'relative/path', agents: [] });
  });

  it('the agent of the settings: local, then of the project, then yours', () => {
    const project = join(temp.dir, 'with-settings');
    const mine = join(temp.dir, 'my-config');
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(mine, { recursive: true });
    expect(presetAgent(project, mine)).toBeUndefined();
    writeFileSync(join(mine, 'settings.json'), JSON.stringify({ agent: 'tax-advisor' }));
    expect(presetAgent(project, mine)).toBe('tax-advisor');
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ agent: 'secretary' }));
    expect(presetAgent(project, mine)).toBe('secretary');
    writeFileSync(join(project, '.claude', 'settings.local.json'), '{ not json');
    expect(presetAgent(project, mine)).toBe('secretary');
    writeFileSync(join(project, '.claude', 'settings.local.json'), JSON.stringify({ agent: 'sysadmin' }));
    expect(listCustomAgents(project, mine).preset).toBe('sysadmin');
  });
});

describe('the menu of the panel', () => {
  const list = { asked: '~/shop', agents: [{ name: 'secretary', description: 'x', scope: 'project' as const, path: '/x/secretary.md' }] };

  it('takes an answer only for the folder written now', () => {
    expect(agentsFor(list, ' ~/shop ')).toBe(list);
    expect(agentsFor(list, '~/shop/api')).toBeUndefined();
    expect(agentsFor(undefined, '~/shop')).toBeUndefined();
  });

  it('forgets a choice that the folder written now does not have', () => {
    expect(chosenAgent(list, 'secretary')).toBe('secretary');
    expect(chosenAgent(list, 'sysadmin')).toBe('');
    expect(chosenAgent(undefined, 'secretary')).toBe('');
    expect(chosenAgent(list, '')).toBe('');
  });
});
