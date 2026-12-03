// Moving issues by dragging (a pointer) or from the keyboard (the handle of a row: Space lifts, arrows move, Space drops,
// Escape cancels, with announcements for a screen reader). The layer only finds out where a card was dropped (which group,
// at what position among the cards on screen); `dropTarget` says what that changes and the screen sends one write.
import {
  type Announcements,
  type CollisionDetection,
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  type ScreenReaderInstructions,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { GripVertical } from 'lucide-react';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useT } from '../design/locale.tsx';
import type { TeamData } from './data.ts';
import type { IssueRow, Section } from './model/engine.ts';
import { sectionTitle } from './sections.ts';

const SECTION_PREFIX = 'section:';
export const sectionDropId = (section: Pick<Section, 'key'>) => `${SECTION_PREFIX}${section.key}`;

export type DropHandler = (row: IssueRow, section: Section, index: number) => void;

/** A row or a card on screen first goes to the row under the pointer, else to the group it is over. */
const collide: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  const found = hits.length > 0 ? hits : closestCenter(args);
  const rows = found.filter((hit) => !String(hit.id).startsWith(SECTION_PREFIX));
  return rows.length > 0 ? rows : found;
};

export function DragLayer({
  sections,
  data,
  names,
  headerDrops,
  onDrop,
  onActiveChange,
  renderOverlay,
  children,
}: {
  sections: readonly Section[];
  data: TeamData;
  names?: ReadonlyMap<string, string>;
  /** Dropping on the header of a section puts the card on top of it (a list); else at the end (a board column). */
  headerDrops: 'top' | 'end';
  onDrop: DropHandler;
  /** Tells the screen when a card is lifted and when it is let go: the keys that move focus keep out of it meanwhile. */
  onActiveChange?: (active: boolean) => void;
  renderOverlay: (row: IssueRow) => ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  const [activeId, setActiveId] = useState<string | null>(null);
  const sensors = useSensors(
    // A click stays a click: the card is lifted once the pointer has moved a few pixels.
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  const index = useMemo(() => {
    const rows = new Map<string, { row: IssueRow; section: Section }>();
    const byKey = new Map<string, Section>();
    for (const section of sections) {
      byKey.set(sectionDropId(section), section);
      for (const row of section.rows) rows.set(row.id, { row, section });
    }
    return { rows, byKey };
  }, [sections]);

  /** Where the drop lands: the section and the position among its cards without the dragged one. */
  const place = useCallback(
    (event: Pick<DragEndEvent, 'active' | 'over'>) => {
      const { active, over } = event;
      if (!over) return null;
      const dragged = index.rows.get(String(active.id));
      if (!dragged) return null;
      const overSection = index.byKey.get(String(over.id));
      if (overSection) {
        const others = overSection.rows.filter((row) => row.id !== dragged.row.id);
        return {
          dragged: dragged.row,
          section: overSection,
          at: headerDrops === 'top' ? 0 : others.length,
        };
      }
      const target = index.rows.get(String(over.id));
      if (!target) return null;
      const others = target.section.rows.filter((row) => row.id !== dragged.row.id);
      const position = others.findIndex((row) => row.id === target.row.id);
      // Below the middle of the card it is over: after it; else before.
      const moved = active.rect.current.translated;
      const below = moved
        ? moved.top + moved.height / 2 > over.rect.top + over.rect.height / 2
        : false;
      return {
        dragged: dragged.row,
        section: target.section,
        at: position < 0 ? others.length : position + (below ? 1 : 0),
      };
    },
    [index, headerDrops],
  );

  const nameOf = useCallback(
    (id: string | number | undefined) => {
      const text = (row: IssueRow) => row.identifier || row.issue.title;
      const found = id === undefined ? undefined : index.rows.get(String(id));
      return found ? text(found.row) : '';
    },
    [index],
  );
  const where = useCallback(
    (id: string | number | undefined) => {
      if (id === undefined) return '';
      const section = index.byKey.get(String(id)) ?? index.rows.get(String(id))?.section;
      return section ? sectionTitle(section, data, names, t).text : '';
    },
    [index, data, names, t],
  );

  const announcements = useMemo<Announcements>(
    () => ({
      onDragStart: ({ active }) => t('dnd.pickedUp', { name: nameOf(active.id) }),
      onDragOver: ({ active, over }) =>
        over ? t('dnd.over', { name: nameOf(active.id), target: where(over.id) }) : undefined,
      onDragEnd: ({ active, over }) =>
        over
          ? t('dnd.dropped', { name: nameOf(active.id), target: where(over.id) })
          : t('dnd.cancelled', { name: nameOf(active.id) }),
      onDragCancel: ({ active }) => t('dnd.cancelled', { name: nameOf(active.id) }),
    }),
    [t, nameOf, where],
  );
  const instructions = useMemo<ScreenReaderInstructions>(
    () => ({ draggable: t('dnd.instructions') }),
    [t],
  );

  const active = activeId ? index.rows.get(activeId)?.row : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collide}
      accessibility={{ announcements, screenReaderInstructions: instructions }}
      onDragStart={({ active: lifted }) => {
        setActiveId(String(lifted.id));
        onActiveChange?.(true);
      }}
      onDragCancel={() => {
        setActiveId(null);
        onActiveChange?.(false);
      }}
      onDragEnd={(event) => {
        setActiveId(null);
        onActiveChange?.(false);
        const landed = place(event);
        if (landed) onDrop(landed.dragged, landed.section, landed.at);
      }}
    >
      {children}
      <DragOverlay dropAnimation={null}>{active ? renderOverlay(active) : null}</DragOverlay>
    </DndContext>
  );
}

