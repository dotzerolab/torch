// Issue templates (spec section 6, P1g): a named set of fields a new issue of one team starts with. Not synced: the
// screens read them over REST, like saved views. Anybody who can see the team uses its templates (a guest too); an owner
// or admin who can see the team writes them. Who may do what is decided by the shared permission module
// (`canUseTemplates`, `canManageTemplates`); this file adds the lookups and the answers: a team or a template the actor
// cannot see is 404, one they see but may not change is 403. A template points at ids only, and every id is checked at
// save against the team (a state of another team, an archived label, a person who cannot see the team is 400 naming the
// field and nothing about what the id points at).
import { issueTemplate, team, teamMember, workflowState } from '@torch/shared/db/schema';
import {
  type Actor,
  canManageTemplates,
  canSeeMember,
  canSeeTeam,
  canUseTemplates,
  type TeamAccess,
} from '@torch/shared/permissions';
import {
  MAX_TEMPLATES_PER_TEAM,
  type TemplateDto,
  type TemplateFields,
  templateFields,
  templateInput,
  templateUpdateInput,
} from '@torch/shared/templates';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { membersWhoCanSeeTeam, usableLabels, visibleTeam } from '../issues/references.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { type ClientActor, withClientOf } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';

export type TemplateResult<T> = { ok: true; value: T } | Failure;

type TemplateRow = typeof issueTemplate.$inferSelect;
type TeamedRow = TemplateRow & { teamId: string };

const hasTeam = (row: TemplateRow): row is TeamedRow => row.teamId !== null;

/** The fields of a row as stored; a row that is not valid (written by hand) reads as an empty template. */
function storedFields(row: TemplateRow): TemplateFields {
  const parsed = templateFields.safeParse(row.fields);
  return parsed.success ? parsed.data : {};
}

