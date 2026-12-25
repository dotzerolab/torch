// What is in the workspace now, for the planning step to compare with what the source says. The only place the import reads
// current rows, and it reads only: a dry run writes nothing outside the import tables.
//
// A row is shown as the mapping shows an object: the same field names, the same shapes (moments as ISO text, a value that
// moves as one as one object), so that the fingerprint of a value is the same on both sides. A set (labels, members,
// projects) is a sorted list of ids.
import {
  comment,
  cycle,
  cycleDay,
  document,
  externalRef,
  initiative,
  initiativeProject,
  issue,
  issueLabel,
  issueLink,
  issueRelation,
  issueSubscriber,
  issueTemplate,
  label,
  member,
  project,
  projectMember,
  projectMilestone,
  projectTeam,
  projectUpdate,
  savedView,
  team,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import type { ImportKind } from '@torch/shared/import-access';
import { and, eq, inArray } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { HereTeam } from './map/context.ts';
import type { HereMember } from './map/people.ts';
import type { Base, HereRow } from './merge.ts';

type Reader = Pick<Orm, 'select'>;
export const SOURCE = 'linear';
/**
 * The key of a team's `external_ref.base` that says the team was written by an import and is not published yet: until
 * then it is private with no members as a placeholder, and the writer of that run decides what it will be.
 */
export const UNPUBLISHED = 'unpublished';

export type HereEntry = HereRow & { base: Base | null };
/**
 * The rows found, and `gone`: the ids that have a reference left by an earlier run but no row. A person deleted them
 * here (links, relations, milestones, templates and views are really deleted), and they must stay deleted.
 */
export type HereRows = Map<string, HereEntry> & { gone: Map<string, Base> };

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);
const sortedIds = (rows: string[]): string[] => [...new Set(rows)].sort();

export async function loadHereMembers(db: Reader, workspaceId: string): Promise<HereMember[]> {
  const rows = await db
    .select({
      id: member.id,
      email: member.email,
      name: member.name,
      handle: member.handle,
      role: member.role,
      kind: member.kind,
      deactivatedAt: member.deactivatedAt,
      activatedAt: member.activatedAt,
    })
    .from(member)
    .where(eq(member.workspaceId, workspaceId));
  return rows;
}

/** Linear user id to the member a run (or an admin) linked it to. */
export async function loadPeopleRefs(
  db: Reader,
  workspaceId: string,
): Promise<Map<string, string>> {
  const rows = await db
    .select({ externalId: externalRef.externalId, subjectId: externalRef.subjectId })
    .from(externalRef)
    .where(
      and(
        eq(externalRef.workspaceId, workspaceId),
        eq(externalRef.source, SOURCE),
        eq(externalRef.subjectType, 'member'),
      ),
    );
  return new Map(rows.map((r) => [r.externalId, r.subjectId]));
}

/** Every team of the workspace (a key taken here matters), with the people in it and what the last run saw. */
export async function loadHereTeams(db: Reader, workspaceId: string): Promise<HereTeam[]> {
  const teams = await db
    .select({ id: team.id, key: team.key, movingFrom: team.movingFrom, private: team.private })
    .from(team)
    .where(eq(team.workspaceId, workspaceId));
  if (teams.length === 0) return [];
  const members = await db
    .select({ teamId: teamMember.teamId, memberId: teamMember.memberId })
    .from(teamMember)
    .where(eq(teamMember.workspaceId, workspaceId));
  const bases = await baseOf(
    db,
    workspaceId,
    'team',
    teams.map((t) => t.id),
  );
  return teams.map((t) => ({
    id: t.id,
    key: t.key,
    movingFrom: t.movingFrom,
    private: t.private,
    memberIds: members.filter((m) => m.teamId === t.id).map((m) => m.memberId),
    base: bases.get(t.id) ?? null,
    unpublished: bases.get(t.id)?.[UNPUBLISHED] === '1',
  }));
}

