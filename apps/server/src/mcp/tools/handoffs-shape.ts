// A handoff as a tool shows it: the service's own DTO (already cut to what this viewer may see) with a reference,
// without storage keys, and compact unless the person asked for the text.
import { listText } from '@torch/mcp';
import type { HandoffDto } from '../../handoffs/dto.ts';

export const refOf = (number: number) => `H-${number}`;

/**
 * `text`: none (a compact item), the share an item of a list with its text may show (`list-text.ts`), or whole (the one
 * handoff being read).
 */
export function toItem(dto: HandoffDto, viewerId: string, text: 'none' | 'whole' | number) {
  const mine = dto.recipients.find((entry) => entry.member.id === viewerId);
  return {
    ref: refOf(dto.number),
    id: dto.id,
    title: dto.title,
    project: dto.project,
    message: dto.message,
    sender: dto.sender,
    replyTo: dto.replyToId,
    issue: dto.issue,
    createdAt: dto.createdAt,
    releaseAt: dto.releaseAt,
    releasedAt: dto.releasedAt,
    canceledAt: dto.canceledAt,
    myStatus: mine?.status ?? null,
    recipients: dto.recipients,
    fileCount: dto.attachments.length,
    ...(text !== 'none'
      ? {
          body: typeof text === 'number' ? listText(dto.body, text, 'handoff_get') : dto.body,
          files: dto.attachments.map(({ id, path, size }) => ({ id, path, size })),
        }
      : {}),
  };
}
