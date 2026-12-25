import { describe, expect, it } from 'vitest';
import { MARA, mapWorld } from '../../test/linear/map-world.ts';
import { type Staged, stageSmallWorld } from '../../test/linear/staged.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import type { importedId } from '../ids.ts';
import { fingerprint } from '../merge.ts';
import { mapItem } from './index.ts';
import { embeddedFileId } from './markdown.ts';
import { mapCycle, mapIssue, mapIssueActivity, mapLabel, mapState, mapTeam } from './objects.ts';
import { sha256Hex } from './text.ts';
import type { Mapped, SourceItem } from './types.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('the mapping of the small world', () => {
  const database = useSharedDatabase();
  let staged: Staged;
  let ws: string;

  let world: ReturnType<typeof mapWorld>;
  // Looked up at call time: the world is staged once, in the first test.
  const items = (kind: string) => world.items(kind);
  const item = (kind: string, idv: string) => world.item(kind, idv);
  const clone = (source: SourceItem, payload: Record<string, unknown>) =>
    world.clone(source, payload);
  const id = (kind: Parameters<typeof importedId>[1], external: string) => world.id(kind, external);
  const build = (...args: Parameters<typeof world.build>) => world.build(...args);
  const mapped = (m: Mapped | null) => world.mapped(m);

  it('stages the world', async () => {
    staged = await stageSmallWorld(database());
    world = mapWorld(staged);
    ws = world.workspaceId;
    expect(staged.items.length).toBeGreaterThan(200);
  }, 60_000);

  describe('teams', () => {
    it('ENG: public, cycles from the newest cycle in the team zone, members of the source', () => {
      const ctx = build();
      const eng = mapped(mapTeam(item('team', 'team-eng'), ctx));
      expect(eng.id).toBe(id('team', 'team-eng'));
      expect(eng.fields).toEqual({
        key: 'ENG',
        name: 'Engineering',
        private: false,
        timezone: 'Europe/Berlin',
        cyclesEnabled: true,
        cycleWeeks: 2,
        cycleStartWeekday: 1,
        // The newest cycle starts 2025-05-01 09:00 UTC, which is 11:00 in Berlin (summer time).
        cycleStartMinute: 660,
        cycleUpcoming: 2,
        triageEnabled: true,
        estimateScale: 'fibonacci',
        movingFrom: 'linear',
      });
      // Public team: every person of the team in the source (ada, ben, mara, dev, eli).
      expect(eng.sets.members).toHaveLength(5);
      expect(eng.sets.members).toContain(MARA.id);
      expect(eng.notes).toEqual([]);
    });

    it('OPS is private, T-shirt sizes become the Fibonacci scale, and nobody new is put in a private team', () => {
      const ctx = build();
      const ops = mapped(mapTeam(item('team', 'team-ops'), ctx));
      expect(ops.fields).toMatchObject({
        private: true,
        estimateScale: 'fibonacci',
        // The newest cycle starts 2025-03-27 09:00 UTC: 10:00 in Berlin (winter time).
        cycleStartMinute: 600,
      });
      expect(ops.sets.members).toEqual([]);
      const pending = ops.notes.filter((n) => n.code === 'private_membership_pending');
      expect(pending).toHaveLength(3);
      expect(pending.every((n) => n.teamExternalId === 'team-ops')).toBe(true);
    });

    it('LAB is private (restricted), LINEAR scale; OLD is retired but a normal team', () => {
      const ctx = build();
      expect(mapped(mapTeam(item('team', 'team-lab'), ctx)).fields).toMatchObject({
        private: true,
        estimateScale: 'linear',
        cyclesEnabled: false,
        cycleStartMinute: 0,
      });
      const old = mapped(mapTeam(item('team', 'team-old'), ctx));
      expect(old.fields).toMatchObject({ key: 'OLD', private: false, estimateScale: 'off' });
    });

    it('a nine-letter key is a blocker, and so is a key another team has here, and a finished move', () => {
      const ctx = build({
        hereTeams: [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            key: 'OPS',
            movingFrom: null,
            memberIds: [],
            private: false,
            base: null,
          },
          {
            id: id('team', 'team-old'),
            key: 'OLD',
            movingFrom: null,
            memberIds: [],
            private: false,
            base: null,
          },
        ],
      });
      const long = mapTeam(item('team', 'team-long'), ctx);
      expect(long).toMatchObject({
        skip: { code: 'team_key_invalid', severity: 'blocker', teamExternalId: 'team-long' },
      });
      expect(mapTeam(item('team', 'team-ops'), ctx)).toMatchObject({
        skip: { code: 'team_key_taken', severity: 'blocker' },
      });
      expect(mapTeam(item('team', 'team-old'), ctx)).toMatchObject({
        skip: { code: 'team_finished', severity: 'blocker' },
      });
      // Everything in a team that stays out is noted too.
      expect(mapState(item('state', 'st-long-todo'), ctx)).toMatchObject({
        skip: { teamExternalId: 'team-long' },
      });
      expect(mapIssue(item('issue', 'iss-long-1'), ctx)).toMatchObject({
        skip: { teamExternalId: 'team-long' },
      });
    });

    it('the admin can make a public team private, and the settings are clamped to what the product allows', () => {
      const ctx = build({ options: { privateTeamIds: ['team-eng'] } as never });
      const eng = mapped(mapTeam(item('team', 'team-eng'), ctx));
      expect(eng.fields.private).toBe(true);
      // Only a person matched by their own address, who can sign in, is put in a private team.
      expect(eng.sets.members).toEqual([MARA.id]);
      const odd = mapped(
        mapTeam(
          clone(item('team', 'team-eng'), {
            cycleDuration: 12,
            cycleStartDay: 0,
            upcomingCycleCount: 9,
            cycleCooldownTime: 2,
            timezone: 'Nowhere/Land',
            issueEstimationType: 'exponential',
          }),
          build(),
        ),
      );
      expect(odd.fields).toMatchObject({
        cycleWeeks: 8,
        cycleStartWeekday: 7,
        cycleUpcoming: 6,
        timezone: 'UTC',
        estimateScale: 'exponential',
      });
      expect(odd.notes.map((n) => n.code).sort()).toEqual(['cooldown_ignored', 'unknown_value']);
      const low = mapped(
        mapTeam(
          clone(item('team', 'team-eng'), { cycleDuration: 0, upcomingCycleCount: 0 }),
          build(),
        ),
      );
      expect(low.fields).toMatchObject({ cycleWeeks: 2, cycleUpcoming: 2 });
    });
  });

  describe('a visibility that is not exactly "public" is not public', () => {
    it('a team with a missing or unknown visibility is private, with a line saying so', () => {
      const ctx = (over: Record<string, unknown>) => {
        const source = clone(item('team', 'team-eng'), over);
        return { source, ctx: build({}, [{ kind: 'team', item: source }]) };
      };
      for (const over of [
        { visibility: null, private: false },
        { visibility: undefined, private: false },
        { visibility: 'open' },
        { visibility: 'PUBLIC' },
      ]) {
        const { source, ctx: c } = ctx(over);
        const m = mapped(mapTeam(source, c));
        expect(m.fields.private, JSON.stringify(over)).toBe(true);
        expect(m.notes.map((n) => n.code)).toContain('unknown_value');
        expect(m.notes.find((n) => n.code === 'unknown_value')).toMatchObject({
          teamExternalId: 'team-eng',
          data: { field: 'visibility' },
        });
        expect(m.sets.members).toEqual([MARA.id]);
      }
      expect(mapped(mapTeam(item('team', 'team-eng'), build())).fields.private).toBe(false);
    });
  });

  describe('a team whose privacy was changed here', () => {
    const hereTeam = (team: string, isPrivate: boolean, wasPrivate: boolean | null) => ({
      id: id('team', team),
      key: team === 'team-eng' ? 'ENG' : 'OPS',
      movingFrom: 'linear' as const,
      memberIds: [] as string[],
      private: isPrivate,
      base: wasPrivate === null ? null : { private: fingerprint(wasPrivate) },
    });
    const subscribed = (ctx: ReturnType<typeof build>, issueId: string) =>
      mapped(
        mapIssue(
          clone(item('issue', issueId), {
            subscribers: { nodes: [{ id: 'usr-ada' }, { id: 'usr-ben' }, { id: 'usr-sync' }] },
          }),
          ctx,
        ),
      ).sets.subscribers;

    it('private there, made public here: it stays public, everybody who is not a guest will read it', () => {
      const ctx = build({ hereTeams: [hereTeam('team-ops', false, true)] });
      const ops = ctx.teams.get('team-ops');
      expect(ops?.private).toBe(true); // what the source says: the field the rule decides on
      expect(ops?.effectivePrivate).toBe(false); // what it will be here
      expect(ops?.viewers.has(MARA.id)).toBe(true);
      expect(ops?.viewers.has(id('user', 'usr-ben'))).toBe(true);
      // Joining follows the private rule: nobody new is put in.
      expect(ops?.members).toEqual([]);
      expect(subscribed(ctx, 'iss-ops-1')).toEqual(
        [id('user', 'usr-ada'), id('user', 'usr-ben')].sort(),
      );
      expect(mapped(mapTeam(item('team', 'team-ops'), ctx)).fields.private).toBe(true);
    });

    it('public there, made private here: it stays private, and only people who may join are put in', () => {
      const ctx = build({ hereTeams: [hereTeam('team-eng', true, false)] });
      const eng = ctx.teams.get('team-eng');
      expect(eng?.private).toBe(false);
      expect(eng?.effectivePrivate).toBe(true);
      expect(eng?.members).toEqual([MARA.id]);
      expect([...(eng?.viewers ?? [])]).toEqual([MARA.id]);
      expect(subscribed(ctx, 'iss-eng-1')).toEqual([]);
    });

    it('changed only there: the source wins (a flag has two values, so it cannot conflict)', () => {
      // The admin makes ENG private in the options; here it is public and was public: the change is taken.
      const taken = build({
        options: { privateTeamIds: ['team-eng'] },
        hereTeams: [hereTeam('team-eng', false, false)],
      });
      expect(taken.teams.get('team-eng')?.effectivePrivate).toBe(true);
      // The source made OPS public (an option of the admin cannot), here it is private and was private: not applicable;
      // the source says private and here is public with a base of private: here was edited, the edit stays.
      const kept = build({ hereTeams: [hereTeam('team-ops', false, true)] });
      expect(kept.teams.get('team-ops')?.effectivePrivate).toBe(false);
    });

    it('a team that is here without a base keeps what is here', () => {
      const ctx = build({ hereTeams: [hereTeam('team-ops', false, null)] });
      expect(ctx.teams.get('team-ops')?.effectivePrivate).toBe(false);
    });
  });

  describe('states, labels, cycles', () => {
    it('states: type order, then position, renumbered from 0; the second Done gets (2); duplicate is canceled', () => {
      const ctx = build();
      const eng = items('state').filter((s) => s.teamExternalId === 'team-eng');
      const rows = eng.map((s) => mapped(mapState(s, ctx)));
      const byName = Object.fromEntries(rows.map((r) => [r.externalId, r.fields]));
      expect(byName['st-eng-triage']).toMatchObject({
        name: 'Triage',
        type: 'triage',
        position: 0,
        teamId: id('team', 'team-eng'),
      });
      expect(byName['st-eng-done']).toMatchObject({ name: 'Done', type: 'completed', position: 5 });
      expect(byName['st-eng-done2']).toMatchObject({
        name: 'Done (2)',
        type: 'completed',
        position: 6,
      });
      expect(byName['st-eng-canceled']).toMatchObject({
        name: 'Canceled',
        type: 'canceled',
        position: 7,
      });
      expect(byName['st-eng-duplicate']).toMatchObject({
        name: 'Duplicate',
        type: 'canceled',
        position: 8,
      });
      expect(
        rows.map((r) => (r.fields as { position: number }).position).sort((a, b) => a - b),
      ).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      const dup = mapped(mapState(item('state', 'st-eng-duplicate'), ctx));
      expect(dup.notes.map((n) => n.code)).toEqual(['state_type_mapped']);
      expect(dup.notes[0]?.teamExternalId).toBe('team-eng');
    });

    it('labels: a multi-select group is not a group, its labels stay plain; a single-select group is one', () => {
      const ctx = build();
      expect(mapLabel(item('label', 'lbl-platform'), ctx)).toMatchObject({
        skip: { code: 'label_group_multi', teamExternalId: 'team-eng' },
      });
      expect(mapped(mapLabel(item('label', 'lbl-ios'), ctx)).fields).toMatchObject({
        name: 'iOS',
        parentId: null,
        isGroup: false,
      });
      expect(mapped(mapLabel(item('label', 'lbl-area'), ctx)).fields).toMatchObject({
        name: 'Area',
        isGroup: true,
        parentId: null,
      });
      expect(mapped(mapLabel(item('label', 'lbl-area-web'), ctx)).fields).toMatchObject({
        name: 'Web',
        parentId: id('label', 'lbl-area'),
        teamId: id('team', 'team-eng'),
      });
      expect(mapped(mapLabel(item('label', 'lbl-bug'), ctx)).fields).toMatchObject({
        teamId: null,
        name: 'Bug',
      });
    });

    it('labels: the same name twice in one scope becomes "Group: Name", then (2)', () => {
      const base = item('label', 'lbl-front');
      const twin = (idv: string, extra: Record<string, unknown>): SourceItem => ({
        ...base,
        externalId: idv,
        parentExternalId: null,
        payload: {
          ...base.payload,
          id: idv,
          name: 'Web',
          createdAt: '2025-06-01T00:00:00.000Z',
          ...extra,
        },
      });
      const extra = [
        {
          kind: 'label',
          item: twin('lbl-web-2', {
            parent: { id: 'lbl-area' },
            createdAt: '2025-07-01T00:00:00.000Z',
          }),
        },
        {
          kind: 'label',
          item: twin('lbl-web-3', {
            parent: { id: 'lbl-area' },
            createdAt: '2025-08-01T00:00:00.000Z',
          }),
        },
        { kind: 'label', item: twin('lbl-web-4', { createdAt: '2025-09-01T00:00:00.000Z' }) },
      ];
      const ctx = build({}, extra);
      const name = (labelId: string) =>
        (
          mapped(
            mapLabel(
              ctx.labels.has(labelId)
                ? (extra.find((e) => e.item.externalId === labelId)?.item ?? item('label', labelId))
                : item('label', labelId),
              ctx,
            ),
          ).fields as { name: string }
        ).name;
      // 'Web' of the group Area was made first (March) and keeps its name.
      expect(name('lbl-area-web')).toBe('Web');
      expect(name('lbl-web-2')).toBe('Area: Web');
      expect(name('lbl-web-3')).toBe('Area: Web (2)');
      expect(name('lbl-web-4')).toBe('Web (2)');
    });

    it('cycles: dates, the days of the charts, and what is already over', () => {
      const ctx = build();
      const c1 = mapped(mapCycle(item('cycle', 'cyc-eng-1'), ctx));
      expect(c1.fields).toMatchObject({
        teamId: id('team', 'team-eng'),
        number: 1,
        name: null,
        startsAt: '2025-03-06T09:00:00.000Z',
        endsAt: '2025-03-20T09:00:00.000Z',
        timezone: 'Europe/Berlin',
        startedAt: '2025-03-06T09:00:00.000Z',
        completedAt: '2025-03-20T09:00:00.000Z',
      });
      const days = (c1.fields as { days: { day: string }[] }).days;
      expect(days).toHaveLength(14);
      expect(days[0]).toEqual({
        day: '2025-03-06',
        scopeCount: 1,
        scopePoints: 3,
        completedCount: 1,
        completedPoints: 2,
      });
      expect(days[13]?.day).toBe('2025-03-19');
      // Running now: started, not completed. In the future: neither.
      expect(mapped(mapCycle(item('cycle', 'cyc-eng-4'), ctx)).fields).toMatchObject({
        startedAt: '2025-04-17T09:00:00.000Z',
        completedAt: null,
      });
      expect(mapped(mapCycle(item('cycle', 'cyc-eng-5'), ctx)).fields).toMatchObject({
        startedAt: null,
        completedAt: null,
      });
      expect(mapped(mapCycle(item('cycle', 'cyc-ops-1'), ctx)).fields).toMatchObject({
        name: 'Spring cleaning',
      });
    });

    it('cycles: two that start together are moved a minute apart, and the history is rounded', () => {
      const base = item('cycle', 'cyc-eng-1');
      const twin = clone(base, {
        id: 'cyc-eng-1b',
        number: 9,
        scopeHistory: [2.4, 2.6],
        issueCountHistory: [1.5],
        completedScopeHistory: [],
        completedIssueCountHistory: [],
      });
      const ctx = build({}, [{ kind: 'cycle', item: { ...twin, externalId: 'cyc-eng-1b' } }]);
      const first = mapped(mapCycle(base, ctx));
      const second = mapped(mapCycle({ ...twin, externalId: 'cyc-eng-1b' }, ctx));
      expect(first.fields).toMatchObject({ startsAt: '2025-03-06T09:00:00.000Z' });
      expect(second.fields).toMatchObject({ startsAt: '2025-03-06T09:01:00.000Z' });
      expect((second.fields as { days: unknown[] }).days).toEqual([
        { day: '2025-03-06', scopeCount: 2, scopePoints: 2, completedCount: 0, completedPoints: 0 },
        { day: '2025-03-07', scopeCount: 0, scopePoints: 3, completedCount: 0, completedPoints: 0 },
      ]);
    });
  });

  describe('issues', () => {
    it('ENG-1: every field, its files, labels and subscribers', () => {
      const ctx = build();
      const m = mapped(mapIssue(item('issue', 'iss-eng-1'), ctx));
      expect(m.id).toBe(id('issue', 'iss-eng-1'));
      expect(m.url).toBe('https://example.test/orchard/issue/ENG-1');
      const f = m.fields as import('./objects.ts').IssueFields;
      expect(f.place).toEqual({ teamId: id('team', 'team-eng'), number: 1 });
      expect(f).toMatchObject({
        title: 'Outline the harvest board',
        priority: 0,
        estimate: 8,
        dueDate: null,
        assigneeId: id('user', 'usr-ada'),
        creatorId: id('user', 'usr-ben'),
        parentId: null,
        sortOrder: 1,
        createdAt: '2025-03-08T09:00:00.000Z',
        updatedAt: '2025-03-11T09:00:00.000Z',
        archivedAt: null,
        state: {
          stateId: id('state', 'st-eng-done'),
          startedAt: null,
          completedAt: '2025-03-23T09:00:00.000Z',
          canceledAt: null,
        },
        project: {
          projectId: id('project', 'prj-atlas'),
          milestoneId: id('milestone', 'ms-atlas-1'),
        },
        cycleId: id('cycle', 'cyc-eng-1'),
      });
      expect(m.sets.labels).toEqual([id('label', 'lbl-front'), id('label', 'lbl-area-web')].sort());
      expect(m.sets.subscribers).toEqual([id('user', 'usr-ben')]);
      // Five files in the text: all become embed references, each kept once.
      expect(m.files).toHaveLength(5);
      expect((f.description.match(/embed:/g) ?? []).length).toBe(5);
      expect(f.description).not.toContain(staged.fileHosts[0] as string);
      for (const file of m.files)
        expect(file.id).toBe(
          embeddedFileId(ws, { type: 'issue', externalId: 'iss-eng-1', id: m.id }, file.sourceKey),
        );
    });

    it('a sub-issue points at its parent; a parent in another team is allowed when both are imported', () => {
      const ctx = build();
      expect(
        (mapped(mapIssue(item('issue', 'iss-eng-2'), ctx)).fields as { parentId: string }).parentId,
      ).toBe(id('issue', 'iss-eng-1'));
      const ops = mapped(mapIssue(item('issue', 'iss-ops-3'), ctx));
      expect((ops.fields as { parentId: string }).parentId).toBe(id('issue', 'iss-eng-1'));
    });

    it('a reference to something that does not come over is dropped and noted', () => {
      const ctx = build();
      const ghost = mapped(
        mapIssue(
          clone(item('issue', 'iss-eng-1'), {
            parent: { id: 'iss-nowhere' },
            cycle: { id: 'cyc-ops-1' },
            project: { id: 'prj-nowhere' },
            projectMilestone: { id: 'ms-atlas-1' },
            labelIds: ['lbl-incident', 'lbl-area', 'lbl-bug'],
          }),
          ctx,
        ),
      );
      const f = ghost.fields as import('./objects.ts').IssueFields;
      expect(f.parentId).toBeNull();
      expect(f.cycleId).toBeNull();
      expect(f.project).toEqual({ projectId: null, milestoneId: null });
      expect(ghost.sets.labels).toEqual([id('label', 'lbl-bug')]);
      const fields = ghost.notes
        .filter((n) => n.code === 'reference_skipped')
        .map((n) => n.data.field);
      expect(fields.sort()).toEqual(['cycle', 'label', 'label', 'milestone', 'parent', 'project']);
      expect(
        ghost.notes.every((n) => n.teamExternalId === 'team-eng' && n.identifier === 'ENG-1'),
      ).toBe(true);
    });

    it('estimates are rounded and clamped, and said so', () => {
      const ctx = build();
      const lab = mapped(mapIssue(item('issue', 'iss-lab-1'), ctx));
      expect((lab.fields as { estimate: number }).estimate).toBe(3);
      expect(lab.notes).toContainEqual(
        expect.objectContaining({ code: 'estimate_rounded', data: { from: 2.5, to: 3 } }),
      );
      const big = mapped(mapIssue(clone(item('issue', 'iss-eng-1'), { estimate: 500 }), ctx));
      expect((big.fields as { estimate: number }).estimate).toBe(64);
      const eight = mapped(mapIssue(item('issue', 'iss-eng-8'), ctx));
      expect((eight.fields as { estimate: number }).estimate).toBe(13);
    });

    it('who wrote it: nobody, a bot or an outside person is the Linear member, with the name on the first line', () => {
      const ctx = build();
      const byTitle = (title: string) => {
        const found = items('issue').find((i) => i.payload.title === title);
        if (!found) throw new Error(title);
        return mapped(mapIssue(found, ctx));
      };
      const bot = byTitle('Incoming from the form');
      expect((bot.fields as { creatorId: string }).creatorId).toBe(ctx.linearAuthor.memberId);
      expect(
        (bot.fields as { description: string }).description.startsWith(
          '*Form Hook, in Linear:*\n\n',
        ),
      ).toBe(true);
      const outside = byTitle('Reported by a supplier');
      expect(
        (outside.fields as { description: string }).description.startsWith(
          '*Pat Outsider, in Linear:*\n\n',
        ),
      ).toBe(true);
      const nobody = byTitle('Created by a deleted account');
      expect((nobody.fields as { creatorId: string }).creatorId).toBe(ctx.linearAuthor.memberId);
      expect((nobody.fields as { description: string }).description).toBe(
        'Description of "Created by a deleted account".',
      );
    });

    it('hostile text: bidirectional characters, NUL and lone surrogates go; markup is kept as text for the renderer', () => {
      const ctx = build();
      const find = (start: string) =>
        items('issue').find((i) => String(i.payload.title).startsWith(start)) as SourceItem;
      const bidi = mapped(mapIssue(find('Name with a bidirectional'), ctx));
      expect((bidi.fields as { title: string }).title).toBe(
        'Name with a bidirectional override evil.png',
      );
      expect((bidi.fields as { description: string }).description).toBe(
        'Contains a NUL here:  and a lone surrogate:  end.',
      );
      const script = mapped(mapIssue(find('Text with <script>'), ctx));
      expect((script.fields as { description: string }).description).toBe(
        'Hostile <script>alert(1)</script> text\n\n[click me](javascript:alert(1))\n\n<img src=x onerror=alert(1)>',
      );
    });

    it('a title over 255 characters is cut on a whole character, whole as the first line of the text, and noted', () => {
      const ctx = build();
      const title = `${'é'.repeat(252)}👨‍👩‍👧 tail`;
      const m = mapped(
        mapIssue(clone(item('issue', 'iss-eng-1'), { title, description: 'Body.' }), ctx),
      );
      const f = m.fields as import('./objects.ts').IssueFields;
      expect([...f.title].length).toBeLessThanOrEqual(255);
      expect(f.title).toBe('é'.repeat(252));
      expect(f.description.startsWith(title)).toBe(true);
      expect(f.description.endsWith('Body.')).toBe(true);
      expect(m.notes).toContainEqual(
        expect.objectContaining({
          code: 'value_shortened',
          data: expect.objectContaining({ field: 'title' }),
        }),
      );
    });

    it('a description over the limit keeps its whole text as a file and says so', () => {
      const ctx = build();
      const text = `${'long '.repeat(30_000)}`;
      const m = mapped(mapIssue(clone(item('issue', 'iss-eng-1'), { description: text }), ctx));
      const f = m.fields as { description: string };
      expect([...f.description].length).toBeLessThanOrEqual(100_000);
      const file = m.files.find((x) => x.sourceKey.startsWith('text:'));
      expect(file?.sourceKey).toBe(`text:${sha256Hex(text)}`);
      expect(f.description.endsWith(`[Full text](embed:${file?.id})`)).toBe(true);
      expect(m.notes.some((n) => n.code === 'value_shortened' && n.data.file === true)).toBe(true);
    });

    it('trashed and archived issues come over archived; a moved issue keeps its old identifier for links', () => {
      const ctx = build();
      const thrown = mapped(mapIssue(item('issue', 'iss-eng-15'), ctx));
      expect((thrown.fields as { archivedAt: string }).archivedAt).toBe('2025-04-12T09:00:00.000Z');
      expect(ctx.identifiers.get('OPS-9')).toBe('ENG-16');
      expect(ctx.identifiers.get('ENG-16')).toBe('ENG-16');
    });

    it('subscribers are only people who see the team: nobody in a private team they are not in', () => {
      const ctx = build();
      const many = items('issue').find(
        (i) => i.payload.title === 'Subscribed by many',
      ) as SourceItem;
      expect(mapped(mapIssue(many, ctx)).sets.subscribers).toHaveLength(5);
      const inOps = mapped(
        mapIssue(
          clone(item('issue', 'iss-ops-1'), {
            subscribers: { nodes: [{ id: 'usr-ada' }, { id: 'usr-ben' }, { id: 'usr-sync' }] },
          }),
          ctx,
        ),
      );
      // OPS is private and nobody is put in it by the import: nobody sees it, so nobody is subscribed.
      expect(inOps.sets.subscribers).toEqual([]);
    });

    it('the history line: where it came from and the states it went through, at most 20', () => {
      const ctx = build();
      const row = mapIssueActivity(item('issue', 'iss-eng-1'), ctx);
      expect(row).toEqual({
        teamId: id('team', 'team-eng'),
        issueId: id('issue', 'iss-eng-1'),
        type: 'issue.imported',
        client: 'import',
        createdAt: '2025-04-20T00:00:00.000Z',
        toValue: {
          source: 'Linear',
          identifier: 'ENG-1',
          url: 'https://example.test/orchard/issue/ENG-1',
          createdAt: '2025-03-08T09:00:00.000Z',
          author: 'Ben Lindqvist',
          previousIdentifiers: [],
          states: [{ name: 'Done', from: '2025-03-08T09:00:00.000Z', to: null }],
        },
      });
      const spans = Array.from({ length: 25 }, (_, i) => ({
        id: `s${i}`,
        stateId: 'st-eng-todo',
        startedAt: `2025-03-${String(i + 1).padStart(2, '0')}T09:00:00.000Z`,
        endedAt: null,
      }));
      const long = mapIssueActivity(
        clone(item('issue', 'iss-eng-1'), { stateHistory: { nodes: spans } }),
        ctx,
      );
      expect(long?.toValue.states).toHaveLength(20);
      expect(long?.toValue.states[19]?.from).toBe('2025-03-25T09:00:00.000Z');
    });
  });

  // The rest of the kinds are covered in the second half of this file (relations, comments, links, projects,
  // initiatives, documents, views, templates) and in plan.test.ts (the whole run).
  it('maps every kind through the one entry point', () => {
    const ctx = build();
    expect(mapItem('membership', item('membership', 'mem-eng-ada'), ctx)).toBeNull();
    expect(mapItem('user', item('user', 'usr-ada'), ctx)).toBeNull();
    expect(mapItem('team', item('team', 'team-eng'), ctx)).toMatchObject({ kind: 'team' });
  });
});
