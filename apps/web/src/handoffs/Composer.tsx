// "Hand off…": one person sends another a titled piece of work with a text, optional one-line message and project tag.
// Nothing leaves until Send is pressed; the draft is kept in the browser per workspace and wiped on send. After Send the
// handoff waits 60 seconds in the server (see `pending.ts` and `UndoToastHost.tsx`) and Undo puts the draft back.
import { HANDOFF_LIMITS, HANDOFF_PROJECT, oneLine, UNDO_SEND_SECONDS } from '@torch/shared/handoff';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { Button } from '../design/components/Button.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { MarkdownEditor } from '../editor/MarkdownEditor.tsx';
import { handoffErrorMessage } from '../inbox/errors.ts';
import { refreshInbox } from '../inbox/refresh.ts';
import type { HandoffDto } from '../inbox/types.ts';
import { useOnline } from '../inbox/useOnline.ts';
import { navigate } from '../navigation.ts';
import { fetchTeam, type SendInput, type TeamPerson } from './api.ts';
import { clearDraft, type Draft, isEmptyDraft, loadDraft, saveDraft } from './draft.ts';
import { addPending } from './pending.ts';
import { RecipientPicker } from './RecipientPicker.tsx';
import { UploadZone } from './UploadZone.tsx';
import { useHandoffUploads } from './useHandoffUploads.ts';
import { useSendHandoff } from './useSendHandoff.ts';
import './composer.css';

/** An issue a handoff is started from: what the prefilled text and the link need. */
export type ComposerIssue = {
  id: string;
  identifier: string;
  title: string;
  stateName: string | null;
  description: string | null;
};

/** Where Sent lives (the Inbox until the Sent screen exists). */
const SENT_PATH = '/inbox';
const EXCERPT_CHARS = 500;
const codePoints = (value: string) => Array.from(value).length;

/** The text a handoff from an issue starts with: its link, its state and the start of its description, all editable. */
export function issuePrefill(
  issue: ComposerIssue,
  t: (key: string, vars?: Record<string, string>) => string,
): string {
  const link = `[${issue.identifier} ${issue.title}](${window.location.origin}/issues/${encodeURIComponent(issue.identifier)})`;
  const parts = [link];
  if (issue.stateName) parts.push(t('handoff.compose.prefill.state', { state: issue.stateName }));
  const description = (issue.description ?? '').trim();
  if (description !== '') {
    const excerpt = Array.from(description).slice(0, EXCERPT_CHARS).join('').trimEnd();
    const more = codePoints(description) > EXCERPT_CHARS ? '…' : '';
    parts.push(
      `${excerpt
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n')}${more}`,
    );
  }
  return parts.join('\n\n');
}

/** Where Undo takes the person back to: the composer, with the same start (an issue or a reply) it had. */
export function composeUrl(context: string | undefined): string {
  if (context?.startsWith('issue:')) {
    return `/inbox/new?issue=${encodeURIComponent(context.slice('issue:'.length))}`;
  }
  if (context?.startsWith('reply:')) {
    return `/inbox/new?replyTo=${encodeURIComponent(context.slice('reply:'.length))}`;
  }
  return '/inbox/new';
}

const EMPTY: Draft = { title: '', body: '', message: '', project: '', recipientIds: [] };

