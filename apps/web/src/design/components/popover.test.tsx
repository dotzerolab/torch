// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Button } from './Button.tsx';
import { Popover } from './Popover.tsx';

// The focus goes back to the trigger a tick after the content has gone (a timer), so the tests wait for it.
const tick = (ms = 40) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function setup() {
  render(
    <>
      <Popover label="Display" trigger={<Button>Open</Button>}>
        <button type="button">Inside</button>
      </Popover>
      <button type="button">Elsewhere</button>
    </>,
  );
  return {
    trigger: screen.getByRole('button', { name: 'Open' }),
    elsewhere: screen.getByRole('button', { name: 'Elsewhere' }),
  };
}

async function open(trigger: HTMLElement) {
  await userEvent.click(trigger);
  await screen.findByRole('dialog');
}

describe('Popover', () => {
  it('gives the focus back to its trigger when it closes', async () => {
    const { trigger } = setup();
    await open(trigger);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('leaves the focus where the person put it while it was closing', async () => {
    const { trigger, elsewhere } = setup();
    await open(trigger);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    // The person moved on before the focus went back (a row was focused, another picker opened): the trigger must not take
    // the focus away, or whatever opened there closes.
    elsewhere.focus();
    await tick();
    expect(elsewhere).toHaveFocus();
  });
});
