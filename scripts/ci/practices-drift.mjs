// Each week, what the rules of the best practices rest on (src/shared/practices.ts, PLAN.md §44) against what Claude
// Code says of itself (.github/workflows/practices-drift.yml): the lines of its changelog after PRACTICES_CHECKED that
// name what a rule reads, and the keys of the settings that the rules read that its schema no longer has. They go in an
// issue with the label practices-drift, one for each newest version, never twice. The maintainer reads them against the
// official documentation, changes the rules where they must, and moves PRACTICES_CHECKED. Nothing reaches the sessions
// of anyone without a release.
//
//   node --experimental-strip-types scripts/ci/practices-drift.mjs [--dry-run]
//
// From its environment: REPO (owner/name), RUN (the address of the run) and GH_TOKEN for gh. --dry-run prints the issue
// instead of opening it.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRACTICE_MODES, PRACTICE_SETTINGS, PRACTICE_WATCH, PRACTICES_CHECKED } from '../../src/shared/practices.ts';
import { compareVersions } from '../../src/shared/system.ts';

export const LABEL = 'practices-drift';
export const CHANGELOG = 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md';
export const SCHEMA = 'https://json.schemastore.org/claude-code-settings.json';
/** GitHub takes 65 536 characters at most in an issue: past it, gh fails and nothing is said. */
const BODY_MAX = 60_000;
const LINE_MAX = 400;

/** The versions of the changelog with their lines, as it writes them: newest first. */
export function changelogEntries(text) {
  const entries = [];
  for (const line of String(text).split(/\r?\n/)) {
    const head = /^##\s+(\d+\.\d+\.\d+)\b/.exec(line);
    if (head) entries.push({ version: head[1], lines: [] });
    else if (entries.length > 0 && /^\s*[-*]\s+\S/.test(line)) entries.at(-1).lines.push(line.replace(/^\s*[-*]\s+/, '').trim());
  }
  return entries;
}

/** The lines of the versions after `from` that name what a rule rests on, with those rules: newest first. */
export function watchedLines(entries, from, watch = PRACTICE_WATCH) {
  const found = [];
  for (const entry of entries) {
    if (compareVersions(entry.version, from) <= 0) continue;
    for (const line of entry.lines) {
      const rules = [...new Set(watch.filter((item) => item.pattern.test(line)).flatMap((item) => item.rules))];
      if (rules.length > 0) found.push({ version: entry.version, rules, line });
    }
  }
  return found;
}

/** A node of the schema, with its $ref followed (only those inside the schema). */
function follow(schema, node) {
  let current = node;
  for (let hops = 0; current && typeof current === 'object' && typeof current.$ref === 'string' && hops < 20; hops++) {
    if (!current.$ref.startsWith('#/')) return undefined;
    current = current.$ref
      .slice(2)
      .split('/')
      .reduce((at, part) => (at && typeof at === 'object' ? at[part.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined), schema);
  }
  return current;
}

/** What the rules read that the schema of the settings does not have: keys, and values of permissions.defaultMode. */
export function schemaGaps(schema, keys = PRACTICE_SETTINGS, modes = PRACTICE_MODES) {
  const gaps = [];
  for (const key of keys) {
    let node = follow(schema, schema);
    for (const part of key.split('.')) node = follow(schema, node?.properties?.[part]);
    if (!node) gaps.push(`\`${key}\` is not in the schema`);
  }
  const mode = follow(schema, follow(schema, follow(schema, schema)?.properties?.permissions)?.properties?.defaultMode);
  if (mode && Array.isArray(mode.enum)) for (const value of modes) if (!mode.enum.includes(value)) gaps.push(`\`permissions.defaultMode\` no longer allows \`${value}\``);
  return gaps;
}

export const titleOf = (version) => `Best practices: Claude Code ${version} changed what the rules rest on`;
const versionOf = (title) => /Claude Code (\d+\.\d+\.\d+)/.exec(String(title))?.[1];

const short = (line) => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line);

