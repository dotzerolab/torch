import { issue, member, workspace } from '@torch/shared/db/schema';
import { IMPORT_KINDS } from '@torch/shared/import-access';
import { count, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { applyMapped, applyPeople } from '../../test/linear/apply.ts';
import { MARA, mapWorld, NOW } from '../../test/linear/map-world.ts';
import { type Staged, stageSmallWorld } from '../../test/linear/staged.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { mapItem } from './index.ts';
import {
  mapComment,
  mapDocument,
  mapInitiative,
  mapLink,
  mapMilestone,
  mapProject,
  mapProjectUpdate,
  mapRelation,
} from './objects.ts';
import { sha256Hex } from './text.ts';
import type { Mapped, SourceItem } from './types.ts';
import { mapTemplate, mapView } from './views.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)(
  'the mapping of the small world: what hangs on issues and projects',
  () => {
    const database = useSharedDatabase();
    let w: ReturnType<typeof mapWorld>;
    let staged: Staged;
    // Looked up at call time: the world is staged once, in the first test.
    const item = (kind: string, idv: string) => w.item(kind, idv);
    const items = (kind: string) => w.items(kind);
    const clone = (source: SourceItem, payload: Record<string, unknown>) =>
      w.clone(source, payload);
    const id = (...args: Parameters<typeof w.id>) => w.id(...args);
    const build = (...args: Parameters<typeof w.build>) => w.build(...args);
    const mapped = (m: Mapped | null) => w.mapped(m);
    const fieldsOf = <T>(m: Mapped | null) => mapped(m).fields as T;

    it('stages the world', async () => {
      staged = await stageSmallWorld(database());
      w = mapWorld(staged);
    }, 60_000);

    describe('relations', () => {
      it('keeps the direction of "blocks" both ways, and one row for a pair that is listed twice', () => {
        const ctx = build();
        expect(mapped(mapRelation(item('relation', 'rel-1'), ctx)).fields).toEqual({
          teamId: id('team', 'team-eng'),
          issueId: id('issue', 'iss-eng-3'),
          relatedTeamId: id('team', 'team-eng'),
          relatedIssueId: id('issue', 'iss-eng-4'),
          type: 'blocks',
          createdBy: ctx.linearAuthor.memberId,
          createdAt: '2025-03-18T09:00:00.000Z',
        });
        expect(mapped(mapRelation(item('relation', 'rel-2'), ctx)).fields).toMatchObject({
          issueId: id('issue', 'iss-eng-4'),
          type: 'blocks',
        });
        // A duplicate between two issues is one row whichever way it was written: the first one wins.
        expect(mapped(mapRelation(item('relation', 'rel-3'), ctx)).fields).toMatchObject({
          issueId: id('issue', 'iss-eng-9'),
          relatedIssueId: id('issue', 'iss-eng-3'),
          type: 'duplicate',
        });
        expect(mapRelation(item('relation', 'rel-4'), ctx)).toMatchObject({
          skip: { code: 'not_imported', teamExternalId: 'team-eng' },
        });
      });

      it('similar becomes related, related has the lower id first, and a pair is one row', () => {
        const ctx = build();
        const r5 = fieldsOf<{ issueId: string; relatedIssueId: string; type: string }>(
          mapRelation(item('relation', 'rel-5'), ctx),
        );
        expect(r5.type).toBe('related');
        expect(r5.issueId < r5.relatedIssueId).toBe(true);
        expect(mapRelation(item('relation', 'rel-6'), ctx)).toMatchObject({
          skip: { code: 'not_imported' },
        });
        const r7 = fieldsOf<{ issueId: string; relatedIssueId: string; type: string }>(
          mapRelation(item('relation', 'rel-7'), ctx),
        );
        expect(r7.type).toBe('related');
        expect(r7.issueId < r7.relatedIssueId).toBe(true);
        expect(mapRelation(item('relation', 'rel-8'), ctx)).toMatchObject({
          skip: { code: 'not_imported' },
        });
      });

      it('across teams: each end carries its own team', () => {
        const ctx = build();
        const r9 = fieldsOf<Record<string, string>>(mapRelation(item('relation', 'rel-9'), ctx));
        const ends = [
          [r9.issueId, r9.teamId],
          [r9.relatedIssueId, r9.relatedTeamId],
        ];
        expect(ends).toContainEqual([id('issue', 'iss-eng-2'), id('team', 'team-eng')]);
        expect(ends).toContainEqual([id('issue', 'iss-ops-1'), id('team', 'team-ops')]);
      });

      it('a line about a relation across two teams names its own issue only', () => {
        const ctx = build();
        const original = item('relation', 'rel-9');
        const payload = original.payload as { issue: unknown; relatedIssue: unknown };
        const again = {
          ...original,
          externalId: 'rel-9-again',
          payload: { ...payload, issue: payload.relatedIssue, relatedIssue: payload.issue },
        };
        const skip = (mapRelation(again, ctx) as { skip: { code: string; identifier: string } })
          .skip;
        expect(skip.code).toBe('not_imported');
        expect(skip.identifier).toMatch(/^[A-Z]+-\d+$/);
        // The same pair inside one team still names both ends.
        const inside = {
          ...item('relation', 'rel-6'),
        };
        expect(
          (mapRelation(inside, ctx) as { skip: { identifier: string } }).skip.identifier,
        ).toMatch(/ related /);
      });

      it('a relation to an issue that does not come over is left out and said', () => {
        const ctx = build();
        const lonely = clone(item('relation', 'rel-1'), {
          relatedIssue: { id: 'iss-nowhere', team: { id: 'team-eng' } },
        });
        expect(mapRelation(lonely, ctx)).toMatchObject({
          skip: { code: 'reference_skipped', teamExternalId: 'team-eng' },
        });
      });
    });

    describe('comments', () => {
      const comment = (cid: string, over: Record<string, unknown> = {}) =>
        mapComment(clone(item('comment', cid), over), build());

      it('a root comment, a reply, a resolved thread', () => {
        const ctx = build();
        expect(mapped(mapComment(item('comment', 'cmt-0-root'), ctx)).fields).toEqual({
          teamId: id('team', 'team-eng'),
          issueId: id('issue', 'iss-eng-1'),
          parentId: null,
          authorId: MARA.id,
          body: 'Root comment 0 on ENG-1.',
          reactions: {},
          createdAt: '2025-03-19T09:00:00.000Z',
          editedAt: null,
          resolvedAt: null,
          resolvedBy: null,
          deletedAt: null,
        });
        expect(mapped(mapComment(item('comment', 'cmt-0-reply'), ctx)).fields).toMatchObject({
          parentId: id('comment', 'cmt-0-root'),
          authorId: id('user', 'usr-ben'),
        });
        expect(mapped(mapComment(item('comment', 'cmt-resolved'), ctx)).fields).toMatchObject({
          resolvedAt: '2025-03-25T09:00:00.000Z',
          resolvedBy: id('user', 'usr-ada'),
        });
        // Only a root can be resolved here.
        const reply = fieldsOf<{ resolvedAt: string | null }>(
          comment('cmt-0-reply', { resolvedAt: '2025-03-25T09:00:00.000Z' }),
        );
        expect(reply.resolvedAt).toBeNull();
      });

      it('reactions: the ones offered here, others by their sign, custom ones dropped and counted', () => {
        const ctx = build();
        const m = mapped(mapComment(item('comment', 'cmt-reactions'), ctx));
        expect((m.fields as { reactions: unknown }).reactions).toEqual({
          '👍': [id('user', 'usr-ada')],
          '🎉': [MARA.id],
        });
        expect(m.notes).toContainEqual(
          expect.objectContaining({
            code: 'reaction_dropped',
            data: { count: 1 },
            teamExternalId: 'team-eng',
          }),
        );
        const fire = fieldsOf<{ reactions: Record<string, string[]> }>(
          comment('cmt-reactions', {
            reactions: [
              { id: 'a', emoji: 'fire', user: { id: 'usr-ada' } },
              { id: 'b', emoji: '👀', user: { id: 'usr-ada' } },
              { id: 'c', emoji: 'rocket', externalUser: { id: 'x' } },
            ],
          }),
        );
        expect(fire.reactions).toEqual({
          '🔥': [id('user', 'usr-ada')],
          '👀': [id('user', 'usr-ada')],
        });
      });

      it('nobody, a bot, an outside person: the Linear member and the name on the first line', () => {
        const ctx = build();
        const body = (cid: string) =>
          mapped(mapComment(item('comment', cid), ctx)).fields as {
            body: string;
            authorId: string;
          };
        expect(body('cmt-no-author')).toMatchObject({
          authorId: ctx.linearAuthor.memberId,
          body: 'Written by an account that no longer exists.',
        });
        expect(body('cmt-bot')).toMatchObject({
          authorId: ctx.linearAuthor.memberId,
          body: '*Build Bot, in Linear:*\n\nDeployed to staging.',
        });
        expect(body('cmt-outside').body).toBe(
          '*Pat Outsider, in Linear:*\n\nThanks, this fixes it for us.',
        );
      });

      it('an inline comment starts with the sentence it is about, quoted', () => {
        const m = mapped(mapComment(item('comment', 'cmt-inline'), build()));
        expect(m.fields).toMatchObject({
          issueId: id('issue', 'iss-eng-1'),
          body: '> Description of "Outline the harvest board".\n\nThis sentence needs a source.',
        });
      });

      it('hostile text is cleaned and kept as text', () => {
        const m = mapped(mapComment(item('comment', 'cmt-hostile'), build()));
        expect((m.fields as { body: string }).body).toBe(
          'Click <script>alert(1)</script> or [here](javascript:alert(1)). Name: fdp.exe and NUL: end.',
        );
      });

      it('a comment over 20,000 characters is cut with a link to its whole text', () => {
        const ctx = build();
        const source = item('comment', 'cmt-long');
        const m = mapped(mapComment(source, ctx));
        const body = (m.fields as { body: string }).body;
        expect([...body].length).toBeLessThanOrEqual(20_000);
        expect(body.startsWith('long long')).toBe(true);
        const file = m.files.find((f) => f.sourceKey.startsWith('text:'));
        expect(file?.sourceKey).toBe(`text:${sha256Hex(source.payload.body as string)}`);
        expect(file?.ownerType).toBe('issue');
        expect(body.endsWith(`\n\n[Full text](embed:${file?.id})`)).toBe(true);
        expect(m.notes.map((n) => n.code)).toContain('value_shortened');
      });

      it('a comment on a project, an update, a document or an initiative is written under that text', () => {
        const ctx = build();
        expect(mapComment(item('comment', 'cmt-project-1'), ctx)).toMatchObject({
          skip: { code: 'moved_into_text', teamExternalId: 'team-eng' },
        });
        expect(mapComment(item('comment', 'cmt-doc-3'), ctx)).toMatchObject({
          skip: { code: 'moved_into_text', teamExternalId: 'team-ops' },
        });
        expect(mapComment(item('comment', 'cmt-doc-2'), ctx)).toMatchObject({
          skip: { code: 'moved_into_text' },
        });
      });

      it('a comment on a thrown away issue still comes over; one on an issue that does not, does not', () => {
        const ctx = build();
        expect(mapped(mapComment(item('comment', 'cmt-trashed'), ctx)).fields).toMatchObject({
          issueId: id('issue', 'iss-eng-15'),
        });
        const lost = clone(item('comment', 'cmt-0-root'), {
          issue: { id: 'iss-nowhere', team: { id: 'team-eng' } },
        });
        expect(mapComment(lost, ctx)).toMatchObject({ skip: { code: 'reference_skipped' } });
      });

      it('a reply whose parent is not staged loses the thread and says so', () => {
        const ctx = build();
        const orphan = clone(item('comment', 'cmt-0-reply'), { parent: { id: 'cmt-gone' } });
        const m = mapped(mapComment(orphan, ctx));
        expect((m.fields as { parentId: null }).parentId).toBeNull();
        expect(m.notes.map((n) => n.code)).toContain('reference_skipped');
      });
    });

    describe('links', () => {
      it('a link to a page, and a link to an uploaded file', () => {
        const ctx = build();
        expect(mapped(mapLink(item('link', 'att-1'), ctx)).fields).toEqual({
          teamId: id('team', 'team-eng'),
          issueId: id('issue', 'iss-eng-1'),
          url: 'https://example.test/code/pull/1',
          title: 'Add the harvest board',
          createdBy: id('user', 'usr-ben'),
          createdAt: '2025-03-21T09:00:00.000Z',
        });
        const file = mapped(mapLink(item('link', 'att-4'), ctx));
        expect(file.files).toHaveLength(1);
        expect((file.fields as { url: string }).url).toBe(file.files[0]?.sourceKey);
        expect(file.files[0]?.ownerType).toBe('issue');
      });

      it('a title over 255 characters is cut; an address that is not http(s) is left out', () => {
        const ctx = build();
        const cut = mapped(mapLink(clone(item('link', 'att-1'), { title: 'T'.repeat(400) }), ctx));
        expect([...(cut.fields as { title: string }).title]).toHaveLength(255);
        expect(cut.notes.map((n) => n.code)).toEqual(['value_shortened']);
        expect(
          mapLink(clone(item('link', 'att-1'), { url: 'javascript:alert(1)' }), ctx),
        ).toMatchObject({ skip: { code: 'unknown_value' } });
      });
    });

    describe('projects', () => {
      it('Atlas: summary, text with its links and comments, health from the latest update, sets', () => {
        const ctx = build();
        const m = mapped(mapProject(item('project', 'prj-atlas'), ctx));
        const f = m.fields as Record<string, string | null>;
        expect(f).toMatchObject({
          name: 'Atlas',
          icon: null,
          summary: 'Atlas: a short summary',
          leadId: id('user', 'usr-ben'),
          status: 'started',
          startDate: '2025-03-08',
          targetDate: '2025-05-02',
          health: 'at_risk',
          healthAt: '2025-03-15T09:00:00.000Z',
          createdBy: id('user', 'usr-ada'),
          createdAt: '2025-03-07T09:00:00.000Z',
          updatedAt: '2025-04-12T09:00:00.000Z',
          archivedAt: null,
        });
        expect(f.content).toMatch(
          /^# Atlas\n\nLonger text of the project\.\n\n#### Links\n\n- \[Design notes\]\(https:\/\/example\.test\/notes\/1\)\n\n#### 2025-\d\d-\d\d · Comment, Ben Lindqvist\n\nLooks good\.$/,
        );
        expect(m.sets).toEqual({
          teams: [id('team', 'team-eng')],
          members: [id('user', 'usr-ada')],
        });
        expect(m.teamExternalId).toBe('team-eng');
      });

      it('a project over a private team is filed under that team in the report; Bridge spans two teams', () => {
        const ctx = build();
        const bridge = mapped(mapProject(item('project', 'prj-bridge'), ctx));
        expect(bridge.teamExternalId).toBe('team-ops');
        expect(bridge.sets.teams).toEqual([id('team', 'team-eng'), id('team', 'team-ops')].sort());
        expect(bridge.fields).toMatchObject({ status: 'planned', health: 'off_track' });
        const harbor = mapped(mapProject(item('project', 'prj-harbor'), ctx));
        expect(harbor.teamExternalId).toBe('team-ops');
      });

      it('a thrown away project comes over archived and canceled', () => {
        const m = mapped(mapProject(item('project', 'prj-lantern'), build()));
        expect(m.fields).toMatchObject({
          archivedAt: '2025-04-22T09:00:00.000Z',
          status: 'canceled',
        });
      });

      it('an emoji icon stays; a target before the start is dropped and said; a long summary is cut', () => {
        const ctx = build();
        const m = mapped(
          mapProject(
            clone(item('project', 'prj-atlas'), {
              icon: '🚀',
              targetDate: '2025-01-01',
              description: 'S'.repeat(300),
            }),
            ctx,
          ),
        );
        expect(m.fields).toMatchObject({ icon: '🚀', targetDate: null });
        expect([...(m.fields as { summary: string }).summary]).toHaveLength(255);
        expect(m.notes.map((n) => n.code).sort()).toEqual(['unknown_value', 'value_shortened']);
        expect(m.notes.every((n) => n.teamExternalId === 'team-eng')).toBe(true);
      });

      it('milestones and updates', () => {
        const ctx = build();
        expect(mapped(mapMilestone(item('milestone', 'ms-atlas-1'), ctx)).fields).toEqual({
          projectId: id('project', 'prj-atlas'),
          name: 'Alpha',
          description: 'Alpha milestone\n\nNotes of Alpha',
          targetDate: '2025-04-02',
          sortOrder: 1,
          createdAt: '2025-03-09T09:00:00.000Z',
          updatedAt: '2025-04-02T09:00:00.000Z',
        });
        const update = mapped(mapProjectUpdate(item('project_update', 'pu-atlas-1'), ctx));
        expect(update.fields).toMatchObject({
          projectId: id('project', 'prj-atlas'),
          authorId: id('user', 'usr-ben'),
          health: 'on_track',
          createdAt: '2025-03-14T09:00:00.000Z',
          editedAt: null,
          deletedAt: null,
        });
        expect((update.fields as { body: string }).body).toMatch(
          /^Update 1 on the project\.\n\n- done: a thing\n- next: another thing\n\n#### 2025-\d\d-\d\d · Comment, Ben Lindqvist\n\nThanks for the update\.$/,
        );
        expect(
          mapped(mapProjectUpdate(item('project_update', 'pu-atlas-2'), ctx)).fields,
        ).toMatchObject({ health: 'at_risk' });
      });
    });

    describe('initiatives', () => {
      it('a public initiative: its text, links, updates and their comments, and its projects', () => {
        const ctx = build();
        const m = mapped(mapInitiative(item('initiative', 'ini-reliability'), ctx));
        const f = m.fields as { description: string; ownerId: string; targetDate: string };
        expect(f.description).toMatch(
          /^# Reliability\n\n#### Links\n\n- \[Outline\]\(https:\/\/example\.test\/outline\)/,
        );
        expect(f.description).toContain('Update (onTrack)');
        for (const text of ['The first quarter went well.', 'Great progress.', 'Worth doing.'])
          expect(f.description).toContain(text);
        expect(f).toMatchObject({ ownerId: id('user', 'usr-ada'), targetDate: '2025-06-01' });
        expect(m.sets.projects).toEqual(
          [id('project', 'prj-atlas'), id('project', 'prj-bridge')].sort(),
        );
      });

      it('an initiative with a missing or unknown visibility is left out, and one nobody can filter on loses its name', () => {
        const withPayload = (id0: string, over: Record<string, unknown>) => {
          const source = clone(item('initiative', id0), over);
          return { source, ctx: build({}, [{ kind: 'initiative', item: source }]) };
        };
        for (const visibility of [null, undefined, 'weird', 'PUBLIC']) {
          const { source, ctx: c } = withPayload('ini-reliability', { visibility });
          expect(mapInitiative(source, c)).toMatchObject({
            skip: { code: 'unknown_value', data: { field: 'visibility' } },
          });
        }
        const odd = withPayload('ini-ops-private', { leadTeam: null });
        const noTeam = mapInitiative(odd.source, odd.ctx);
        const ctx = build();
        expect(noTeam).toMatchObject({
          skip: {
            code: 'private_initiative_skipped',
            teamExternalId: null,
            identifier: 'ini-ops-private',
          },
        });
        // With a lead team the note can be filtered on it, so the name stays.
        expect(mapInitiative(item('initiative', 'ini-ops-private'), ctx)).toMatchObject({
          skip: { teamExternalId: 'team-ops', identifier: 'Operations overhaul' },
        });
      });

      it('a private initiative, or one led by a private team, is left out', () => {
        const ctx = build();
        expect(mapInitiative(item('initiative', 'ini-ops-private'), ctx)).toMatchObject({
          skip: {
            code: 'private_initiative_skipped',
            severity: 'warning',
            teamExternalId: 'team-ops',
          },
        });
        const viaTeam = clone(item('initiative', 'ini-reliability'), {
          leadTeam: { id: 'team-ops' },
        });
        expect(
          mapInitiative(viaTeam, build({}, [{ kind: 'initiative', item: viaTeam }])),
        ).toMatchObject({
          skip: { code: 'private_initiative_skipped' },
        });
      });
    });

    describe('documents', () => {
      it('a document of a team, of a project, of an issue', () => {
        const ctx = build();
        const team = mapped(mapDocument(item('document', 'doc-team'), ctx));
        expect(team.fields).toMatchObject({
          teamId: id('team', 'team-eng'),
          title: 'Engineering handbook',
          createdBy: id('user', 'usr-ada'),
          updatedBy: id('user', 'usr-ada'),
          projectId: null,
          archivedAt: null,
        });
        expect((team.fields as { body: string }).body).toMatch(
          /^# Engineering handbook\n\nBody of the document\.\n\n#### 2025-\d\d-\d\d · Comment, Ben Lindqvist\n\nPlease add a section on releases\.$/,
        );
        expect(mapped(mapDocument(item('document', 'doc-project'), ctx)).fields).toMatchObject({
          teamId: id('team', 'team-eng'),
          projectId: id('project', 'prj-atlas'),
        });
        expect(mapped(mapDocument(item('document', 'doc-issue'), ctx)).fields).toMatchObject({
          teamId: id('team', 'team-eng'),
          projectId: null,
        });
        expect(mapped(mapDocument(item('document', 'doc-ops'), ctx)).teamExternalId).toBe(
          'team-ops',
        );
        expect(mapped(mapDocument(item('document', 'doc-trashed'), ctx)).fields).toMatchObject({
          archivedAt: '2025-04-17T09:00:00.000Z',
        });
      });

      it('a document of the whole workspace goes to the team the admin picks; without one it is listed', () => {
        expect(mapDocument(item('document', 'doc-workspace'), build())).toMatchObject({
          skip: { code: 'reference_skipped', severity: 'warning' },
        });
        const ctx = build({ options: { workspaceDocumentsTeamId: 'team-eng' } });
        const m = mapped(mapDocument(item('document', 'doc-workspace'), ctx));
        expect(m.fields).toMatchObject({ teamId: id('team', 'team-eng'), title: 'House rules' });
        expect(m.notes.map((n) => n.code)).toEqual(['workspace_document_placed']);
      });

      it('a document whose parent is left out, unknown or in a team that stays out is left out with it', () => {
        const picked = build({ options: { workspaceDocumentsTeamId: 'team-eng' } });
        const base = item('document', 'doc-team');
        const orphan = (over: Record<string, unknown>) =>
          mapDocument(
            clone(base, { team: null, project: null, issue: null, initiative: null, ...over }),
            picked,
          );
        // The initiative is private and is left out: so is its document, never the picked team.
        expect(
          orphan({ initiative: { id: 'ini-ops-private' } }),
          'private initiative',
        ).toMatchObject({ skip: { code: 'reference_skipped' } });
        expect(orphan({ initiative: { id: 'ini-nowhere' } }), 'unknown initiative').toMatchObject({
          skip: { code: 'reference_skipped' },
        });
        expect(orphan({ project: { id: 'prj-nowhere' } }), 'unknown project').toMatchObject({
          skip: { code: 'reference_skipped' },
        });
        expect(
          orphan({ issue: { id: 'iss-nowhere', team: { id: 'team-eng' } } }),
          'unknown issue',
        ).toMatchObject({ skip: { code: 'reference_skipped' } });
        expect(
          orphan({ issue: { id: 'iss-long-1', team: { id: 'team-long' } } }),
          'issue of a blocked team',
        ).toMatchObject({ skip: { code: 'reference_skipped' } });
        expect(orphan({ cycle: { id: 'cyc-nowhere' } }), 'unknown cycle').toMatchObject({
          skip: { code: 'reference_skipped' },
        });
        // A document of a public initiative, and one with no parent at all, go to the picked team.
        expect(mapped(orphan({ initiative: { id: 'ini-reliability' } })).fields).toMatchObject({
          teamId: id('team', 'team-eng'),
        });
        expect(mapped(orphan({})).fields).toMatchObject({ teamId: id('team', 'team-eng') });
        // Without a picked team, the document of a public initiative is listed.
        expect(
          mapDocument(clone(base, { team: null, initiative: { id: 'ini-reliability' } }), build()),
        ).toMatchObject({ skip: { code: 'reference_skipped' } });
      });

      it('a personal document is left out; a page with a parent is called Parent / Page', () => {
        const ctx = build();
        expect(mapDocument(item('document', 'doc-personal'), ctx)).toMatchObject({
          skip: { code: 'personal_document_skipped' },
        });
        const child = clone(item('document', 'doc-team'), {
          parentDocument: { id: 'doc-project' },
        });
        const ctx2 = build({}, [{ kind: 'document', item: { ...child, externalId: 'doc-team' } }]);
        expect(mapped(mapDocument(child, ctx2)).fields).toMatchObject({
          title: 'Atlas brief / Engineering handbook',
        });
      });
    });

    describe('views and templates', () => {
      it('shared and personal issue views with simple filters', () => {
        const ctx = build();
        expect(mapped(mapView(item('view', 'view-eng-urgent'), ctx)).fields).toMatchObject({
          teamId: id('team', 'team-eng'),
          ownerId: id('user', 'usr-ada'),
          name: 'Urgent in engineering',
          filters: { priority: [1] },
          shared: true,
        });
        const personal = clone(item('view', 'view-personal'), { team: { id: 'team-eng' } });
        expect(mapped(mapView(personal, ctx)).fields).toMatchObject({
          teamId: id('team', 'team-eng'),
          shared: false,
          ownerId: id('user', 'usr-ada'),
        });
        expect(mapped(mapView(item('view', 'view-ops'), ctx)).teamExternalId).toBe('team-ops');
      });

      // The views here belong to a team, and no screen lists one that has none: stored, it would be counted as brought
      // over and never be seen by anybody.
      it('a view of no team is left out and named, the shared and the personal one', () => {
        const ctx = build();
        for (const view of [
          item('view', 'view-personal'),
          { ...clone(item('view', 'view-eng-urgent'), { team: null }), teamExternalId: null },
        ]) {
          expect(mapView(view, ctx)).toMatchObject({
            skip: { code: 'view_skipped', data: { reason: 'no_team' } },
          });
        }
      });

      // A personal view is read by its owner alone, and the report by every administrator.
      it('a personal view that is left out is not named', () => {
        const ctx = build();
        const personal = (payload: Record<string, unknown>) =>
          mapView(clone(item('view', 'view-personal'), payload), ctx);
        for (const payload of [{}, { team: { id: 'team-eng' }, modelName: 'Project' }]) {
          expect(personal(payload)).toMatchObject({
            skip: { code: 'view_skipped', identifier: null },
          });
        }
      });

      it('anything the views here cannot say is left out with its name', () => {
        const ctx = build();
        expect(mapView(item('view', 'view-workspace'), ctx)).toMatchObject({
          skip: { code: 'view_skipped', identifier: 'Everything open' },
        });
        expect(mapView(item('view', 'view-projects'), ctx)).toMatchObject({
          skip: { code: 'view_skipped', identifier: 'Active projects' },
        });
        expect(mapView(item('view', 'view-initiatives'), ctx)).toMatchObject({
          skip: { code: 'view_skipped' },
        });
        const bad = (filterData: unknown) =>
          mapView(clone(item('view', 'view-eng-urgent'), { filterData }), ctx);
        for (const filterData of [
          { or: [{ priority: { eq: 1 } }] },
          { title: { contains: 'x' } },
          { priority: { gte: 2 } },
          { state: { id: { eq: 'st-nowhere' } } },
          { assignee: { isMe: { eq: true } } },
          { priority: { eq: 9 } },
          { state: { type: { nin: ['completed'] } } },
        ]) {
          expect(bad(filterData), JSON.stringify(filterData)).toMatchObject({
            skip: { code: 'view_skipped' },
          });
        }
      });

      it('filters on state, type, people, labels, cycle and project are carried over with the ids of here', () => {
        const ctx = build();
        const ok = (filterData: unknown) =>
          fieldsOf<{ filters: unknown }>(
            mapView(clone(item('view', 'view-eng-urgent'), { filterData }), ctx),
          ).filters;
        expect(ok({ state: { id: { in: ['st-eng-todo', 'st-eng-progress'] } } })).toEqual({
          state: [id('state', 'st-eng-todo'), id('state', 'st-eng-progress')],
        });
        expect(ok({ state: { type: { in: ['started', 'duplicate'] } } })).toEqual({
          stateType: ['started', 'canceled'],
        });
        expect(
          ok({ assignee: { id: { eq: 'usr-ben' } }, creator: { id: { eq: 'usr-ada' } } }),
        ).toEqual({ assignee: [id('user', 'usr-ben')], creator: [id('user', 'usr-ada')] });
        expect(ok({ assignee: { null: true } })).toEqual({ assignee: ['none'] });
        expect(ok({ labels: { some: { id: { in: ['lbl-bug'] } } } })).toEqual({
          label: [id('label', 'lbl-bug')],
        });
        expect(ok({ cycle: { id: { eq: 'cyc-eng-1' } }, project: { null: true } })).toEqual({
          cycle: [id('cycle', 'cyc-eng-1')],
          project: ['none'],
        });
        expect(ok({})).toEqual({});
      });

      it('issue templates come over; other kinds are listed', () => {
        const ctx = build();
        expect(mapped(mapTemplate(item('template', 'tpl-issue'), ctx)).fields).toEqual({
          teamId: id('team', 'team-eng'),
          name: 'Template issue',
          fields: { title: 'From issue', description: 'Body of the issue template.' },
        });
        expect(mapped(mapTemplate(item('template', 'tpl-ops'), ctx)).teamExternalId).toBe(
          'team-ops',
        );
        for (const t of ['tpl-document', 'tpl-project', 'tpl-recurring', 'tpl-release']) {
          expect(mapTemplate(item('template', t), ctx), t).toMatchObject({
            skip: { code: 'template_skipped' },
          });
        }
      });
    });

    describe('the whole world', () => {
      it('every fixture object is mapped or noted: none disappears', () => {
        const ctx = build();
        const tally: Record<string, { mapped: number; skipped: number }> = {};
        const loose: string[] = [];
        for (const kind of IMPORT_KINDS) {
          if (kind === 'user') continue;
          const t = { mapped: 0, skipped: 0 };
          tally[kind] = t;
          for (const source of items(kind)) {
            const result = mapItem(kind, source, ctx);
            if (!result) {
              loose.push(`${kind}/${source.externalId}`);
              continue;
            }
            const notes = 'skip' in result ? [result.skip] : result.notes;
            if ('skip' in result) {
              t.skipped++;
              // A skipped object has a reason, and the team of the object when it has one.
              if (!result.skip.code || !result.skip.kind)
                loose.push(`${kind}/${source.externalId}: no reason`);
            } else t.mapped++;
            if (source.teamExternalId !== null) {
              for (const n of notes) {
                if (n.teamExternalId === null)
                  loose.push(`${kind}/${source.externalId}: a note without its team (${n.code})`);
              }
            }
          }
        }
        expect(loose).toEqual([]);
        expect(tally).toEqual({
          team: { mapped: 4, skipped: 1 },
          state: { mapped: 19, skipped: 3 },
          label: { mapped: 11, skipped: 1 },
          cycle: { mapped: 7, skipped: 0 },
          project: { mapped: 4, skipped: 0 },
          milestone: { mapped: 5, skipped: 0 },
          project_update: { mapped: 4, skipped: 0 },
          initiative: { mapped: 1, skipped: 1 },
          document: { mapped: 5, skipped: 2 },
          issue: { mapped: 37, skipped: 3 },
          relation: { mapped: 6, skipped: 3 },
          comment: { mapped: 50, skipped: 10 },
          link: { mapped: 6, skipped: 0 },
          view: { mapped: 2, skipped: 4 },
          template: { mapped: 2, skipped: 4 },
        });
      });

      it('the staged parts of an object are all read into it: memberships and projects of initiatives', () => {
        const ctx = build();
        let seen = 0;
        for (const team of ctx.teams.values()) seen += team.members.length + team.pending.length;
        expect(seen).toBe(items('membership').length);
        expect(ctx.initiativeProjects.get('ini-reliability')).toEqual(['prj-atlas', 'prj-bridge']);
        expect(ctx.initiativeProjects.get('ini-ops-private')).toEqual(['prj-harbor']);
        expect(items('initiative_project')).toHaveLength(3);
      });

      it('every mapped row passes the database checks', async () => {
        class Rollback extends Error {}
        const db = database();
        // An empty workspace of its own, so no team of the fixture has the same key.
        const slug = `checks-${Math.random().toString(36).slice(2, 10)}`;
        await expect(
          db.orm.transaction(async (tx) => {
            const [fresh] = await tx.insert(workspace).values({ name: 'Checks', slug }).returning();
            const workspaceId = (fresh as { id: string }).id;
            await tx.insert(member).values({
              id: MARA.id,
              workspaceId,
              email: MARA.email,
              name: MARA.name,
              handle: MARA.handle,
              role: MARA.role,
              activatedAt: MARA.activatedAt,
            });
            const ctx = build({ workspaceId });
            const list: { mapped: Extract<Mapped, { fields: unknown }>; item: SourceItem }[] = [];
            for (const kind of IMPORT_KINDS) {
              if (kind === 'user') continue;
              for (const source of items(kind)) {
                const result = mapItem(kind, source, ctx);
                if (result && !('skip' in result)) list.push({ mapped: result, item: source });
              }
            }
            expect(list.length).toBeGreaterThan(150);
            await applyPeople(tx, workspaceId, ctx, NOW);
            await applyMapped(tx, workspaceId, ctx, list, {
              refs: true,
              fileHost: staged.fileHosts[0],
            });
            const [rows] = await tx
              .select({ n: count() })
              .from(issue)
              .where(eq(issue.workspaceId, workspaceId));
            expect(rows?.n).toBe(37);
            throw new Rollback();
          }),
        ).rejects.toBeInstanceOf(Rollback);
      });

      it('names the people: two the same, one suspended, one an application', () => {
        const ctx = build();
        expect(ctx.people.get('usr-mara')).toMatchObject({ how: 'email', memberId: MARA.id });
        expect(ctx.people.get('usr-sync')).toMatchObject({ how: 'service' });
        expect(ctx.people.get('usr-eli')).toMatchObject({ how: 'new', active: false });
        expect(ctx.people.get('usr-unal')?.handle).toBe('j-unal-ops');
        expect(ctx.peopleNotes.map((n) => n.code)).toEqual(['person_suspended']);
      });
    });
  },
);

export type { SourceItem };
