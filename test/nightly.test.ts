import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { bodyOf, failuresOf, LABEL, readResults, report, titleOf, versionOf } from '../scripts/ci/compat-issue.mjs';
import { ROOT } from '../src/shared/paths.ts';
import { tempDir } from './helpers.ts';

// The nightly test with the newest Claude Code: its workflow, and the issue it opens when it fails.

const yaml = readFileSync(join(ROOT, '.github', 'workflows', 'nightly-claude-code.yml'), 'utf8');
/** The lines of the workflow that are not comments. */
const code = yaml.split('\n').filter((line) => !/^\s*#/.test(line));
/** The part of a job, up to the next job. */
const job = (name: string): string => {
  const start = code.findIndex((line) => line === `  ${name}:`);
  const end = code.findIndex((line, index) => index > start && /^ {2}[a-z]/.test(line));
  return code.slice(start, end < 0 ? undefined : end).join('\n');
};

describe('the nightly workflow', () => {
  it('runs each night at a minute that is not round, and by hand with a version', () => {
    const cron = /cron: '(\d+) (\d+) \* \* \*'/.exec(yaml);
    expect(cron).not.toBeNull();
    expect(Number(cron![1]) % 5).not.toBe(0);
    expect(yaml).toContain('workflow_dispatch:');
    expect(yaml).toMatch(/inputs:\n\s+version:[\s\S]*default: latest/);
  });

  it('reads only, and only its last job writes issues; no secret', () => {
    expect(yaml).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(code.filter((line) => /write/.test(line))).toEqual(['      issues: write']);
    expect(job('report')).toContain('issues: write');
    expect(yaml).not.toMatch(/secrets\./);
    expect(yaml).toMatch(/concurrency:\n\s+group: nightly-claude-code\n\s+cancel-in-progress: false/);
  });

  it('actions at a commit, no credentials kept, and nothing of the outside written into a script', () => {
    const uses = code.filter((line) => line.includes('uses:'));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d/);
    expect(code.filter((line) => line.includes('actions/checkout@')).length).toBe(code.filter((line) => line.includes('persist-credentials: false')).length);
    // ${{ }} only where a value goes, never in the lines of a script.
    for (const line of code.filter((one) => one.includes('${{'))) expect(line).toMatch(/^ +(?:VERSION|GH_TOKEN|REPO|RUN|MACOS|WINDOWS): \$\{\{/);
    for (const line of code.filter((one) => /^\s+run: /.test(one))) expect(line).not.toContain('${{');
  });

  it('installs Claude Code with the installer of Anthropic, says its version, and runs the test on both', () => {
    const macos = job('macos');
    const windows = job('windows');
    expect(macos).toContain('runs-on: macos-latest');
    expect(macos).toContain('curl -fsSL https://claude.ai/install.sh | bash -s "$VERSION"');
    expect(macos).toContain('"$HOME/.local/bin" >> "$GITHUB_PATH"');
    expect(macos).toMatch(/claude --version.*GITHUB_STEP_SUMMARY/);
    expect(macos).toContain('node scripts/dev/posix-e2e.mjs --report e2e-macos.json');
    expect(windows).toContain('runs-on: windows-latest');
    expect(windows).toContain('& ([scriptblock]::Create((irm https://claude.ai/install.ps1))) $env:VERSION');
    expect(windows).toContain('$env:GITHUB_PATH');
    expect(windows).toContain('GITHUB_STEP_SUMMARY');
    expect(windows).toContain('node scripts/dev/windows-e2e.mjs --report e2e-windows-git-bash.json');
    expect(windows).toContain('node scripts/dev/windows-e2e.mjs --report e2e-windows-powershell.json');
    // The version to try is checked before it goes to an installer.
    expect(macos).toContain('[[ "$VERSION" =~ ^(latest|stable|[0-9]+\\.[0-9]+\\.[0-9]+)$ ]]');
    expect(windows).toContain("-notmatch '^(latest|stable|\\d+\\.\\d+\\.\\d+)$'");
  });

  it('the issue only when a test failed, from its results', () => {
    const last = job('report');
    expect(last).toContain('needs: [macos, windows]');
    expect(last).toContain("if: always() && (needs.macos.result == 'failure' || needs.windows.result == 'failure')");
    expect(last).toContain('node scripts/ci/compat-issue.mjs reports');
  });
});

describe('the issue of a version that fails', () => {
  const temp = tempDir('nightly');
  afterAll(() => temp.cleanup());
  const failed = (platform: string, claude = '2.1.341 (Claude Code)', patch: Record<string, unknown> = {}) => ({ file: `e2e-${platform}.json`, platform, arch: 'arm64', claude, ok: false, failed: ['the guard stops it — no heldBack'], log: 'one\ntwo', ...patch });
  type Call = { args: string[]; input?: string };
  /** A gh of a test: what it was asked, and the open issues it lists. */
  const fakeGh = (open: { number: number; title: string }[] = []) => {
    const calls: Call[] = [];
    const gh = (args: string[], input?: string) => {
      calls.push({ args, ...(input !== undefined ? { input } : {}) });
      return { status: 0, stdout: args[0] === 'issue' && args[1] === 'list' ? JSON.stringify(open) : '', stderr: '' };
    };
    return { gh, calls };
  };
  const run = 'https://github.com/o/r/actions/runs/1';

  it('the version of Claude Code, and the title of its issue', () => {
    expect(versionOf('2.1.341 (Claude Code)')).toBe('2.1.341');
    expect(versionOf('')).toBe('unknown');
    expect(titleOf('2.1.341')).toBe('Claude Code 2.1.341: the nightly end-to-end test fails');
  });

  it('nothing failed: no issue, and gh is not asked', () => {
    const { gh, calls } = fakeGh();
    expect(report({ results: [{ ...failed('macos'), ok: true }], jobs: { macos: 'success', windows: 'success' }, run, repo: 'o/r', gh })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('a new version that fails: its label, then one issue for the version, with both platforms', () => {
    const { gh, calls } = fakeGh();
    const done = report({ results: [failed('macos'), failed('windows')], jobs: { macos: 'failure', windows: 'failure' }, run, repo: 'o/r', gh });
    expect(done).toEqual([{ version: '2.1.341', created: 'Claude Code 2.1.341: the nightly end-to-end test fails' }]);
    expect(calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual(['label create', 'issue list', 'issue create']);
    expect(calls[0]!.args).toEqual(['label', 'create', LABEL, '--repo', 'o/r', '--color', 'B60205', '--description', 'The nightly test with the newest Claude Code fails', '--force']);
    expect(calls[2]!.args).toEqual(['issue', 'create', '--repo', 'o/r', '--title', 'Claude Code 2.1.341: the nightly end-to-end test fails', '--label', LABEL, '--body-file', '-']);
    const body = calls[2]!.input!;
    expect(body).toContain(run);
    expect(body).toContain('### macos arm64 (e2e-macos.json)');
    expect(body).toContain('### windows arm64 (e2e-windows.json)');
    expect(body).toContain('- the guard stops it — no heldBack');
    expect(body).toContain('~~~text\none\ntwo\n~~~');
  });

  it('one open for the version: a comment on it, never a second issue', () => {
    const { gh, calls } = fakeGh([{ number: 12, title: 'Claude Code 2.1.341: the nightly end-to-end test fails' }, { number: 9, title: 'Claude Code 2.1.330: the nightly end-to-end test fails' }]);
    const done = report({ results: [failed('macos')], jobs: { macos: 'failure', windows: 'success' }, run, repo: 'o/r', gh });
    expect(done).toEqual([{ version: '2.1.341', commented: 12 }]);
    expect(calls.map((call) => call.args.slice(0, 3).join(' '))).toEqual(['label create claude-code-compat', 'issue list --repo', 'issue comment 12']);
    expect(calls[2]!.input).toMatch(/^It fails again with Claude Code 2\.1\.341: https/);
  });

  it('two versions (an update between two jobs): two issues; a job that failed with no result: unknown', () => {
    const { gh, calls } = fakeGh();
    const done = report({ results: [failed('macos', '2.1.342 (Claude Code)')], jobs: { macos: 'failure', windows: 'failure' }, run, repo: 'o/r', gh });
    expect(done.map((one) => one.version)).toEqual(['2.1.342', 'unknown']);
    expect(calls.filter((call) => call.args[1] === 'create' && call.args[0] === 'issue').map((call) => call.input)).toEqual([expect.stringContaining('### macos'), expect.stringContaining('the job of windows failed before or after its test')]);
  });

  it('a gh that fails stops it, and says why', () => {
    const gh = (args: string[]) => (args[0] === 'label' ? { status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible by integration' } : { status: 0, stdout: '[]', stderr: '' });
    expect(() => report({ results: [failed('macos')], jobs: { macos: 'failure', windows: 'success' }, run, repo: 'o/r', gh })).toThrow('gh label create: HTTP 403: Resource not accessible by integration');
  });

  it('reads the results of the jobs from their folders; long lines and fences come short', () => {
    const folder = join(temp.dir, 'reports');
    mkdirSync(join(folder, 'e2e-macos'), { recursive: true });
    writeFileSync(join(folder, 'e2e-macos', 'e2e-macos.json'), JSON.stringify(failed('macos')));
    writeFileSync(join(folder, 'e2e-macos', 'notes.txt'), 'not a result');
    writeFileSync(join(folder, 'broken.json'), '{');
    expect(readResults(folder)).toEqual([failed('macos')]);
    expect(failuresOf(readResults(folder), { macos: 'failure' }).get('2.1.341')).toHaveLength(1);
    const body = bodyOf('2.1.341', [{ where: 'macos', failed: ['x'], log: `${'y'.repeat(400)}\n~~~ a fence` }], run);
    expect(body).toContain(`${'y'.repeat(300)}…`);
    expect(body).toContain('~ ~ ~ a fence');
  });
});
