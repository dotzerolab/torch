// Connecting a workspace to the other tool, starting and canceling runs, reading the report, finishing the move of a team.
// Every function takes the person who asks as the request resolved them, and reads who they are again inside its
// transaction (an owner demoted a moment ago is not one any more). Every refusal for a person who may not see something is
// the same as for something that is not there.
//
// The key of the other tool passes through `connect` once: it is checked, sealed under the connection it belongs to, and
// held nowhere else. No answer, audit row or error carries it.
import { importConnection, importItem, importNote, importRun, team } from '@torch/shared/db/schema';
import type {
  ImportConnectAnswer,
  ImportConnectInput,
  ImportFinishAnswer,
  ImportFinishInput,
  ImportHeldTeam,
  ImportNotesPage,
  ImportNotesQuery,
  ImportNoteView,
  ImportRunAnswer,
  ImportRunDetail,
  ImportSourceTeam,
  ImportStartInput,
  ImportState,
} from '@torch/shared/import-access';
import { IMPORT_NOTES_PAGE } from '@torch/shared/import-access';
import { type Actor, canRunImport, canSeeTeam } from '@torch/shared/permissions';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  not,
  notInArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import { recordAudit } from '../../audit/log.ts';
import type { Orm, Tx } from '../../db.ts';
import { currentActor } from '../../permissions/current-actor.ts';
import { importKeyContext, sealSecret } from '../../secrets/box.ts';
import type { SecretsConfig } from '../../secrets/config.ts';
import type { AccessNotifier } from '../../sync/access-bus.ts';
import { isUuid } from '../../util/uuid.ts';
import { inspectKey } from '../linear/inspect.ts';
import { type ImportHttp, LINEAR_HTTP } from '../phase.ts';
import { optionsHash } from './options-hash.ts';
import { readerOf, reportFor } from './reader.ts';
import { done, type ImportResult, refuse } from './result.ts';
import { tlsChecksOff as tlsOff } from './tls.ts';
import { connectionView, runView } from './views.ts';

/** How long a key is kept, and how old a dry run may be for an import to follow it. */
const DAY_MS = 24 * 60 * 60_000;
const ACTIVE = ['queued', 'running', 'paused'] as const;
/** A pause that waits for a key of the same organization: typing one resumes the run. */
const WAITING_FOR_KEY = ['unauthorized', 'key_expired'];

export type ImportServiceDeps = {
  orm: Orm;
  /** SECRETS_KEY and the limits. Without a key the import is off and every function answers 404. */
  secrets: SecretsConfig;
  http?: ImportHttp;
  accessBus?: AccessNotifier;
  now?: () => Date;
  /** True when certificate checks are off; read from the environment by default. */
  tlsChecksOff?: () => boolean;
  /** Replaces `inspectKey` in tests that need an answer the stand-in cannot give. */
  inspect?: typeof inspectKey;
};

export type ImportService = ReturnType<typeof createImportService>;

const cut = (text: string, max: number) => Array.from(text).slice(0, max).join('');

