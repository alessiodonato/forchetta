import type { Agent, ContextInfo } from './agent.ts';

// How full the context of a session is, for the bar of its box and the commands that free it (PLAN.md §44, step 3).
// The bands are what the team of Claude Code advises: past about 40% of the window the answers start to lose focus,
// past 60% it is time to wrap up; on a window of 1M the same happens from 300,000 and 400,000 tokens, whatever the
// share. The shares change in Settings. Before Claude Code compacts by itself, near the end of the window, a /compact
// with the topic of the session keeps what matters: "compact on…" writes it, to read before it goes.

export interface ContextBands {
  soon: number;
  wrap: number;
}

export const CONTEXT_BANDS: ContextBands = { soon: 40, wrap: 60 };
/** On a large window, the tokens past which the same happens, whatever the share. */
export const LARGE_WINDOW_TOKENS: ContextBands = { soon: 300_000, wrap: 400_000 };
/** The shares Settings takes, in whole percents. */
export const BAND_MIN = 5;
export const BAND_MAX = 95;

export type ContextZone = 'ok' | 'soon' | 'wrap';

export function contextZone(context: Pick<ContextInfo, 'percent' | 'tokens'> | undefined, bands: ContextBands = CONTEXT_BANDS): ContextZone {
  if (!context) return 'ok';
  if (context.percent >= bands.wrap || context.tokens >= LARGE_WINDOW_TOKENS.wrap) return 'wrap';
  if (context.percent >= bands.soon || context.tokens >= LARGE_WINDOW_TOKENS.soon) return 'soon';
  return 'ok';
}

/** What the bar of a box says of its band, after its numbers; nothing below the first one. */
export function zoneAdvice(context: Pick<ContextInfo, 'percent' | 'tokens'> | undefined, bands: ContextBands = CONTEXT_BANDS): string | undefined {
  const zone = contextZone(context, bands);
  if (!context || zone === 'ok') return undefined;
  const past = (band: keyof ContextBands): string => (context.percent < bands[band] ? `${(LARGE_WINDOW_TOKENS[band] / 1000).toLocaleString('en-US')}k tokens` : `${bands[band]}%`);
  return zone === 'soon'
    ? `Past ${past('soon')}, answers start to lose focus. A new task wants a new session; to go on with this one, ⋯ › compact on… keeps its topic.`
    : `Past ${past('wrap')}, it is time to wrap up: ⋯ › compact on… keeps the topic, or /clear and start again with a short note.`;
}

/** What a /compact keeps, from what the session is about: its summary by Haiku, else the first line of its last request. */
export function compactFocus(agent: Pick<Agent, 'summary' | 'lastPrompt'>): string {
  const topic = (agent.summary?.source === 'haiku' ? agent.summary.text : undefined) ?? agent.lastPrompt?.split(/\r?\n/).find((line) => line.trim()) ?? '';
  const clean = topic.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const cut = clean.length > 160 ? `${clean.slice(0, 160).replace(/\s+\S*$/, '')}…` : clean;
  return cut ? `Focus on: ${cut}. Drop the dead ends and what is done.` : '';
}

/** The bands as Settings sends them: whole percents from 5 to 95, the first under the second. */
export function cleanBands(soon: unknown, wrap: unknown): ContextBands | { error: string } {
  const number = (value: unknown): number => (typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN);
  const [first, second] = [number(soon), number(wrap)];
  const fine = (value: number): boolean => Number.isInteger(value) && value >= BAND_MIN && value <= BAND_MAX;
  if (!fine(first) || !fine(second) || first >= second) return { error: `the bands of the context: two whole percents from ${BAND_MIN} to ${BAND_MAX}, the first under the second` };
  return { soon: first, wrap: second };
}
