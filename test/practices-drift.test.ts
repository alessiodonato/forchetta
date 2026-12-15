import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bodyOf, changelogEntries, driftIssue, schemaGaps, titleOf, watchedLines } from '../scripts/ci/practices-drift.mjs';
import { ROOT } from '../src/shared/paths.ts';
import { checkPractices, PRACTICE_IDS, PRACTICE_WATCH, PRACTICES_CHECKED, type PracticeSnapshot } from '../src/shared/practices.ts';

// The rules of the best practices against what Claude Code says of itself, each week (PLAN.md §44, step 2): the
// lines of its changelog after the version they were checked with, and its schema of the settings.

const yaml = readFileSync(join(ROOT, '.github', 'workflows', 'practices-drift.yml'), 'utf8');
const code = yaml.split('\n').filter((line) => !/^\s*#/.test(line));

const CHANGELOG = `# Changelog

## 2.1.350

- Fixed relative deny permission rules such as \`Read(./.env)\` no longer covering the project after a \`cd\`
- Self-hosted runner: hook scripts need \`defaultMode: 0755\`
- [VSCode] Changed edits to \`.env\` files in the new look

## 2.1.349

- Changed CLAUDE.md in parent directories to load only up to the repository root
- Improved \`/skill-doctor\` columns
- Removed \`/fewer-permission-prompts\`; use \`/permissions\` instead

## 2.1.348

- Fixed \`.claude/settings.local.json\` not being ignored globally by git

## 2.1.347

- Changed (breaking) when CLAUDE.md files load
`;

const SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: {
    permissions: { $ref: '#/definitions/permissions' },
    skillListingMaxDescChars: { type: 'number' },
  },
  definitions: {
    permissions: {
      type: 'object',
      properties: {
        allow: { type: 'array' },
        deny: { type: 'array' },
        ask: { type: 'array' },
        defaultMode: { $ref: '#/definitions/mode' },
      },
    },
    mode: { enum: ['default', 'plan', 'auto', 'bypassPermissions'] },
  },
};

describe('the workflow', () => {
  it('runs once a week at a minute that is not round, and by hand', () => {
    const cron = /cron: '(\d+) (\d+) \* \* (\d)'/.exec(yaml);
    expect(cron).not.toBeNull();
    expect(Number(cron![1]) % 5).not.toBe(0);
    expect(yaml).toContain('workflow_dispatch:');
  });

  it('reads only, writes only issues, keeps no credentials, uses actions at a commit and no secret', () => {
    expect(yaml).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(code.filter((line) => /write/.test(line))).toEqual(['      issues: write']);
    expect(yaml).not.toMatch(/secrets\./);
    const uses = code.filter((line) => line.includes('uses:'));
    expect(uses.length).toBe(2);
    for (const line of uses) expect(line).toMatch(/uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d/);
    expect(yaml).toContain('persist-credentials: false');
    expect(yaml).toContain('run: node --experimental-strip-types scripts/ci/practices-drift.mjs');
  });
});

describe('the catalog', () => {
  it('names every rule it has, and says for each what in the changelog concerns it', () => {
    const wrong: PracticeSnapshot = {
      git: true,
      memory: [{ path: 'CLAUDE.md', scope: 'project', lines: 300, text: '' }],
      rules: [{ path: '.claude/rules/a.md', scope: 'project', lines: 250, scoped: false }],
      settings: [
        { path: '.claude/settings.json', scope: 'project', allow: ['Write(src/**)'], deny: [], ask: [], defaultMode: 'auto', skillListingMaxDescChars: 10 },
        { path: '~/.claude/settings.json', scope: 'user', allow: [], deny: [], ask: [], defaultMode: 'bypassPermissions' },
      ],
      mcp: { path: '.mcp.json', servers: [{ name: 'api', secrets: ['env.API_KEY'] }] },
      skills: [{ path: '.claude/skills/a/SKILL.md', scope: 'project', name: 'a', chars: 50 }],
      agents: [{ path: '.claude/agents/r.md', scope: 'project', name: 'r', tools: false }],
      envFiles: ['.env'],
      notIgnored: ['CLAUDE.local.md'],
      testCommands: ['npm test'],
    };
    const empty: PracticeSnapshot = { ...wrong, memory: [], rules: [], settings: [], mcp: undefined, skills: [], agents: [], envFiles: [], notIgnored: [], testCommands: [] };
    const found = new Set([...checkPractices(wrong), ...checkPractices(empty)].map((finding) => finding.id));
    expect([...found, 'tips'].sort()).toEqual([...PRACTICE_IDS].sort());
    expect([...new Set(PRACTICE_WATCH.flatMap((watch) => watch.rules))].sort()).toEqual([...PRACTICE_IDS].sort());
  });
});

