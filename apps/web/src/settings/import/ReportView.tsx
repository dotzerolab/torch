import { tn } from '@torch/shared/i18n';
import type { ImportReport, ImportRunView } from '@torch/shared/import-access';
import { useId, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ConflictsSection } from './ConflictsSection.tsx';
import { CountsTable } from './CountsTable.tsx';
import { ExposureTable } from './ExposureTable.tsx';
import { FailureNote } from './FailureNote.tsx';
import type { Failure } from './messages.ts';
import { NoteGroups } from './NotesList.tsx';
import {
  ATTENTION_CODES,
  BLOCKER_CODES,
  CONFLICT_CODE,
  INFO_CODES,
  SKIPPED_CODES,
  UNPLACED_CODES,
} from './note-codes.ts';
import { PeopleTable } from './PeopleTable.tsx';
import {
  type Pending,
  pendingCount,
  withAddress,
  withoutAddress,
  withPrivateTeam,
} from './pending.ts';
import { useNoteGroups } from './useNoteGroups.ts';

/**
 * The report of a check, or of an import that ran: blockers first, then what is in Linear, who will see what, the people, the
 * fields changed on both sides, what needs a look, what is not imported, and the rest. In a check it ends with the Import button,
 * which stays off while a blocker or an unconfirmed exposure is in the way and always asks first.
 */
