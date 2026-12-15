// The types of practices-drift.mjs, for its tests.
export interface ChangelogEntry {
  version: string;
  lines: string[];
}
export interface WatchedLine {
  version: string;
  rules: string[];
  line: string;
}
export interface Watch {
  rules: readonly string[];
  pattern: RegExp;
}

export const LABEL: string;
export const CHANGELOG: string;
export const SCHEMA: string;
export function changelogEntries(text: string): ChangelogEntry[];
export function watchedLines(entries: ChangelogEntry[], from: string, watch?: readonly Watch[]): WatchedLine[];
export function schemaGaps(schema: unknown, keys?: readonly string[], modes?: readonly string[]): string[];
export function titleOf(version: string): string;
export function bodyOf(options: { lines: WatchedLine[]; gaps: string[]; from: string; run?: string }): string;
export function driftIssue(options: { entries: ChangelogEntry[]; schema: unknown; issues: { title: string }[]; checked?: string; run?: string }): { title: string; body: string } | undefined;
