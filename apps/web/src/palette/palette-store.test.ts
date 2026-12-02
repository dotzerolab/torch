import { afterEach, describe, expect, it, vi } from 'vitest';
import { paletteStore } from './palette-store.ts';

afterEach(() => paletteStore.close());

describe('paletteStore', () => {
  it('opens, closes and toggles, telling its listeners each time it changes', () => {
    const listener = vi.fn();
    const stop = paletteStore.subscribe(listener);

    paletteStore.open();
    expect(paletteStore.get()).toBe(true);
    paletteStore.open();
    paletteStore.toggle();
    expect(paletteStore.get()).toBe(false);
    paletteStore.toggle();
    expect(paletteStore.get()).toBe(true);
    paletteStore.close();
    paletteStore.close();
    expect(paletteStore.get()).toBe(false);

    expect(listener).toHaveBeenCalledTimes(4);
    stop();
    paletteStore.open();
    expect(listener).toHaveBeenCalledTimes(4);
  });
});