const toDto = (row: TeamedRow, fields: TemplateFields): TemplateDto => ({
  id: row.id,
  teamId: row.teamId,
  name: row.name,
  fields,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The actor as the database says now, or the 401 for a member who is gone. */
async function freshActor(tx: Tx, requested: ClientActor): Promise<ClientActor | Failure> {
  const fresh = await currentActor(tx, requested);
  return fresh ? withClientOf(fresh, requested) : refuse('unauthenticated', 401);
}

/** A readable first problem of a rejected body, the way the other routes word it. */
function invalidMessage(issues: readonly { path: PropertyKey[]; message: string }[]) {
  const first = issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return { message: `${where}${first?.message ?? 'The request is not valid.'}` };
}

/** The refusal of a field that cannot be used in the team: it names the field and says nothing about the id. */
const unusable = (field: string): Failure =>
  refuse('invalid_input', 400, {
    message: `${field}: this value cannot be used in this team.`,
    details: { field },
  });

/**
 * The ids of `fields` against the team, inside the transaction that writes: the state belongs to the team and is not
 * archived, the labels are usable by an issue of the team, the assignee is an active member who can see the team. Returns
 * the failure of the first one that is not, or null.
 */
async function checkFields(
  tx: Tx,
  access: TeamAccess,
  fields: TemplateFields,
): Promise<Failure | null> {
  if (fields.stateId !== undefined) {
    const [state] = await tx
      .select({ archivedAt: workflowState.archivedAt })
      .from(workflowState)
      .where(
        and(
          eq(workflowState.workspaceId, access.workspaceId),
          eq(workflowState.teamId, access.id),
          eq(workflowState.id, fields.stateId),
        ),
      );
    if (!state || state.archivedAt) return unusable('fields.stateId');
  }
  if (fields.labelIds !== undefined && fields.labelIds.length > 0) {
    const labels = await usableLabels(tx, access.workspaceId, access.id, fields.labelIds);
    if (labels === null) return unusable('fields.labelIds');
  }
  if (fields.assigneeId !== undefined && fields.assigneeId !== null) {
    const people = await membersWhoCanSeeTeam(tx, access, [fields.assigneeId]);
    if (!people.has(fields.assigneeId)) return unusable('fields.assigneeId');
  }
  return null;
}

/** The template as it is stored: ids once each, in the order given. */
const normalised = (fields: TemplateFields): TemplateFields =>
  fields.labelIds ? { ...fields, labelIds: [...new Set(fields.labelIds)] } : fields;

/**
 * The templates of the teams the actor can see, or of `teamId` alone (a team they cannot see is 404). By name. A
 * reader who cannot see the person a template names as assignee (a guest) gets the template without that person.
 */
export async function listTemplates(
  orm: Orm,
  requested: ClientActor,
  options: { teamId?: string } = {},
): Promise<TemplateResult<TemplateDto[]>> {
  if (options.teamId !== undefined && !isUuid(options.teamId)) return refuse('not_found', 404);
  return orm.transaction(
    async (tx) => {
      const actor = await freshActor(tx, requested);
      if ('ok' in actor) return actor;
      let teamIds: string[];
      if (options.teamId !== undefined) {
        const access = await visibleTeam(tx, actor, options.teamId);
        if (!access || !canUseTemplates(actor, access)) return refuse('not_found', 404);
        teamIds = [access.id];
      } else {
        const teams = await tx
          .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
          .from(team)
          .where(eq(team.workspaceId, actor.workspaceId));
        teamIds = teams
          .filter((access) => canUseTemplates(actor, access))
          .map((access) => access.id);
      }
      if (teamIds.length === 0) return { ok: true as const, value: [] };

      const rows = (
        await tx
          .select()
          .from(issueTemplate)
          .where(
            and(
              eq(issueTemplate.workspaceId, actor.workspaceId),
              inArray(issueTemplate.teamId, teamIds),
            ),
          )
          .orderBy(
            asc(sql`lower(${issueTemplate.name})`),
            asc(issueTemplate.name),
            asc(issueTemplate.id),
          )
      ).filter(hasTeam);

      const withFields = rows.map((row) => ({ row, fields: storedFields(row) }));
      const hidden = await assigneesHiddenFrom(
        tx,
        actor,
        withFields.flatMap(({ fields }) => (fields.assigneeId ? [fields.assigneeId] : [])),
      );
      return {
        ok: true as const,
        value: withFields.map(({ row, fields }) => {
          if (!fields.assigneeId || !hidden.has(fields.assigneeId)) return toDto(row, fields);
          const { assigneeId: _hidden, ...rest } = fields;
          return toDto(row, rest);
        }),
      };
    },
    { accessMode: 'read only' },
  );
}

/** Of `ids`, the people the actor cannot see (`canSeeMember`): only a guest has any. */
async function assigneesHiddenFrom(
  tx: Tx,
  actor: Actor,
  ids: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0 || actor.role !== 'guest') return new Set();
  const memberships = await tx
    .select({ memberId: teamMember.memberId, teamId: teamMember.teamId })
    .from(teamMember)
    .where(
      and(eq(teamMember.workspaceId, actor.workspaceId), inArray(teamMember.memberId, unique)),
    );
  const hidden = new Set<string>();
  for (const id of unique) {
    const teamIds = new Set(
      memberships.filter((row) => row.memberId === id).map((row) => row.teamId),
    );
    if (!canSeeMember(actor, { id, workspaceId: actor.workspaceId, teamIds })) hidden.add(id);
  }
  return hidden;
}

export async function createTemplate(
  orm: Orm,
  requested: ClientActor,
  input: unknown,
): Promise<TemplateResult<TemplateDto>> {
  const parsed = templateInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400, invalidMessage(parsed.error.issues));
  const data = parsed.data;
  return orm.transaction(async (tx) => {
    const actor = await freshActor(tx, requested);
    if ('ok' in actor) return actor;
    const access = await visibleTeam(tx, actor, data.teamId);
    if (!access) return refuse('not_found', 404);
    if (!canManageTemplates(actor, access)) return refuse('forbidden', 403);
    // The team row serialises the creates of one team, so the count below is the count the insert adds to.
    await tx.select({ id: team.id }).from(team).where(eq(team.id, access.id)).for('update');
    const fields = normalised(data.fields);
    const bad = await checkFields(tx, access, fields);
    if (bad) return bad;
    const [{ total } = { total: 0 }] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(issueTemplate)
      .where(
        and(eq(issueTemplate.workspaceId, actor.workspaceId), eq(issueTemplate.teamId, access.id)),
      );
    if (total >= MAX_TEMPLATES_PER_TEAM) return refuse('template_limit', 409);
    const [row] = await tx
      .insert(issueTemplate)
      .values({ workspaceId: actor.workspaceId, teamId: access.id, name: data.name, fields })
      .returning();
    if (!row || !hasTeam(row)) throw new Error('template insert returned no row');
    return { ok: true as const, value: toDto(row, fields) };
  });
}

