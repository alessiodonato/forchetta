import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ConversationItem } from '../shared/conversation.ts';
import { useReturnFocus } from './focus.ts';

// The pictures of a conversation, in the compressed view: those you gave, those Claude looked at, those it sent you.
// They stay in the transcript until they are about to be on screen: then the page asks the daemon for each. Their
// places have a height of their own from the start: the conversation does not move when they come.

export interface PictureRef {
  id: string;
  /** What it is of: "Read screens/home.png". */
  label: string;
}

export interface Pictures {
  load: (id: string) => Promise<string | undefined>;
  open: (picture: PictureRef) => void;
}

/** The pictures of an item, in their order. */
export function picturesOf(item: ConversationItem): PictureRef[] {
  if (item.kind === 'you') return (item.pictures ?? []).map((id) => ({ id, label: 'Your picture' }));
  if (item.kind === 'work') return item.steps.flatMap((step) => (step.pictures ?? []).map((id) => ({ id, label: step.label })));
  if (item.kind === 'shown') return item.files.flatMap((file) => (file.picture ? [{ id: file.picture, label: file.name }] : []));
  return [];
}

/** How far from what is on screen of the conversation a picture is asked for. */
const NEAR = '400px';

export function Picture({ picture, pictures, large }: { picture: PictureRef; pictures: Pictures; large?: boolean }) {
  const place = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  /** null: it is not there any more. */
  const [source, setSource] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const element = place.current;
    if (!element || near) return;
    const watch = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { root: element.closest('.read-body'), rootMargin: NEAR });
    watch.observe(element);
    return () => watch.disconnect();
  }, [near]);
  useEffect(() => {
    if (!near) return;
    let here = true;
    void pictures.load(picture.id).then((data) => here && setSource(data ?? null));
    return () => {
      here = false;
    };
  }, [near, pictures, picture.id]);
  return (
    <button ref={place} type="button" class={`read-picture${large ? ' large' : ''}`} title={picture.label} aria-label={`${picture.label}: see it large`} disabled={source === null} onClick={() => pictures.open(picture)}>
      {source ? <img src={source} alt={picture.label} draggable={false} onError={() => setSource(null)} /> : <span>{source === null ? `${picture.label}: not there any more` : ''}</span>}
    </button>
  );
}

/** One picture as large as the window; the arrows go to the others of the conversation. */
export function PictureViewer({ picture, all, pictures, onClose }: { picture: PictureRef; all: readonly PictureRef[]; pictures: Pictures; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useReturnFocus(dialog, true, true);
  const [source, setSource] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let here = true;
    setSource(undefined);
    void pictures.load(picture.id).then((data) => here && setSource(data ?? null));
    return () => {
      here = false;
    };
  }, [pictures, picture.id]);
  const at = all.findIndex((one) => one.id === picture.id);
  const go = (step: number): void => {
    const next = all[at + step];
    if (at >= 0 && next) pictures.open(next);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
      else if (event.key === 'ArrowLeft') go(-1);
      else if (event.key === 'ArrowRight') go(1);
      else return;
      // Not also for what is under it.
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  return createPortal(
    <div class="picture-backdrop" onClick={onClose}>
      <div ref={dialog} class="picture-viewer" role="dialog" aria-modal="true" aria-label={picture.label} tabIndex={-1}>
        {source ? <img src={source} alt={picture.label} /> : <p>{source === null ? 'This picture is not there any more.' : 'Reading the picture…'}</p>}
        <p class="picture-label" onClick={(event) => event.stopPropagation()}>
          <span>{picture.label}</span>
          {all.length > 1 && at >= 0 && (
            <>
              <button type="button" class="read-button" disabled={at === 0} aria-label="The one before" onClick={() => go(-1)}>
                ←
              </button>
              <span>
                {at + 1} of {all.length}
              </span>
              <button type="button" class="read-button" disabled={at === all.length - 1} aria-label="The next one" onClick={() => go(1)}>
                →
              </button>
            </>
          )}
          <button type="button" class="read-button" onClick={onClose}>
            close
          </button>
        </p>
      </div>
    </div>,
    document.body,
  );
}