export function ReportView({
  workspaceId,
  workspaceName,
  run,
  report,
  mode,
  confirmed,
  onConfirmedChange,
  conflicts,
  onConflictsChange,
  onImport,
  pending,
  onPendingChange,
  onRecheck,
  importError,
}: {
  workspaceId: string;
  /** Said in the question that starts the import: it names the workspace the import writes into. */
  workspaceName: string;
  run: ImportRunView;
  report: ImportReport;
  /** `check`: a dry run that an import may follow. `imported`: the report of an import that ran. */
  mode: 'check' | 'imported';
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  conflicts: 'keep_local' | 'take_source';
  onConflictsChange: (value: 'keep_local' | 'take_source') => void;
  onImport: () => Promise<void>;
  /** Addresses and private teams chosen here, kept until one new check takes them all in. */
  pending: Pending;
  onPendingChange: (pending: Pending) => void;
  onRecheck: () => void;
  importError: Failure | null;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  const { groups, countOf, load, more, everything } = useNoteGroups(
    workspaceId,
    run.id,
    report.noteCounts,
  );
  const [asking, setAsking] = useState(false);
  const [importing, setImporting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const imported = mode === 'imported';

  const exposed = report.exposure.filter((entry) => entry.extra.length > 0);
  const total = (code: string) => countOf(code).visible + countOf(code).hidden;
  const listedBlockers = BLOCKER_CODES.reduce((sum, code) => sum + total(code), 0);
  const toLookAt = [...ATTENTION_CODES, ...UNPLACED_CODES, CONFLICT_CODE].reduce(
    (sum, code) => sum + total(code),
    0,
  );
  // The report counts every blocker of the run; the ones that are not about who will see what are the rest.
  const otherBlocked = listedBlockers > 0 || report.blockers > exposed.length;
  const unseenBlocker = report.blockers > exposed.length + listedBlockers;
  const needsTick = exposed.length > 0;
  const waiting = pendingCount(pending);
  const canImport =
    mode === 'check' && !otherBlocked && waiting === 0 && (!needsTick || confirmed) && !importing;
  const teams = report.teams.filter((team) => !team.blocked);

  async function download() {
    setDownloading(true);
    try {
      const notes = await everything();
      const file = new Blob(
        [
          JSON.stringify(
            { run: { id: run.id, kind: run.kind, finishedAt: run.finishedAt }, report, notes },
            null,
            2,
          ),
        ],
        {
          type: 'application/json',
        },
      );
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = `import-report-${run.id}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } finally {
      setDownloading(false);
    }
  }

  async function startImport() {
    setImporting(true);
    try {
      await onImport();
    } finally {
      setImporting(false);
      setAsking(false);
    }
  }

  const blockedHere = report.blockers > 0 && (listedBlockers > 0 || unseenBlocker);
  return (
    <div className="import-report" data-testid="import-report">
      {blockedHere ? (
        <section className="settings-section import-blockers" aria-labelledby={`${ids}-blockers`}>
          <h3 className="settings-section__title" id={`${ids}-blockers`}>
            {t('import.report.blockers.title')}
          </h3>
          <NoteGroups
            codes={BLOCKER_CODES}
            groups={groups}
            countOf={countOf}
            imported={imported}
            open
            onOpen={(code) => void load(code)}
            onMore={more}
          />
          {unseenBlocker ? (
            <p className="form__error">{t('import.report.blockers.unseen')}</p>
          ) : null}
        </section>
      ) : null}

      <section className="settings-section" aria-labelledby={`${ids}-counts`}>
        <h3 className="settings-section__title" id={`${ids}-counts`}>
          {t('import.report.counts.title')}
        </h3>
        <CountsTable counts={report.counts} caption={t('import.report.counts.title')} />
        {report.files.count > 0 ? (
          <p className="settings-note">
            {t('import.report.counts.files', {
              count: new Intl.NumberFormat(locale).format(report.files.count),
            })}
          </p>
        ) : null}
        {report.hiddenTeams > 0 ? (
          <p className="settings-note">
            {tn(locale, 'import.report.hiddenTeams', report.hiddenTeams)}
          </p>
        ) : null}
      </section>

      <section className="settings-section" aria-labelledby={`${ids}-exposure`}>
        <h3 className="settings-section__title" id={`${ids}-exposure`}>
          {t('import.report.exposure.title')}
        </h3>
        <ExposureTable
          report={report}
          confirmed={confirmed}
          onConfirmedChange={onConfirmedChange}
          pending={pending}
          onPrivate={(externalId, on) => onPendingChange(withPrivateTeam(pending, externalId, on))}
          readOnly={imported}
        />
      </section>

      {report.people.length > 0 ? (
        <section className="settings-section" aria-labelledby={`${ids}-people`}>
          <h3 className="settings-section__title" id={`${ids}-people`}>
            {t('import.report.people.title')}
          </h3>
          <PeopleTable
            report={report}
            pending={pending}
            onAddress={(externalId, email) =>
              onPendingChange(withAddress(pending, externalId, email))
            }
            onRemoveAddress={(externalId) => onPendingChange(withoutAddress(pending, externalId))}
            readOnly={imported}
          />
        </section>
      ) : null}

      <ConflictsSection
        workspaceId={workspaceId}
        group={groups[CONFLICT_CODE]}
        count={countOf(CONFLICT_CODE)}
        conflicts={conflicts}
        onConflictsChange={onConflictsChange}
        onMore={more}
        readOnly={false}
      />

      {[
        {
          id: 'attention',
          title: 'import.report.attention.title',
          codes: [...ATTENTION_CODES, ...UNPLACED_CODES],
        },
        { id: 'skipped', title: 'import.report.skipped.title', codes: SKIPPED_CODES },
        { id: 'info', title: 'import.report.info.title', codes: INFO_CODES },
      ].map((section) =>
        section.codes.some((code) => total(code) > 0) ? (
          <section
            key={section.id}
            className="settings-section"
            aria-labelledby={`${ids}-${section.id}`}
          >
            <h3 className="settings-section__title" id={`${ids}-${section.id}`}>
              {t(section.title)}
            </h3>
            <NoteGroups
              codes={section.codes}
              groups={groups}
              countOf={countOf}
              imported={imported}
              onOpen={(code) => void load(code)}
              onMore={more}
            />
          </section>
        ) : null,
      )}

      {mode === 'check' ? (
        <p className="import-summary" data-testid="import-summary">
          {t('import.report.summary', {
            problems: tn(locale, 'import.report.summary.problems', report.blockers),
            look: tn(locale, 'import.report.summary.look', toLookAt),
          })}
        </p>
      ) : null}
      <div className="form__actions import-report__actions">
        <Button size="sm" loading={downloading} onClick={() => void download()}>
          {downloading ? t('import.report.download.busy') : t('import.report.download')}
        </Button>
        {mode === 'check' ? (
          <Button
            variant="primary"
            disabled={!canImport}
            loading={importing}
            onClick={() => setAsking(true)}
          >
            {importing ? t('import.report.import.busy') : t('import.report.import')}
          </Button>
        ) : null}
      </div>
      {mode === 'check' && waiting > 0 ? (
        <p className="settings-note">{t('import.report.import.pending')}</p>
      ) : null}
      {mode === 'check' && waiting === 0 && otherBlocked ? (
        <p className="settings-note">{t('import.report.import.blocked')}</p>
      ) : null}
      {mode === 'check' && waiting === 0 && !otherBlocked && needsTick && !confirmed ? (
        <p className="settings-note">{t('import.report.import.needTick')}</p>
      ) : null}
      <FailureNote failure={importError} />

      {mode === 'check' && waiting > 0 ? (
        <div className="import-pending" data-testid="import-pending">
          <Button variant="primary" onClick={onRecheck}>
            {tn(locale, 'import.report.recheck', waiting)}
          </Button>
        </div>
      ) : null}

      <ConfirmDialog
        open={asking}
        title={t('import.confirm.title', { workspace: workspaceName })}
        description={t('import.confirm.body', { workspace: workspaceName })}
        confirmLabel={t('import.confirm.go')}
        busy={importing}
        onCancel={() => setAsking(false)}
        onConfirm={() => void startImport()}
      >
        <p className="form__label">{t('import.confirm.teams')}</p>
        <ul className="import-confirm__teams">
          {teams.map((team) => (
            <li key={team.externalId}>{`${team.name} (${team.key})`}</li>
          ))}
        </ul>
        {exposed.length > 0 ? (
          <>
            <p className="form__label">{t('import.confirm.people')}</p>
            <ul className="import-confirm__people">
              {exposed.map((entry) => {
                const team = report.teams.find(
                  (candidate) => candidate.externalId === entry.teamExternalId,
                );
                return (
                  <li key={entry.teamExternalId}>
                    <strong>{team ? `${team.name} (${team.key})` : ''}</strong>
                    {': '}
                    {entry.extra.map((person) => person.name).join(', ')}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
