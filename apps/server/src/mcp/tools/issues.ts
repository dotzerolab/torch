import { commentAdd, issueCreate, issueGet, issueSearch, issueUpdate } from '@torch/mcp';
import type { IssueCreateInput, IssueUpdateInput } from '@torch/shared/mutations/issue';
import { createComment } from '../../comments/service.ts';
import { createIssue } from '../../issues/create-issue.ts';
import { getIssue } from '../../issues/get-issue.ts';
import { scanIssues } from '../../issues/scan.ts';
import { updateIssue } from '../../issues/update-issue.ts';
import { type BoundTool, bindTool, type ToolContext, type ToolOutcome } from '../context.ts';
import {
  resolveCycleRef,
  resolveLabelRefs,
  resolveMemberRef,
  resolveProjectRef,
  resolveStateRef,
  resolveTeamRef,
} from '../refs.ts';
import { failed, invalidField, notFound } from './failure.ts';
import { commentOut, describeIssues, namedPeople, readIssue } from './issue-read.ts';

/** The person's date for "overdue": what the client says, else today in UTC (the server keeps no member time zone). */
export const dayOf = (ctx: ToolContext, today: string | undefined): string =>
  today ?? ctx.now().toISOString().slice(0, 10);

type Refusal = Extract<ToolOutcome, { ok: false }>;
type Resolved<T> = { value: T } | { refusal: Refusal };
const ok = <T>(value: T): Resolved<T> => ({ value });

/** The fields both create and update take as names or references, turned into ids. A reference that does not resolve is
 * one answer, whether it does not exist or the person may not see it. */
async function resolveFields(
  ctx: ToolContext,
  teamId: string,
  input: {
    state?: string | undefined;
    assignee?: string | null | undefined;
    project?: string | null | undefined;
    cycle?: string | null | undefined;
    labels?: string[] | undefined;
  },
): Promise<Resolved<Partial<IssueCreateInput> & { labelIds?: string[] }>> {
  const out: Partial<IssueCreateInput> & { labelIds?: string[] } = {};
  if (input.state !== undefined) {
    const id = await resolveStateRef(ctx.orm, ctx.actor, teamId, input.state);
    if (!id) return { refusal: invalidField('state') };
    out.stateId = id;
  }
  if (input.assignee !== undefined) {
    if (input.assignee === null) out.assigneeId = null;
    else {
      const id = await resolveMemberRef(ctx.orm, ctx.actor, input.assignee);
      if (!id) return { refusal: invalidField('assignee') };
      out.assigneeId = id;
    }
  }
  if (input.project !== undefined) {
    if (input.project === null) out.projectId = null;
    else {
      const id = await resolveProjectRef(ctx.orm, ctx.actor, input.project);
      if (!id) return { refusal: invalidField('project') };
      out.projectId = id;
    }
  }
  if (input.cycle !== undefined) {
    if (input.cycle === null) out.cycleId = null;
    else {
      const id = await resolveCycleRef(ctx.orm, ctx.actor, input.cycle);
      if (!id) return { refusal: invalidField('cycle') };
      out.cycleId = id;
    }
  }
  if (input.labels !== undefined) {
    const ids = await resolveLabelRefs(ctx.orm, ctx.actor, teamId, input.labels);
    if (!ids) return { refusal: invalidField('labels') };
    out.labelIds = ids;
  }
  return ok(out);
}

