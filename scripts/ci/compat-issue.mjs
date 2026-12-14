// After the nightly end-to-end test with the newest Claude Code (.github/workflows/nightly-claude-code.yml): when it
// failed, an issue says so, one per version of Claude Code, with the label claude-code-compat. One open already for
// that version gets a comment instead: never a second issue. Run by the last job of the workflow:
//
//   node scripts/ci/compat-issue.mjs <folder of the results>
//
// From its environment: MACOS and WINDOWS (how their jobs ended), RUN (the address of the run), REPO (owner/name),
// and GH_TOKEN for gh.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LABEL = 'claude-code-compat';
/** Lines of the log of the daemon in an issue, and their length at most; checks named, at most, for each test. */
const LOG_LINES = 60;
const LINE_MAX = 300;
const CHECKS_MAX = 40;
/** GitHub takes 65 536 characters at most in an issue or a comment: past it, gh fails and nothing is said. */
export const BODY_MAX = 60_000;

/** The version in what `claude --version` prints ("2.1.341 (Claude Code)"); "unknown" when there is none. */
export const versionOf = (text) => /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(String(text ?? ''))?.[0] ?? 'unknown';
export const titleOf = (version) => `Claude Code ${version}: the nightly end-to-end test fails`;

/** The results the tests wrote (--report), in a folder and those under it. */
export function readResults(folder) {
  const found = [];
  const walk = (dir) => {
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.json')) {
        try {
          found.push({ file: name, ...JSON.parse(readFileSync(path, 'utf8')) });
        } catch {
          // Not a result.
        }
      }
    }
  };
  walk(folder);
  return found;
}

/**
 * What failed, by version of Claude Code: each test that failed, with its checks and the end of the log; and each job
 * that failed with no test failed (the installer, the build, a test that never ended), under the version its tests
 * said, or "unknown".
 */
export function failuresOf(results, jobs) {
  const byVersion = new Map();
  const add = (version, entry) => byVersion.set(version, [...(byVersion.get(version) ?? []), entry]);
  for (const result of results) {
    if (result.ok !== false) continue;
    add(versionOf(result.claude), { where: `${result.platform ?? '?'} ${result.arch ?? ''}`.trim(), file: result.file, failed: result.failed ?? [], log: result.log ?? '' });
  }
  for (const [job, outcome] of Object.entries(jobs)) {
    // Cancelled: past its time (a run cancelled by hand does not get here, see the workflow).
    if (outcome !== 'failure' && outcome !== 'cancelled') continue;
    const its = results.filter((result) => result.platform === job);
    if (its.some((result) => result.ok === false)) continue;
    add(versionOf(its[0]?.claude), { where: job, failed: [`the job of ${job} failed before or after its test: see the run`], log: '' });
  }
  return byVersion;
}

const short = (line) => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line);

/**
 * What an issue, or a comment on it, says of a version. Each check that failed in one line (a stack, an output of
 * several lines would break the list); never more than GitHub takes: the logs go first, then the rest is cut.
 */
export function bodyOf(version, entries, run, again = false) {
  const head = again ? `It fails again with Claude Code ${version}: ${run}` : `The nightly end-to-end test of Forchetta fails with Claude Code ${version}.\n\nRun: ${run}`;
  const sections = (withLogs) => {
    const parts = [head];
    for (const entry of entries) {
      const checks = entry.failed.slice(0, CHECKS_MAX).map((line) => `- ${short(String(line).replace(/\s+/g, ' ').trim())}`);
      if (entry.failed.length > CHECKS_MAX) checks.push(`- and ${entry.failed.length - CHECKS_MAX} more: see the run`);
      parts.push(`### ${entry.where}${entry.file ? ` (${entry.file})` : ''}\n\n${checks.join('\n') || '- no check named'}`);
      const log = withLogs ? entry.log.split('\n').slice(-LOG_LINES).map(short).join('\n').trim() : '';
      if (log) parts.push(`<details><summary>The end of the log of the daemon</summary>\n\n~~~text\n${log.replaceAll('~~~', '~ ~ ~')}\n~~~\n\n</details>`);
    }
    return `${parts.join('\n\n')}\n`;
  };
  const whole = sections(true);
  if (whole.length <= BODY_MAX) return whole;
  const checks = sections(false);
  return checks.length <= BODY_MAX ? `${checks}\nThe logs are in the run, too long for here.\n` : `${checks.slice(0, BODY_MAX - 80)}\n\n… cut short: the rest is in the run.\n`;
}

/**
 * The issues: the label first (made, or kept as it is), then for each version a comment on its open issue, or a new
 * one. gh(args, input) answers { status, stdout, stderr }. What was done, in order.
 */
export function report({ results, jobs, run, repo, gh }) {
  const failures = failuresOf(results, jobs);
  if (failures.size === 0) return [];
  const must = (args, input) => {
    const answer = gh(args, input);
    if (answer.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${(answer.stderr || answer.stdout || '').trim()}`);
    return answer.stdout;
  };
  must(['label', 'create', LABEL, '--repo', repo, '--color', 'B60205', '--description', 'The nightly test with the newest Claude Code fails', '--force']);
  const open = JSON.parse(must(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'open', '--json', 'number,title', '--limit', '200']) || '[]');
  const done = [];
  for (const [version, entries] of failures) {
    const title = titleOf(version);
    const found = open.find((issue) => issue.title === title);
    if (found) {
      must(['issue', 'comment', String(found.number), '--repo', repo, '--body-file', '-'], bodyOf(version, entries, run, true));
      done.push({ version, commented: found.number });
    } else {
      must(['issue', 'create', '--repo', repo, '--title', title, '--label', LABEL, '--body-file', '-'], bodyOf(version, entries, run));
      done.push({ version, created: title });
    }
  }
  return done;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2] ?? 'reports';
  const gh = (args, input) => spawnSync('gh', args, { input, encoding: 'utf8' });
  try {
    const done = report({ results: readResults(folder), jobs: { macos: process.env.MACOS ?? '', windows: process.env.WINDOWS ?? '' }, run: process.env.RUN ?? '', repo: process.env.REPO ?? '', gh });
    for (const one of done) console.log(one.created ? `issue opened: ${one.created}` : `comment on #${one.commented} (${one.version})`);
    if (done.length === 0) console.log('nothing failed');
  } catch (error) {
    console.error(String(error));
    process.exit(1);
  }
}
