// Mounts the palette in the shell. `Cmd+K` (or `Ctrl+K`) toggles it, the header button opens it, and a screen that is already
// a modal keeps it shut: one dialog at a time. The palette itself is a separate chunk, read when the browser is idle after
// the first render and in any case when it is first opened, so it adds nothing to the first load. A chunk that cannot be
// read (the connection dropped before it was fetched) leaves the palette shut and is tried again at the next opening.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useShortcut } from '../keys/useShortcut.ts';
import type { PaletteActions } from './Palette.tsx';
import { paletteStore } from './palette-store.ts';

type PaletteModule = typeof import('./Palette.tsx');
let loaded: PaletteModule | null = null;
const loadPalette = (): Promise<PaletteModule> =>
  loaded
    ? Promise.resolve(loaded)
    : import('./Palette.tsx').then((module) => {
        loaded = module;
        return module;
      });

/** Another modal is on screen (the create dialog, the shortcut help, the drawer): `Cmd+K` leaves it alone. */
const anotherDialogIsOpen = () => document.querySelector('[role="dialog"]') !== null;

export function PaletteHost({ actions }: { actions: PaletteActions }) {
  const open = useSyncExternalStore(paletteStore.subscribe, paletteStore.get, () => false);
  const [module, setModule] = useState<PaletteModule | null>(loaded);
  // What a chosen command or hit does once the palette is gone: its own dialog or screen then takes the focus.
  const afterClose = useRef<(() => void) | null>(null);
  const close = useCallback((then?: () => void) => {
    afterClose.current = then ?? null;
    paletteStore.close();
  }, []);
  useEffect(() => {
    if (open) {
      afterClose.current = null;
      return;
    }
    const run = afterClose.current;
    afterClose.current = null;
    // After the dialog has handed the focus back (it does so in a timer of its own, queued when it unmounts).
    if (run) setTimeout(run, 0);
  }, [open]);

  useShortcut({ id: 'palette.open', keys: 'mod+k', labelKey: 'shortcuts.palette.open' }, () => {
    if (!paletteStore.get() && anotherDialogIsOpen()) return;
    paletteStore.toggle();
  });

  // Have the chunk ready before the first `Cmd+K`, without competing with the first render.
  useEffect(() => {
    const prefetch = () => {
      loadPalette().catch(() => {});
    };
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(prefetch);
      return () => window.cancelIdleCallback(handle);
    }
    const timer = setTimeout(prefetch, 1500);
    return () => clearTimeout(timer);
  }, []);

  // The chunk is needed now: when it cannot be had the palette stays shut instead of breaking the page.
  useEffect(() => {
    if (!open || module) return;
    let current = true;
    loadPalette().then(
      (found) => {
        if (current) setModule(found);
      },
      () => {
        if (current) paletteStore.close();
      },
    );
    return () => {
      current = false;
    };
  }, [open, module]);

  // A frame that goes away (another workspace) takes an open palette with it.
  useEffect(() => paletteStore.close, []);

  if (!open || !module) return null;
  return <module.Palette onClose={close} actions={actions} />;
}
