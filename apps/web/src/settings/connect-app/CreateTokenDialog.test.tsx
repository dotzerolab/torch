// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { LocaleProvider } from '../../design/locale.tsx';
import { makeSecret, token } from '../../test/mcp-access.ts';

const api = vi.hoisted(() => ({ createPersonalToken: vi.fn() }));
vi.mock('./api.ts', () => api);

const { CreateTokenDialog } = await import('./CreateTokenDialog.tsx');

const OFFERED = ['read', 'write', 'handoffs'] as const;

/** What the page does: it owns the open flag and hears of a new token without its secret. */
function Harness({
  memberRole = 'member',
  onCreated,
  locale = 'en',
}: {
  locale?: 'en' | 'it';
  memberRole?: 'owner' | 'admin' | 'member' | 'guest';
  onCreated: (created: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <LocaleProvider locale={locale}>
      <button type="button" onClick={() => setOpen(true)}>
        Open the dialog
      </button>
      <CreateTokenDialog
        open={open}
        onOpenChange={setOpen}
        workspaceId="w1"
        memberRole={memberRole}
        offeredScopes={[...OFFERED]}
        onCreated={onCreated}
      />
    </LocaleProvider>
  );
}

async function openAndName(user: ReturnType<typeof userEvent.setup>, name = 'Release script') {
  await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
  const dialog = await screen.findByRole('dialog', { name: 'Create a personal token' });
  await user.type(within(dialog).getByRole('textbox', { name: 'Name' }), name);
  return dialog;
}

/** A click on the dimmed area behind the dialog (the body has pointer events off while it is open). */
const clickOutside = () =>
  userEvent
    .setup({ pointerEventsCheck: 0 })
    .click(document.querySelector('.dialog-overlay') as HTMLElement);

const storageDump = () =>
  JSON.stringify([
    ...Object.entries(localStorage),
    ...Object.entries(sessionStorage),
    window.location.href,
  ]);

beforeEach(() => {
  api.createPersonalToken.mockReset();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('creating a personal token', () => {
  it('says who reads the name of a token, in both languages', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness onCreated={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
    expect(
      await screen.findByText(/Others see this name in the history of what the token changes\./),
    ).toBeVisible();
    unmount();
    render(<Harness locale="it" onCreated={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
    expect(
      await screen.findByText(
        /Gli altri vedono questo nome nella cronologia di ciò che il token modifica\./,
      ),
    ).toBeVisible();
  });

  it('shows the secret once and nothing holds it after the dialog closes', async () => {
    const user = userEvent.setup();
    const secret = makeSecret();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    api.createPersonalToken.mockResolvedValue({ token: token(), secret });
    const onCreated = vi.fn();
    render(<Harness onCreated={onCreated} />);

    const dialog = await openAndName(user);
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));

    expect(api.createPersonalToken).toHaveBeenCalledWith('w1', {
      name: 'Release script',
      scopes: ['read'],
      expiresInDays: 90,
    });
    const field = await within(dialog).findByDisplayValue(secret);
    expect(field).toHaveAttribute('readonly');
    expect(within(dialog).getByText(/You will not see it again/)).toBeVisible();
    // The page hears that a token exists, never its secret.
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onCreated.mock.calls)).not.toContain(secret);
    expect(storageDump()).not.toContain(secret);

    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByDisplayValue(secret)).toBeNull();
    expect(document.documentElement.outerHTML).not.toContain(secret);
    expect(storageDump()).not.toContain(secret);

    // Opening it again starts from an empty form: no secret, no name.
    await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
    const again = await screen.findByRole('dialog', { name: 'Create a personal token' });
    expect(within(again).getByRole('textbox', { name: 'Name' })).toHaveValue('');
    expect(document.documentElement.outerHTML).not.toContain(secret);
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  });

  it('drops the secret when the dialog is closed with Escape', async () => {
    const user = userEvent.setup();
    const secret = makeSecret();
    api.createPersonalToken.mockResolvedValue({ token: token(), secret });
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user);
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    await within(dialog).findByDisplayValue(secret);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.documentElement.outerHTML).not.toContain(secret);
  });

  it('does not close on a click outside while the secret is shown, and the X still closes it', async () => {
    const user = userEvent.setup();
    const secret = makeSecret();
    api.createPersonalToken.mockResolvedValue({ token: token(), secret });
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user);
    // Before the secret exists a click outside closes it, as in every dialog.
    await clickOutside();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
    const again = await screen.findByRole('dialog');
    await user.type(within(again).getByRole('textbox', { name: 'Name' }), 'Release script');
    await user.click(within(again).getByRole('button', { name: 'Create token' }));
    await within(again).findByDisplayValue(secret);

    await clickOutside();
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(within(screen.getByRole('dialog')).getByDisplayValue(secret)).toBeVisible();

    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(dialog).toBeDefined();
  });

  it('cannot be closed while the request runs, by Escape, the X or a click outside', async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => {};
    api.createPersonalToken.mockReturnValue(new Promise((resolve) => (release = resolve)));
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user);
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));

    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await clickOutside();
    expect(screen.getByRole('dialog')).toBeVisible();

    // The answer arrives in the dialog that is still open: the secret is shown, not lost.
    const secret = makeSecret();
    release({ token: token(), secret });
    expect(await within(screen.getByRole('dialog')).findByDisplayValue(secret)).toBeVisible();
  });

  it('copies the secret, and says so when copying is refused while the field stays selectable', async () => {
    const user = userEvent.setup();
    const secret = makeSecret();
    api.createPersonalToken.mockResolvedValue({ token: token(), secret });
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user);
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    await within(dialog).findByDisplayValue(secret);

    await user.click(within(dialog).getByRole('button', { name: 'Copy token' }));
    expect(await navigator.clipboard.readText()).toBe(secret);
    expect(await within(dialog).findByText('Copied')).toBeVisible();

    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(within(dialog).getByRole('button', { name: 'Copy token' }));
    expect(await within(dialog).findByText(/Could not copy/)).toBeVisible();
    const field = within(dialog).getByDisplayValue(secret) as HTMLInputElement;
    await user.click(field);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(secret.length);
  });

  it('offers the scopes of the role and never admin, and the three lifetimes with 90 days chosen', async () => {
    const user = userEvent.setup();
    render(<Harness memberRole="owner" onCreated={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
    const dialog = await screen.findByRole('dialog');

    const boxes = within(dialog).getAllByRole('checkbox');
    expect(boxes.map((box) => box.getAttribute('name') ?? box.id)).toHaveLength(3);
    expect(within(dialog).getByRole('checkbox', { name: /^Read/ })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: /^Write/ })).not.toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: /^Handoffs/ })).not.toBeChecked();
    expect(within(dialog).queryByRole('checkbox', { name: /admin/i })).toBeNull();
    // `handoffs` is explained in one line.
    expect(within(dialog).getByText(/Read, send and manage your handoffs/)).toBeVisible();

    const lifetime = within(dialog).getByRole('combobox', { name: 'Expires after' });
    expect(lifetime).toHaveValue('90');
    expect(
      within(lifetime)
        .getAllByRole('option')
        .map((o) => o.getAttribute('value')),
    ).toEqual(['30', '90', '365']);
  });

  it('sends the scopes and the lifetime that were chosen', async () => {
    const user = userEvent.setup();
    api.createPersonalToken.mockResolvedValue({ token: token(), secret: makeSecret() });
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user, '  Nightly job  ');
    await user.click(within(dialog).getByRole('checkbox', { name: /^Write/ }));
    await user.click(within(dialog).getByRole('checkbox', { name: /^Read/ }));
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Expires after' }), '30');
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));

    expect(api.createPersonalToken).toHaveBeenCalledWith('w1', {
      name: 'Nightly job',
      scopes: ['write'],
      expiresInDays: 30,
    });
  });

  it('refuses an 81-character name in the form, without asking the server', async () => {
    const user = userEvent.setup();
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user, 'n'.repeat(81));
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/1 to 80 characters/);
    expect(api.createPersonalToken).not.toHaveBeenCalled();

    // 80 is fine.
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    await user.clear(name);
    api.createPersonalToken.mockResolvedValue({ token: token(), secret: makeSecret() });
    await user.type(name, 'n'.repeat(80));
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    await waitFor(() => expect(api.createPersonalToken).toHaveBeenCalledTimes(1));
  });

  it('refuses an empty name and a token with no scope', async () => {
    const user = userEvent.setup();
    render(<Harness onCreated={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Open the dialog' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/1 to 80 characters/);

    await user.type(within(dialog).getByRole('textbox', { name: 'Name' }), 'Ok');
    await user.click(within(dialog).getByRole('checkbox', { name: /^Read/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/at least one scope/i);
    expect(api.createPersonalToken).not.toHaveBeenCalled();
  });

  it('shows the refusal of the server and keeps the form, with no secret anywhere', async () => {
    const user = userEvent.setup();
    api.createPersonalToken.mockRejectedValue(
      new ApiError(422, 'too_many_tokens', 'The server wording is not shown.'),
    );
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user);
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'You already have the most personal tokens allowed. Revoke one first.',
    );
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveValue('Release script');
    expect(within(dialog).queryByText(/You will not see it again/)).toBeNull();
  });

  it('sends one request however many times Create is pressed', async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => {};
    api.createPersonalToken.mockReturnValue(new Promise((resolve) => (release = resolve)));
    render(<Harness onCreated={vi.fn()} />);
    const dialog = await openAndName(user);
    const create = within(dialog).getByRole('button', { name: 'Create token' });
    await user.click(create);
    await user.click(create);
    expect(api.createPersonalToken).toHaveBeenCalledTimes(1);
    release({ token: token(), secret: makeSecret() });
    await within(dialog).findByText(/You will not see it again/);
  });

  it('renders in Italian', async () => {
    const user = userEvent.setup();
    render(
      <LocaleProvider locale="it">
        <CreateTokenDialog
          open
          onOpenChange={() => {}}
          workspaceId="w1"
          memberRole="member"
          offeredScopes={[...OFFERED]}
          onCreated={() => {}}
        />
      </LocaleProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Crea un token personale' });
    expect(within(dialog).getByRole('button', { name: 'Crea token' })).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Crea token' }));
    expect(await within(dialog).findByRole('alert')).toBeVisible();
  });
});
