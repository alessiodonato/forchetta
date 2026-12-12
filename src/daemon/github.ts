import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { delimiter, dirname } from '../shared/fspath.ts';
import type { AutoTrigger } from '../shared/automation.ts';

// GitHub for the automations (shared/automation.ts): the open issues with a label, or the pull requests, of a
// repository, read with the GitHub CLI of this Mac (`gh`), logged in as you. Forchetta only reads: it never writes
// on GitHub; a team writes there if its goal says so, with your gh, as any session would. The calls name the host of
// the repository when gh said it, so that a gh logged in on github.com and on a GitHub Enterprise reads the same one.

export interface GithubItem {
  number: number;
  title: string;
  url: string;
  /** The branch of a pull request. */
  branch?: string;
  createdAt?: number;
}

/** Who can see a repository: everyone, the people of the repository, or everyone in its enterprise. */
export type Visibility = 'PUBLIC' | 'PRIVATE' | 'INTERNAL';

/** A repository as gh views it: owner/name, the host it is on, and who can see it, when GitHub said. */
export type RepoRead = { ok: true; repo: string; host: string; visibility?: Visibility } | { ok: false; error: string };

/** What a look at GitHub found; with the visibility of the repository, for pull requests without a label. */
export type GithubResult = { ok: true; repo: string; visibility?: Visibility; items: GithubItem[] } | { ok: false; error: string };

/** An issue or a pull request read on its own (REST), to check it before a run. */
export interface ItemRead {
  number: number;
  /** Its address on GitHub, and its title as the panel shows it. */
  url: string;
  title: string;
  /** sha256 of its title and text as written: a change shows as another hash. */
  hash: string;
  /** The last commit of a pull request, and its branch. */
  head?: string;
  branch?: string;
  /** Who opened it, and what GitHub says they are to the repository (author_association). */
  login: string;
  association: string;
  open: boolean;
  labels: string[];
  /** An issue that is a pull request now. */
  pr: boolean;
}

/** One item read, or why not; `gone` when GitHub answered that it is not there (HTTP 404 or 410). */
export type ItemResult = ({ ok: true } & ItemRead) | { ok: false; error: string; gone?: boolean };

/** One run of gh: its output, or why there is none. */
export type GhRun = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const GH_TIMEOUT_MS = 30_000;
const LIMIT = '100';
const VISIBILITIES: readonly string[] = ['PUBLIC', 'PRIVATE', 'INTERNAL'];

/** gh run as a program of its own, not through a shell, with no prompt and no color. */
export function ghRunner(gh: string): GhRun {
  return (args, cwd) =>
    new Promise((resolve) => {
      execFile(
        gh,
        args,
        {
          cwd,
          timeout: GH_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, PATH: [dirname(gh), process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'].join(delimiter), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: 'cat' },
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0;
          resolve({ code, stdout: String(stdout), stderr: error && !stderr ? String(error.message) : String(stderr) });
        },
      );
    });
}

/** The last line gh wrote on stderr, with what to do when it says how. */
function ghError(stderr: string): string {
  const line =
    stderr
      .trim()
      .split('\n')
      .map((text) => text.trim())
      .filter(Boolean)
      .at(-1) ?? 'gh failed';
  if (/auth login|not logged|authentication/i.test(stderr)) return 'gh is not logged in: run gh auth login in a terminal';
  if (/none of the git remotes|no git remotes|not a git repository/i.test(stderr)) return 'the folder has no GitHub remote: write the repository as owner/name';
  return `gh: ${line.replace(/^gh:\s*/i, '').slice(0, 200)}`;
}

/** The host of an address on GitHub, like github.com. */
function hostOf(url: string): string | undefined {
  try {
    const { protocol, host } = new URL(url);
    return /^https?:$/.test(protocol) && host ? host : undefined;
  } catch {
    return undefined;
  }
}

/** The repository named, or the one of a folder (from its git remote): owner/name, its host, who can see it. */
export async function repoView(run: GhRun, cwd: string, repo?: string): Promise<RepoRead> {
  const result = await run(['repo', 'view', ...(repo ? [repo] : []), '--json', 'nameWithOwner,visibility,url'], cwd);
  if (result.code !== 0) return { ok: false, error: ghError(result.stderr) };
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // Said below: no repository.
  }
  const name = typeof raw.nameWithOwner === 'string' ? raw.nameWithOwner : '';
  const host = typeof raw.url === 'string' ? hostOf(raw.url) : undefined;
  if (!/^[^/\s]+\/[^/\s]+$/.test(name) || !host) return { ok: false, error: repo ? `gh did not say where ${repo} is` : 'gh did not say the repository of the folder' };
  const visibility = typeof raw.visibility === 'string' && VISIBILITIES.includes(raw.visibility) ? (raw.visibility as Visibility) : undefined;
  return { ok: true, repo: name, host, ...(visibility ? { visibility } : {}) };
}

/** A title as the panel keeps it: one line, 160 characters at most. */
const oneLine = (title: string): string => title.replace(/\s+/g, ' ').trim().slice(0, 160);

