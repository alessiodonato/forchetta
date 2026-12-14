// The types of fake-api.mjs, for the tests that use it.
export type Command = { kind: 'write' | 'read'; file: string } | { kind: 'edit'; file: string; old: string; new: string } | { kind: 'run'; command: string };

export interface FakeApi {
  url: string;
  /** The prompts of the turns, as Claude Code sent them. */
  prompts: string[];
  /** The tools Claude Code offered. */
  tools: Set<string>;
  /** Whether a request so far had these words anywhere. */
  seen(words: string): boolean;
  /** Lets the turns held by HOLD end. */
  release(): void;
  holding(): number;
  close(): void;
}

export function commandsOf(text: string): Command[];
export function fakeApi(): Promise<FakeApi>;
