// The board: one column per group (state, assignee or priority), cards that scroll inside their column, and the same
// selection and keys as the list, with the arrows also crossing columns. The columns are the sections the view engine
// built, so a filter and an order mean the same thing here as in the list.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import type { ViewDisplay } from '@torch/shared/views';
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useT } from '../design/locale.tsx';
import { BoardColumn, CARD_HEIGHT } from './BoardColumn.tsx';
import { DragLayer } from './DragLayer.tsx';
import type { TeamData } from './data.ts';
import { IssueCard } from './IssueCard.tsx';
import type { RowHandlers } from './IssueRow.tsx';
import { canReorderWithin, type DropPatch, dropTarget } from './model/drop.ts';
import type { IssueRow as Row, Section } from './model/engine.ts';
import { useSelection } from './SelectionContext.tsx';
import { sectionTitle } from './sections.ts';
import { useCanEditIssue } from './useCanEditIssue.ts';
import { type PickerKind, useListKeys } from './useListKeys.ts';

export function IssueBoard({
  sections,
  display,
  data,
  meId,
  today,
  teamKey,
  names,
  initialRect,
  revealId,
  renderHeaderAction,
  bulk = false,
  onDropIssue,
  onOpen,
  onPeek,
  peekOpen,
  onClosePeek,
  onRename,
  onUpdate,
}: {
  sections: Section[];
  display: ViewDisplay;
  data: TeamData;
  meId: string;
  today: string;
  teamKey: string;
  names?: ReadonlyMap<string, string>;
  initialRect?: { width: number; height: number };
  revealId?: string;
  /** What the header of a column holds after its title (the "+" that adds an issue to it). */
  renderHeaderAction?: (section: Section) => ReactNode;
  /** The bulk bar is shown: s, p, a, l and d change the whole selection when there is one. */
  bulk?: boolean;
  /** Moving a card by dragging it: the patch of the one write. Without it nothing can be dragged. */
  onDropIssue?: (row: Row, patch: DropPatch) => void;
  onOpen: (row: Row) => void;
  /** A click or Space previews the issue; without it a click opens it. */
  onPeek?: (row: Row) => void;
  /** The preview is open: Escape closes it before it clears the selection. */
  peekOpen?: boolean;
  onClosePeek?: () => void;
  onRename: (row: Row, title: string) => void;
  onUpdate: (row: Row, patch: IssueUpdateInput) => void;
}) {
  const t = useT();
  const selection = useSelection();
  // A guest edits only the issues they created: the cards of other people are read only, and are never selected.
  const canEdit = useCanEditIssue();
  const rows = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  // A row that waits for the server cannot be selected (a change to it would have nothing to change yet), nor can one
  // the person may not edit: a selection exists to change what it holds.
  const selectableIds = useMemo(
    () => rows.filter((row) => !row.pending && canEdit(row.issue)).map((row) => row.id),
    [rows, canEdit],
  );
  const where = useMemo(() => {
    const map = new Map<string, { column: number; index: number }>();
    sections.forEach((section, column) => {
      section.rows.forEach((row, index) => {
        map.set(row.id, { column, index });
      });
    });
    return map;
  }, [sections]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const current = (activeId && where.has(activeId) ? activeId : rowIds[0]) ?? null;
  const [dragActive, setDragActive] = useState(false);
  const dragEnabled = onDropIssue !== undefined;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ id: string; kind: PickerKind } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const elements = useRef(new Map<string, HTMLElement>());
  const scrollers = useRef(new Map<string, HTMLElement>());
  const focusWanted = useRef<string | null>(null);

  const setElement = useCallback((id: string, element: HTMLElement | null) => {
    if (element) elements.current.set(id, element);
    else elements.current.delete(id);
  }, []);
  const register = useCallback((key: string, element: HTMLElement | null) => {
    if (element) scrollers.current.set(key, element);
    else scrollers.current.delete(key);
  }, []);

  /** Makes a card the current one, scrolls its column to it and focuses it once it is in the page. */
  const goTo = useCallback(
    (id: string) => {
      setActiveId(id);
      focusWanted.current = id;
      const at = where.get(id);
      const section = at ? sections[at.column] : undefined;
      const element = section ? scrollers.current.get(section.key) : undefined;
      if (!at || !element) return;
      const top = at.index * CARD_HEIGHT;
      const bottom = top + CARD_HEIGHT;
      const view = element.scrollTop;
      const height = element.clientHeight;
      const next = top < view ? top : bottom > view + height ? bottom - height : null;
      if (next !== null) {
        if (element.scrollTo) element.scrollTo({ top: next });
        else element.scrollTop = next;
      }
    },
    [where, sections],
  );

  // No dependency list on purpose: a card that was just scrolled into the page is focused on the render that draws it.
  useLayoutEffect(() => {
    const wanted = focusWanted.current;
    if (!wanted) return;
    const element = elements.current.get(wanted);
    if (!element) return;
    focusWanted.current = null;
    // Not `preventScroll`: the browser also brings the column into view sideways.
    element.focus();
  });

  const lastReveal = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (revealId && revealId !== lastReveal.current && where.has(revealId)) {
      lastReveal.current = revealId;
      goTo(revealId);
    }
  }, [revealId, where, goTo]);

  const rowFor = (id: string | null) => rows.find((row) => row.id === id);
  const currentRow = rowFor(current);
  const announce = useCallback(
    (row: Row) =>
      setAnnouncement(t('issues.announce', { identifier: row.identifier, title: row.issue.title })),
    [t],
  );
  const land = (row: Row | undefined) => {
    if (!row) return;
    goTo(row.id);
    announce(row);
  };
  /** Up and down: the neighbour in the same column (the first move lands on the first card). */
  const moveBy = (step: number) => {
    if (rows.length === 0) return;
    const at = activeId ? where.get(activeId) : undefined;
    if (!at) return land(rows[0]);
    const column = sections[at.column];
    land(column?.rows[Math.max(0, Math.min((column?.rows.length ?? 1) - 1, at.index + step))]);
  };
  /** Left and right: the next column that has cards, at the same height or its last card. */
  const moveAcross = (step: number) => {
    const at = activeId ? where.get(activeId) : undefined;
    if (!at) return land(rows[0]);
    for (let column = at.column + step; column >= 0 && column < sections.length; column += step) {
      const target = sections[column]?.rows;
      if (target && target.length > 0) {
        return land(target[Math.min(at.index, target.length - 1)]);
      }
    }
  };

  const handlers = useMemo<RowHandlers>(
    () => ({
      onClick: (row, event: MouseEvent) => {
        if (row.pending) {
          setActiveId(row.id);
          return;
        }
        if (!canEdit(row.issue)) {
          // Read only: it opens like any other, and it is not part of a selection.
          if (!event.shiftKey && !event.metaKey && !event.ctrlKey) {
            selection.clear();
            (onPeek ?? onOpen)(row);
          }
        } else if (event.shiftKey) selection.range(row.id, selectableIds);
        else if (event.metaKey || event.ctrlKey) selection.toggle(row.id);
        else {
          selection.only(row.id);
          (onPeek ?? onOpen)(row);
        }
        setActiveId(row.id);
      },
      onFocus: (row) => setActiveId(row.id),
      onStartRename: (row) => {
        if (!row.pending && canEdit(row.issue)) setRenamingId(row.id);
      },
      onCommitRename: (row, title) => {
        setRenamingId(null);
        const next = title.trim();
        if (next && next !== row.issue.title) onRename(row, next);
        focusWanted.current = row.id;
      },
      onCancelRename: () => setRenamingId(null),
      onPicker: (row, kind) => {
        if (row.pending || (kind && !canEdit(row.issue))) return;
        setPicker(kind ? { id: row.id, kind } : null);
        if (kind) setActiveId(row.id);
      },
      onUpdate: (row, patch) => {
        if (!row.pending && canEdit(row.issue)) onUpdate(row, patch);
      },
    }),
    [selection, selectableIds, canEdit, onOpen, onPeek, onRename, onUpdate],
  );

  const host = useRef<HTMLDivElement>(null);
  const keysFree = picker === null && renamingId === null && !dragActive;
  const inBoard = () => {
    const focused = document.activeElement;
    return !focused || focused === document.body || host.current?.contains(focused) === true;
  };
  useListKeys(
    {
      next: () => moveBy(1),
      prev: () => moveBy(-1),
      select: () =>
        currentRow &&
        !currentRow.pending &&
        canEdit(currentRow.issue) &&
        selection.toggle(currentRow.id),
      peek: () => currentRow && onPeek?.(currentRow),
      clear: () => {
        if (peekOpen) {
          onClosePeek?.();
          return;
        }
        if (inBoard() && selection.ids.size > 0) selection.clear();
      },
      rename: () =>
        currentRow &&
        !currentRow.pending &&
        canEdit(currentRow.issue) &&
        setRenamingId(currentRow.id),
      picker: (kind) => {
        // Several issues are selected (or one that is not the focused row): the key changes them all, in the bulk bar.
        const others = [...selection.ids].some((id) => id !== currentRow?.id);
        if (bulk && others) selection.openBulkPicker(kind);
        else if (currentRow && !currentRow.pending && canEdit(currentRow.issue)) {
          setPicker({ id: currentRow.id, kind });
        }
      },
    },
    keysFree,
  );

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (renamingId !== null || picker !== null || dragActive) return;
    const onCard = (event.target as HTMLElement).dataset.issueId !== undefined;
    if (!onCard) return;
    if (event.key === 'Enter' && currentRow) {
      event.preventDefault();
      onOpen(currentRow);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveBy(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveBy(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      moveAcross(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      moveAcross(-1);
    }
  };

  const board = (
    // biome-ignore lint/a11y/useSemanticElements: a row of scrolling columns; a fieldset would add a border and a legend
    <div
      ref={host}
      className="board"
      role="group"
      data-issue-count={rows.length}
      aria-label={t('issues.board.label')}
      onKeyDown={onKeyDown}
    >
      {sections.map((section) => {
        const title = sectionTitle(section, data, names, t);
        return (
          <BoardColumn
            key={section.key}
            section={section}
            title={title.text}
            color={title.color}
            action={renderHeaderAction?.(section)}
            initialRect={initialRect}
            register={register}
            dropEnabled={dragEnabled}
            renderCard={(row) => (
              <IssueCard
                row={row}
                data={data}
                properties={display.properties}
                teamKey={teamKey}
                meId={meId}
                today={today}
                selected={selection.ids.has(row.id)}
                active={row.id === current}
                renaming={renamingId === row.id}
                picker={picker?.id === row.id ? picker.kind : null}
                handlers={handlers}
                setElement={setElement}
                dragEnabled={dragEnabled}
                reorderable={canReorderWithin(display)}
                editable={canEdit(row.issue)}
              />
            )}
          />
        );
      })}
      <div className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </div>
    </div>
  );
  if (!onDropIssue) return board;
  return (
    <DragLayer
      sections={sections}
      data={data}
      names={names}
      headerDrops="end"
      onActiveChange={setDragActive}
      onDrop={(row, section, at) => {
        const patch = dropTarget(section, at, row, data.states, display);
        if (patch) onDropIssue(row, patch);
      }}
      renderOverlay={(row) => (
        <div className="drag-overlay drag-overlay--card">
          <span className="issue-row__id">{row.identifier || `${teamKey}-…`}</span>
          <span className="issue-row__title">{row.issue.title}</span>
        </div>
      )}
    >
      {board}
    </DragLayer>
  );
}
