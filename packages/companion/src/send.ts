// `handoff_send` with files of this computer: every path is judged first; a folder is then listed and nothing more
// happens until the same call comes back with the value of that list. After that each file is staged and uploaded and
// the handoff is sent once with what was staged. When anything fails no handoff is sent, and the answer says what had
// already left the computer.
import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { handoff_send } from '@torch/mcp';
import { z } from 'zod';
import type { CompanionConfig } from './config.ts';
import {
  collectFiles,
  type Found,
  type LeftOut,
  LocalRefusal,
  MAX_FILES,
  openChecked,
} from './local-files.ts';
import { type RemoteClient, RemoteError } from './remote.ts';
import { failed } from './results.ts';
import { type Upload, uploadFile } from './upload.ts';

/** The instance finishes every attached file before it sends: a large folder takes a while. */
const SEND_TIMEOUT_MS = 300_000;

export const sendInput = handoff_send.input.extend({
  files: z
    .array(z.string().min(1).max(4096))
    .max(MAX_FILES)
    .optional()
    .describe(
      'Files or folders of this computer to attach: absolute paths, or paths from the first allowed folder. Ask the person before sending them.',
    ),
  files_confirm: z
    .string()
    .max(128)
    .optional()
    .describe(
      'Only after the person said yes to the list: the files_confirm of the answer that listed a folder.',
    ),
});

const size = z.object({ path: z.string(), as: z.string(), size: z.number() });
const leftOutList = z.array(z.object({ path: z.string(), reason: z.string() }));
const sent = handoff_send.output.shape;

/** Both answers: a handoff that was sent, or the list of what would leave with nothing sent. */
export const sendOutput = z.object({
  handoff: sent.handoff.optional(),
  undoUntil: sent.undoUntil.optional(),
  files: z
    .object({ sent: z.array(size), leftOut: leftOutList })
    .optional()
    .describe('With files: what left this computer, and what was found and not sent.'),
  message: z.string().optional().describe('Set when nothing was sent yet.'),
  files_confirm: z.string().optional().describe('Stands for exactly the listed files.'),
  listing: z
    .object({
      files: z.array(size),
      leftOut: leftOutList,
      count: z.number(),
      totalSize: z.number(),
    })
    .optional()
    .describe('What would leave this computer.'),
});

export const SEND_NOTE =
  'With `files`, local files are uploaded from the allowed folders. When `files` names a folder, the first call sends nothing and answers the list of what would leave: show the person the whole list, wait for their yes, then call again with the same arguments and the `files_confirm` it gave. Files that look like they hold secrets are not sent.';

type Ticket = { fileId: string; upload: Upload };

/** What the instance answered, when it is a refusal of its own. */
function refusalOf(result: CallToolResult): { error: string; message: string } {
  const block = result.content.find((entry) => entry.type === 'text');
  const text = block?.type === 'text' ? block.text : '';
  try {
    const { error, message } = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof message === 'string') return { error: String(error), message };
  } catch {
    // Not the shape of the instance's refusals: the text itself is the message.
  }
  return { error: 'refused', message: text };
}

const NOT_SENT = 'No handoff was sent.';

/** One value for one list: what each file is called, its size, which file it is and when it last changed. */
function confirmationOf(files: readonly Found[]): string {
  const list = files
    .map((file) => [file.as, file.size, `${file.dev}:${file.ino}:${file.modified}`] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(list)).digest('hex');
}

const row = (file: Found) => ({ path: file.shown, as: file.as, size: file.size });

const answered = (data: Record<string, unknown>): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
});

const ASK =
  'Show the person this list and wait for their yes, then call again with the same arguments and this files_confirm.';

