// What an issue DTO carries that is not on the issue row: its label ids and its external references. Read in two
// queries for any number of issues, by the list and by the single read, so both answer the same way.
import { externalRef, issueLabel } from '@torch/shared/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import type { ExternalRefDto } from './dto.ts';

export type IssueExtras = {
  labelIds: Map<string, string[]>;
  externalRefs: Map<string, ExternalRefDto[]>;
};

export async function loadIssueExtras(
  tx: Tx,
  workspaceId: string,
  issueIds: string[],
): Promise<IssueExtras> {
  const labelIds = new Map<string, string[]>();
  const externalRefs = new Map<string, ExternalRefDto[]>();
  if (issueIds.length === 0) return { labelIds, externalRefs };

  for (const entry of await tx
    .select({ issueId: issueLabel.issueId, labelId: issueLabel.labelId })
    .from(issueLabel)
    .where(and(eq(issueLabel.workspaceId, workspaceId), inArray(issueLabel.issueId, issueIds)))) {
    labelIds.set(entry.issueId, [...(labelIds.get(entry.issueId) ?? []), entry.labelId]);
  }
  for (const entry of await tx
    .select()
    .from(externalRef)
    .where(
      and(
        eq(externalRef.workspaceId, workspaceId),
        eq(externalRef.subjectType, 'issue'),
        inArray(externalRef.subjectId, issueIds),
      ),
    )) {
    externalRefs.set(entry.subjectId, [
      ...(externalRefs.get(entry.subjectId) ?? []),
      { source: entry.source, id: entry.externalId, url: entry.url },
    ]);
  }
  return { labelIds, externalRefs };
}
