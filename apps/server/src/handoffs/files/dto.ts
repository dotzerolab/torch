// A handoff file as a client sees it: the path inside the handoff, the size and the fixed type. Never a storage key.
import type { HandoffAttachmentRow } from '@torch/shared/db/schema';

export const HANDOFF_FILE_TYPE = 'application/octet-stream' as const;

export type HandoffFileDto = {
  id: string;
  path: string;
  size: number;
  contentType: typeof HANDOFF_FILE_TYPE;
};

export const toHandoffFileDto = (row: HandoffAttachmentRow): HandoffFileDto => ({
  id: row.id,
  path: row.path,
  size: row.sizeBytes,
  contentType: HANDOFF_FILE_TYPE,
});
