// `inbox_list`: the person's own notifications, exactly as `listNotifications` gives them to the app (the same rows, the
// same order, the same rule on what they may be shown). Read only: marking a notification as read stays in the app.
import { decodeStampCursor, encodeCursor, inboxList } from '@torch/mcp';
import {
  decodeCursor as decodeServiceCursor,
  encodeCursor as encodeServiceCursor,
  listNotifications,
} from '../../notifications/service.ts';
import { type BoundTool, bindTool } from '../context.ts';
import { failed, invalidCursor } from './failure.ts';

export const inboxTools: readonly BoundTool[] = [
  bindTool(inboxList, async (ctx, input) => {
    // A cursor is text from outside: its shape is checked (a real moment and an id), then it is written the way the
    // service reads it, so that a time that does not exist never reaches the database.
    let cursor: string | undefined;
    if (input.cursor !== undefined) {
      const at = decodeStampCursor(input.cursor);
      if (!at) return invalidCursor();
      cursor = encodeServiceCursor(at.stamp, at.id);
    }
    const page = await listNotifications(ctx.orm, ctx.actor, {
      unreadOnly: input.unreadOnly !== false,
      limit: input.limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!page.ok) return failed(page);
    const next = page.value.nextCursor ? decodeServiceCursor(page.value.nextCursor) : null;
    return {
      ok: true,
      data: {
        items: page.value.notifications.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          title: entry.issue?.title ?? entry.handoff?.title ?? null,
          actor: entry.actor ? { id: entry.actor.id, name: entry.actor.name } : null,
          ...(entry.issue ? { issue: { ref: entry.issue.identifier } } : {}),
          ...(entry.handoff ? { handoff: { ref: `H-${entry.handoff.number}` } } : {}),
          createdAt: entry.createdAt,
          readAt: entry.readAt,
        })),
        nextCursor: next ? encodeCursor({ u: next.stamp, i: next.id }) : null,
      },
    };
  }),
];