describe('the changelog', () => {
  it('its versions with their lines, newest first', () => {
    const entries = changelogEntries(CHANGELOG);
    expect(entries.map((entry) => entry.version)).toEqual(['2.1.350', '2.1.349', '2.1.348', '2.1.347']);
    expect(entries[1]!.lines).toHaveLength(3);
  });

  it('the lines after a version that name what a rule rests on, not the ones that only share a word', () => {
    const found = watchedLines(changelogEntries(CHANGELOG), '2.1.347');
    expect(found.map((item) => `${item.version} ${item.rules.join(',')}`)).toEqual([
      '2.1.350 env-readable',
      '2.1.349 claude-md-long,claude-md-missing,test-command',
      '2.1.349 tips',
      '2.1.348 local-in-git',
    ]);
    // A mode of a file, an edit in VS Code, the columns of a command: not about the rules.
    for (const line of ['defaultMode: 0755', 'edits to `.env`', '`/skill-doctor` columns']) expect(found.some((item) => item.line.includes(line))).toBe(false);
    expect(watchedLines(changelogEntries(CHANGELOG), '2.1.350')).toEqual([]);
  });
});

describe('the schema of the settings', () => {
  it('has every key the rules read, following its $ref; and the modes they name', () => {
    expect(schemaGaps(SCHEMA)).toEqual([]);
    const without: { properties: Record<string, unknown>; definitions: { mode: { enum: string[] } } } = structuredClone(SCHEMA);
    delete without.properties.skillListingMaxDescChars;
    without.definitions.mode.enum = ['default', 'plan', 'auto'];
    expect(schemaGaps(without)).toEqual(['`skillListingMaxDescChars` is not in the schema', '`permissions.defaultMode` no longer allows `bypassPermissions`']);
  });
});

describe('the issue', () => {
  const entries = changelogEntries(CHANGELOG);

  it('nothing after the version the rules were checked with: none', () => {
    expect(driftIssue({ entries, schema: SCHEMA, issues: [], checked: '2.1.350' })).toBeUndefined();
  });

  it('lines after it: one issue for the newest version, by version, with the rules, the run and what to do', () => {
    const issue = driftIssue({ entries, schema: SCHEMA, issues: [], checked: '2.1.347', run: 'https://github.com/o/r/actions/runs/1' });
    expect(issue?.title).toBe(titleOf('2.1.350'));
    expect(issue?.body).toContain('after 2.1.347');
    expect(issue?.body.indexOf('### 2.1.350')).toBeLessThan(issue!.body.indexOf('### 2.1.348'));
    expect(issue?.body).toContain('- `local-in-git`: Fixed `.claude/settings.local.json` not being ignored globally by git');
    expect(issue?.body).toContain('move `PRACTICES_CHECKED`');
    expect(issue?.body).toContain('Run: https://github.com/o/r/actions/runs/1');
  });

  it('never twice for a version, open or closed; and only what came after the newest one reported', () => {
    expect(driftIssue({ entries, schema: SCHEMA, issues: [{ title: titleOf('2.1.350') }], checked: '2.1.347' })).toBeUndefined();
    const after = driftIssue({ entries, schema: SCHEMA, issues: [{ title: titleOf('2.1.348') }], checked: '2.1.347' });
    expect(after?.body).toContain('after 2.1.348');
    expect(after?.body).not.toContain('### 2.1.348');
  });

  it('a key gone from the schema: an issue even with no line, once for the newest version', () => {
    const without = { ...SCHEMA, properties: { permissions: SCHEMA.properties.permissions } };
    const issue = driftIssue({ entries, schema: without, issues: [], checked: '2.1.350' });
    expect(issue?.title).toBe(titleOf('2.1.350'));
    expect(issue?.body).toContain('`skillListingMaxDescChars` is not in the schema');
    expect(driftIssue({ entries, schema: without, issues: [{ title: titleOf('2.1.350') }], checked: '2.1.350' })).toBeUndefined();
    // No schema this week (it could not be read): only the changelog counts.
    expect(driftIssue({ entries, schema: undefined, issues: [], checked: '2.1.350' })).toBeUndefined();
  });

  it('never longer than GitHub takes', () => {
    const lines = Array.from({ length: 400 }, (_, index) => ({ version: '2.1.350', rules: ['tips'], line: `line ${index} ${'x'.repeat(390)}` }));
    expect(bodyOf({ lines, gaps: [], from: '2.1.347' }).length).toBeLessThanOrEqual(60_000);
  });

  it('starts from the version the catalog was checked with', () => {
    expect(PRACTICES_CHECKED).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
