import { useEffect, useRef, useState } from 'preact/hooks';
import { type PracticeFinding, practicesBrief, practiceTips } from '../shared/practices.ts';
import { useReturnFocus } from './focus.ts';
import { openLink } from './links.ts';
import { lastPart } from './NewSession.tsx';
import type { Store } from './store.ts';

// The best practices of Claude Code that Forchetta can check in a folder (shared/practices.ts, daemon/practices.ts):
// what it found, each with the page of the official documentation it rests on. Forchetta changes nothing: "Fix with
// Claude" opens the panel of a new session in plan mode, with what to fix as its first prompt; Claude proposes the
// changes, and makes them once you approve its plan.

/** A text with its `commands` as code, as the findings write them. */
function withCode(text: string): preact.ComponentChildren {
  return text.split(/`([^`]+)`/).map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part));
}

function Finding({ finding }: { finding: PracticeFinding }) {
  return (
    <li class={`practice ${finding.level}`}>
      <p class="practice-title">
        <span class="practice-mark" aria-hidden="true">
          {finding.level === 'warn' ? '▲' : '·'}
        </span>
        {finding.title}
      </p>
      <p class="setup-detail">
        {withCode(finding.detail)}{' '}
        <button type="button" class="link-button" onClick={() => openLink(finding.source)}>
          The documentation
        </button>
      </p>
      {finding.files.length > 0 && <p class="practice-files mono">{finding.files.join(' · ')}</p>}
    </li>
  );
}

export function PracticesPanel({ store, folder: start, onClose }: { store: Store; folder: string; onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  useReturnFocus(panel);
  const [folder, setFolder] = useState(start);
  const typed = folder.trim();
  const state = store.state.practices;
  const busy = state?.busy === true && state.asked === typed;
  const check = (): void => {
    if (typed && !busy) store.checkPractices(typed);
  };
  // Opened for a folder: it is checked at once.
  useEffect(() => {
    if (start.trim()) store.checkPractices(start.trim());
  }, [start]);
  // The panel that chooses a folder (of macOS, or of the page) writes its choice here.
  useEffect(() => {
    window.forchettaFolder = (path: string) => setFolder(path);
    return () => {
      window.forchettaFolder = undefined;
    };
  }, []);
  const answer = state?.asked === typed ? state : undefined;
  const findings = answer?.report?.findings ?? [];
  const claude = answer?.report?.claude;
  return (
    <section ref={panel} class="broadcast practices" aria-label="Best practices" onKeyDown={(event) => event.key === 'Escape' && onClose()}>
      <div class="broadcast-row">
        <label class="broadcast-label" for="practices-folder">
          Folder
        </label>
        <input
          id="practices-folder"
          class="command-input mono"
          type="text"
          value={folder}
          placeholder="~/projects/app"
          spellcheck={false}
          onInput={(event) => setFolder((event.target as HTMLInputElement).value)}
          onKeyDown={(event) => event.key === 'Enter' && check()}
        />
        <button type="button" onClick={() => store.chooseFolder(folder)}>
          Choose…
        </button>
        <button type="button" disabled={busy || !typed} onClick={check}>
          {busy ? 'Checking…' : 'Check'}
        </button>
      </div>
      {answer?.error && (
        <p class="broadcast-note error" role="alert">
          {answer.error}
        </p>
      )}
      {answer?.report &&
        (findings.length === 0 ? (
          <p class="broadcast-note" role="status">
            Nothing to change in {lastPart(typed)}: its setup follows every rule Forchetta can check.
          </p>
        ) : (
          <ul class="practices-list" aria-label="What Forchetta found">
            {findings.map((finding, index) => (
              <Finding key={`${finding.id}-${index}`} finding={finding} />
            ))}
          </ul>
        ))}
      {answer?.report && <p class="broadcast-note">{practiceTips(claude).join(' ')}</p>}
      <div class="broadcast-row end">
        <span class="broadcast-note">
          Forchetta only reads, and checks only what the official documentation of Claude Code says{claude ? ` (for ${claude})` : ''}. “Fix with Claude” starts a session in plan mode: it proposes the changes, and makes them once you approve.
        </span>
        {findings.length > 0 && (
          <button type="button" class="primary" onClick={() => store.requestSession({ folder: typed, mode: 'plan', prompt: practicesBrief(findings) })}>
            Fix with Claude…
          </button>
        )}
        <button type="button" class="quiet" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}