async function baseOf(
  db: Reader,
  workspaceId: string,
  subjectType: string,
  ids: string[],
): Promise<Map<string, Base | null>> {
  const out = new Map<string, Base | null>();
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = await db
      .select({ subjectId: externalRef.subjectId, base: externalRef.base })
      .from(externalRef)
      .where(
        and(
          eq(externalRef.workspaceId, workspaceId),
          eq(externalRef.source, SOURCE),
          eq(externalRef.subjectType, subjectType),
          inArray(externalRef.subjectId, ids.slice(i, i + 1000)),
        ),
      );
    for (const r of rows) out.set(r.subjectId, r.base);
  }
  return out;
}

function group<T>(
  rows: T[],
  key: (row: T) => string,
  value: (row: T) => string,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), value(row)]);
  return out;
}

type Row = Record<string, unknown>;

/**
 * The rows of one kind with these ids (derived ids: the same as the ones the mapping gives), as fields and sets. An
 * object that is not here is not in the answer; one that is here without a reference has no base.
 */
export async function loadHere(
  db: Reader,
  workspaceId: string,
  kind: ImportKind,
  ids: string[],
): Promise<HereRows> {
  const out: HereRows = Object.assign(new Map<string, HereEntry>(), {
    gone: new Map<string, Base>(),
  });
  if (ids.length === 0 || kind === 'user') return out;
  const put = (
    id: string,
    fields: Row,
    sets: Record<string, string[]>,
    bases: Map<string, Base | null>,
  ) => out.set(id, { fields, sets, base: bases.get(id) ?? null });
  const w = workspaceId;
  const bases = await baseOf(db, w, kind, ids);

  switch (kind) {
    case 'team': {
      const rows = await db
        .select()
        .from(team)
        .where(and(eq(team.workspaceId, w), inArray(team.id, ids)));
      const members = group(
        await db
          .select()
          .from(teamMember)
          .where(and(eq(teamMember.workspaceId, w), inArray(teamMember.teamId, ids))),
        (r) => r.teamId,
        (r) => r.memberId,
      );
      for (const r of rows) {
        put(
          r.id,
          {
            key: r.key,
            name: r.name,
            private: r.private,
            timezone: r.timezone,
            cyclesEnabled: r.cyclesEnabled,
            cycleWeeks: r.cycleWeeks,
            cycleStartWeekday: r.cycleStartWeekday,
            cycleStartMinute: r.cycleStartMinute,
            cycleUpcoming: r.cycleUpcoming,
            triageEnabled: r.triageEnabled,
            estimateScale: r.estimateScale,
            movingFrom: r.movingFrom,
          },
          { members: sortedIds(members.get(r.id) ?? []) },
          bases,
        );
      }
      break;
    }
    case 'state': {
      const rows = await db
        .select()
        .from(workflowState)
        .where(and(eq(workflowState.workspaceId, w), inArray(workflowState.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            name: r.name,
            type: r.type,
            position: r.position,
            color: r.color,
            archivedAt: iso(r.archivedAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'label': {
      const rows = await db
        .select()
        .from(label)
        .where(and(eq(label.workspaceId, w), inArray(label.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            parentId: r.parentId,
            name: r.name,
            color: r.color,
            isGroup: r.isGroup,
            archivedAt: iso(r.archivedAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'cycle': {
      const rows = await db
        .select()
        .from(cycle)
        .where(and(eq(cycle.workspaceId, w), inArray(cycle.id, ids)));
      const days = await db
        .select()
        .from(cycleDay)
        .where(and(eq(cycleDay.workspaceId, w), inArray(cycleDay.cycleId, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            number: r.number,
            name: r.name,
            startsAt: iso(r.startsAt),
            endsAt: iso(r.endsAt),
            timezone: r.timezone,
            startedAt: iso(r.startedAt),
            completedAt: iso(r.completedAt),
            days: days
              .filter((d) => d.cycleId === r.id)
              .sort((a, b) => (a.day < b.day ? -1 : 1))
              .map((d) => ({
                day: d.day,
                scopeCount: d.scopeCount,
                scopePoints: d.scopePoints,
                completedCount: d.completedCount,
                completedPoints: d.completedPoints,
              })),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'issue': {
      const rows = await db
        .select()
        .from(issue)
        .where(and(eq(issue.workspaceId, w), inArray(issue.id, ids)));
      const labels = group(
        await db
          .select()
          .from(issueLabel)
          .where(and(eq(issueLabel.workspaceId, w), inArray(issueLabel.issueId, ids))),
        (r) => r.issueId,
        (r) => r.labelId,
      );
      const subs = group(
        await db
          .select()
          .from(issueSubscriber)
          .where(and(eq(issueSubscriber.workspaceId, w), inArray(issueSubscriber.issueId, ids))),
        (r) => r.issueId,
        (r) => r.memberId,
      );
      for (const r of rows) {
        put(
          r.id,
          {
            place: { teamId: r.teamId, number: r.number },
            title: r.title,
            description: r.description,
            priority: r.priority,
            estimate: r.estimate,
            dueDate: r.dueDate,
            assigneeId: r.assigneeId,
            creatorId: r.creatorId,
            parentId: r.parentId,
            sortOrder: r.sortOrder,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
            archivedAt: iso(r.archivedAt),
            state: {
              stateId: r.stateId,
              startedAt: iso(r.startedAt),
              completedAt: iso(r.completedAt),
              canceledAt: iso(r.canceledAt),
            },
            project: { projectId: r.projectId, milestoneId: r.projectMilestoneId },
            cycleId: r.cycleId,
          },
          {
            labels: sortedIds(labels.get(r.id) ?? []),
            subscribers: sortedIds(subs.get(r.id) ?? []),
          },
          bases,
        );
      }
      break;
    }
    case 'relation': {
      const rows = await db
        .select()
        .from(issueRelation)
        .where(and(eq(issueRelation.workspaceId, w), inArray(issueRelation.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            issueId: r.issueId,
            relatedTeamId: r.relatedTeamId,
            relatedIssueId: r.relatedIssueId,
            type: r.type,
            createdBy: r.createdBy,
            createdAt: iso(r.createdAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'comment': {
      const rows = await db
        .select()
        .from(comment)
        .where(and(eq(comment.workspaceId, w), inArray(comment.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            issueId: r.issueId,
            parentId: r.parentId,
            authorId: r.authorId,
            body: r.body,
            reactions: r.reactions,
            createdAt: iso(r.createdAt),
            editedAt: iso(r.editedAt),
            resolvedAt: iso(r.resolvedAt),
            resolvedBy: r.resolvedBy,
            deletedAt: iso(r.deletedAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'link': {
      const rows = await db
        .select()
        .from(issueLink)
        .where(and(eq(issueLink.workspaceId, w), inArray(issueLink.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            issueId: r.issueId,
            url: r.url,
            title: r.title,
            createdBy: r.createdBy,
            createdAt: iso(r.createdAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'project': {
      // The one reader of the project table outside its own module: see the list of readers in the test of the visibility of projects.
      const rows = await db
        .select()
        .from(project)
        .where(and(eq(project.workspaceId, w), inArray(project.id, ids)));
      const teams = group(
        await db
          .select()
          .from(projectTeam)
          .where(and(eq(projectTeam.workspaceId, w), inArray(projectTeam.projectId, ids))),
        (r) => r.projectId,
        (r) => r.teamId,
      );
      const members = group(
        await db
          .select()
          .from(projectMember)
          .where(and(eq(projectMember.workspaceId, w), inArray(projectMember.projectId, ids))),
        (r) => r.projectId,
        (r) => r.memberId,
      );
      for (const r of rows) {
        put(
          r.id,
          {
            name: r.name,
            icon: r.icon,
            summary: r.summary,
            content: r.content,
            leadId: r.leadId,
            status: r.status,
            startDate: r.startDate,
            targetDate: r.targetDate,
            health: r.health,
            healthAt: iso(r.healthAt),
            createdBy: r.createdBy,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
            archivedAt: iso(r.archivedAt),
          },
          { teams: sortedIds(teams.get(r.id) ?? []), members: sortedIds(members.get(r.id) ?? []) },
          bases,
        );
      }
      break;
    }
    case 'milestone': {
      const rows = await db
        .select()
        .from(projectMilestone)
        .where(and(eq(projectMilestone.workspaceId, w), inArray(projectMilestone.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            projectId: r.projectId,
            name: r.name,
            description: r.description,
            targetDate: r.targetDate,
            sortOrder: r.sortOrder,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'project_update': {
      const rows = await db
        .select()
        .from(projectUpdate)
        .where(and(eq(projectUpdate.workspaceId, w), inArray(projectUpdate.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            projectId: r.projectId,
            authorId: r.authorId,
            health: r.health,
            body: r.body,
            createdAt: iso(r.createdAt),
            editedAt: iso(r.editedAt),
            deletedAt: iso(r.deletedAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'initiative': {
      const rows = await db
        .select()
        .from(initiative)
        .where(and(eq(initiative.workspaceId, w), inArray(initiative.id, ids)));
      const projects = group(
        await db
          .select()
          .from(initiativeProject)
          .where(
            and(eq(initiativeProject.workspaceId, w), inArray(initiativeProject.initiativeId, ids)),
          ),
        (r) => r.initiativeId,
        (r) => r.projectId,
      );
      for (const r of rows) {
        put(
          r.id,
          {
            name: r.name,
            description: r.description,
            ownerId: r.ownerId,
            targetDate: r.targetDate,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
            archivedAt: iso(r.archivedAt),
          },
          { projects: sortedIds(projects.get(r.id) ?? []) },
          bases,
        );
      }
      break;
    }
    case 'document': {
      const rows = await db
        .select()
        .from(document)
        .where(and(eq(document.workspaceId, w), inArray(document.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            title: r.title,
            body: r.body,
            createdBy: r.createdBy,
            updatedBy: r.updatedBy,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
            archivedAt: iso(r.archivedAt),
            projectId: r.projectId,
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'view': {
      const rows = await db
        .select()
        .from(savedView)
        .where(and(eq(savedView.workspaceId, w), inArray(savedView.id, ids)));
      for (const r of rows) {
        put(
          r.id,
          {
            teamId: r.teamId,
            ownerId: r.ownerId,
            name: r.name,
            filters: r.filters,
            display: r.display,
            shared: r.shared,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
          },
          {},
          bases,
        );
      }
      break;
    }
    case 'template': {
      const rows = await db
        .select()
        .from(issueTemplate)
        .where(and(eq(issueTemplate.workspaceId, w), inArray(issueTemplate.id, ids)));
      for (const r of rows) {
        put(r.id, { teamId: r.teamId, name: r.name, fields: r.fields }, {}, bases);
      }
      break;
    }
  }
  for (const [id, base] of bases) if (!out.has(id)) out.gone.set(id, base ?? {});
  return out;
}

type LockedTable = typeof issue;
const TABLES: Partial<Record<ImportKind, LockedTable>> = {
  team: team as unknown as LockedTable,
  state: workflowState as unknown as LockedTable,
  label: label as unknown as LockedTable,
  cycle: cycle as unknown as LockedTable,
  issue,
  relation: issueRelation as unknown as LockedTable,
  comment: comment as unknown as LockedTable,
  link: issueLink as unknown as LockedTable,
  project: project as unknown as LockedTable,
  milestone: projectMilestone as unknown as LockedTable,
  project_update: projectUpdate as unknown as LockedTable,
  initiative: initiative as unknown as LockedTable,
  document: document as unknown as LockedTable,
  view: savedView as unknown as LockedTable,
  template: issueTemplate as unknown as LockedTable,
};

/**
 * Takes the row lock of the rows of one kind with these ids (`for no key update`, in order of id, like every writer of
 * these rows), so that what `loadHere` reads next is what nobody can change until the transaction ends: a person who is
 * editing one of them waits for the batch, and the batch sees what that person saved. A row that is gone is not an
 * error: `loadHere` then reports it as deleted here.
 */
export async function lockRows(
  tx: Pick<Orm, 'select'>,
  workspaceId: string,
  kind: ImportKind,
  ids: readonly string[],
): Promise<void> {
  const table = TABLES[kind];
  if (!table || ids.length === 0) return;
  const sorted = [...new Set(ids)].sort();
  for (let i = 0; i < sorted.length; i += 1000) {
    await tx
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), inArray(table.id, sorted.slice(i, i + 1000))))
      .orderBy(table.id)
      .for('no key update');
  }
}
