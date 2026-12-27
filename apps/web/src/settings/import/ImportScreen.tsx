import type {
  ImportConnectAnswer,
  ImportRunErrorCode,
  ImportRunView,
  ImportState,
} from '@torch/shared/import-access';
import { useEffect, useState } from 'react';
import type { SessionWorkspace } from '../../auth/useSession.ts';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { cancelImportRun, disconnectFromLinear, finishImportMove, startImportRun } from './api.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ConnectStep } from './ConnectStep.tsx';
import { type Choice, choiceOf, EMPTY_CHOICE, optionsOf } from './choice.ts';
import { FailureNote } from './FailureNote.tsx';
import { HeldTeams } from './HeldTeams.tsx';
import { ImportedPeople } from './ImportedPeople.tsx';
import { type Failure, failureOf, importErrorMessage } from './messages.ts';
import { NO_PENDING, type Pending } from './pending.ts';
import { ReportView } from './ReportView.tsx';
import { RunView } from './RunView.tsx';
import { type Step, StepsBar } from './StepsBar.tsx';
import { TeamsStep } from './TeamsStep.tsx';
import { isActive, useImportState, useRunDetail } from './useImportState.ts';

type Enabled = Extract<ImportState, { enabled: true }>;
type View = 'connect' | 'teams' | null;