/** The answer that sends nothing: everything that would leave, whole. */
function listed(
  files: readonly Found[],
  leftOut: LeftOut[],
  confirm: string,
  differs: boolean,
): CallToolResult {
  return answered({
    message: differs
      ? `Nothing was sent: the files are not the ones files_confirm stands for. ${ASK}`
      : `Nothing was sent. ${ASK}`,
    files_confirm: confirm,
    listing: {
      files: files.map(row),
      leftOut,
      count: files.length,
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
    },
  });
}

/** The text of a refusal made to be shown, ending in one full stop; any other error may hold a path or an address. */
function shownMessage(error: unknown): string {
  const safe = error instanceof LocalRefusal || error instanceof RemoteError;
  return `${safe ? error.message.replace(/\.+$/, '') : 'The local companion failed'}.`;
}

export function createSender(
  remote: RemoteClient,
  config: CompanionConfig,
  deps: { fetch?: typeof fetch } = {},
) {
  const fetching = deps.fetch ?? fetch;
  /** The staged files of a key that was used, so sending the same again is the same send. */
  const staged = new Map<string, { signature: string; ids: string[] }>();

  async function stage(file: Found): Promise<string> {
    const answer = await remote.callTool('attachment_upload_url', {
      path: file.as,
      size: file.size,
    });
    if (answer.isError) throw new LocalRefusal(refusalOf(answer).message);
    const { fileId, upload } = answer.structuredContent as Ticket;
    const handle = await openChecked(file);
    try {
      await uploadFile(fetching, {
        upload,
        instance: config.serverUrl,
        handle,
        size: file.size,
        token: config.token,
      });
    } finally {
      await handle.close();
    }
    return fileId;
  }

  return async function send(args: Record<string, unknown>): Promise<CallToolResult> {
    const parsed = sendInput.safeParse(args);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
      return failed(`These arguments are not valid: ${fields.join(', ')}. ${NOT_SENT}`);
    }
    const { files: paths = [], files_confirm: given, ...rest } = parsed.data;
    const collected = await collectFiles(paths, config.roots);
    if (!collected.ok) {
      const { error, path, leftOut } = collected;
      return failed(`${error}. ${NOT_SENT}`, { path, leftOut });
    }
    const { files, leftOut, folders } = collected;
    const attached = rest.attachments ?? [];
    if (attached.length + files.length > MAX_FILES) {
      return failed(`A handoff carries at most ${MAX_FILES} files. ${NOT_SENT}`);
    }

    const signature = confirmationOf(files);
    // A folder was not named file by file: the person sees the list first. A value that was given must be this one.
    if (given === undefined ? folders : given !== signature) {
      return listed(files, leftOut, signature, given !== undefined);
    }
    const key = rest.idempotency_key;
    const known = key === undefined ? undefined : staged.get(key);
    const ids = known?.signature === signature ? known.ids : [];
    const uploaded: string[] = ids.length ? files.map((file) => file.shown) : [];

    if (ids.length === 0) {
      for (const file of files) {
        try {
          ids.push(await stage(file));
          uploaded.push(file.shown);
        } catch (error) {
          return failed(`${shownMessage(error)} ${NOT_SENT}`, { path: file.shown, uploaded });
        }
      }
      if (key !== undefined) staged.set(key, { signature, ids });
    }

    let answer: CallToolResult;
    try {
      answer = await remote.callTool(
        'handoff_send',
        { ...rest, attachments: [...attached, ...ids] },
        { timeoutMs: SEND_TIMEOUT_MS },
      );
    } catch (error) {
      return failed(
        `${shownMessage(error)} It is not known whether the handoff was sent: look at handoff_sent before trying again, or send again with the same idempotency_key.`,
        { uploaded },
      );
    }
    if (answer.isError) {
      const refusal = refusalOf(answer);
      if (refusal.error === 'invalid_attachment' && key !== undefined) staged.delete(key);
      return failed(`${refusal.message} ${NOT_SENT}`, { error: refusal.error, uploaded });
    }

    return answered({
      ...(answer.structuredContent as Record<string, unknown>),
      files: { sent: files.map(row), leftOut },
    });
  };
}
