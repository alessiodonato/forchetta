import { randomUUID } from 'node:crypto';
import type { Agent, UsageLimits } from '../shared/agent.ts';
import {
  AUTO_DELIVERABLE,
  AUTO_HISTORY_MAX,
  AUTO_QUEUE_MAX,
  type AutoAuthors,
  type AutoItem,
  authorAllowed,
  type Automation,
  type AutomationSpec,
  type AutomationView,
  autoNote,
  checkedNote,
  GITHUB_NOTE,
  cleanAutomation,
  dateOf,
  everyPullRequest,
  FIVE_HOUR_STOP,
  fieldsOf,
  fillFields,
  GITHUB_EVERY_MS,
  itemLabel,
  lastSlot,
  nextSlot,
  publicPrsError,
  queueItems,
  runName,
  runValues,
  templateFor,
  timeOf,
  WEEK_STOP,
} from '../shared/automation.ts';
import { cleanCrewSpec, CREW_NAME_MAX, type CrewSpec, type CrewTemplate } from '../shared/crew.ts';
import { readDataJson, writeDataJson } from '../shared/data-file.ts';
import type { Crews } from './crews.ts';
import type { GithubItem, GithubResult, ItemRead, ItemResult, RepoRead } from './github.ts';

// The teams that start by themselves (shared/automation.ts): their queues, the run at work, the last runs. Every
// few seconds (tick) each automation that is not paused gets what its schedule or GitHub adds, and when it has no
// run at work and nothing to wait for, its next item starts: a new team from its template, in its folder, with the
// goal sent to its lead. A run is over when its lead delivers; it fails when it costs more than its budget, takes
// longer than its time (not counting the waits for your approval), or its sessions end first. A run delivered is
// stopped (Crews.stop) and, if chosen, its sessions end with /exit. A run that failed, or that you stopped, is
// stopped too, so that nothing more goes to its sessions, but they stay for you to look at (the panel ends them when
// you say), and its automation pauses: nothing more starts until you look. Kept in var/automations.json.

type Log = (message: string, level?: 'info' | 'warn' | 'error') => void;

export interface AutomationsDeps {
  file?: string;
  log: Log;
  crews: Pick<Crews, 'create' | 'request' | 'get' | 'list' | 'stop' | 'costOf' | 'setEnded' | 'archive' | 'markAuto' | 'trusted'>;
  templates: () => readonly CrewTemplate[];
  /** The rules of the repository of a folder, before those of the team (daemon/repo-config.ts). */
  withRepoRules?: (spec: CrewSpec) => CrewSpec;
  agent: (agentId: string) => Agent | undefined;
  /** What a session cost, at API prices (its status line). */
  costOf: (agentId: string) => number;
  limits: () => UsageLimits | undefined;
  /** /exit into the queue of a session (Commander.enqueueExit). */
  exit: (agentId: string) => boolean;
  /** Takes a command back from the queue of a session (Commander.cancel). */
  cancel: (agentId: string, commandId: string) => void;
  isFolder: (dir: string) => boolean;
  /** The issues or pull requests of GitHub; none in the demo. */
  github?: (cwd: string, trigger: Extract<Automation['trigger'], { kind: 'github' }>) => Promise<GithubResult>;
  /** The repository written, or the one of a folder, and whether it is public (gh repo view); none in the demo. */
  githubRepo?: (cwd: string, repo?: string) => Promise<RepoRead>;
  /** One issue or pull request, read on its own from its address (gh api, a GET); none in the demo. */
  githubItem?: (url: string) => Promise<ItemResult>;
  /** A notice of the Mac or the browser; its id is a session, or the automation when no session is its own. */
  notify: (notice: { agentId: string; kind?: 'held'; title: string; body: string }) => void;
  onChange: () => void;
  now?: () => number;
}

export type Result<T extends object = object> = ({ ok: true } & T) | { ok: false; error: string };

export type AutoAction = 'pause' | 'resume' | 'add' | 'cancel' | 'approve' | 'stop' | 'retry' | 'close';
export const AUTO_ACTIONS: readonly AutoAction[] = ['pause', 'resume', 'add', 'cancel', 'approve', 'stop', 'retry', 'close'];
/** How often the automations look at their runs, their schedules and GitHub. */
export const AUTO_TICK_MS = 20_000;

/** The sessions of a run that is over get this long to end before the next run in the same folder starts anyway. */
const CLOSING_HOLD_MS = 10 * 60_000;
/** /exit is asked again of a session still open this long after, up to EXIT_TRIES times. */
const EXIT_AGAIN_MS = 3 * 60_000;
const EXIT_TRIES = 3;
/** The sessions of a run that just started may not be known yet: no "ended" before this. */
const START_GRACE_MS = 60_000;
/** Numbers of GitHub kept as taken, at most. */
const SEEN_MAX = 2000;
/** Issues or pull requests read on their own (gh api), at most, in one look at GitHub: the others in the next. */
const READS_MAX = 20;
/** What the pause of an automation on every new pull request of a public repository says, after the repository. */
const PUBLIC_PAUSE = "without a label, anyone's new pull request would go into the queue";

interface AutomationsFile {
  version: 1;
  automations: Automation[];
}

const usdText = (usd: number): string => `$${usd.toFixed(2)}`;

/** What a look at GitHub is for: the way to start, and the folder (its repository, when none is written). */
function startKey(auto: Pick<Automation, 'trigger' | 'cwd'>): string {
  return `${JSON.stringify(auto.trigger)}\n${auto.cwd}`;
}

/** Whether an issue or pull request has the label of the trigger, if it has one; names of GitHub ignore the case. */
function hasLabel(labels: readonly string[], label: string | undefined): boolean {
  return !label || labels.some((name) => name.toLowerCase() === label.toLowerCase());
}

/** Why an item waits for your approval because of its author: what GitHub shows you of them, in plain words. */
function authorReason(login: string, authors: AutoAuthors | undefined): string {
  return `opened by @${login}, whom GitHub does not show you as an owner, member${authors === 'contributors' ? ', collaborator or past contributor' : ' or collaborator'}`;
}

/** The fields of a run from GitHub, from what was read of its item: the title checked is the title of the goal. */
function githubFields(what: 'issues' | 'prs', read: ItemRead): Record<string, string> {
  return { number: String(read.number), title: read.title, url: read.url, ...(what === 'prs' ? { branch: read.branch ?? '' } : {}) };
}

/** An item of the queue, from its fields. */
function newItem(source: AutoItem['source'], fields: Record<string, string>, now: number, number?: number): AutoItem {
  return { id: randomUUID(), label: itemLabel(source, fields), fields, source, status: 'waiting', addedAt: now, ...(number !== undefined ? { number } : {}) };
}