export function Composer({
  workspaceId,
  memberId,
  issue,
  replyTo,
}: {
  workspaceId: string;
  memberId: string;
  /** The issue the handoff starts from, or null. */
  issue: ComposerIssue | null;
  /** The handoff this one answers, or null. */
  replyTo: HandoffDto | null;
}) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const online = useOnline();
  const ids = useId();
  const context = issue ? `issue:${issue.identifier}` : replyTo ? `reply:${replyTo.id}` : '';

  const [form, setForm] = useState<Draft>(() => {
    const saved = loadDraft(workspaceId);
    if (saved && (saved.context ?? '') === context && !isEmptyDraft(saved)) return saved;
    if (issue) {
      return {
        ...EMPTY,
        title: `${issue.identifier} ${issue.title}`,
        body: issuePrefill(issue, t),
      };
    }
    if (replyTo) {
      const title = /^re:/i.test(replyTo.title) ? replyTo.title : `Re: ${replyTo.title}`;
      return { ...EMPTY, title, recipientIds: [replyTo.sender.id] };
    }
    return EMPTY;
  });
  const [linked, setLinked] = useState(true);
  const set = (change: Partial<Draft>) => setForm((previous) => ({ ...previous, ...change }));

  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    if (isEmptyDraft(form)) clearDraft(workspaceId);
    else saveDraft(workspaceId, { ...form, ...(context === '' ? {} : { context }) });
  }, [form, workspaceId, context]);

  // The people: read once; a failure keeps the composer usable and offers another try.
  const [people, setPeople] = useState<TeamPerson[] | null>(null);
  const [peopleError, setPeopleError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the reason to read again
  useEffect(() => {
    let current = true;
    setPeopleError(false);
    fetchTeam(workspaceId).then(
      (list) => current && setPeople(list.filter((person) => person.id !== memberId)),
      () => current && setPeopleError(true),
    );
    return () => {
      current = false;
    };
  }, [workspaceId, memberId, attempt]);

  const { state, send, sendAsNew } = useSendHandoff(workspaceId);
  const uploads = useHandoffUploads(workspaceId);

  const title = oneLine(form.title);
  const message = oneLine(form.message);
  const project = form.project.trim();
  // Somebody the list no longer holds (left the workspace since the draft) is not sent to.
  const recipientIds = useMemo(
    () =>
      people === null
        ? form.recipientIds
        : form.recipientIds.filter((id) => people.some((person) => person.id === id)),
    [people, form.recipientIds],
  );
  const projectOk = project === '' || HANDOFF_PROJECT.test(project);
  const messageOk = codePoints(message) <= HANDOFF_LIMITS.message;
  const titleOk = title !== '' && codePoints(title) <= HANDOFF_LIMITS.title;
  const valid =
    titleOk &&
    recipientIds.length > 0 &&
    projectOk &&
    messageOk &&
    people !== null &&
    !uploads.busy;

  const submit = async (asNew = false) => {
    if (!valid || !online) return;
    const input: SendInput = {
      title,
      body: form.body,
      recipientIds,
      ...(message === '' ? {} : { message }),
      ...(project === '' ? {} : { project }),
      ...(replyTo ? { replyToId: replyTo.id } : {}),
      ...(issue && linked ? { issueId: issue.id } : {}),
      ...(uploads.readyIds.length > 0 ? { attachmentIds: uploads.readyIds } : {}),
    };
    const handoff = await (asNew ? sendAsNew(input) : send(input));
    if (!handoff) return;
    sent.current = true;
    uploads.forgetAll();
    clearDraft(workspaceId);
    const windowMs = Date.parse(handoff.releaseAt) - Date.parse(handoff.createdAt);
    addPending({
      workspaceId,
      handoffId: handoff.id,
      count: handoff.recipients.length,
      windowMs: Number.isFinite(windowMs) && windowMs > 0 ? windowMs : UNDO_SEND_SECONDS * 1000,
      draft: { ...form, ...(context === '' ? {} : { context }) },
    });
    refreshInbox();
    navigate('/inbox');
  };

  const failure = state.error;
  const canRetry = failure instanceof ApiError && (failure.status === 0 || failure.status >= 500);

  return (
    <section className="composer" aria-label={t('handoff.compose.heading')}>
      <h2 className="composer__heading">{t('handoff.compose.heading')}</h2>

      {replyTo ? (
        <p className="composer__link">{t('handoff.compose.replyTo', { title: replyTo.title })}</p>
      ) : null}
      {issue && linked ? (
        <p className="composer__link">
          <span>{t('handoff.compose.linkedIssue')}</span>{' '}
          <a
            href={`/issues/${encodeURIComponent(issue.identifier)}`}
            target="_blank"
            rel="noreferrer"
          >
            {issue.identifier} {issue.title}
          </a>{' '}
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('handoff.compose.removeIssue', { identifier: issue.identifier })}
            onClick={() => setLinked(false)}
          >
            ×
          </Button>
        </p>
      ) : null}

      {people === null ? (
        peopleError ? (
          <p className="composer__error" role="alert">
            {t('handoff.compose.people.error')}{' '}
            <Button size="sm" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
              {t('inbox.retry')}
            </Button>
          </p>
        ) : (
          <p className="composer__hint" aria-busy="true">
            {t('handoff.compose.people.loading')}
          </p>
        )
      ) : (
        <RecipientPicker
          people={people}
          selected={recipientIds}
          onChange={(next) => set({ recipientIds: next })}
          disabled={state.sending}
        />
      )}

      <div className="composer__field">
        <label className="composer__label" htmlFor={`${ids}-title`}>
          {t('handoff.compose.titleLabel')}
        </label>
        <Input
          id={`${ids}-title`}
          value={form.title}
          onChange={(event) => set({ title: event.target.value })}
          maxLength={HANDOFF_LIMITS.title * 2}
          invalid={form.title !== '' && !titleOk}
          disabled={state.sending}
        />
      </div>

      <MarkdownEditor
        label={t('handoff.compose.bodyLabel')}
        value={form.body}
        onChange={(next) => set({ body: next })}
        maxLength={HANDOFF_LIMITS.body}
        workspaceId={workspaceId}
        teamId={null}
        rows={10}
        disabled={state.sending}
      />

      <div className="composer__field">
        <label className="composer__label" htmlFor={`${ids}-message`}>
          {t('handoff.compose.messageLabel')}
        </label>
        <Input
          id={`${ids}-message`}
          value={form.message}
          onChange={(event) => set({ message: event.target.value })}
          invalid={!messageOk}
          disabled={state.sending}
        />
        <span className="composer__count">
          {codePoints(message)} / {HANDOFF_LIMITS.message}
        </span>
      </div>

      <div className="composer__field">
        <label className="composer__label" htmlFor={`${ids}-project`}>
          {t('handoff.compose.projectLabel')}
        </label>
        <Input
          id={`${ids}-project`}
          value={form.project}
          onChange={(event) => set({ project: event.target.value })}
          invalid={!projectOk}
          aria-describedby={projectOk ? undefined : 'composer-project-hint'}
          disabled={state.sending}
        />
        {projectOk ? null : (
          <span className="composer__hint" id="composer-project-hint">
            {t('handoff.compose.projectInvalid')}
          </span>
        )}
      </div>

      <UploadZone uploads={uploads} disabled={state.sending} />
      {uploads.busy ? <p className="composer__hint">{t('handoff.upload.waiting')}</p> : null}
      {uploads.failedCount > 0 ? (
        <p className="composer__error">{tn('handoff.upload.failed', uploads.failedCount)}</p>
      ) : null}

      {!online ? (
        <p className="composer__hint" role="note">
          {t('handoff.compose.offline')}
        </p>
      ) : null}
      {failure ? (
        <p className="composer__error" role="alert">
          {handoffErrorMessage(locale, failure)}{' '}
          {state.maybeSent ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => navigate(SENT_PATH)}>
                {t('handoff.compose.checkSent')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void submit(true)}>
                {t('handoff.compose.sendAsNew')}
              </Button>
            </>
          ) : null}
          {canRetry ? (
            <Button size="sm" variant="ghost" onClick={() => void submit()}>
              {t('inbox.retry')}
            </Button>
          ) : null}
        </p>
      ) : null}

      <div className="composer__actions">
        <Button
          variant="primary"
          disabled={!valid || !online}
          loading={state.sending}
          onClick={() => void submit()}
        >
          {t('handoff.compose.send')}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            uploads.discardAll();
            navigate('/inbox');
          }}
          disabled={state.sending}
        >
          {t('common.cancel')}
        </Button>
      </div>
    </section>
  );
}
