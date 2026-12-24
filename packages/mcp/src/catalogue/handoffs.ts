import { z } from 'zod';
import { defineTool } from '../define.ts';

// A handoff is private to the people it was passed between: the sender and the recipients. Every tool here acts for the
// person who connected, and an id that is not theirs to read is "not_found", the same answer as an id that does not
// exist, whatever their role in the workspace.

const handoffRef = z.string().max(200).describe('A handoff: its reference (H-12) or its id.');
const personRef = z
  .string()
  .max(320)
  .describe('A person: "me", their id, their @handle or, for an owner or an admin, their email.');
const idempotencyKey = z
  .string()
  .regex(/^[\x21-\x7e]{1,128}$/)
  .describe(
    'Optional. Sending again with the same key and the same content makes one handoff, here and in the app.',
  );

export const attachment_upload_url = defineTool({
  name: 'attachment_upload_url',
  title: 'Start a file upload for a handoff',
  description:
    'Stage one file to attach to a handoff. Returns the file id, the upload form and a ready curl command: run the command in the folder that holds the file (its `path` is relative to that folder), then pass the file id in `attachments` of handoff_send. Staged files that are never sent are removed later. Fails when your staged files would pass the limits.',
  scope: 'handoffs',
  hints: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  input: z.object({
    path: z
      .string()
      .min(1)
      .max(1000)
      .describe(
        'Where the file sits, relative to the folder you run the command in; also the path the recipients see. No leading slash, no "..", no backslash.',
      ),
    size: z.number().int().min(1).describe('The size of the file in bytes, exactly.'),
    contentType: z
      .string()
      .max(200)
      .optional()
      .describe('Optional hint; every file is stored as a download.'),
  }),
  output: z.object({
    fileId: z.string(),
    upload: z.object({
      url: z.string(),
      method: z.enum(['POST', 'PUT']),
      fields: z.record(z.string(), z.string()).optional(),
      headers: z.record(z.string(), z.string()).optional(),
    }),
    expiresAt: z.string(),
    curl: z.string().describe('One shell command that uploads the file; run it as it is.'),
  }),
});

export const handoff_send = defineTool({
  name: 'handoff_send',
  title: 'Send a handoff',
  description:
    'Pass a piece of work to one or more people, with a text, a message and files. Show the person the recipients, the title and the text and ask them to confirm before you call this. The handoff is held for 60 seconds before anyone is notified: handoff_cancel withdraws it until then. Recipients are people of this workspace you can see (use team_list).',
  scope: 'handoffs',
  hints: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  input: z.object({
    to: z.array(personRef).min(1).max(50),
    title: z.string().min(1).max(200),
    body: z.string().max(100_000).default('').describe('The handoff itself, in Markdown.'),
    message: z.string().max(200).optional().describe('One line shown with the notification.'),
    project: z
      .string()
      .max(64)
      .optional()
      .describe('A tag: letters, digits, dot, underscore and dash.'),
    issue: z.string().max(200).optional().describe('An issue this is about (KEY-123 or id).'),
    replyTo: handoffRef.optional().describe('The handoff this answers.'),
    attachments: z
      .array(z.string().max(64))
      .max(1000)
      .optional()
      .describe('File ids from attachment_upload_url.'),
    idempotency_key: idempotencyKey.optional(),
  }),
  output: z.object({
    handoff: z.object({ ref: z.string(), id: z.string(), url: z.string() }),
    undoUntil: z
      .string()
      .describe('Until this time handoff_cancel withdraws it and nobody is told.'),
  }),
});

export const handoff_cancel = defineTool({
  name: 'handoff_cancel',
  title: 'Withdraw or cancel a handoff',
  description:
    'Take back a handoff you sent. Inside its 60-second window it is withdrawn: nobody was notified and it disappears. After that it is canceled: the recipients see it was canceled. Only the sender can. Ask the person to confirm first.',
  scope: 'handoffs',
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({ handoff: handoffRef }),
  output: z.object({
    withdrawn: z.literal(true).optional(),
    cancelled: z.literal(true).optional(),
  }),
});

export const handoffTools = [attachment_upload_url, handoff_send, handoff_cancel] as const;