export class Automations {
  private automations: Automation[] = [];
  /** The look in progress, and the one asked meanwhile: it runs after it, and sees what changed since. */
  private ticking: Promise<void> | undefined;
  private again: Promise<void> | undefined;
  private readonly polling = new Set<string>();
  /** When a run started to wait for your approval, by item: that time does not count against its length. */
  private readonly approvalSince = new Map<string, number>();
  /**
   * The automations on every new pull request whose repository the last look, since this daemon started, saw not
   * public. The others start nothing: after an update, one saved before waits for gh to say, and pauses if public.
   */
  private readonly notPublic = new Set<string>();
  private readonly bornAt: number;
  /** Items of GitHub that gh could not read again before their run: when to try again, and what gh said. */
  private readonly rereadAt = new Map<string, { at: number; error: string }>();
  /** The automations paused at the start whose repository gh was asked about once (checkPaused). */
  private readonly pausedChecked = new Set<string>();
  /**
   * By automation, its items of GitHub held, or out of the queue, one after another before their run: how many were
   * read, and those held. A slow gh reads them over several looks; one notice tells them, when their group ends.
   */
  private readonly heldGroups = new Map<string, { reads: number; held: AutoItem[] }>();

  constructor(private readonly deps: AutomationsDeps) {
    this.bornAt = this.now();
    if (!deps.file) return;
    const raw = readDataJson(deps.file, 'automations', deps.log) as Partial<AutomationsFile> | undefined;
    if (raw && Array.isArray(raw.automations)) {
      this.automations = raw.automations.filter((auto): auto is Automation => typeof auto?.id === 'string' && typeof auto.name === 'string' && Array.isArray(auto.items) && !!auto.trigger);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  list(): readonly Automation[] {
    return this.automations;
  }

  get(id: string): Automation | undefined {
    return this.automations.find((auto) => auto.id === id);
  }

  /** By id, or by name (any case): for `forchetta auto`. */
  find(key: string): Automation | undefined {
    const wanted = key.trim().toLowerCase();
    return this.automations.find((auto) => auto.id === key || auto.name.toLowerCase() === wanted);
  }

  /** What the page shows: every automation, why its next item waits, its next time, what the run at work cost. */
  views(): AutomationView[] {
    const now = this.now();
    return this.automations.map((auto) => {
      const { seen: _seen, ...rest } = auto;
      const running = auto.items.find((item) => item.status === 'running');
      const wait = auto.paused || running ? undefined : this.waitReason(auto, now);
      const next = auto.trigger.kind === 'schedule' && !auto.paused ? nextSlot(auto.trigger, now) : undefined;
      const usd = running?.crewId ? this.deps.crews.costOf(running.crewId, this.deps.costOf) : undefined;
      return { ...rest, items: auto.items.map((item) => ({ ...item })), ...(wait ? { wait } : {}), ...(next ? { nextAt: next } : {}), ...(usd !== undefined ? { usd } : {}) };
    });
  }

  /**
   * A new automation, or a change of one (`id`): checked, with its folder and its name. On every new pull request
   * (no label), gh reads first whether the repository is public: anyone could put a pull request in its queue, so it
   * is refused there, and when gh cannot tell.
   */
  async save(input: unknown, id?: string): Promise<Result<{ id: string }>> {
    const first = this.checked(input, id);
    if ('error' in first) return { ok: false, error: first.error };
    const trigger = first.spec.trigger;
    if (!this.deps.githubRepo || trigger.kind !== 'github' || !everyPullRequest(trigger)) return this.apply(first.spec, first.old);
    let read: RepoRead;
    try {
      read = await this.deps.githubRepo(first.spec.cwd, trigger.repo);
    } catch (error) {
      read = { ok: false, error: String(error) };
    }
    const refused = publicPrsError(trigger, read);
    if (refused) return { ok: false, error: refused };
    // What the wait can change: the automation gone, its name taken.
    const again = this.checked(input, id);
    if ('error' in again) return { ok: false, error: again.error };
    return this.apply(again.spec, again.old);
  }

  /** The checks of an automation that need no gh: its fields, its name, its folder, and that Claude Code trusts it. */
  private checked(input: unknown, id?: string): { spec: AutomationSpec; old?: Automation } | { error: string } {
    const checked = cleanAutomation(input, this.deps.templates());
    if ('error' in checked) return checked;
    const spec = checked.spec;
    const old = id ? this.get(id) : undefined;
    if (id && !old) return { error: 'this automation is gone' };
    if (this.automations.some((auto) => auto !== old && auto.name.toLowerCase() === spec.name.toLowerCase())) return { error: `an automation called "${spec.name}" already exists` };
    if (!this.deps.isFolder(spec.cwd)) return { error: `the folder ${spec.cwd} does not exist` };
    if (!this.deps.crews.trusted(spec.cwd)) {
      return { error: 'Claude Code does not trust this folder yet, and a team that starts by itself has nobody to answer its trust dialog: open the folder once with claude, accept it, then save again' };
    }
    return { spec, ...(old ? { old } : {}) };
  }

  /** An automation checked, kept: a change of one, or a new one. */
  private apply(spec: AutomationSpec, old: Automation | undefined): Result<{ id: string }> {
    const now = this.now();
    if (old) {
      // On GitHub with no repository written, the folder says which repository: another folder is another list.
      const sameStart = JSON.stringify(old.trigger) === JSON.stringify(spec.trigger) && (old.trigger.kind !== 'github' || !!old.trigger.repo || old.cwd === spec.cwd);
      // Items with the fields of another way to start would leave {item} or {number} empty in the goal; those of
      // another list of GitHub are not of this one (the next look takes, once each, those that are).
      if ((!sameStart && old.trigger.kind === 'github') || fieldsOf(old.trigger).join() !== fieldsOf(spec.trigger).join()) {
        const dropped = old.items.filter((item) => item.status === 'waiting' || item.status === 'held').length;
        old.items = old.items.filter((item) => item.status !== 'waiting' && item.status !== 'held');
        if (dropped > 0) this.deps.log(`automation "${old.name}": ${dropped} items of the queue taken out (another way to start)`);
      }
      const authorsBefore = old.authors;
      Object.assign(old, spec);
      if (!spec.values) delete old.values;
      if (!spec.authors) delete old.authors;
      // More people start by themselves now: those held only for their author, and let in now, go back to the queue.
      if (old.authors !== authorsBefore) {
        for (const item of old.items) {
          if (item.status !== 'held' || !item.association || !authorAllowed(item.association, old.authors)) continue;
          item.status = 'waiting';
          delete item.note;
          delete item.association;
        }
      }
      if (!sameStart) {
        // Maybe another repository: whether it is public is read again before anything starts.
        this.notPublic.delete(old.id);
        // Another way to start counts from now: the times already past and the numbers of another list do not.
        old.since = now;
        delete old.seen;
        delete old.poll;
        if (spec.trigger.kind === 'schedule') old.lastSlot = lastSlot(spec.trigger, now);
        else delete old.lastSlot;
      }
      this.deps.log(`automation "${old.name}" changed`);
      this.changed();
      return { ok: true, id: old.id };
    }
    const auto: Automation = { ...spec, id: randomUUID(), createdAt: now, since: now, items: [] };
    if (spec.trigger.kind === 'schedule') {
      const last = lastSlot(spec.trigger, now);
      if (last !== undefined) auto.lastSlot = last;
    }
    this.automations.push(auto);
    this.deps.log(`automation "${auto.name}" created: ${auto.template} in ${auto.cwd}`);
    this.changed();
    // GitHub: a first look now, not in five minutes.
    if (auto.trigger.kind === 'github') this.poll(auto, now, true);
    return { ok: true, id: auto.id };
  }

  /** An automation taken away: not while a run works; the teams of its runs that ended go with it. */
  remove(id: string): Result {
    const auto = this.get(id);
    if (!auto) return { ok: false, error: 'this automation is gone' };
    if (auto.items.some((item) => item.status === 'running')) return { ok: false, error: 'a run is at work: stop it first' };
    for (const item of auto.items) if (item.crewId && this.deps.crews.get(item.crewId)?.endedAt) this.deps.crews.archive(item.crewId);
    this.automations = this.automations.filter((candidate) => candidate !== auto);
    this.notPublic.delete(auto.id);
    // Gone: what it held is not told.
    this.heldGroups.delete(auto.id);
    this.deps.log(`automation "${auto.name}" deleted`);
    this.changed();
    return { ok: true };
  }

  /**
   * pause, resume; add (items of the queue, one per line; for a schedule a run now; for GitHub a look now); cancel an
   * item that waits; stop the run at work (and pause); retry a run that failed or was stopped; close: end the sessions
   * of a run that is over and kept them.
   */
  act(id: string, action: AutoAction, arg?: { text?: string; itemId?: string }): Result<{ added?: number }> | Promise<Result<{ added?: number }>> {
    const auto = this.get(id);
    if (!auto) return { ok: false, error: 'this automation is gone' };
    const now = this.now();
    switch (action) {
      case 'pause':
        if (!auto.paused) auto.paused = { at: now, by: 'you', reason: 'paused by you' };
        this.deps.log(`automation "${auto.name}" paused`);
        break;
      case 'resume':
        if (!auto.paused) return { ok: true };
        if (auto.trigger.kind === 'github' && everyPullRequest(auto.trigger) && this.deps.githubRepo) return this.resumeEveryPr(auto, auto.trigger);
        delete auto.paused;
        // The times that passed while it was paused do not start now.
        if (auto.trigger.kind === 'schedule') auto.lastSlot = lastSlot(auto.trigger, now) ?? auto.lastSlot;
        this.deps.log(`automation "${auto.name}" resumed`);
        if (auto.trigger.kind === 'github') this.poll(auto, now, true);
        break;
      case 'add': {
        if (auto.trigger.kind === 'github') {
          if (auto.paused) return { ok: false, error: 'it is paused: resume it, and it looks at GitHub' };
          this.poll(auto, now, true);
          return { ok: true };
        }
        const waiting = auto.items.filter((item) => item.status === 'waiting').length;
        const fields = auto.trigger.kind === 'queue' ? queueItems(arg?.text ?? '').map((item) => ({ item })) : [{ date: dateOf(now), time: timeOf(now) }];
        if (fields.length === 0) return { ok: false, error: 'write the items, one per line' };
        if (waiting + fields.length > AUTO_QUEUE_MAX) return { ok: false, error: `the queue holds ${AUTO_QUEUE_MAX} items at most: ${AUTO_QUEUE_MAX - waiting} more fit` };
        for (const one of fields) auto.items.push(newItem('you', one, now));
        this.deps.log(`automation "${auto.name}": ${fields.length} ${fields.length === 1 ? 'item' : 'items'} added`);
        this.changed();
        void this.tick();
        return { ok: true, added: fields.length };
      }
      case 'cancel': {
        const item = auto.items.find((candidate) => candidate.id === arg?.itemId);
        if (!item || (item.status !== 'waiting' && item.status !== 'held')) return { ok: false, error: 'this item does not wait in the queue' };
        auto.items = auto.items.filter((candidate) => candidate !== item);
        this.rereadAt.delete(item.id);
        break;
      }
      case 'approve': {
        // What you approve is what the panel shows: the item as it was read when it was held. Nothing is read now:
        // if it changed since, it is held again before its run.
        const item = auto.items.find((candidate) => candidate.id === arg?.itemId);
        if (!item || item.status !== 'held') return { ok: false, error: 'this item does not wait for your approval' };
        item.status = 'waiting';
        item.approvedAt = now;
        delete item.note;
        delete item.association;
        this.deps.log(`automation "${auto.name}": "${item.label}" approved`);
        break;
      }
      case 'stop': {
        const item = auto.items.find((candidate) => candidate.status === 'running');
        if (!item) return { ok: false, error: 'no run is at work' };
        this.finish(auto, item, 'cancelled', 'stopped by you', now);
        auto.paused = { at: now, by: 'you', reason: `you stopped "${item.label}"` };
        break;
      }
      case 'close': {
        const item = auto.items.find((candidate) => candidate.id === arg?.itemId);
        const crew = item?.crewId ? this.deps.crews.get(item.crewId) : undefined;
        if (!item || item.status === 'waiting' || item.status === 'running' || !crew || item.closing === 'done') return { ok: false, error: 'no sessions of this run to end' };
        this.deps.crews.stop(crew.id, item.status === 'done' ? 'its work was delivered' : (item.note ?? 'stopped'), this.deps.cancel, now);
        item.closing = 'asked';
        item.exits = 0;
        this.exitAll(item, now);
        break;
      }
      case 'retry': {
        const item = auto.items.find((candidate) => candidate.id === arg?.itemId);
        if (!item || (item.status !== 'failed' && item.status !== 'cancelled')) return { ok: false, error: 'only a run that failed or was stopped can start again' };
        // From GitHub, only into the list it came from: issues, or pull requests.
        if (item.source === 'github' && (auto.trigger.kind !== 'github' || /\/pull\/\d+\/?$/.test(item.fields.url ?? '') !== (auto.trigger.what === 'prs'))) {
          return { ok: false, error: 'it came from another way to start: it cannot go into this queue again' };
        }
        if (auto.items.filter((candidate) => candidate.status === 'waiting').length >= AUTO_QUEUE_MAX) return { ok: false, error: `the queue holds ${AUTO_QUEUE_MAX} items at most` };
        const again = newItem(item.source, { ...item.fields }, now, item.number);
        // What Forchetta read of it last (or what you approved): a change since then holds it again before its run.
        if (item.snapshot) again.snapshot = { ...item.snapshot };
        auto.items.push(again);
        break;
      }
      default:
        return { ok: false, error: `unknown action: ${String(action)}` };
    }
    this.changed();
    void this.tick();
    return { ok: true };
  }

  /**
   * Resuming an automation on every new pull request: gh reads first whether its repository is public. Public, or
   * gh that cannot tell: it stays paused, and you are told why. Not public: it goes on, and looks at GitHub now.
   */
  private async resumeEveryPr(auto: Automation, trigger: Extract<Automation['trigger'], { kind: 'github' }>): Promise<Result> {
    if (!this.deps.isFolder(auto.cwd)) return { ok: false, error: `the folder ${auto.cwd} does not exist` };
    const before = startKey(auto);
    const was = auto.paused;
    let read: RepoRead;
    try {
      read = await this.deps.githubRepo!(auto.cwd, trigger.repo);
    } catch (error) {
      read = { ok: false, error: String(error) };
    }
    if (!this.automations.includes(auto)) return { ok: false, error: 'this automation is gone' };
    if (startKey(auto) !== before) return { ok: false, error: 'it changed while gh looked: resume it again' };
    if (!auto.paused) return { ok: true };
    // Paused again meanwhile (a run that failed, or stopped): that pause stays, for you to look at.
    if (auto.paused !== was) return { ok: false, error: `it was paused again while gh looked (${auto.paused.reason}): resume it again` };
    const refused = publicPrsError(auto.trigger, read, 'resume');
    if (refused) return { ok: false, error: refused };
    delete auto.paused;
    this.notPublic.add(auto.id);
    this.deps.log(`automation "${auto.name}" resumed`);
    this.poll(auto, this.now(), true);
    this.changed();
    void this.tick();
    return { ok: true };
  }

  /** Paused by Forchetta: its repository is public, and anyone's new pull request would go into its queue. */
  private pausePublic(auto: Automation, repo: string, now: number): void {
    const reason = `${repo} is public: ${PUBLIC_PAUSE}. Edit it in the app and give it a label, then resume`;
    auto.paused = { at: now, by: 'forchetta', reason };
    this.deps.log(`automation "${auto.name}" paused: ${repo} is public`, 'warn');
    this.deps.notify({ agentId: auto.id, title: `${auto.name} is paused`, body: `${reason}.` });
  }

  /**
   * An automation on every new pull request already paused when this daemon started (by you, or after a run that
   * failed), not looked at since: gh says once whether its repository is public, and if it is, the pause says so,
   * with a notice, as for one not paused. Nothing else changes: it stays paused, and Resume reads again.
   */
  private checkPaused(auto: Automation): void {
    const githubRepo = this.deps.githubRepo;
    const paused = auto.paused;
    if (!githubRepo || !paused || auto.trigger.kind !== 'github' || !everyPullRequest(auto.trigger) || this.pausedChecked.has(auto.id)) return;
    if ((auto.poll?.at ?? 0) >= this.bornAt || paused.reason.includes(PUBLIC_PAUSE)) return;
    this.pausedChecked.add(auto.id);
    const start = startKey(auto);
    void githubRepo(auto.cwd, auto.trigger.repo)
      .then((read) => {
        if (!this.automations.includes(auto) || startKey(auto) !== start || auto.paused !== paused || !read.ok || read.visibility !== 'PUBLIC') return;
        const now = this.now();
        auto.poll = { at: now, repo: read.repo };
        this.pausePublic(auto, read.repo, now);
        this.changed();
      })
      .catch(() => undefined);
  }

  /** Every few seconds: the runs at work and those that ended, what the schedules and GitHub add, the next runs. */
  tick(): Promise<void> {
    if (this.ticking) {
      this.again ??= this.ticking.then(() => {
        this.again = undefined;
        return this.tick();
      });
      return this.again;
    }
    this.ticking = this.look().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async look(): Promise<void> {
    try {
      // First the runs at work, and those that end, of every automation: a slow gh below holds up none of them.
      for (const auto of [...this.automations]) {
        const now = this.now();
        const running = auto.items.find((item) => item.status === 'running');
        if (running) this.watch(auto, running, now);
        for (const item of auto.items) {
          if (item.closing === 'asked') this.close(auto, item, now);
          else if (item.closing === 'kept') this.kept(item, now);
        }
      }
      // Then what starts: each automation tries its next item, and more of them only for the time of a tick.
      const until = this.now() + AUTO_TICK_MS;
      for (const auto of [...this.automations]) {
        if (!this.automations.includes(auto)) continue;
        if (auto.paused) this.checkPaused(auto);
        // Paused: the items held one after another until now are told. (A run starts only in the loop below, and that
        // ends their group there.)
        if (auto.paused) {
          this.tellHeld(auto);
          continue;
        }
        this.feed(auto, this.now());
        if (auto.items.some((item) => item.status === 'running')) continue;
        // An item of GitHub held, or out of the queue, before its run: the next one, in the same look (a queue from
        // before an update goes in minutes, not one item each look). Past the time of the tick, the next looks go on
        // with them; the notice for those held waits for the end of the group, or for READS_MAX of them read.
        const group = this.heldGroups.get(auto.id) ?? { reads: 0, held: [] };
        this.heldGroups.set(auto.id, group);
        let more = false;
        for (let n = 0; group.reads < READS_MAX; n++) {
          const next = auto.items.find((item) => item.status === 'waiting');
          if (!next || this.waitReason(auto, this.now())) break;
          if (n > 0 && this.now() >= until) {
            more = true;
            break;
          }
          await this.start(auto, next, this.now());
          group.reads += 1;
          // Approved meanwhile and held again: one item, counted once.
          if (next.status === 'held' && !group.held.includes(next)) group.held.push(next);
          const out = next.status === 'held' || (next.status === 'cancelled' && next.startedAt === undefined);
          if (!out || auto.paused || !this.automations.includes(auto)) break;
        }
        if (!more) this.tellHeld(auto);
      }
    } catch (error) {
      this.deps.log(`automations: ${String(error)}`, 'error');
    }
  }

  /** Why the next item of an automation does not start yet; undefined when it can. */
  private waitReason(auto: Automation, now: number): string | undefined {
    if (!auto.items.some((item) => item.status === 'waiting')) return undefined;
    // Every new pull request: nothing starts until gh said, since this daemon started, that the repository is not public.
    if (this.deps.github && auto.trigger.kind === 'github' && everyPullRequest(auto.trigger) && !this.notPublic.has(auto.id)) {
      const repo = auto.trigger.repo ?? auto.poll?.repo ?? 'the repository';
      return `waits to know whether ${repo} is public${auto.poll?.error ? ` (${auto.poll.error})` : ''}`;
    }
    const next = auto.items.find((item) => item.status === 'waiting');
    const again = next ? this.rereadAt.get(next.id) : undefined;
    if (next && again && again.at > now) return `could not read "${next.label}" on GitHub again (${again.error}): it tries at ${timeOf(again.at)}`;
    for (const other of this.automations) {
      if (other.cwd !== auto.cwd) continue;
      for (const item of other.items) {
        const busy = item.status === 'running' || (item.closing === 'asked' && now - (item.endedAt ?? now) < CLOSING_HOLD_MS);
        if (!busy) continue;
        if (other === auto) return item.status === 'running' ? undefined : `waits for the sessions of "${item.label}" to end`;
        return `waits for "${other.name}", at work in the same folder`;
      }
    }
    const limits = this.deps.limits();
    const five = limits?.fiveHour;
    if (five && five.resetsAt > now && five.percent >= FIVE_HOUR_STOP) return `waits for the 5-hour limit (${Math.round(five.percent)}% used) to reset at ${timeOf(five.resetsAt)}`;
    const week = limits?.sevenDay;
    if (week && week.resetsAt > now && week.percent >= WEEK_STOP) return `waits for the weekly limit (${Math.round(week.percent)}% used) to reset on ${dateOf(week.resetsAt)} at ${timeOf(week.resetsAt)}`;
    return undefined;
  }

  /** What the schedule adds: the last time past, once, unless a run of the schedule still waits. */
  private feed(auto: Automation, now: number): void {
    if (auto.trigger.kind === 'github') {
      this.poll(auto, now, false);
      return;
    }
    if (auto.trigger.kind !== 'schedule') return;
    const slot = lastSlot(auto.trigger, now);
    if (slot === undefined || slot <= (auto.lastSlot ?? 0)) return;
    auto.lastSlot = slot;
    if (!auto.items.some((item) => item.status === 'waiting' && item.source === 'schedule')) {
      auto.items.push(newItem('schedule', { date: dateOf(slot), time: timeOf(slot) }, now));
      this.deps.log(`automation "${auto.name}": the run of ${dateOf(slot)} ${timeOf(slot)} is in the queue`);
    }
    this.changed();
  }

  /** GitHub, every few minutes (or now, `force`): what is new goes into the queue, each number once. */
  private poll(auto: Automation, now: number, force: boolean): void {
    if (auto.trigger.kind !== 'github' || this.polling.has(auto.id)) return;
    // Every new pull request, last looked at before this daemon started: now, for nothing starts until it is known.
    const unknown = everyPullRequest(auto.trigger) && !this.notPublic.has(auto.id) && (auto.poll?.at ?? 0) < this.bornAt;
    if (!force && !unknown && auto.poll && now - auto.poll.at < GITHUB_EVERY_MS) return;
    const github = this.deps.github;
    if (!github || !this.deps.githubItem) {
      if (!auto.poll?.error) {
        auto.poll = { at: now, error: 'GitHub is not checked here' };
        this.changed();
      }
      return;
    }
    const start = startKey(auto);
    this.polling.add(auto.id);
    void github(auto.cwd, auto.trigger)
      .then((result) => this.polled(auto.id, start, result))
      .catch((error: unknown) => this.polled(auto.id, start, { ok: false, error: String(error) }))
      .finally(() => this.polling.delete(auto.id));
  }

  /**
   * What a look at GitHub found. Each new number is read on its own (who opened it, its state and labels, a hash of
   * its text and its last commit) before it goes into the queue: its author lets it start, or it waits for your
   * approval, with a notice.
   */
  private async polled(id: string, start: string, result: GithubResult): Promise<void> {
    const auto = this.get(id);
    // Changed or paused while gh ran: this answer is for another list, or for later.
    if (!auto || auto.trigger.kind !== 'github' || startKey(auto) !== start || auto.paused) return;
    const now = this.now();
    const every = everyPullRequest(auto.trigger);
    if (!result.ok) {
      // Not known now whether it is public: nothing starts until a look says.
      if (every) this.notPublic.delete(auto.id);
      if (auto.poll?.error !== result.error) this.deps.log(`automation "${auto.name}": ${result.error}`, 'warn');
      auto.poll = { at: now, error: result.error };
      this.changed();
      return;
    }
    if (every) {
      if (result.visibility === 'PUBLIC') {
        this.notPublic.delete(auto.id);
        auto.poll = { at: now, repo: result.repo };
        this.pausePublic(auto, result.repo, now);
        this.changed();
        return;
      }
      if (result.visibility !== 'PRIVATE' && result.visibility !== 'INTERNAL') {
        this.notPublic.delete(auto.id);
        auto.poll = { at: now, repo: result.repo, error: `GitHub did not say whether ${result.repo} is public` };
        this.changed();
        return;
      }
      this.notPublic.add(auto.id);
    }
    const seen = new Set(auto.seen ?? []);
    // In the queue or at work already (a list changed while it ran): taken, not queued twice.
    const queued = new Set(auto.items.filter((item) => item.status === 'waiting' || item.status === 'held' || item.status === 'running').map((item) => item.fields.url));
    // A full queue reads nothing: the others are read when it has room.
    const room = Math.min(READS_MAX, AUTO_QUEUE_MAX - auto.items.filter((item) => item.status === 'waiting').length);
    const taken: number[] = [];
    const fresh: GithubItem[] = [];
    for (const found of result.items) {
      if (seen.has(found.number)) continue;
      // Without a label, only the pull requests opened since the automation was saved.
      if ((every && (found.createdAt ?? 0) < auto.since) || queued.has(found.url)) {
        taken.push(found.number);
        continue;
      }
      if (fresh.length >= room) break;
      fresh.push(found);
    }
    const reads: { found: GithubItem; read: ItemResult }[] = [];
    for (const found of fresh) {
      let read: ItemResult;
      try {
        read = await this.deps.githubItem!(found.url);
      } catch (error) {
        read = { ok: false, error: String(error) };
      }
      reads.push({ found, read });
    }
    // Changed or paused while gh read them: for another list, or for later; the next look reads them again.
    if (!this.automations.includes(auto) || startKey(auto) !== start || auto.paused) return;
    const at = this.now();
    for (const number of taken) seen.add(number);
    let added = 0;
    let held = auto.items.filter((item) => item.status === 'held').length;
    let stopped = 0;
    const out: string[] = [];
    let first: string | undefined;
    const errors: string[] = [];
    for (const { found, read } of reads) {
      // Not read: not taken either, read again in the next look.
      if (!read.ok && !read.gone) {
        errors.push(`#${found.number} on GitHub (${read.error})`);
        continue;
      }
      seen.add(found.number);
      // Gone, closed, the label taken off, moved, or an issue that is a pull request now: nothing to start.
      if (!read.ok || !read.open || read.pr || read.number !== found.number || !hasLabel(read.labels, auto.trigger.label)) continue;
      const item = newItem('github', githubFields(auto.trigger.what, read), at, read.number);
      item.snapshot = { hash: read.hash, ...(read.head ? { head: read.head } : {}), at };
      if (!authorAllowed(read.association, auto.authors)) {
        // No room left for what waits for your approval: out for good (its number is taken), and said.
        if (held >= AUTO_QUEUE_MAX) {
          out.push(`"${item.label}"`);
          this.deps.log(`automation "${auto.name}": "${item.label}" left out (@${read.login}, ${read.association}): ${AUTO_QUEUE_MAX} already wait for your approval`, 'warn');
          continue;
        }
        item.status = 'held';
        item.note = authorReason(read.login, auto.authors);
        item.association = read.association;
        held += 1;
        stopped += 1;
        first ??= `"${item.label}": ${item.note}`;
        this.deps.log(`automation "${auto.name}": "${item.label}" waits for your approval (@${read.login}, ${read.association})`);
      } else added += 1;
      auto.items.push(item);
    }
    const error = errors.length > 0 ? `could not read ${errors[0]}${errors.length > 1 ? `, and ${errors.length - 1} more` : ''}` : undefined;
    if (error && auto.poll?.error !== error) this.deps.log(`automation "${auto.name}": ${error}`, 'warn');
    auto.poll = { at: now, repo: result.repo, ...(error ? { error } : {}) };
    auto.seen = [...seen].slice(-SEEN_MAX);
    if (added + stopped > 0) this.deps.log(`automation "${auto.name}": ${added + stopped} new from ${result.repo}`);
    if (stopped > 0 || out.length > 0) this.notifyHeld(auto, stopped, first, out);
    this.changed();
    if (added > 0) void this.tick();
  }

  /**
   * You are told what waits for your approval: how many in all (a notice of an automation takes the place of the one
   * before), the first held now and why; and what was left out for good. A kind of its own: it does not take the
   * place of a pause.
   */
  private notifyHeld(auto: Automation, stopped: number, first: string | undefined, out: readonly string[] = []): void {
    const total = auto.items.filter((item) => item.status === 'held').length;
    const them = out.length > 1 ? 'them' : 'it';
    const left = out.length > 0 ? `${out[0]}${out.length > 1 ? ` and ${out.length - 1} more` : ''} left out for good: ${AUTO_QUEUE_MAX} already wait for your approval, and Forchetta does not read ${them} again. See ${them} on GitHub.` : '';
    const body = [first ? `${first}${stopped > 1 ? `, and ${stopped - 1} more` : ''}.` : '', left].filter(Boolean).join(' ');
    const title = stopped > 0 ? `${auto.name}: ${total} ${total === 1 ? 'waits' : 'wait'} for your approval` : `${auto.name}: ${out.length} left out of the queue`;
    this.deps.notify({ agentId: auto.id, kind: 'held', title, body });
  }

  /**
   * A group of items held one after another before their run has ended (look): one notice for those still held, not
   * approved, taken out or out of the queue since, named by the first of them.
   */
  private tellHeld(auto: Automation): void {
    const group = this.heldGroups.get(auto.id);
    if (!group) return;
    this.heldGroups.delete(auto.id);
    const still = group.held.filter((item) => item.status === 'held' && auto.items.includes(item));
    const first = still[0];
    if (first) this.notifyHeld(auto, still.length, `"${first.label}": ${first.note ?? ''}`);
  }

  /**
   * An item of GitHub read again just before its run, and decided on what it is now. It starts if it is still open,
   * with the label, by an author let in (or approved), and unchanged since Forchetta read it. Closed, without the
   * label, gone, moved, or an issue that is a pull request now: it leaves the queue, with the reason. Changed, or by
   * someone else: held for your approval, with what was read now (what you approve). gh failing: it waits, and is
   * read again later. What was read when it starts; undefined when it does not start now.
   */
  private async reread(auto: Automation, item: AutoItem): Promise<ItemRead | undefined> {
    const before = startKey(auto);
    let read: ItemResult;
    try {
      read = this.deps.githubItem ? await this.deps.githubItem(item.fields.url ?? '') : { ok: false, error: 'GitHub is not checked here' };
    } catch (error) {
      read = { ok: false, error: String(error) };
    }
    // Taken out (× or another way to start), stopped, paused or changed meanwhile: nothing to decide here now.
    if (!this.automations.includes(auto) || auto.paused || !auto.items.includes(item) || item.status !== 'waiting' || startKey(auto) !== before || auto.trigger.kind !== 'github') return undefined;
    const now = this.now();
    if (!read.ok && !read.gone) {
      this.rereadAt.set(item.id, { at: now + GITHUB_EVERY_MS, error: read.error });
      this.deps.onChange();
      return undefined;
    }
    this.rereadAt.delete(item.id);
    const label = auto.trigger.label;
    const out = !read.ok
      ? `not on GitHub any more (${read.error}): deleted, hidden, or out of reach of your gh`
      : item.number !== undefined && read.number !== item.number
        ? `it moved on GitHub, to ${read.url}`
        : !read.open
          ? 'closed on GitHub before it started'
          : read.pr
            ? 'it became a pull request on GitHub, and this automation takes issues'
            : !hasLabel(read.labels, label)
              ? `its label "${label}" was taken off on GitHub`
              : undefined;
    if (out || !read.ok) {
      this.finish(auto, item, 'cancelled', out, now);
      return undefined;
    }
    // The title of the goal and of the panel is the one just checked.
    item.fields = { ...item.fields, ...githubFields(auto.trigger.what, read) };
    item.label = itemLabel('github', item.fields);
    const was = item.snapshot;
    const changed = !was
      ? undefined
      : read.hash !== was.hash
        ? `its title or text changed on GitHub since Forchetta read it at ${timeOf(was.at)}`
        : (read.head ?? '') !== (was.head ?? '')
          ? `new commits on GitHub since Forchetta read it at ${timeOf(was.at)}`
          : undefined;
    // Both, when both: Approve then lets in the change and the author together, and the panel says so.
    const author = item.approvedAt === undefined && !authorAllowed(read.association, auto.authors) ? authorReason(read.login, auto.authors) : undefined;
    const reason = changed && author ? `${changed}, and ${author}` : (changed ?? author);
    if (!reason) return read;
    item.status = 'held';
    item.note = reason;
    item.snapshot = { hash: read.hash, ...(read.head ? { head: read.head } : {}), at: now };
    // Held for its author only: more people let in later can send it back to the queue.
    if (changed) delete item.association;
    else item.association = read.association;
    this.deps.log(`automation "${auto.name}": "${item.label}" waits for your approval: ${reason}`);
    this.changed();
    return undefined;
  }

  /** The next item starts: a team from the template, the goal to its lead. From GitHub, read again first. */
  private async start(auto: Automation, item: AutoItem, asked: number): Promise<void> {
    // An item of GitHub in an automation that starts some other way now: nothing to read, nothing to start.
    if (item.source === 'github' && auto.trigger.kind !== 'github') return this.finish(auto, item, 'cancelled', 'this automation does not start from GitHub any more', asked);
    const read = item.source === 'github' ? await this.reread(auto, item) : undefined;
    if (item.source === 'github' && !read) return;
    const now = read ? this.now() : asked;
    const fail = (why: string): void => {
      item.status = 'running';
      this.finish(auto, item, 'failed', why, now);
    };
    const found = templateFor(this.deps.templates(), auto.template);
    if ('error' in found) return fail(found.error);
    if (!this.deps.isFolder(auto.cwd)) return fail(`the folder ${auto.cwd} does not exist`);
    if (!this.deps.crews.trusted(auto.cwd)) return fail('Claude Code does not trust the folder: open it once with claude and accept its trust dialog');
    const template = found.template;
    const taken = new Set(this.deps.crews.list().map((crew) => crew.name.toLowerCase()));
    const base = runName(auto.name, item.label);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.slice(0, CREW_NAME_MAX - String(n).length - 1).trimEnd()} ${n}`;
    const { builtin: _builtin, modified: _modified, ...fields } = template;
    const checked = cleanCrewSpec({
      ...fields,
      name,
      cwd: auto.cwd,
      budgetUsd: auto.budgetUsd,
      deliverable: template.deliverable?.trim() || AUTO_DELIVERABLE,
      values: runValues(auto, template, item.fields),
    });
    if ('error' in checked) return fail(`the template does not make a team: ${checked.error}`);
    const spec = this.deps.withRepoRules ? this.deps.withRepoRules(checked.spec) : checked.spec;
    // At work from now: no other tick starts it again while its sessions start.
    item.status = 'running';
    item.startedAt = now;
    item.crewName = name;
    this.changed();
    this.deps.log(`automation "${auto.name}": "${item.label}" starts (${name})`);
    let created: Awaited<ReturnType<AutomationsDeps['crews']['create']>>;
    try {
      created = await this.deps.crews.create(spec);
    } catch (error) {
      created = { ok: false, error: String(error) };
    }
    // Stopped by you, or the automation taken away, while its sessions started: the new team stops at once.
    if (item.status !== 'running' || !this.automations.includes(auto)) {
      if (created.ok && created.crewId) {
        item.crewId = created.crewId;
        this.deps.crews.markAuto(created.crewId, { id: auto.id, name: auto.name });
        this.deps.crews.stop(created.crewId, 'stopped by you', this.deps.cancel, this.now());
        item.closing = 'asked';
        item.exits = 0;
        this.exitAll(item, this.now());
        this.changed();
      }
      return;
    }
    if (!created.ok || !created.crewId) return this.finish(auto, item, 'failed', `the team did not start: ${created.error ?? 'no session started'}`, this.now());
    item.crewId = created.crewId;
    if (created.error) item.note = created.error;
    this.deps.crews.markAuto(created.crewId, { id: auto.id, name: auto.name });
    const crew = this.deps.crews.get(created.crewId);
    const lead = crew?.lead.kind === 'claude' ? crew.lead.name : undefined;
    if (!crew || !lead) return this.finish(auto, item, 'failed', 'the team has no Claude lead', this.now());
    const goal = `${fillFields(auto.goal, item.fields)}\n\n${autoNote(auto.name)}${item.source === 'github' ? `\n${GITHUB_NOTE}` : ''}${read ? `\n${checkedNote(read.url, read.head)}` : ''}`;
    const sent = this.deps.crews.request(created.crewId, [lead], goal);
    if (!sent.ok) return this.finish(auto, item, 'failed', `the goal did not reach ${lead}: ${sent.error}`, this.now());
    this.changed();
    // Crews keeps the session of the lead under "lead", whatever its name.
    if (item.source !== 'you') this.deps.notify({ agentId: crew.agents.lead ?? auto.id, title: `${auto.name}: ${item.label}`, body: `A run started by itself (${item.source === 'github' ? 'GitHub' : 'the schedule'}): ${crew.name}.` });
  }

  /** A run at work: delivered, over its budget, over its time, or with its sessions ended. */
  private watch(auto: Automation, item: AutoItem, now: number): void {
    if (!item.crewId) {
      // Started before a restart of the daemon, with no team yet: it never got one.
      if (now - (item.startedAt ?? now) > START_GRACE_MS * 5) this.finish(auto, item, 'failed', 'its team did not start', now);
      return;
    }
    const crew = this.deps.crews.get(item.crewId);
    if (!crew) return this.finish(auto, item, 'failed', 'its team is gone', now);
    item.usd = this.deps.crews.costOf(item.crewId, this.deps.costOf);
    const delivered = (crew.delivered ?? []).filter((one) => one.at >= (item.startedAt ?? 0)).at(-1);
    if (delivered) {
      item.delivered = { summary: delivered.summary, ...(delivered.where ? { where: delivered.where } : {}) };
      return this.finish(auto, item, 'done', undefined, now);
    }
    if (item.usd >= auto.budgetUsd) return this.finish(auto, item, 'failed', `it passed its budget: ≈ ${usdText(item.usd)} of ${usdText(auto.budgetUsd)}`, now);
    // Its length, without the time it waited for your approval.
    const waiting = (crew.requests ?? []).some((request) => request.deliveries.some((delivery) => delivery.status === 'approval'));
    const since = this.approvalSince.get(item.id);
    if (waiting && since === undefined) this.approvalSince.set(item.id, now);
    if (!waiting && since !== undefined) {
      this.approvalSince.delete(item.id);
      item.approvalMs = (item.approvalMs ?? 0) + (now - since);
      this.changed();
    }
    const length = now - (item.startedAt ?? now) - (item.approvalMs ?? 0);
    if (!waiting && length > auto.maxMinutes * 60_000) return this.finish(auto, item, 'failed', `it did not deliver in ${auto.maxMinutes} minutes`, now);
    const sessions = Object.values(crew.agents);
    const ended = sessions.length > 0 && sessions.every((agentId) => this.deps.agent(agentId)?.state === 'ended' || !this.deps.agent(agentId));
    if (ended && now - (item.startedAt ?? now) > START_GRACE_MS) this.finish(auto, item, 'failed', 'its sessions ended before it delivered', now);
  }

  /**
   * A run is over: done, failed or stopped by you. Its team stops and its sessions end (/exit), unless it was
   * delivered and the automation keeps them. A run that failed pauses its automation, and you are told.
   */
  private finish(auto: Automation, item: AutoItem, status: 'done' | 'failed' | 'cancelled', note: string | undefined, now: number): void {
    item.status = status;
    item.endedAt = now;
    this.approvalSince.delete(item.id);
    if (note) item.note = note;
    const crew = item.crewId ? this.deps.crews.get(item.crewId) : undefined;
    if (crew) {
      item.usd = this.deps.crews.costOf(crew.id, this.deps.costOf);
      if (status === 'done' && !auto.endSessions) item.closing = 'kept';
      else {
        // Nothing more goes to its sessions: what they work on they finish, then they wait.
        this.deps.crews.stop(crew.id, status === 'done' ? 'its work was delivered' : (note ?? 'stopped'), this.deps.cancel, now);
        if (status === 'done') {
          item.closing = 'asked';
          item.exits = 0;
          this.exitAll(item, now);
        } else item.closing = 'kept';
      }
    }
    this.deps.log(`automation "${auto.name}": "${item.label}" ${status}${note ? ` (${note})` : ''}${item.usd ? `, ≈ ${usdText(item.usd)}` : ''}`, status === 'failed' ? 'warn' : 'info');
    if (status === 'failed') {
      auto.paused = { at: now, by: 'forchetta', reason: `"${item.label}" failed: ${note ?? 'see its team'}` };
      this.deps.notify({ agentId: crew?.agents.lead ?? auto.id, title: `${auto.name} is paused`, body: `"${item.label}" failed: ${note ?? 'see its team'}. Nothing more starts until you resume it.` });
    }
    this.trim(auto);
    this.changed();
  }

  /** /exit to each session of a run still open. */
  private exitAll(item: AutoItem, now: number): void {
    const crew = item.crewId ? this.deps.crews.get(item.crewId) : undefined;
    if (!crew) return;
    for (const agentId of Object.values(crew.agents)) {
      const agent = this.deps.agent(agentId);
      if (agent && agent.state !== 'ended') this.deps.exit(agentId);
    }
    item.exits = (item.exits ?? 0) + 1;
    item.exitAt = now;
  }

  /** The sessions of a run that is over: all ended, or /exit again for those still open whose /exit did not take. */
  private close(auto: Automation, item: AutoItem, now: number): void {
    const crew = item.crewId ? this.deps.crews.get(item.crewId) : undefined;
    const open = crew ? Object.values(crew.agents).filter((agentId) => { const agent = this.deps.agent(agentId); return agent !== undefined && agent.state !== 'ended'; }) : [];
    if (!crew || open.length === 0) {
      item.closing = 'done';
      if (crew) this.deps.crews.setEnded(crew.id, now);
      this.changed();
      return;
    }
    // A /exit still in a queue (the session at work) or just sent: wait for it.
    const pending = open.some((agentId) => this.deps.agent(agentId)?.commands?.some((command) => command.kind === 'exit' && ['in-coda', 'bloccato', 'inviato'].includes(command.status)));
    if (pending || now - (item.exitAt ?? 0) < EXIT_AGAIN_MS) return;
    if ((item.exits ?? 0) >= EXIT_TRIES) {
      item.closing = 'kept';
      item.note = `${item.note ? `${item.note}. ` : ''}${open.length === 1 ? 'a session' : `${open.length} sessions`} did not end: see ${open.length === 1 ? 'its terminal' : 'their terminals'}`;
      this.deps.log(`automation "${auto.name}": the sessions of "${item.label}" did not end`, 'warn');
      this.changed();
      return;
    }
    this.exitAll(item, now);
    this.changed();
  }

  /** A run stopped whose sessions were kept: once you ended them all, its team leaves the list of the teams. */
  private kept(item: AutoItem, now: number): void {
    const crew = item.crewId ? this.deps.crews.get(item.crewId) : undefined;
    if (!crew?.stoppedAt || crew.endedAt) return;
    const open = Object.values(crew.agents).some((agentId) => {
      const agent = this.deps.agent(agentId);
      return agent !== undefined && agent.state !== 'ended';
    });
    if (open) return;
    item.closing = 'done';
    this.deps.crews.setEnded(crew.id, now);
    this.changed();
  }

  /** The runs that ended, the last ones only: the older go, and their teams leave the daemon when they ended. */
  private trim(auto: Automation): void {
    // Waiting for your approval is in the queue, not a run that ended.
    const over = auto.items.filter((item) => item.status !== 'waiting' && item.status !== 'held' && item.status !== 'running');
    const extra = over.length - AUTO_HISTORY_MAX;
    if (extra <= 0) return;
    const gone = new Set(over.slice(0, extra).filter((item) => item.closing !== 'asked'));
    for (const item of gone) if (item.crewId && this.deps.crews.get(item.crewId)?.endedAt) this.deps.crews.archive(item.crewId);
    auto.items = auto.items.filter((item) => !gone.has(item));
  }

  private changed(): void {
    if (this.deps.file) {
      try {
        writeDataJson(this.deps.file, { version: 1, automations: this.automations } satisfies AutomationsFile);
      } catch (error) {
        this.deps.log(`automations not saved: ${String(error)}`, 'error');
      }
    }
    this.deps.onChange();
  }
}
