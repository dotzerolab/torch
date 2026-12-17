// The handoff report (`/report`): the numbers of a period as tables, no narrative, and the open handoffs worth a look.
// Last week by default; this week, the last N days or two dates on request. Titles and names only (the server sends no
// body, message or file name). A guest has no report: the address goes back to the Inbox. Print-friendly.
import { ATTENTION } from '@torch/shared/handoff';
import type { Locale } from '@torch/shared/i18n';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { handoffErrorMessage } from '../inbox/errors.ts';
import { navigate } from '../navigation.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { HandoffReport, ReportRow } from './types.ts';
import { type PeriodChoice, periodProblem, reportQuery, useReport } from './useReport.ts';
import './report.css';

const KINDS = ['last_week', 'this_week', 'days', 'range'] as const;

const date = (locale: Locale, time: number) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(time);

function Rows({ rows, locale, closed }: { rows: ReportRow[]; locale: Locale; closed: boolean }) {
  const t = useT();
  return (
    <tbody>
      {rows.map((row) => (
        <tr key={`${row.handoffId}:${row.recipients.map((r) => r.id).join(',')}`}>
          <th scope="row">{row.title}</th>
          <td>{row.sender.name}</td>
          <td>{row.recipients.map((person) => person.name).join(', ')}</td>
          <td>{row.project ?? ''}</td>
          <td>
            {date(locale, Date.parse(row.at))}
            {closed && row.closedBySender ? ` · ${t('report.closedBySender')}` : ''}
          </td>
        </tr>
      ))}
    </tbody>
  );
}

function RowTable({
  label,
  rows,
  locale,
  closed = false,
}: {
  label: string;
  rows: ReportRow[];
  locale: Locale;
  closed?: boolean;
}) {
  const t = useT();
  if (rows.length === 0) return null;
  return (
    <section className="report__section">
      <h3 className="report__heading">{label}</h3>
      <table className="report__table" aria-label={label}>
        <thead>
          <tr>
            <th scope="col">{t('report.col.handoff')}</th>
            <th scope="col">{t('handoff.from')}</th>
            <th scope="col">{t('handoff.compose.to')}</th>
            <th scope="col">{t('handoff.project')}</th>
            <th scope="col">{t('report.col.date')}</th>
          </tr>
        </thead>
        <Rows rows={rows} locale={locale} closed={closed} />
      </table>
    </section>
  );
}

