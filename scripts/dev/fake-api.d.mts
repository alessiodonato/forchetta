// The types of fake-api.mjs, for the tests that use it.
export type Command =
  | { kind: 'write' | 'read'; file: string }
  | { kind: 'edit' | 'rewrite'; file: string; old: string; new: string }
  | { kind: 'run'; command: string }
  | { kind: 'hold'; name: string };

export interface FakeApi {
  url: string;
  /** The prompts of the turns, as Claude Code sent them. */
  prompts: string[];
  /** The tools Claude Code offered. */
  tools: Set<string>;
  /** Whether a request so far had these words anywhere. */
  seen(words: string): boolean;
  /** Lets the turns that wait go on: all of them, or those of HOLD "<name>"; a name let go stays so, also before its wait. */
  release(name?: string): void;
  /** How many turns wait: all of them, or those of HOLD "<name>". */
  holding(name?: string): number;
  close(): void;
}

export function commandsOf(text: string): Command[];
/** What the last Read of a file gave in a conversation, without the numbers of its lines. */
export function lastRead(messages: Array<{ role: string; content: unknown }>, file: string): string | undefined;
export function fakeApi(): Promise<FakeApi>;