export const issueTools: readonly BoundTool[] = [
  bindTool(issueSearch, async (ctx, input) => {
    let teamId: string | undefined;
    if (input.team !== undefined) {
      const found = await resolveTeamRef(ctx.orm, ctx.actor, input.team);
      if (!found) return notFound();
      teamId = found;
    }
    const page = await scanIssues(ctx.orm, ctx.actor, {
      filter: input.filter ?? {},
      ...(teamId === undefined ? {} : { teamId }),
      ...(input.q === undefined ? {} : { q: input.q }),
      includeArchived: input.includeArchived === true,
      today: dayOf(ctx, input.today),
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (!page.ok) return failed(page);
    return {
      ok: true,
      data: {
        items: await describeIssues(ctx, page.value.items, input.detail === true),
        nextCursor: page.value.nextCursor,
      },
    };
  }),

  bindTool(issueGet, (ctx, input) => readIssue(ctx, input.ref, input.commentsCursor)),

  bindTool(issueCreate, async (ctx, input) => {
    const teamId = await resolveTeamRef(ctx.orm, ctx.actor, input.team);
    if (!teamId) return notFound();
    const fields = await resolveFields(ctx, teamId, input);
    if ('refusal' in fields) return fields.refusal;
    const created = await createIssue(
      ctx.orm,
      ctx.actor,
      {
        ...fields.value,
        teamId,
        title: input.title,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
      },
      input.idempotency_key === undefined ? {} : { idempotencyKey: input.idempotency_key },
    );
    if (!created.ok) return failed(created.error);
    return readIssue(ctx, created.body.issue.id);
  }),

  bindTool(issueUpdate, async (ctx, input) => {
    const current = await getIssue(ctx.orm, ctx.actor, input.ref);
    if (!current.ok) return failed(current);
    const { id, teamId } = current.value;
    const fields = await resolveFields(ctx, teamId, input);
    if ('refusal' in fields) return fields.refusal;

    // Only what the caller sent: an absent field is left alone, null clears (assignee, project, cycle, dueDate).
    const changes: IssueUpdateInput = {};
    if (input.title !== undefined) changes.title = input.title;
    if (input.description !== undefined) changes.description = input.description;
    if (input.priority !== undefined) changes.priority = input.priority;
    if (input.dueDate !== undefined) changes.dueDate = input.dueDate;
    if (fields.value.stateId !== undefined) changes.stateId = fields.value.stateId;
    if (fields.value.assigneeId !== undefined) changes.assigneeId = fields.value.assigneeId;
    if (fields.value.projectId !== undefined) changes.projectId = fields.value.projectId;
    if (fields.value.cycleId !== undefined) changes.cycleId = fields.value.cycleId;
    if (fields.value.labelIds !== undefined) {
      // The list the caller gave replaces the labels: what is new is added, what is gone is removed.
      const wanted = new Set(fields.value.labelIds);
      const held = new Set(current.value.labelIds);
      const add = [...wanted].filter((label) => !held.has(label));
      const remove = [...held].filter((label) => !wanted.has(label));
      if (add.length > 0) changes.addLabelIds = add;
      if (remove.length > 0) changes.removeLabelIds = remove;
    }

    const sent = Object.keys(input).some(
      (key) => key !== 'ref' && (input as Record<string, unknown>)[key] !== undefined,
    );
    if (!sent) {
      return {
        ok: false,
        error: 'invalid_input',
        message: 'Nothing to change: send at least one field.',
      };
    }
    // Labels that are already as asked make no change; the answer is the issue as it stands.
    if (Object.keys(changes).length > 0) {
      const updated = await updateIssue(ctx.orm, ctx.actor, id, changes);
      if (!updated.ok) return failed(updated);
    }
    return readIssue(ctx, id);
  }),

  bindTool(commentAdd, async (ctx, input) => {
    const found = await getIssue(ctx.orm, ctx.actor, input.ref);
    if (!found.ok) return failed(found);
    const made = await createComment(
      ctx.orm,
      ctx.actor,
      found.value.id,
      { body: input.body, ...(input.parentId === undefined ? {} : { parentId: input.parentId }) },
      input.idempotency_key === undefined ? {} : { idempotencyKey: input.idempotency_key },
    );
    if (!made.ok) return failed(made);
    const people = await namedPeople(ctx, [made.value.authorId]);
    return {
      ok: true,
      data: { issue: { ref: found.value.identifier }, comment: commentOut(made.value, people) },
    };
  }),
];