const dayOf = (locale: string, iso: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

/**
 * `/settings/import`: bring a whole Linear workspace in, and repeat it while a team still works there. Four steps (connect,
 * teams, check, import), each shown from what the server says, so a reload or another tab lands on the same step. The key is
 * typed in one field and never kept here; the teams the key sees are the only thing kept between the first two steps.
 */
export function ImportScreen({ workspace }: { workspace: SessionWorkspace }) {
  const t = useT();
  const locale = useLocale();
  const { state, reload } = useImportState(workspace.id);

  return (
    <div className="settings-page import" data-testid="import-page">
      <div className="settings-page__head">
        <div>
          <h2 className="settings-page__title">{t('import.title')}</h2>
          <p className="settings-note">{t('import.subtitle')}</p>
        </div>
      </div>
      {state.status === 'loading' ? (
        <p className="settings-note" aria-busy="true">
          {t('settings.loading')}
        </p>
      ) : null}
      {state.status === 'error' ? (
        <p className="form__error" role="alert">
          {importErrorMessage(locale, state.error)}
        </p>
      ) : null}
      {state.status === 'ready' && !state.data.enabled ? (
        <p className="settings-note" data-testid="import-off">
          {t('import.off')}
        </p>
      ) : null}
      {state.status === 'ready' && state.data.enabled ? (
        <ImportFlow
          workspaceId={workspace.id}
          workspaceName={workspace.name}
          state={state.data}
          reload={reload}
        />
      ) : null}
    </div>
  );
}

function ImportFlow({
  workspaceId,
  workspaceName,
  state,
  reload,
}: {
  workspaceId: string;
  workspaceName: string;
  state: Enabled;
  reload: () => Promise<void>;
}) {
  const t = useT();
  const locale = useLocale();
  const { run, dryRun, connection } = state;
  const active = isActive(run);

  // What the person is doing on this page and the server does not know: the step they went back to, the teams the key sees (they
  // are not stored anywhere), what they chose, and the two switches of the report.
  const [view, setView] = useState<View>(null);
  const [teamsOfKey, setTeamsOfKey] = useState<ImportConnectAnswer | null>(null);
  const [choice, setChoice] = useState<Choice>(EMPTY_CHOICE);
  const [confirmed, setConfirmed] = useState(false);
  // Addresses and private teams chosen on the report: sent together by one new check.
  const [pending, setPending] = useState<Pending>(NO_PENDING);
  const [conflicts, setConflicts] = useState<'keep_local' | 'take_source'>('keep_local');
  const [error, setError] = useState<Failure | null>(null);
  const [starting, setStarting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  // A new check starts from nothing confirmed.
  const dryId = dryRun?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new check resets the tick, nothing else does
  useEffect(() => {
    setConfirmed(false);
    setPending(NO_PENDING);
  }, [dryId]);

  const ended = run && !active ? run : null;
  const showReportOfCheck =
    view === null && !active && dryRun !== null && (ended === null || ended.kind === 'dry_run');
  const detailOf =
    view === null && !active && ended
      ? ended.kind === 'import'
        ? ended
        : (dryRun ?? ended)
      : null;
  const detail = useRunDetail(workspaceId, detailOf, detailOf !== null && ended?.status === 'done');

  async function startCheck(next: Choice) {
    setStarting(true);
    setError(null);
    try {
      await startImportRun(workspaceId, { kind: 'dry_run', options: optionsOf(next) });
      setChoice(next);
      setView(null);
      await reload();
    } catch (failure) {
      setError(failureOf(locale, failure));
    } finally {
      setStarting(false);
    }
  }

  async function startImport() {
    if (!dryRun) return;
    setError(null);
    try {
      await startImportRun(workspaceId, {
        kind: 'import',
        dryRunId: dryRun.id,
        options: { ...dryRun.options, conflicts, confirmExposure: confirmed },
      });
      await reload();
    } catch (failure) {
      setError(failureOf(locale, failure));
    }
  }

  /** One new check with everything that was chosen on the report. */
  function recheck() {
    const base = choiceOf((dryRun ?? run)?.options ?? optionsOf(choice));
    void startCheck({
      ...base,
      emailOverrides: { ...base.emailOverrides, ...pending.addresses },
      privateTeamIds: [...new Set([...base.privateTeamIds, ...pending.privateTeams])],
    });
  }

  /** Back to the key, with what was chosen last time still ticked. */
  function again() {
    const last = run ?? dryRun;
    if (last) setChoice(choiceOf(last.options));
    setError(null);
    setView('connect');
  }

  async function finish(teamIds: string[]): Promise<string[]> {
    const { finished } = await finishImportMove(workspaceId, teamIds);
    await reload();
    return finished;
  }

  const step = stepOf({ active, run, view, ended, showReportOfCheck });
  const tlsOff = state.tlsChecksOff;

  let body: React.ReactNode;
  if (active && run) {
    body = (
      <RunView
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        run={run}
        onCancel={async () => {
          await cancelImportRun(workspaceId, run.id);
          await reload();
        }}
        onResumed={() => void reload()}
      />
    );
  } else if (view === 'teams' && teamsOfKey) {
    body = (
      <TeamsStep
        teams={teamsOfKey.teams}
        choice={choice}
        onChange={setChoice}
        onSubmit={() => void startCheck(choice)}
        onBack={() => setView('connect')}
        busy={starting}
        error={error}
        keyOwnerIsAdmin={teamsOfKey.keyOwnerIsAdmin}
      />
    );
  } else if (view === null && showReportOfCheck && dryRun) {
    body = (
      <CheckReport
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        run={dryRun}
        detail={detail}
        confirmed={confirmed}
        onConfirmedChange={setConfirmed}
        conflicts={conflicts}
        onConflictsChange={setConflicts}
        onImport={startImport}
        pending={pending}
        onPendingChange={setPending}
        onRecheck={recheck}
        onChangeTeams={again}
        error={error}
      />
    );
  } else if (view === null && ended) {
    body = (
      <EndedRun
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        run={ended}
        state={state}
        detail={detail}
        conflicts={conflicts}
        onConflictsChange={setConflicts}
        onAgain={again}
        error={error}
      />
    );
  } else {
    body = (
      <>
        {connection && !disconnecting ? (
          <div className="form__actions">
            <Button size="sm" onClick={() => setDisconnecting(true)}>
              {t('import.connect.disconnect')}
            </Button>
          </div>
        ) : null}
        {tlsOff ? (
          <p className="form__error" role="alert">
            {t('import.tlsOff')}
          </p>
        ) : null}
        <ConnectStep
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          connection={connection}
          disabled={tlsOff}
          onConnected={(answer) => {
            setTeamsOfKey(answer);
            setView('teams');
          }}
        />
      </>
    );
  }

  return (
    <>
      <StepsBar current={step} />
      {tlsOff && (active || view !== null || showReportOfCheck || ended) ? (
        <p className="form__error" role="alert">
          {t('import.tlsOff')}
        </p>
      ) : null}
      {body}
      <HeldTeams state={state} workspaceName={workspaceName} onFinish={finish} />
      <ConfirmDialog
        open={disconnecting}
        title={t('import.connect.disconnect.title')}
        description={t('import.connect.disconnect.body')}
        confirmLabel={t('import.connect.disconnect.confirm')}
        danger
        onCancel={() => setDisconnecting(false)}
        onConfirm={() => {
          void disconnectFromLinear(workspaceId)
            .then(() => reload())
            .finally(() => setDisconnecting(false));
        }}
      />
    </>
  );
}

function stepOf({
  active,
  run,
  view,
  ended,
  showReportOfCheck,
}: {
  active: boolean;
  run: ImportRunView | null;
  view: View;
  ended: ImportRunView | null;
  showReportOfCheck: boolean;
}): Step {
  if (active && run) return run.kind === 'import' ? 'import' : 'check';
  if (view === 'teams') return 'teams';
  if (view === 'connect') return 'connect';
  if (showReportOfCheck) return 'check';
  if (ended) return ended.kind === 'import' ? 'import' : 'check';
  return 'connect';
}

/** The report of a finished check, with the import that follows it. */
function CheckReport({
  workspaceId,
  workspaceName,
  run,
  detail,
  confirmed,
  onConfirmedChange,
  conflicts,
  onConflictsChange,
  onImport,
  pending,
  onPendingChange,
  onRecheck,
  onChangeTeams,
  error,
}: {
  workspaceId: string;
  workspaceName: string;
  run: ImportRunView;
  detail: ReturnType<typeof useRunDetail>;
  confirmed: boolean;
  onConfirmedChange: (value: boolean) => void;
  conflicts: 'keep_local' | 'take_source';
  onConflictsChange: (value: 'keep_local' | 'take_source') => void;
  onImport: () => Promise<void>;
  pending: Pending;
  onPendingChange: (pending: Pending) => void;
  onRecheck: () => void;
  onChangeTeams: () => void;
  error: Failure | null;
}) {
  const t = useT();
  const locale = useLocale();
  return (
    <div className="import-step" data-testid="import-check">
      {detail.status === 'loading' ? (
        <p className="settings-note" aria-busy="true">
          {t('import.report.loading')}
        </p>
      ) : null}
      {detail.status === 'error' ? (
        <p className="form__error" role="alert">
          {importErrorMessage(locale, detail.error)}
        </p>
      ) : null}
      {detail.status === 'ready' && detail.data.report ? (
        <ReportView
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          run={run}
          report={detail.data.report}
          mode="check"
          confirmed={confirmed}
          onConfirmedChange={onConfirmedChange}
          conflicts={conflicts}
          onConflictsChange={onConflictsChange}
          onImport={onImport}
          pending={pending}
          onPendingChange={onPendingChange}
          onRecheck={onRecheck}
          importError={error}
        />
      ) : null}
      <div className="form__actions">
        <Button onClick={onChangeTeams}>{t('import.report.change')}</Button>
      </div>
    </div>
  );
}

/** How a run ended, in plain words: one sentence for every code of the list (a test keeps it so). */
const RUN_ERROR_KEYS: Record<ImportRunErrorCode, string> = {
  unauthorized: 'import.ended.unauthorized',
  key_expired: 'import.ended.key_expired',
  retry: 'import.ended.retry',
  blocked: 'import.ended.blocked',
  too_many_issues: 'import.ended.too_many_issues',
  gave_up: 'import.ended.gave_up',
  idle_expired: 'import.ended.idle_expired',
  starter_changed: 'import.ended.starter_changed',
  // Stops of the writer: what the plan counted on changed while it was writing.
  people_changed: 'import.ended.people_changed',
  team_changed: 'import.ended.team_changed',
};

/** A run that is over: how it ended, and from there the report, what is left to do, and the way to go again. */
function EndedRun({
  workspaceId,
  workspaceName,
  run,
  state,
  detail,
  conflicts,
  onConflictsChange,
  onAgain,
  error,
}: {
  workspaceId: string;
  workspaceName: string;
  run: ImportRunView;
  state: Enabled;
  detail: ReturnType<typeof useRunDetail>;
  conflicts: 'keep_local' | 'take_source';
  onConflictsChange: (value: 'keep_local' | 'take_source') => void;
  onAgain: () => void;
  error: Failure | null;
}) {
  const t = useT();
  const locale = useLocale();
  const isImport = run.kind === 'import';
  const status = run.status === 'done' ? 'done' : run.status === 'canceled' ? 'canceled' : 'failed';
  const filesLeft = run.progress.files.pending + run.progress.files.failed;
  const report = detail.status === 'ready' ? detail.data.report : null;
  const publicKeys = report
    ? report.teams.filter((team) => !team.effectivePrivate && !team.blocked).map((team) => team.key)
    : [];

  return (
    <div className="import-step" data-testid="import-ended" data-status={status}>
      <section className="settings-section">
        <h3 className="settings-section__title">
          {isImport ? t(`import.after.title.${status}`) : t(`import.run.title.dry_run`)}
        </h3>
        {run.finishedAt ? (
          <p className="settings-note">
            {t('import.after.when', { date: dayOf(locale, run.finishedAt) })}
          </p>
        ) : null}
        {status === 'canceled' ? (
          <p className="settings-note">{t(`import.ended.canceled.${run.kind}`)}</p>
        ) : null}
        {status === 'failed' ? (
          <p className="form__error" role="alert">
            {t(
              (run.errorCode &&
                (RUN_ERROR_KEYS as Record<string, string | undefined>)[run.errorCode]) ||
                'import.ended.unknown',
            )}
          </p>
        ) : null}
        {isImport && filesLeft > 0 ? (
          <p className="form__warning" data-testid="import-files-left">
            {t('import.after.files', { count: String(filesLeft) })}
          </p>
        ) : null}
        <FailureNote failure={error} />
      </section>

      {detail.status === 'ready' && report ? (
        <ReportView
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          run={run}
          report={report}
          mode="imported"
          confirmed
          onConfirmedChange={() => {}}
          conflicts={conflicts}
          onConflictsChange={onConflictsChange}
          onImport={async () => {}}
          pending={NO_PENDING}
          onPendingChange={() => {}}
          onRecheck={() => {}}
          importError={null}
        />
      ) : null}
      {detail.status === 'error' ? (
        <p className="form__error" role="alert">
          {importErrorMessage(locale, detail.error)}
        </p>
      ) : null}

      {/* After the report: the teams to fill in come from it, so the button is not there before them. */}
      {isImport && status === 'done' && detail.status === 'ready' ? (
        <ImportedPeople workspaceId={workspaceId} publicTeamKeys={publicKeys} />
      ) : null}

      <section className="settings-section">
        <h3 className="settings-section__title">{t('import.after.again.title')}</h3>
        <p className="settings-note">{t('import.after.again.body')}</p>
        <div className="form__actions">
          <Button onClick={onAgain}>
            {status === 'done' && isImport ? t('import.after.again') : t('import.ended.restart')}
          </Button>
        </div>
      </section>
      {state.tlsChecksOff ? null : null}
    </div>
  );
}
