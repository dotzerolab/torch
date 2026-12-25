// The text a `text:<hash>` file holds: a text too long for its place was cut and its whole is kept as a file, and the file
// phase asks for it again by the hash it was named with.
import type { embeddedFile } from '@torch/shared/db/schema';
import type { PhaseContext } from '../phase.ts';

type Row = typeof embeddedFile.$inferSelect;

export async function textOfStaged(_row: Row, _ctx: PhaseContext): Promise<string | null> {
  return null;
}
