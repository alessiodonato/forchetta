import { token } from './connection.ts';

// Files and images for a session: the page sends their bytes to the daemon (/api/attach), which saves them where the
// session reads them (daemon/attachments.ts) and answers with the path as it goes into the prompt. The pane then
// pastes that path, as a terminal does with a file dropped on it.

/** As the daemon takes them (daemon/server.ts). */
export const MAX_ATTACHMENT = 32 * 1024 * 1024;

export type AttachTransport = (agentId: string, file: File) => Promise<string>;

const toDaemon: AttachTransport = async (agentId, file) => {
  const query = new URLSearchParams({ agent: agentId, name: file.name || 'image.png' });
  let response: Response;
  try {
    response = await fetch(`/api/attach?${query}`, { method: 'POST', headers: { authorization: `Bearer ${token() ?? ''}` }, body: file });
  } catch {
    throw new Error('the daemon cannot be reached');
  }
  const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; text?: unknown; error?: unknown };
  if (!response.ok || !answer.ok || typeof answer.text !== 'string') throw new Error(typeof answer.error === 'string' ? answer.error : `the daemon answered ${response.status}`);
  return answer.text;
};

let transport: AttachTransport = toDaemon;

/** The demo has no daemon to keep files: it says so. */
export function setAttachTransport(next: AttachTransport): void {
  transport = next;
}

/** The path of the file, saved, as it goes into the prompt; throws with a reason. */
export function uploadAttachment(agentId: string, file: File): Promise<string> {
  if (file.size > MAX_ATTACHMENT) return Promise.reject(new Error(`larger than ${MAX_ATTACHMENT / 1024 / 1024} MB`));
  return transport(agentId, file);
}

/** The files a drag carries, if any: text or a link dragged from a page is not one. */
export const carriesFiles = (data: DataTransfer | null): boolean => !!data && [...data.types].includes('Files');

/** The files of a paste that has no text: a screenshot, or an image copied from a page. */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data || data.getData('text/plain')) return [];
  return [...data.items].filter((item) => item.kind === 'file').flatMap((item) => item.getAsFile() ?? []);
}
