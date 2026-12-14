// The types of compat-issue.mjs, for its tests.
export interface Result {
  file?: string;
  platform?: string;
  arch?: string;
  claude?: string;
  ok?: boolean;
  failed?: string[];
  log?: string;
}
export interface Entry {
  where: string;
  file?: string;
  failed: string[];
  log: string;
}
export type Gh = (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

export const LABEL: string;
export const BODY_MAX: number;
export function versionOf(text: string | undefined): string;
export function titleOf(version: string): string;
export function readResults(folder: string): Result[];
export function failuresOf(results: Result[], jobs: Record<string, string>): Map<string, Entry[]>;
export function bodyOf(version: string, entries: Entry[], run: string, again?: boolean): string;
export function report(options: { results: Result[]; jobs: Record<string, string>; run: string; repo: string; gh: Gh }): ({ version: string; created: string } | { version: string; commented: number })[];
