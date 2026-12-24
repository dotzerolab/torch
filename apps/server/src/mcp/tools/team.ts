// The people views: who can receive a handoff, what each person holds, and the period report. They show what the app
// shows this person (the services decide: a guest sees the people they can see and has no load or report); a tool only
// adds the reference of each handoff, `H-12`.
import { handoff_report, team_list, team_load } from '@torch/mcp';
import type { PeriodSpec } from '@torch/shared/handoff-period';
import { getReport } from '../../handoffs/report.ts';
import { getTeamLoad, listTeamPeople } from '../../handoffs/team.ts';
import { type BoundTool, bindTool } from '../context.ts';
import { refusedBy } from './handoffs.ts';
import { refOf } from './handoffs-shape.ts';

const invalid = (message: string) => ({ ok: false as const, error: 'invalid_input', message });

export const teamTools: readonly BoundTool[] = [
  bindTool(team_list, async (ctx) => {
    const listed = await listTeamPeople(ctx.orm, ctx.actor);
    return listed.ok ? { ok: true, data: listed.value } : refusedBy(listed);
  }),

  bindTool(team_load, async (ctx) => {
    const load = await getTeamLoad(ctx.orm, ctx.actor);
    if (!load.ok) return refusedBy(load);
    return {
      ok: true,
      data: {
        people: load.value.people.map((person) => ({
          ...person,
          open: person.open.map((entry) => ({ ...entry, ref: refOf(entry.number) })),
        })),
      },
    };
  }),

  bindTool(handoff_report, async (ctx, input) => {
    // Which of the two ways to name a period was used; the range itself is judged by the service.
    let spec: PeriodSpec;
    if (input.from !== undefined || input.until !== undefined) {
      if (input.from === undefined || input.until === undefined)
        return invalid('from and until go together.');
      if (input.period !== undefined || input.days !== undefined)
        return invalid('Use a period or from and until, not both.');
      spec = { from: input.from, until: input.until };
    } else if (input.period === 'days') {
      if (input.days === undefined) return invalid('days is needed with period "days".');
      spec = { period: 'days', days: input.days };
    } else {
      if (input.days !== undefined) return invalid('days goes with period "days".');
      spec = { period: input.period ?? 'last_week' };
    }
    const report = await getReport(ctx.orm, ctx.actor, spec, { now: ctx.now() });
    if (!report.ok) return refusedBy(report);
    const withRef = <T extends { number: number }>(row: T) => ({ ...row, ref: refOf(row.number) });
    return {
      ok: true,
      data: {
        ...report.value,
        toLookAt: report.value.toLookAt.map(withRef),
        closed: report.value.closed.map(withRef),
        sent: report.value.sent.map(withRef),
      },
    };
  }),
];