/** What a row or a card needs to take part: where it can be dropped, how it is picked up, and the handle for the keyboard. */
export type RowDnd = {
  setNodeRef: (element: HTMLElement | null) => void;
  /** Spread on the row: the pointer starts a drag from anywhere on it. */
  rowProps: { onPointerDown?: React.PointerEventHandler };
  dragging: boolean;
  handle: (options: { active: boolean; reorderable: boolean }) => ReactNode;
};

/** For a row or card: draggable and droppable at once (a row is a place to drop as well as a thing to move). */
/**
 * `mayMove` is false for an issue the person may not edit: it still takes part as a place to drop on (a guest puts
 * their own issue between two others), it cannot be picked up.
 */
export function useRowDnd(
  row: IssueRow,
  enabled: boolean,
  identifier: string,
  mayMove = true,
): RowDnd {
  const t = useT();
  const off = !enabled || row.pending || !mayMove;
  const drag = useDraggable({ id: row.id, disabled: off });
  const drop = useDroppable({ id: row.id, disabled: !enabled });
  const { setNodeRef: setDragRef, setActivatorNodeRef, attributes, listeners, isDragging } = drag;
  const { setNodeRef: setDropRef } = drop;
  const setNodeRef = useCallback(
    (element: HTMLElement | null) => {
      setDragRef(element);
      setDropRef(element);
    },
    [setDragRef, setDropRef],
  );
  return {
    setNodeRef,
    rowProps: off ? {} : { onPointerDown: listeners?.onPointerDown as React.PointerEventHandler },
    dragging: isDragging,
    handle: ({ active, reorderable }) =>
      off ? null : (
        <button
          type="button"
          ref={setActivatorNodeRef}
          className="drag-handle"
          aria-label={t('dnd.handle', { name: identifier })}
          title={reorderable ? undefined : t('dnd.manualOnly')}
          {...attributes}
          tabIndex={active ? 0 : -1}
          onKeyDown={listeners?.onKeyDown as React.KeyboardEventHandler | undefined}
        >
          <GripVertical size={14} aria-hidden="true" />
        </button>
      ),
  };
}

/** A section header or a column that a card can be dropped on. */
export function useSectionDrop(section: Pick<Section, 'key'>, enabled: boolean) {
  return useDroppable({ id: sectionDropId(section), disabled: !enabled });
}
