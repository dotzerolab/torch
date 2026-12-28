// `handoff_send` with files of this computer: every path is judged first, then each file is staged and uploaded, then
// the handoff is sent once with what was staged. When anything fails no handoff is sent, and the answer says what had
// already left the computer.
import type { CallToolResult } from '@modelcontextprotocol/server';
import { handoff_send } from '@torch/mcp';
import { z } from 'zod';
import type { CompanionConfig } from './config.ts';
import { collectFiles, type Found, LocalRefusal, MAX_FILES, openChecked } from './local-files.ts';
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
});

export const sendOutput = handoff_send.output.extend({
  files: z
    .object({
      sent: z.array(z.object({ path: z.string(), as: z.string(), size: z.number() })),
      leftOut: z.array(z.object({ path: z.string(), reason: z.string() })),
    })
    .optional()
    .describe('With files: what left this computer, and what was found and not sent.'),
});

export const SEND_NOTE =
  'With `files`, local files are uploaded from the allowed folders first. Files that look like they hold secrets are not sent.';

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
    const { files: paths = [], ...rest } = parsed.data;
    const collected = await collectFiles(paths, config.roots);
    if (!collected.ok) {
      const { error, path, leftOut } = collected;
      return failed(`${error}. ${NOT_SENT}`, { path, leftOut });
    }
    const { files, leftOut } = collected;
    const attached = rest.attachments ?? [];
    if (attached.length + files.length > MAX_FILES) {
      return failed(`A handoff carries at most ${MAX_FILES} files. ${NOT_SENT}`);
    }

    const signature = JSON.stringify(
      files.map((file) => [file.as, file.size, `${file.dev}:${file.ino}:${file.modified}`]),
    );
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

    const data = {
      ...(answer.structuredContent as Record<string, unknown>),
      files: {
        sent: files.map((file) => ({ path: file.shown, as: file.as, size: file.size })),
        leftOut,
      },
    };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  };
}