function Tables({ report, locale }: { report: HandoffReport; locale: Locale }) {
  const t = useT();
  const number = (value: number) => new Intl.NumberFormat(locale).format(value);
  const totals = [
    ['sent', report.totals.sent],
    ['recipientsReached', report.totals.recipientsReached],
    ['done', report.totals.done],
    ['closedBySender', report.totals.closedBySender],
    ['open', report.totals.open],
    ['canceled', report.totals.canceled],
  ] as const;
  return (
    <>
      <section className="report__section">
        <h3 className="report__heading">{t('report.totals')}</h3>
        <table className="report__table" aria-label={t('report.totals')}>
          <tbody>
            {totals.map(([key, value]) => (
              <tr key={key}>
                <th scope="row">{t(`report.totals.${key}`)}</th>
                <td className="report__number">{number(value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {report.perPerson.length > 0 ? (
        <section className="report__section">
          <h3 className="report__heading">{t('report.perPerson')}</h3>
          <table className="report__table" aria-label={t('report.perPerson')}>
            <thead>
              <tr>
                <th scope="col">{t('handoff.recipient.person')}</th>
                <th scope="col">{t('report.col.received')}</th>
                <th scope="col">{t('handoff.status.done')}</th>
                <th scope="col">{t('report.col.open')}</th>
              </tr>
            </thead>
            <tbody>
              {report.perPerson.map((row) => (
                <tr key={row.person.id}>
                  <th scope="row">{row.person.name}</th>
                  <td className="report__number">{number(row.received)}</td>
                  <td className="report__number">{number(row.done)}</td>
                  <td className="report__number">{number(row.open)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {report.perProject.length > 0 ? (
        <section className="report__section">
          <h3 className="report__heading">{t('report.perProject')}</h3>
          <table className="report__table" aria-label={t('report.perProject')}>
            <thead>
              <tr>
                <th scope="col">{t('handoff.project')}</th>
                <th scope="col">{t('report.totals.sent')}</th>
                <th scope="col">{t('handoff.status.done')}</th>
                <th scope="col">{t('report.col.open')}</th>
              </tr>
            </thead>
            <tbody>
              {report.perProject.map((row) => (
                <tr key={row.project ?? '\u0000none'}>
                  <th scope="row">{row.project ?? t('report.noProject')}</th>
                  <td className="report__number">{number(row.sent)}</td>
                  <td className="report__number">{number(row.done)}</td>
                  <td className="report__number">{number(row.open)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      <section className="report__section">
        <h3 className="report__heading">{t('report.toLookAt')}</h3>
        {report.toLookAt.length === 0 ? (
          <p className="report__note">{t('report.toLookAt.empty')}</p>
        ) : (
          <table className="report__table" aria-label={t('report.toLookAt')}>
            <thead>
              <tr>
                <th scope="col">{t('report.col.handoff')}</th>
                <th scope="col">{t('handoff.recipient.person')}</th>
                <th scope="col">{t('report.col.reason')}</th>
              </tr>
            </thead>
            <tbody>
              {report.toLookAt.map((row) => (
                <tr key={`${row.handoffId}:${row.recipient.id}`}>
                  <th scope="row">{row.title}</th>
                  <td>{row.recipient.name}</td>
                  <td>
                    {t(`report.reason.${row.reason}`, {
                      days: String(row.reason === 'old' ? ATTENTION.oldDays : ATTENTION.stuckDays),
                      count: String(ATTENTION.nudges),
                    })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <RowTable label={t('report.sent')} rows={report.sent} locale={locale} />
      <RowTable label={t('report.closed')} rows={report.closed} locale={locale} closed />
    </>
  );
}

function Selector({
  choice,
  onChange,
}: {
  choice: PeriodChoice;
  onChange: (next: PeriodChoice) => void;
}) {
  const t = useT();
  const ids = useId();
  const problem = periodProblem(choice);
  const setKind = (kind: (typeof KINDS)[number]) => {
    if (kind === 'days') onChange({ kind, days: '7' });
    else if (kind === 'range') onChange({ kind, from: '', until: '' });
    else onChange({ kind });
  };
  return (
    <div className="report__selector">
      <label htmlFor={`${ids}-period`} className="report__label">
        {t('report.period')}
      </label>
      <select
        id={`${ids}-period`}
        className="field"
        value={choice.kind}
        onChange={(event) => setKind(event.target.value as (typeof KINDS)[number])}
      >
        {KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {t(`report.period.${kind}`)}
          </option>
        ))}
      </select>
      {choice.kind === 'days' ? (
        <Input
          type="number"
          min={1}
          max={366}
          step={1}
          aria-label={t('report.days')}
          value={choice.days}
          invalid={problem !== null}
          onChange={(event) => onChange({ kind: 'days', days: event.target.value })}
        />
      ) : null}
      {choice.kind === 'range' ? (
        <>
          <label htmlFor={`${ids}-from`} className="report__label">
            {t('report.from')}
          </label>
          <Input
            id={`${ids}-from`}
            type="date"
            value={choice.from}
            invalid={problem !== null}
            onChange={(event) => onChange({ ...choice, from: event.target.value })}
          />
          <label htmlFor={`${ids}-until`} className="report__label">
            {t('report.until')}
          </label>
          <Input
            id={`${ids}-until`}
            type="date"
            value={choice.until}
            invalid={problem !== null}
            onChange={(event) => onChange({ ...choice, until: event.target.value })}
          />
        </>
      ) : null}
      {problem ? (
        <p className="report__note report__note--error" role="note">
          {t(`report.invalid.${problem}`)}
        </p>
      ) : null}
    </div>
  );
}

function ReportBody({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const locale = useLocale();
  const [choice, setChoice] = useState<PeriodChoice>({ kind: 'last_week' });
  const query = reportQuery(choice);
  const { data, error, loading } = useReport(workspaceId, query);

  let body: ReactNode = null;
  if (query === null) body = null;
  else if (data) body = <Tables report={data} locale={locale} />;
  else if (error) {
    body = (
      <p className="report__note report__note--error" role="alert">
        {t('report.error')} {handoffErrorMessage(locale, error)}
      </p>
    );
  } else if (loading) {
    body = (
      <p className="report__note" aria-busy="true">
        {t('common.loading')}
      </p>
    );
  }

  return (
    <section className="report" aria-label={t('report.title')}>
      <header className="report__bar">
        <h2 className="report__title">{t('report.title')}</h2>
        <Button size="sm" className="report__print" onClick={() => window.print()}>
          {t('report.print')}
        </Button>
      </header>
      <Selector choice={choice} onChange={setChoice} />
      {data && query !== null ? (
        <p className="report__note">
          {date(locale, Date.parse(data.period.from))} –{' '}
          {date(locale, Date.parse(data.period.until) - 1)}
        </p>
      ) : null}
      {body}
    </section>
  );
}

export function ReportScreen() {
  const { workspace } = useShell();
  const guest = workspace.role === 'guest';
  useEffect(() => {
    if (guest) navigate('/inbox', { replace: true });
  }, [guest]);
  return guest ? null : <ReportBody workspaceId={workspace.id} />;
}
