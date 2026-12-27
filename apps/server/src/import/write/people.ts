// The people of the source, written first: a member who is here is never changed; a person nobody matched becomes a
// deactivated member (who can come back only through an invite to their own address), an application of the source a
// deactivated service member, and content with no author is kept under one deactivated service member called "Linear".
// Each gets a reference to the person of the source, so a later run finds them again whatever their address becomes.
import { externalRef, member, workspace } from '@torch/shared/db/schema';
import { and, eq, inArray, or } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { SOURCE } from '../here.ts';
import { fingerprint } from '../merge.ts';
import { chunk, type Env, insertRows } from './engine.ts';
import { WriteStop } from './stop.ts';

export type PeopleResult = { created: number };

/**
 * Writes the new people and every reference, in one transaction under the workspace lock that the services of members and
 * invites take first. A person who joined with an address or a handle the import counted on, between the plan and now,
 * stops the run with `people_changed`: the plan matched people to members as they were, and what is written must follow
 * the same picture or no other line of the run could be trusted.
 */
export async function writePeople(tx: Tx, env: Env): Promise<PeopleResult> {
  const { map, workspaceId } = env;
  await tx
    .select({ id: workspace.id })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .for('no key update');

  const entries = [...map.people.entries()];
  const made = [...entries.map(([, plan]) => plan), map.linearAuthor].filter(
    (p) => p.how === 'new' || p.how === 'service',
  );
  const ids = made.map((p) => p.memberId);
  const emails = made.map((p) => p.email);
  const handles = made.map((p) => p.handle);
  const present =
    ids.length === 0
      ? []
      : await tx
          .select({ id: member.id, email: member.email, handle: member.handle })
          .from(member)
          .where(
            and(
              eq(member.workspaceId, workspaceId),
              or(
                inArray(member.id, ids),
                inArray(member.email, emails),
                inArray(member.handle, handles),
              ),
            ),
          );
  const byId = new Map(present.map((m) => [m.id, m]));
  const fresh = made.filter((p) => !byId.has(p.memberId));
  const taken = (p: (typeof made)[number]) =>
    present.some((m) => m.id !== p.memberId && (m.email === p.email || m.handle === p.handle));
  if (made.some(taken)) throw new WriteStop('people_changed');

  await insertRows(
    tx,
    member,
    fresh.map((p) => ({
      id: p.memberId,
      workspaceId,
      email: p.email,
      name: p.name,
      handle: p.handle,
      role: p.role,
      kind: p.how === 'service' ? 'service' : 'person',
      deactivatedAt: env.now,
    })),
  );

  // A matched member must still be here: a person who was taken out of the workspace is the same case.
  const matched = entries
    .map(([, plan]) => plan)
    .filter((p) => p.how !== 'new' && p.how !== 'service');
  if (matched.length > 0) {
    const found = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.workspaceId, workspaceId),
          inArray(
            member.id,
            matched.map((p) => p.memberId),
          ),
        ),
      );
    if (found.length !== new Set(matched.map((p) => p.memberId)).size)
      throw new WriteStop('people_changed');
  }

  // The references: one per person of the source, made once. The base only records what was written.
  const existing = new Map<string, string>();
  for (const part of chunk(entries, 1000)) {
    const rows = await tx
      .select({ externalId: externalRef.externalId, subjectId: externalRef.subjectId })
      .from(externalRef)
      .where(
        and(
          eq(externalRef.workspaceId, workspaceId),
          eq(externalRef.source, SOURCE),
          eq(externalRef.subjectType, 'member'),
          inArray(
            externalRef.externalId,
            part.map(([linearId]) => linearId),
          ),
        ),
      );
    for (const r of rows) existing.set(r.externalId, r.subjectId);
  }
  const missing = entries.filter(([linearId]) => !existing.has(linearId));
  await insertRows(
    tx,
    externalRef,
    missing.map(([linearId, plan]) => ({
      workspaceId,
      subjectType: 'member',
      subjectId: plan.memberId,
      source: SOURCE,
      externalId: linearId,
      url: null,
      base: { name: fingerprint(plan.name), email: fingerprint(plan.email) },
    })),
    { doNothing: true },
  );
  // A reference that did not go in belongs to somebody else (the member already has one): the picture is not ours.
  if (missing.length > 0) {
    const now = await tx
      .select({ externalId: externalRef.externalId })
      .from(externalRef)
      .where(
        and(
          eq(externalRef.workspaceId, workspaceId),
          eq(externalRef.source, SOURCE),
          eq(externalRef.subjectType, 'member'),
          inArray(
            externalRef.externalId,
            missing.map(([linearId]) => linearId),
          ),
        ),
      );
    if (now.length !== missing.length) throw new WriteStop('people_changed');
  }

  const counts = env.counts.user;
  const people = entries.map(([, plan]) => plan);
  counts.found = people.length;
  const wasHere = new Set(present.map((m) => m.id));
  counts.create = people.filter(
    (p) => (p.how === 'new' || p.how === 'service') && !wasHere.has(p.memberId),
  ).length;
  counts.same = counts.found - counts.create;
  return { created: fresh.length };
}