export function createImportService(deps: ImportServiceDeps) {
  const { orm } = deps;
  const now = deps.now ?? (() => new Date());
  const http = deps.http ?? LINEAR_HTTP;
  const inspect = deps.inspect ?? inspectKey;
  const tlsChecksOff = deps.tlsChecksOff ?? (() => tlsOff(process.env));
  const master = deps.secrets.key;

  /** One import operation at a time per workspace (connect, start, cancel, finish, disconnect). */
  async function lock(tx: Tx, workspaceId: string): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`import:${workspaceId}`}, 0))`,
    );
  }

  /** The person as the database says now, if they may run an import. */
  async function allowed(tx: Tx, actor: Actor): Promise<Actor | null> {
    const me = await currentActor(tx, actor);
    return me && canRunImport(me) ? me : null;
  }

  const openConnection = async (tx: Tx, workspaceId: string) =>
    (
      await tx
        .select()
        .from(importConnection)
        .where(
          and(
            eq(importConnection.workspaceId, workspaceId),
            sql`${importConnection.endedAt} is null`,
          ),
        )
    )[0];

  const activeRun = async (tx: Tx, workspaceId: string) =>
    (
      await tx
        .select()
        .from(importRun)
        .where(and(eq(importRun.workspaceId, workspaceId), inArray(importRun.status, [...ACTIVE])))
    )[0];

  const keyIsHeld = (c: { keyCiphertext: string | null; expiresAt: Date }) =>
    c.keyCiphertext !== null && c.expiresAt.getTime() > now().getTime();

  // ---- state ----

  async function getState(actor: Actor): Promise<ImportResult<ImportState>> {
    if (!master) return done({ enabled: false });
    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      const at = now();
      const connection = await openConnection(tx, me.workspaceId);
      const active = await activeRun(tx, me.workspaceId);
      const [latest] = active
        ? [active]
        : await tx
            .select()
            .from(importRun)
            .where(eq(importRun.workspaceId, me.workspaceId))
            .orderBy(desc(importRun.createdAt))
            .limit(1);
      const [dryRun] = connection
        ? await tx
            .select()
            .from(importRun)
            .where(
              and(
                eq(importRun.workspaceId, me.workspaceId),
                eq(importRun.connectionId, connection.id),
                eq(importRun.kind, 'dry_run'),
                eq(importRun.status, 'done'),
                gt(importRun.finishedAt, new Date(at.getTime() - DAY_MS)),
              ),
            )
            .orderBy(desc(importRun.finishedAt))
            .limit(1)
        : [];
      const held = await tx
        .select({ id: team.id, key: team.key, name: team.name, private: team.private })
        .from(team)
        .where(and(eq(team.workspaceId, me.workspaceId), sql`${team.movingFrom} is not null`))
        .orderBy(asc(team.key));
      const heldTeams: ImportHeldTeam[] = held
        .filter((t) =>
          canSeeTeam(me, { id: t.id, workspaceId: me.workspaceId, private: t.private }),
        )
        .map((t) => ({ id: t.id, key: t.key, name: t.name }));
      return done({
        enabled: true as const,
        tlsChecksOff: tlsChecksOff(),
        connection: connection ? connectionView(connection, me.memberId, at) : null,
        run: latest ? runView(latest, me.memberId) : null,
        dryRun: dryRun ? runView(dryRun, me.memberId) : null,
        heldTeams,
        hiddenHeldTeams: held.length - heldTeams.length,
      });
    });
  }

  // ---- the connection ----

  async function connect(
    actor: Actor,
    input: ImportConnectInput,
  ): Promise<ImportResult<ImportConnectAnswer>> {
    if (!master) return refuse('not_found', 404);
    if (tlsChecksOff()) return refuse('tls_checks_off', 503);
    // The key is checked before anything is stored, and only by what the source says about it.
    const early = await orm.transaction((tx) => allowed(tx, actor));
    if (!early) return refuse('forbidden', 403);
    let inspected: Awaited<ReturnType<typeof inspect>>;
    try {
      inspected = await inspect(http, input.apiKey);
    } catch {
      return refuse('unreachable', 502);
    }
    if (!inspected.ok) {
      if (inspected.code === 'unauthorized') return refuse('unauthorized', 422);
      if (inspected.code === 'busy') return refuse('busy', 503);
      return refuse('unreachable', 502);
    }
    const { org: other, owner: keyOwner, teams: sourceTeams } = inspected;

    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      await lock(tx, me.workspaceId);
      const at = now();
      const run = await activeRun(tx, me.workspaceId);
      let resume: typeof run;
      if (run) {
        const [old] = await tx
          .select({ orgId: importConnection.orgId })
          .from(importConnection)
          .where(
            and(
              eq(importConnection.workspaceId, me.workspaceId),
              eq(importConnection.id, run.connectionId),
            ),
          );
        const waitingForKey =
          run.status === 'paused' && WAITING_FOR_KEY.includes(run.errorCode ?? '');
        // Only a run that waits for its key takes a new one, and only the key of the organization it was reading.
        if (!waitingForKey) return refuse('run_active', 409);
        if (old?.orgId !== other.id) return refuse('wrong_workspace', 409);
        resume = run;
      }
      await tx
        .update(importConnection)
        .set({ endedAt: at, keyCiphertext: null })
        .where(
          and(
            eq(importConnection.workspaceId, me.workspaceId),
            sql`${importConnection.endedAt} is null`,
          ),
        );
      const id = crypto.randomUUID();
      const [created] = await tx
        .insert(importConnection)
        .values({
          id,
          workspaceId: me.workspaceId,
          source: 'linear',
          orgId: other.id,
          orgName: cut(other.name, 200),
          orgUrlKeys: other.urlKeys,
          keyOwnerName: cut(keyOwner.name, 200),
          keyCiphertext: sealSecret(
            master,
            'import-key',
            importKeyContext(me.workspaceId, id),
            input.apiKey,
          ),
          createdBy: me.memberId,
          createdAt: at,
          expiresAt: new Date(at.getTime() + DAY_MS),
        })
        .returning();
      if (!created) throw new Error('connection insert returned no row');
      if (resume) {
        await tx
          .update(importRun)
          .set({ connectionId: id, status: 'queued', errorCode: null, leaseUntil: null })
          .where(eq(importRun.id, resume.id));
      }
      await recordAudit(tx, {
        workspaceId: me.workspaceId,
        actorMemberId: me.memberId,
        action: 'import.connected',
        targetType: 'import_connection',
        targetId: id,
        metadata: { teams: sourceTeams.length, resumed: resume !== undefined },
      });
      const teams: ImportSourceTeam[] = sourceTeams.map((t) => ({ ...t }));
      return done({
        connection: connectionView(created, me.memberId, at),
        teams,
        keyOwnerIsAdmin: keyOwner.admin,
      });
    });
  }

  async function disconnect(actor: Actor): Promise<ImportResult<Record<string, never>>> {
    if (!master) return refuse('not_found', 404);
    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      await lock(tx, me.workspaceId);
      const connection = await openConnection(tx, me.workspaceId);
      if (!connection) return refuse('not_found', 404);
      const run = await activeRun(tx, me.workspaceId);
      // A run in motion needs its key; one that waits for a key is cut loose by canceling it.
      if (run && (run.status === 'queued' || run.status === 'running'))
        return refuse('run_active', 409);
      await tx
        .update(importConnection)
        .set({ endedAt: now(), keyCiphertext: null })
        .where(eq(importConnection.id, connection.id));
      await recordAudit(tx, {
        workspaceId: me.workspaceId,
        actorMemberId: me.memberId,
        action: 'import.disconnected',
        targetType: 'import_connection',
        targetId: connection.id,
      });
      return done({});
    });
  }

  // ---- runs ----

  async function startRun(
    actor: Actor,
    input: ImportStartInput,
  ): Promise<ImportResult<ImportRunAnswer>> {
    if (!master) return refuse('not_found', 404);
    if (tlsChecksOff()) return refuse('tls_checks_off', 503);
    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      await lock(tx, me.workspaceId);
      const at = now();
      const connection = await openConnection(tx, me.workspaceId);
      if (!connection || !keyIsHeld(connection)) return refuse('key_needed', 409);
      if (await activeRun(tx, me.workspaceId)) return refuse('run_active', 409);
      const hash = optionsHash(input.options);

      let dryRunId: string | null = null;
      if (input.kind === 'import') {
        const [dry] = input.dryRunId
          ? await tx
              .select()
              .from(importRun)
              .where(
                and(eq(importRun.workspaceId, me.workspaceId), eq(importRun.id, input.dryRunId)),
              )
          : [];
        const usable =
          dry &&
          dry.kind === 'dry_run' &&
          dry.status === 'done' &&
          dry.connectionId === connection.id &&
          dry.optionsHash === hash &&
          dry.finishedAt !== null &&
          at.getTime() - dry.finishedAt.getTime() < DAY_MS;
        if (!usable) return refuse('dry_run_needed', 409);
        // Nothing may block it but who will see a team, and that has to be confirmed.
        const [counts] = await tx
          .select({
            blockers: sql<number>`count(*) filter (where ${importNote.severity} = 'blocker' and ${importNote.code} <> 'exposure')::int`,
            exposure: sql<number>`count(*) filter (where ${importNote.code} = 'exposure')::int`,
          })
          .from(importNote)
          .where(eq(importNote.runId, dry.id));
        if ((counts?.blockers ?? 0) > 0) return refuse('dry_run_needed', 409);
        if ((counts?.exposure ?? 0) > 0 && !input.options.confirmExposure)
          return refuse('dry_run_needed', 409);
        dryRunId = dry.id;
      }

      const [run] = await tx
        .insert(importRun)
        .values({
          workspaceId: me.workspaceId,
          connectionId: connection.id,
          kind: input.kind,
          status: 'queued',
          phase: 'fetch',
          options: input.options,
          optionsHash: hash,
          dryRunId,
          startedBy: me.memberId,
          createdAt: at,
        })
        .returning();
      if (!run) throw new Error('run insert returned no row');
      await recordAudit(tx, {
        workspaceId: me.workspaceId,
        actorMemberId: me.memberId,
        action: input.kind === 'import' ? 'import.started' : 'import.dry_run_started',
        targetType: 'import_run',
        targetId: run.id,
        metadata: {
          teams: input.options.teamIds.length,
          privateTeams: input.options.privateTeamIds.length,
          overrides: Object.keys(input.options.emailOverrides).length,
        },
      });
      return done({ run: runView(run, me.memberId) });
    });
  }

  async function cancelRun(actor: Actor, runId: string): Promise<ImportResult<ImportRunAnswer>> {
    if (!master) return refuse('not_found', 404);
    if (!isUuid(runId)) return refuse('not_found', 404);
    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      await lock(tx, me.workspaceId);
      const [run] = await tx
        .select()
        .from(importRun)
        .where(and(eq(importRun.workspaceId, me.workspaceId), eq(importRun.id, runId)));
      if (!run) return refuse('not_found', 404);
      // A run that has ended stays as it ended.
      if (!ACTIVE.includes(run.status as (typeof ACTIVE)[number]))
        return done({ run: runView(run, me.memberId) });
      const [canceled] = await tx
        .update(importRun)
        .set({ status: 'canceled', errorCode: null, finishedAt: now(), leaseUntil: null })
        .where(eq(importRun.id, run.id))
        .returning();
      if (!canceled) throw new Error('run update returned no row');
      // An import that ends in any way no longer holds the key; a dry run keeps it for the rest of its day.
      if (run.kind === 'import') {
        await tx
          .update(importConnection)
          .set({ keyCiphertext: null })
          .where(eq(importConnection.id, run.connectionId));
      }
      await tx.delete(importItem).where(eq(importItem.runId, run.id));
      await recordAudit(tx, {
        workspaceId: me.workspaceId,
        actorMemberId: me.memberId,
        action: 'import.canceled',
        targetType: 'import_run',
        targetId: run.id,
        metadata: { kind: run.kind, phase: run.phase },
      });
      return done({ run: runView(canceled, me.memberId) });
    });
  }

  async function getRun(actor: Actor, runId: string): Promise<ImportResult<ImportRunDetail>> {
    if (!master) return refuse('not_found', 404);
    if (!isUuid(runId)) return refuse('not_found', 404);
    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      const [run] = await tx
        .select()
        .from(importRun)
        .where(and(eq(importRun.workspaceId, me.workspaceId), eq(importRun.id, runId)));
      if (!run) return refuse('not_found', 404);
      const reader = await readerOf(tx, me, run);
      return done({ run: runView(run, me.memberId), report: reportFor(run.summary, reader) });
    });
  }

  async function listNotes(
    actor: Actor,
    runId: string,
    query: ImportNotesQuery,
  ): Promise<ImportResult<ImportNotesPage>> {
    if (!master) return refuse('not_found', 404);
    if (!isUuid(runId)) return refuse('not_found', 404);
    const cursor = query.cursor;
    if (cursor !== undefined && !isUuid(cursor)) return refuse('invalid_input', 400);
    return orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      const [run] = await tx
        .select()
        .from(importRun)
        .where(and(eq(importRun.workspaceId, me.workspaceId), eq(importRun.id, runId)));
      if (!run) return refuse('not_found', 404);
      const reader = await readerOf(tx, me, run);
      const visible = reader.visibleTeams();
      const selection = and(
        eq(importNote.workspaceId, me.workspaceId),
        eq(importNote.runId, run.id),
        query.code ? eq(importNote.code, query.code) : undefined,
      );
      // A note about a team this reader does not see (or one nothing is known about) is only counted.
      const teamHidden = and(
        isNotNull(importNote.teamExternalId),
        visible.length > 0 ? notInArray(importNote.teamExternalId, [...visible]) : sql`true`,
      );
      const teamShown = not(teamHidden as SQL);
      // A note about a file names its object by our ids; it is seen by the people who see that object.
      const fileNote = sql`${importNote.data} ->> 'ownerId' is not null and ${importNote.data} ->> 'ownerType' is not null`;
      const ownerOf = (data: Record<string, unknown>) =>
        typeof data.ownerType === 'string' && typeof data.ownerId === 'string'
          ? { type: data.ownerType, id: data.ownerId }
          : null;
      const hiddenFile = async (data: Record<string, unknown>) => {
        const owner = ownerOf(data);
        return owner !== null && !(await reader.seesFileOwner(owner.type, owner.id));
      };

      let hidden =
        (
          await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(importNote)
            .where(and(selection, teamHidden))
        )[0]?.n ?? 0;
      const fileRows = await tx
        .select({ data: importNote.data })
        .from(importNote)
        .where(and(selection, teamShown, fileNote));
      for (const row of fileRows) if (await hiddenFile(row.data)) hidden++;

      const notes: ImportNoteView[] = [];
      let after = cursor;
      let more = false;
      const CHUNK = 200;
      scan: for (;;) {
        const rows = await tx
          .select()
          .from(importNote)
          .where(and(selection, teamShown, after ? gt(importNote.id, after) : undefined))
          .orderBy(asc(importNote.id))
          .limit(CHUNK);
        for (const row of rows) {
          after = row.id;
          if (await hiddenFile(row.data)) continue;
          if (notes.length === IMPORT_NOTES_PAGE) {
            more = true;
            break scan;
          }
          notes.push({
            id: row.id,
            code: row.code as ImportNoteView['code'],
            severity: row.severity,
            kind: row.kind,
            teamExternalId: row.teamExternalId,
            identifier: row.identifier,
            url: row.url,
            data: row.data,
          });
        }
        if (rows.length < CHUNK) break;
      }
      return done({
        notes,
        hidden,
        nextCursor: more ? (notes[notes.length - 1]?.id ?? null) : null,
      });
    });
  }

  // ---- finishing the move ----

  async function finishMove(
    actor: Actor,
    input: ImportFinishInput,
  ): Promise<ImportResult<ImportFinishAnswer>> {
    if (!master) return refuse('not_found', 404);
    const ids = [...new Set(input.teamIds)];
    const answer = await orm.transaction(async (tx) => {
      const me = await allowed(tx, actor);
      if (!me) return refuse('forbidden', 403);
      await lock(tx, me.workspaceId);
      const teams = await tx
        .select({ id: team.id, private: team.private, movingFrom: team.movingFrom })
        .from(team)
        .where(and(eq(team.workspaceId, me.workspaceId), inArray(team.id, ids)));
      // A team that is not there, and one this person does not see, are the same answer.
      const seen = teams.filter((t) =>
        canSeeTeam(me, { id: t.id, workspaceId: me.workspaceId, private: t.private }),
      );
      if (seen.length !== ids.length) return refuse('not_found', 404);
      if (seen.some((t) => t.movingFrom === null)) return refuse('not_held', 409);
      if (await activeRun(tx, me.workspaceId)) return refuse('run_active', 409);
      await tx
        .update(team)
        .set({ movingFrom: null })
        .where(and(eq(team.workspaceId, me.workspaceId), inArray(team.id, ids)));
      for (const t of seen) {
        await recordAudit(tx, {
          workspaceId: me.workspaceId,
          actorMemberId: me.memberId,
          action: 'import.finished',
          targetType: 'team',
          targetId: t.id,
        });
      }
      return done({ finished: ids, workspaceId: me.workspaceId });
    });
    if (!answer.ok) return answer;
    // After the commit, so the open requests that were authorised against the held team start again.
    deps.accessBus?.accessChanged(answer.value.workspaceId, 'all');
    return done({ finished: answer.value.finished });
  }

  return { getState, connect, disconnect, startRun, cancelRun, getRun, listNotes, finishMove };
}