/** The items gh listed, as JSON: those well formed. */
export function parseItems(stdout: string): GithubItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const items: GithubItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (!Number.isInteger(item.number) || (item.number as number) <= 0 || typeof item.title !== 'string' || typeof item.url !== 'string') continue;
    const created = typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : Number.NaN;
    items.push({
      number: item.number as number,
      title: oneLine(item.title),
      url: item.url.slice(0, 500),
      ...(typeof item.headRefName === 'string' ? { branch: item.headRefName.slice(0, 200) } : {}),
      ...(Number.isFinite(created) ? { createdAt: created } : {}),
    });
  }
  return items.sort((a, b) => a.number - b.number);
}

/**
 * The open issues with the label, or the pull requests, of the repository of a trigger (or of its folder). Pull
 * requests without a label start for anyone who opens one, so for them the visibility is read first, also of a
 * repository written in the trigger; a public one lists nothing.
 */
export async function githubItems(run: GhRun, cwd: string, trigger: Extract<AutoTrigger, { kind: 'github' }>): Promise<GithubResult> {
  const everyPr = trigger.what === 'prs' && !trigger.label;
  let repo = trigger.repo ?? '';
  let where = repo;
  let visibility: Visibility | undefined;
  if (!repo || everyPr) {
    const found = await repoView(run, cwd, trigger.repo);
    if (!found.ok) return found;
    repo = found.repo;
    where = `${found.host}/${found.repo}`;
    visibility = found.visibility;
    if (everyPr && !visibility) return { ok: false, error: `GitHub did not say whether ${repo} is public` };
    if (everyPr && visibility === 'PUBLIC') return { ok: true, repo, visibility, items: [] };
  }
  const args =
    trigger.what === 'issues'
      ? ['issue', 'list', '--repo', where, '--state', 'open', '--label', trigger.label ?? '', '--json', 'number,title,url,createdAt', '--limit', LIMIT]
      : ['pr', 'list', '--repo', where, '--state', 'open', ...(trigger.label ? ['--label', trigger.label] : []), '--json', 'number,title,url,headRefName,createdAt', '--limit', LIMIT];
  const result = await run(args, cwd);
  if (result.code !== 0) return { ok: false, error: ghError(result.stderr) };
  return { ok: true, repo, ...(everyPr && visibility ? { visibility } : {}), items: parseItems(result.stdout) };
}

/** Where an issue or a pull request is, from its address: host, owner/name, the REST kind and the number. */
export function itemPlace(url: string): { host: string; repo: string; kind: 'issues' | 'pulls'; number: number } | undefined {
  const match = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/(issues|pull)\/([1-9]\d{0,9})\/?$/.exec(url);
  if (!match) return undefined;
  return { host: match[1]!, repo: match[2]!, kind: match[3] === 'pull' ? 'pulls' : 'issues', number: Number(match[4]) };
}

/**
 * One issue or pull request, read on its own with the REST API, from its address: who opened it and what they are to
 * the repository, whether it is open, its labels, and a hash of its title and text (and the last commit of a pull
 * request) to tell later whether it changed. Always an explicit GET: with -f or -F, gh api would send a POST.
 */
export async function githubItem(run: GhRun, cwd: string, url: string): Promise<ItemResult> {
  const place = itemPlace(url);
  if (!place) return { ok: false, gone: true, error: 'Forchetta cannot tell where it is on GitHub' };
  const result = await run(['api', '--hostname', place.host, '--method', 'GET', `repos/${place.repo}/${place.kind}/${place.number}`], cwd);
  if (result.code !== 0) return { ok: false, error: ghError(result.stderr), ...(/\bHTTP (404|410)\b/.test(result.stderr) ? { gone: true } : {}) };
  let raw: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    raw = undefined;
  }
  const user = raw?.user && typeof raw.user === 'object' ? (raw.user as Record<string, unknown>) : undefined;
  const head = raw?.head && typeof raw.head === 'object' ? (raw.head as Record<string, unknown>) : undefined;
  const login = user?.login;
  const sha = head?.sha;
  if (!raw || !Number.isInteger(raw.number) || typeof raw.title !== 'string' || typeof raw.html_url !== 'string' || typeof login !== 'string' || typeof raw.author_association !== 'string' || (place.kind === 'pulls' && typeof sha !== 'string')) {
    return { ok: false, error: `GitHub did not answer as expected for #${place.number}` };
  }
  const body = typeof raw.body === 'string' ? raw.body : '';
  const labels = (Array.isArray(raw.labels) ? (raw.labels as unknown[]) : [])
    .map((label) => (label && typeof label === 'object' ? (label as { name?: unknown }).name : label))
    .filter((name): name is string => typeof name === 'string');
  return {
    ok: true,
    number: raw.number as number,
    url: raw.html_url.slice(0, 500),
    title: oneLine(raw.title),
    hash: createHash('sha256').update(JSON.stringify([raw.title, body])).digest('hex'),
    ...(typeof sha === 'string' ? { head: sha } : {}),
    ...(typeof head?.ref === 'string' ? { branch: head.ref.slice(0, 200) } : {}),
    login,
    association: raw.author_association,
    open: raw.state === 'open',
    labels,
    pr: place.kind === 'issues' && raw.pull_request !== undefined && raw.pull_request !== null,
  };
}
