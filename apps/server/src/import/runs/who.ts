// Who may stand behind a run: an owner or an administrator who can still sign in. The person who starts a run and the one who
// typed its key are both judged by this, each time it matters, never by what they were when they did it.
import { member } from '@torch/shared/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../../db.ts';

export async function isActiveAdmin(
  db: Orm | Tx,
  workspaceId: string,
  memberId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        eq(member.id, memberId),
        eq(member.kind, 'person'),
        inArray(member.role, ['owner', 'admin']),
        sql`${member.deactivatedAt} is null`,
      ),
    );
  return !!row;
}
