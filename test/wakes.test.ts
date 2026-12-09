import { describe, expect, it, vi } from 'vitest';
import { KEEP_MS, Wakes } from '../src/daemon/wakes.ts';

// The Stop hook of a session outside the terminals of Forchetta, told when a file it was held back on is free.

const TEXT = 'Forchetta: src/api.ts is free now ("alfa" ended its turn). You can go on.';

describe('the Stop hook of a session', () => {
  it('gets nothing at once when the session is not held back', async () => {
    const wakes = new Wakes();
    expect(await wakes.wait('a', false, 60_000).answer).toBeUndefined();
    expect(wakes.waits('a')).toBe(false);
  });

  it('waits while the session is held back, and gets the text when the file is free', async () => {
    const wakes = new Wakes();
    const waiting = wakes.wait('a', true, 60_000);
    expect(wakes.waits('a')).toBe(true);
    expect(wakes.free('a', TEXT, ['/r/src/api.ts'])).toBe(true);
    expect(await waiting.answer).toBe(TEXT);
    expect(wakes.waits('a')).toBe(false);
  });

  it('gets at once what was freed before its Stop came, once', async () => {
    const wakes = new Wakes();
    // Freed while the session still worked: nobody waits yet.
    expect(wakes.free('a', TEXT, ['/r/src/api.ts'])).toBe(false);
    expect(await wakes.wait('a', false, 60_000).answer).toBe(TEXT);
    expect(await wakes.wait('a', false, 60_000).answer).toBeUndefined();
  });

  it('gets the texts of two files freed one after the other', async () => {
    const wakes = new Wakes();
    wakes.free('a', 'one', ['/r/one']);
    wakes.free('a', 'two', ['/r/two']);
    expect(await wakes.wait('a', false, 60_000).answer).toBe('one\ntwo');
  });

  it('keeps nothing for a session that wrote the file by itself', async () => {
    const wakes = new Wakes();
    wakes.free('a', TEXT, ['/r/src/api.ts']);
    wakes.wrote('a', '/r/other.ts');
    wakes.wrote('a', '/r/src/api.ts');
    expect(await wakes.wait('a', false, 60_000).answer).toBeUndefined();
  });

  it('keeps nothing past an hour', async () => {
    let now = 1_000;
    const wakes = new Wakes(() => now);
    wakes.free('a', TEXT, ['/r/src/api.ts']);
    now += KEEP_MS + 1;
    expect(await wakes.wait('a', false, 60_000).answer).toBeUndefined();
  });

  it('is replaced by the hook of a newer Stop, which is the one that gets the text', async () => {
    const wakes = new Wakes();
    const first = wakes.wait('a', true, 60_000);
    const second = wakes.wait('a', true, 60_000);
    expect(await first.answer).toBeUndefined();
    wakes.free('a', TEXT, []);
    expect(await second.answer).toBe(TEXT);
  });

  it('gets nothing when its time is over, and the text is kept for the next Stop', async () => {
    vi.useFakeTimers();
    try {
      const wakes = new Wakes();
      const waiting = wakes.wait('a', true, 1_000);
      vi.advanceTimersByTime(1_001);
      expect(await waiting.answer).toBeUndefined();
      expect(wakes.waits('a')).toBe(false);
      expect(wakes.free('a', TEXT, [])).toBe(false);
      expect(await wakes.wait('a', false, 1_000).answer).toBe(TEXT);
    } finally {
      vi.useRealTimers();
    }
  });

  it('that went away is not counted as waiting: the text is kept', async () => {
    const wakes = new Wakes();
    wakes.wait('a', true, 60_000).cancel();
    expect(wakes.waits('a')).toBe(false);
    expect(wakes.free('a', TEXT, [])).toBe(false);
    expect(await wakes.wait('a', false, 60_000).answer).toBe(TEXT);
  });

  it('of a session that ended gets nothing, and nothing is kept for it', async () => {
    const wakes = new Wakes();
    const waiting = wakes.wait('a', true, 60_000);
    wakes.free('b', TEXT, []);
    wakes.forget(['a', 'b']);
    expect(await waiting.answer).toBeUndefined();
    expect(await wakes.wait('b', false, 60_000).answer).toBeUndefined();
  });

  it('of one session never gets the text of another', async () => {
    const wakes = new Wakes();
    const a = wakes.wait('a', true, 60_000);
    wakes.free('b', TEXT, []);
    expect(wakes.waits('a')).toBe(true);
    wakes.forget(['a']);
    expect(await a.answer).toBeUndefined();
  });
});
