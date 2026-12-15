import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from '../src/shared/config.ts';
import { CONTEXT_BANDS, cleanBands, compactFocus, contextZone, zoneAdvice } from '../src/shared/context.ts';
import { cleanSettings } from '../src/shared/system.ts';
import { tempDir } from './helpers.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The context of a session at the right moment (PLAN.md §44, step 3): the bands of its bar, and /compact with what
// it keeps, written from what the session is about.

const at = (percent: number, tokens = percent * 2000) => ({ percent, tokens });

describe('the bands of the context', () => {
  it('past 40% wrap up soon, past 60% now; the shares as Settings has them', () => {
    expect([39, 40, 59, 60, 100].map((percent) => contextZone(at(percent)))).toEqual(['ok', 'soon', 'soon', 'wrap', 'wrap']);
    expect(contextZone(undefined)).toBe('ok');
    expect([29, 30, 49, 50].map((percent) => contextZone(at(percent), { soon: 30, wrap: 50 }))).toEqual(['ok', 'soon', 'soon', 'wrap']);
  });

  it('on a window of 1M, from 300,000 and 400,000 tokens, whatever the share', () => {
    expect(contextZone({ percent: 29, tokens: 290_000 })).toBe('ok');
    expect(contextZone({ percent: 30, tokens: 300_000 })).toBe('soon');
    expect(contextZone({ percent: 40, tokens: 400_000 })).toBe('wrap');
  });

  it('what the bar says of its band: the band it passed, and what to do', () => {
    expect(zoneAdvice(at(30))).toBeUndefined();
    expect(zoneAdvice(at(45))).toMatch(/^Past 40%, answers start to lose focus\. A new task wants a new session; .*⋯ › compact on…/);
    expect(zoneAdvice(at(70))).toMatch(/^Past 60%, it is time to wrap up: ⋯ › compact on… keeps the topic, or \/clear/);
    expect(zoneAdvice({ percent: 31, tokens: 310_000 })).toMatch(/^Past 300k tokens/);
    expect(zoneAdvice({ percent: 41, tokens: 410_000 })).toMatch(/^Past 400k tokens/);
  });

  it('Settings takes two whole percents from 5 to 95, the first under the second', () => {
    expect(cleanBands(35, '55')).toEqual({ soon: 35, wrap: 55 });
    for (const [soon, wrap] of [[60, 40], [50, 50], [4, 60], [40, 96], [40.5, 60], ['x', 60], [undefined, 60]]) expect(cleanBands(soon, wrap)).toEqual({ error: expect.stringContaining('two whole percents from 5 to 95') });
  });

  it('in the settings of the app: kept, checked, and by default for a page of before them', () => {
    const base = { guard: {}, stallMin: 10, endedRetentionMin: 10, hotkey: '', port: 47821 };
    expect(cleanSettings({ ...base, contextSoon: 30, contextWrap: 50 })).toMatchObject({ settings: { contextSoon: 30, contextWrap: 50 } });
    expect(cleanSettings(base)).toMatchObject({ settings: { contextSoon: CONTEXT_BANDS.soon, contextWrap: CONTEXT_BANDS.wrap } });
    expect(cleanSettings({ ...base, contextSoon: 70, contextWrap: 50 })).toEqual({ error: expect.stringContaining('the bands of the context') });
  });

  it('in var/config.json: as written when they are right, else the default ones', () => {
    const temp = tempDir('context-config');
    try {
      const file = join(temp.dir, 'config.json');
      writeFileSync(file, JSON.stringify({ context: { soon: 35, wrap: 70 } }));
      expect(loadConfig(file).context).toEqual({ soon: 35, wrap: 70 });
      writeFileSync(file, JSON.stringify({ context: { soon: 70, wrap: 35 } }));
      expect(loadConfig(file).context).toEqual(DEFAULT_CONFIG.context);
      writeFileSync(file, '{}');
      expect(loadConfig(file).context).toEqual({ soon: 40, wrap: 60 });
    } finally {
      temp.cleanup();
    }
  });
});

describe('what a /compact keeps', () => {
  it('the summary by Haiku first, else the first line of the last request; nothing to say, nothing written', () => {
    const haiku = { text: 'Adds retries to the API client', source: 'haiku' as const, at: 0 };
    expect(compactFocus({ summary: haiku, lastPrompt: 'ok go on' })).toBe('Focus on: Adds retries to the API client. Drop the dead ends and what is done.');
    expect(compactFocus({ summary: { ...haiku, source: 'eventi' }, lastPrompt: '\n  add retries\tto src/api.ts\nand tests' })).toBe('Focus on: add retries to src/api.ts. Drop the dead ends and what is done.');
    expect(compactFocus({})).toBe('');
  });

  it('a long request is cut at a word, on one line', () => {
    const focus = compactFocus({ lastPrompt: `${'word '.repeat(60)}end` });
    expect(focus.length).toBeLessThan(220);
    expect(focus).toMatch(/word…\. Drop the dead ends and what is done\.$/);
    expect(focus).not.toMatch(/[\n\r\t]/);
  });
});

describe('the box', () => {
  it('calls a /compact with what it keeps by its topic', async () => {
    const { label } = await import('../src/ui/Commands.tsx');
    const command = (arg?: string) => ({ id: 'c', kind: 'compact' as const, status: 'in-coda' as const, createdAt: 0, ...(arg ? { arg } : {}) });
    expect(label(command())).toBe('/compact');
    expect(label(command('Focus on: add retries to src/api.ts. Drop the dead ends and what is done.'))).toMatch(/^\/compact add retries to src\/api\.ts/);
  });
});
