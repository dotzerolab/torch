import { ArrowDown, ArrowUp, Pencil, Trash2 } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { IconButton } from '../design/components/IconButton.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { formatDay } from '../planning/format.ts';
import {
  createMilestone,
  deleteMilestone,
  orderMilestones,
  updateMilestone,
} from '../planning/projects-api.ts';
import type { MilestoneDto } from '../planning/types.ts';

/**
 * The milestones of a project in their order. Everything works with the keyboard: Alt with the up or down arrow moves the
 * milestone that has the focus (so do its two buttons), and the move is said aloud. A person who cannot edit sees the list
 * and its numbers only.
 */
export function MilestoneList({
  workspaceId,
  projectId,
  milestones,
  editable,
  onChanged,
}: {
  workspaceId: string;
  projectId: string;
  milestones: readonly MilestoneDto[];
  editable: boolean;
  onChanged: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  const [order, setOrder] = useState<readonly MilestoneDto[]>(milestones);
  const [announcement, setAnnouncement] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ name: '', targetDate: '' });
  const [deleting, setDeleting] = useState<MilestoneDto | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const focusAfter = useRef<{ id: string; direction: 'up' | 'down' } | null>(null);
  const moving = useRef(false);

  // What the server says replaces what is on screen, unless a move of ours is on its way.
  useEffect(() => {
    if (!moving.current) setOrder(milestones);
  }, [milestones]);

  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    focusAfter.current = null;
    const row = list.current?.querySelector(`[data-milestone="${target.id}"]`);
    const buttons = [...(row?.querySelectorAll<HTMLButtonElement>('[data-move]') ?? [])];
    const preferred = buttons.find(
      (button) => button.dataset.move === target.direction && !button.disabled,
    );
    (preferred ?? buttons.find((button) => !button.disabled))?.focus();
  });

  const fail = (failure: unknown) => setError(t(projectErrorKey(failure)));

  const move = (id: string, direction: 'up' | 'down') => {
    const from = order.findIndex((milestone) => milestone.id === id);
    const to = direction === 'up' ? from - 1 : from + 1;
    const item = order[from];
    if (!editable || !item || to < 0 || to >= order.length || moving.current) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, item);
    const before = order;
    setOrder(next);
    focusAfter.current = { id, direction };
    setAnnouncement(
      t('projects.milestones.moved', {
        name: item.name,
        position: String(to + 1),
        count: String(next.length),
      }),
    );
    setError(null);
    moving.current = true;
    orderMilestones(
      workspaceId,
      projectId,
      next.map((milestone) => milestone.id),
    ).then(
      () => {
        moving.current = false;
        onChanged();
      },
      (failure: unknown) => {
        moving.current = false;
        setOrder(before);
        fail(failure);
      },
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const id = (event.target as HTMLElement).closest<HTMLElement>('[data-milestone]')?.dataset
      .milestone;
    if (!id) return;
    event.preventDefault();
    move(id, event.key === 'ArrowUp' ? 'up' : 'down');
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === '') return;
    setError(null);
    createMilestone(workspaceId, projectId, {
      name: trimmed,
      ...(targetDate === '' ? {} : { targetDate }),
    }).then(() => {
      setName('');
      setTargetDate('');
      onChanged();
    }, fail);
  };

  const save = (id: string) => {
    const original = order.find((milestone) => milestone.id === id);
    if (!original) return;
    const patch = {
      ...(draft.name.trim() !== '' && draft.name.trim() !== original.name
        ? { name: draft.name.trim() }
        : {}),
      ...((draft.targetDate || null) !== original.targetDate
        ? { targetDate: draft.targetDate || null }
        : {}),
    };
    setEditing(null);
    if (Object.keys(patch).length === 0) return;
    updateMilestone(workspaceId, id, patch).then(onChanged, fail);
  };

  const confirmDelete = () => {
    const target = deleting;
    setDeleting(null);
    if (target) deleteMilestone(workspaceId, target.id).then(onChanged, fail);
  };

  return (
    <section className="milestones" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="project-section__title">
        {t('projects.milestones.title')}
      </h2>
      {error ? (
        <p className="project-form__error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {order.length === 0 ? (
        <p className="projects__note">{t('projects.milestones.empty')}</p>
      ) : null}
      {editable && order.length > 1 ? (
        <p className="project-form__hint">{t('projects.milestones.hint')}</p>
      ) : null}
      {/* The key handler sits on the list because the keys come from the buttons and fields inside its rows. */}
      <ul className="milestones__list" ref={list} onKeyDown={onKeyDown}>
        {order.map((milestone, index) => (
          <li
            key={milestone.id}
            className="milestone"
            data-milestone={milestone.id}
            data-testid={`milestone-${milestone.id}`}
          >
            {editing === milestone.id ? (
              <span className="milestone__edit">
                <Input
                  aria-label={t('projects.milestones.name')}
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
                <Input
                  type="date"
                  aria-label={t('projects.milestones.target')}
                  value={draft.targetDate}
                  onChange={(event) => setDraft({ ...draft, targetDate: event.target.value })}
                />
                <Button size="sm" variant="primary" onClick={() => save(milestone.id)}>
                  {t('projects.milestones.save')}
                </Button>
                <Button size="sm" onClick={() => setEditing(null)}>
                  {t('common.cancel')}
                </Button>
              </span>
            ) : (
              <>
                <span className="milestone__name">{milestone.name}</span>
                <span className="milestone__meta">
                  {milestone.targetDate ? formatDay(locale, milestone.targetDate) : ''}
                </span>
                <span className="milestone__meta">
                  {t('projects.row.progress', {
                    done: String(milestone.done),
                    issues: String(milestone.issues),
                  })}
                </span>
              </>
            )}
            {editable && editing !== milestone.id ? (
              <span className="milestone__actions">
                <IconButton
                  label={t('projects.milestones.moveUp', { name: milestone.name })}
                  icon={<ArrowUp size={14} aria-hidden="true" />}
                  disabled={index === 0}
                  data-move="up"
                  onClick={() => move(milestone.id, 'up')}
                />
                <IconButton
                  label={t('projects.milestones.moveDown', { name: milestone.name })}
                  icon={<ArrowDown size={14} aria-hidden="true" />}
                  disabled={index === order.length - 1}
                  data-move="down"
                  onClick={() => move(milestone.id, 'down')}
                />
                <IconButton
                  label={t('projects.milestones.edit', { name: milestone.name })}
                  icon={<Pencil size={14} aria-hidden="true" />}
                  onClick={() => {
                    setDraft({ name: milestone.name, targetDate: milestone.targetDate ?? '' });
                    setEditing(milestone.id);
                  }}
                />
                <IconButton
                  label={t('projects.milestones.delete', { name: milestone.name })}
                  icon={<Trash2 size={14} aria-hidden="true" />}
                  onClick={() => setDeleting(milestone)}
                />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {editable ? (
        <form className="milestones__add" onSubmit={add}>
          <Input
            aria-label={t('projects.milestones.name')}
            placeholder={t('projects.milestones.name')}
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Input
            type="date"
            aria-label={t('projects.milestones.target')}
            value={targetDate}
            onChange={(event) => setTargetDate(event.target.value)}
          />
          <Button type="submit">{t('projects.milestones.add')}</Button>
        </form>
      ) : null}
      {deleting ? (
        <Dialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          title={t('projects.milestones.confirm')}
          description={t('projects.milestones.confirmDelete', { name: deleting.name })}
        >
          <div className="project-form__buttons">
            <Button onClick={() => setDeleting(null)}>{t('common.cancel')}</Button>
            <Button variant="danger" onClick={confirmDelete}>
              {t('projects.milestones.confirm')}
            </Button>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
