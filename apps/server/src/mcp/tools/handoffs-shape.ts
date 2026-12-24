// A handoff as a tool shows it: the service's own DTO (already cut to what this viewer may see) with a reference,
// without storage keys, and compact unless the person asked for the text.
import type { HandoffDto } from '../../handoffs/dto.ts';

export const refOf = (number: number) => `H-${number}`;

export function toItem(dto: HandoffDto, viewerId: string, full: boolean) {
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
    ...(full
      ? {
          body: dto.body,
          files: dto.attachments.map(({ id, path, size }) => ({ id, path, size })),
        }
      : {}),
  };
}