export function bodyOf({ lines, gaps, from, run }) {
  const parts = [`Claude Code changed what the rules of the best practices rest on (\`src/shared/practices.ts\`), after ${from}.`];
  const versions = [...new Set(lines.map((item) => item.version))];
  for (const version of versions) {
    const its = lines.filter((item) => item.version === version).map((item) => `- ${item.rules.map((rule) => `\`${rule}\``).join(', ')}: ${short(item.line.replace(/\s+/g, ' '))}`);
    parts.push(`### ${version}\n\n${its.join('\n')}`);
  }
  if (gaps.length > 0) parts.push(`### The schema of the settings\n\n${gaps.map((gap) => `- ${gap}: ${SCHEMA} (it can lag behind Claude Code)`).join('\n')}`);
  parts.push('Read them against the official documentation (https://code.claude.com/docs), change the rules where they must, and move `PRACTICES_CHECKED` to the newest version read.');
  if (run) parts.push(`Run: ${run}`);
  const body = `${parts.join('\n\n')}\n`;
  return body.length <= BODY_MAX ? body : `${body.slice(0, BODY_MAX - 80)}\n\n… cut short: the rest is in the changelog.\n`;
}

/**
 * The issue to open, or nothing: after PRACTICES_CHECKED, or after the newest version an issue of the label already
 * named (open or closed: a closed one was read); one issue for each newest version.
 */
export function driftIssue({ entries, schema, issues, checked = PRACTICES_CHECKED, run = '' }) {
  const reported = issues
    .map((issue) => versionOf(issue.title))
    .filter(Boolean)
    .sort(compareVersions)
    .at(-1);
  const from = reported && compareVersions(reported, checked) > 0 ? reported : checked;
  const lines = watchedLines(entries, from);
  const gaps = schema ? schemaGaps(schema) : [];
  if (lines.length === 0 && gaps.length === 0) return undefined;
  const newest = lines[0]?.version ?? entries[0]?.version ?? checked;
  const title = titleOf(newest);
  if (issues.some((issue) => issue.title === title)) return undefined;
  return { title, body: bodyOf({ lines, gaps, from, run }) };
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'forchetta-ci' } });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.text();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes('--dry-run');
  const repo = process.env.REPO ?? '';
  const gh = (args, input) => spawnSync('gh', args, { input, encoding: 'utf8' });
  const must = (args, input) => {
    const answer = gh(args, input);
    if (answer.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${(answer.stderr || answer.stdout || '').trim()}`);
    return answer.stdout;
  };
  try {
    const entries = changelogEntries(await fetchText(CHANGELOG));
    if (entries.length === 0) throw new Error('the changelog of Claude Code has no version: has its format changed?');
    // The schema can be away for a while: then only the changelog counts this week.
    const schema = await fetchText(SCHEMA).then(JSON.parse, (error) => {
      console.error(`the schema of the settings could not be read: ${String(error)}`);
      return undefined;
    });
    const issues = dry ? [] : JSON.parse(must(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'all', '--json', 'number,title', '--limit', '200']) || '[]');
    const issue = driftIssue({ entries, schema, issues, run: process.env.RUN ?? '' });
    if (!issue) console.log(`nothing changed for the rules after ${PRACTICES_CHECKED} (newest: ${entries[0].version})`);
    else if (dry) console.log(`${issue.title}\n\n${issue.body}`);
    else {
      must(['label', 'create', LABEL, '--repo', repo, '--color', '5319E7', '--description', 'Claude Code changed what the best practices of Forchetta rest on', '--force']);
      must(['issue', 'create', '--repo', repo, '--title', issue.title, '--label', LABEL, '--body-file', '-'], issue.body);
      console.log(`issue opened: ${issue.title}`);
    }
  } catch (error) {
    console.error(String(error));
    process.exit(1);
  }
}