/** The template under a row lock, the team access it is judged by, and the actor as of now; 404 where either is not visible. */
async function lockVisible(tx: Tx, requested: ClientActor, templateId: string) {
  const actor = await freshActor(tx, requested);
  if ('ok' in actor) return { refusal: actor };
  const [row] = await tx
    .select()
    .from(issueTemplate)
    .where(and(eq(issueTemplate.workspaceId, actor.workspaceId), eq(issueTemplate.id, templateId)))
    .for('update');
  if (!row || !hasTeam(row)) return { refusal: refuse('not_found', 404) };
  const access = await visibleTeam(tx, actor, row.teamId);
  if (!access || !canSeeTeam(actor, access)) return { refusal: refuse('not_found', 404) };
  return { row, actor, access };
}

export async function updateTemplate(
  orm: Orm,
  requested: ClientActor,
  templateId: string,
  input: unknown,
): Promise<TemplateResult<TemplateDto>> {
  const parsed = templateUpdateInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400, invalidMessage(parsed.error.issues));
  const changes = parsed.data;
  if (!isUuid(templateId)) return refuse('not_found', 404);
  return orm.transaction(async (tx) => {
    const locked = await lockVisible(tx, requested, templateId);
    if (locked.refusal) return locked.refusal;
    const { row, actor, access } = locked;
    if (!canManageTemplates(actor, access)) return refuse('forbidden', 403);
    const fields = changes.fields === undefined ? undefined : normalised(changes.fields);
    if (fields) {
      const bad = await checkFields(tx, access, fields);
      if (bad) return bad;
    }
    const [after] = await tx
      .update(issueTemplate)
      .set({
        updatedAt: new Date(),
        ...(changes.name === undefined ? {} : { name: changes.name }),
        ...(fields === undefined ? {} : { fields }),
      })
      .where(and(eq(issueTemplate.id, row.id), eq(issueTemplate.workspaceId, actor.workspaceId)))
      .returning();
    if (!after || !hasTeam(after)) throw new Error('template update returned no row');
    return { ok: true as const, value: toDto(after, fields ?? storedFields(after)) };
  });
}

export async function deleteTemplate(
  orm: Orm,
  requested: ClientActor,
  templateId: string,
): Promise<TemplateResult<{ id: string }>> {
  if (!isUuid(templateId)) return refuse('not_found', 404);
  return orm.transaction(async (tx) => {
    const locked = await lockVisible(tx, requested, templateId);
    if (locked.refusal) return locked.refusal;
    const { row, actor, access } = locked;
    if (!canManageTemplates(actor, access)) return refuse('forbidden', 403);
    await tx
      .delete(issueTemplate)
      .where(and(eq(issueTemplate.id, row.id), eq(issueTemplate.workspaceId, actor.workspaceId)));
    return { ok: true as const, value: { id: templateId } };
  });
}
