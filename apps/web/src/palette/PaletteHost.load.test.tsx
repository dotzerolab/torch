// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { PaletteHost } from './PaletteHost.tsx';
import { paletteStore } from './palette-store.ts';

// The chunk of the palette cannot be read, as when the connection drops before it was fetched.
vi.mock('./Palette.tsx', () => {
  throw new Error('Failed to fetch dynamically imported module');
});

afterEach(() => paletteStore.close());

describe('PaletteHost when the palette chunk cannot be read', () => {
  it('stays shut, leaves the page standing and is not left open in the store', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    render(
      <LocaleProvider locale="en">
        <button type="button">Page</button>
        <PaletteHost
          actions={{ workspaces: [], toggleSidebar: vi.fn(), selectWorkspace: vi.fn() }}
        />
      </LocaleProvider>,
    );

    fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.getByRole('button', { name: 'Page' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(paletteStore.get()).toBe(false);
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
  });
});
