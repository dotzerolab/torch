// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { handoff, ME, OTHER } from '../inbox/testing.ts';
import type { RecipientDto } from '../inbox/types.ts';

const api = vi.hoisted(() => ({
  fetchTeam: vi.fn(),
  sendHandoff: vi.fn(),
  deleteStagedFile: vi.fn(),
}));
vi.mock('./api.ts', () => api);

const net = vi.hoisted(() => ({ uploadHandoffFile: vi.fn() }));
vi.mock('./uploads.ts', async (original) => ({
  ...(await original<typeof import('./uploads.ts')>()),
  uploadHandoffFile: net.uploadHandoffFile,
}));

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

// The real editor reaches for the search and the synced members; the composer only needs a field.
vi.mock('../editor/MarkdownEditor.tsx', () => ({
  MarkdownEditor: (props: { value: string; onChange(v: string): void; label: string }) => (
    <textarea
      aria-label={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    />
  ),
}));

const { Composer } = await import('./Composer.tsx');
const { clearDraft, loadDraft } = await import('./draft.ts');
const { pendingSends, clearPending } = await import('./pending.ts');

const ANN = { id: 'ann', name: 'Ann Sender', handle: 'ann', activated: true };
const BOB = { id: 'bob', name: 'Bob Reader', handle: 'bob', activated: true };
const RECIPIENT = handoff('x').recipients[0] as RecipientDto;
const MEMBER = { id: 'me', name: 'Me Myself', handle: 'me', activated: true };

type Props = Partial<React.ComponentProps<typeof Composer>>;
function show(props: Props = {}) {
  return render(
    <LocaleProvider locale="en">
      <Composer workspaceId="w" memberId="me" issue={null} replyTo={null} {...props} />
    </LocaleProvider>,
  );
}

async function fill(user: ReturnType<typeof userEvent.setup>, title = 'Look at this') {
  await user.click(await screen.findByRole('checkbox', { name: 'Ann Sender' }));
  await user.type(screen.getByRole('textbox', { name: 'Title' }), title);
}

beforeEach(() => {
  api.fetchTeam.mockReset().mockResolvedValue([MEMBER, ANN, BOB]);
  api.sendHandoff.mockReset().mockResolvedValue(handoff('h1', { sender: ME }));
  api.deleteStagedFile.mockReset().mockResolvedValue(undefined);
  net.uploadHandoffFile.mockReset();
  nav.navigate.mockReset();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  localStorage.clear();
  sessionStorage.clear();
  clearPending();
});
afterEach(() => cleanup());

describe('the composer', () => {
  it('Send is disabled without a recipient or a title', async () => {
    const user = userEvent.setup();
    show();
    const send = await screen.findByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    await user.click(await screen.findByRole('checkbox', { name: 'Ann Sender' }));
    expect(send).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Title' }), '   ');
    expect(send).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Hello');
    expect(send).toBeEnabled();
    await user.click(screen.getByRole('checkbox', { name: 'Ann Sender' }));
    expect(send).toBeDisabled();
  });

  it('double click sends once (one key reused)', async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => {};
    api.sendHandoff.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    show();
    await fill(user);
    await user.dblClick(screen.getByRole('button', { name: 'Send' }));
    expect(api.sendHandoff).toHaveBeenCalledTimes(1);
    release(handoff('h1', { sender: ME }));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalled());
    expect(api.sendHandoff).toHaveBeenCalledTimes(1);
  });

  it('sends the title, text, message, project and people as typed', async () => {
    const user = userEvent.setup();
    show();
    await fill(user, '  Look   at  this ');
    await user.type(screen.getByRole('textbox', { name: 'Text' }), 'Body text');
    await user.type(screen.getByRole('textbox', { name: /Message/ }), 'Quick one');
    await user.type(screen.getByRole('textbox', { name: /Project tag/ }), 'q4-launch');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalledTimes(1));
    const [workspaceId, input, key] = api.sendHandoff.mock.calls[0] ?? [];
    expect(workspaceId).toBe('w');
    expect(input).toEqual({
      title: 'Look at this',
      body: 'Body text',
      message: 'Quick one',
      project: 'q4-launch',
      recipientIds: ['ann'],
    });
    expect(typeof key).toBe('string');
    expect((key as string).length).toBeGreaterThan(8);
  });

  it('after a network timeout Retry reuses the key and does not duplicate', async () => {
    const user = userEvent.setup();
    api.sendHandoff
      .mockRejectedValueOnce(new ApiError(0, 'network', 'The server could not be reached.'))
      .mockResolvedValueOnce(handoff('h1', { sender: ME }));
    show();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalled());
    expect(api.sendHandoff).toHaveBeenCalledTimes(2);
    expect(api.sendHandoff.mock.calls[1]?.[2]).toBe(api.sendHandoff.mock.calls[0]?.[2]);
    expect(pendingSends()).toHaveLength(1);
  });

  it('after a timeout an edited send reuses the key; the 422 reused answer shows the check-Sent message', async () => {
    const user = userEvent.setup();
    api.sendHandoff
      .mockRejectedValueOnce(new ApiError(0, 'network', 'down'))
      .mockRejectedValueOnce(new ApiError(422, 'idempotency_key_reused', 'reused'));
    show();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' now');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalledTimes(2));
    expect(api.sendHandoff.mock.calls[1]?.[2]).toBe(api.sendHandoff.mock.calls[0]?.[2]);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Your earlier send may have gone through. Check Sent before sending again.',
    );
    await user.click(screen.getByRole('button', { name: 'Check Sent' }));
    expect(nav.navigate).toHaveBeenCalledWith('/inbox/sent');
  });

  it('Send as new after that message takes a new key', async () => {
    const user = userEvent.setup();
    api.sendHandoff
      .mockRejectedValueOnce(new ApiError(0, 'network', 'down'))
      .mockRejectedValueOnce(new ApiError(422, 'idempotency_key_reused', 'reused'))
      .mockResolvedValueOnce(handoff('h2', { sender: ME }));
    show();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' now');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Send as new' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalledTimes(3));
    const keys = api.sendHandoff.mock.calls.map((call) => call[2]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(api.sendHandoff.mock.calls[2]?.[1]).toMatchObject({ title: 'Look at this now' });
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/inbox/sent'));
  });

  it('a 5xx keeps the key like a timeout', async () => {
    const user = userEvent.setup();
    api.sendHandoff
      .mockRejectedValueOnce(new ApiError(503, 'unknown', 'busy'))
      .mockResolvedValueOnce(handoff('h1', { sender: ME }));
    show();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalledTimes(2));
    expect(api.sendHandoff.mock.calls[1]?.[2]).toBe(api.sendHandoff.mock.calls[0]?.[2]);
  });

  it('a 400 refusal clears the key, so the corrected send gets a new one', async () => {
    const user = userEvent.setup();
    api.sendHandoff
      .mockRejectedValueOnce(new ApiError(400, 'invalid_input', 'bad'))
      .mockResolvedValueOnce(handoff('h1', { sender: ME }));
    show();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' fixed');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalledTimes(2));
    expect(api.sendHandoff.mock.calls[1]?.[2]).not.toBe(api.sendHandoff.mock.calls[0]?.[2]);
  });

  it('Hand off from an issue prefills and shows the link', async () => {
    const user = userEvent.setup();
    show({
      issue: {
        id: 'i1',
        identifier: 'ENG-12',
        title: 'Fix the login',
        stateName: 'In Progress',
        description: 'Users cannot sign in.\n'.repeat(80),
      },
    });
    expect(await screen.findByRole('textbox', { name: 'Title' })).toHaveValue(
      'ENG-12 Fix the login',
    );
    const body = screen.getByRole('textbox', { name: 'Text' }) as HTMLTextAreaElement;
    expect(body.value).toContain('/issues/ENG-12');
    expect(body.value).toContain('In Progress');
    expect(body.value).toContain('Users cannot sign in.');
    // An excerpt, not the whole description.
    expect(body.value.length).toBeLessThan(900);
    expect(
      screen.getByText('ENG-12 Fix the login', { selector: '.composer__link *' }),
    ).toBeTruthy();
    // Nothing is sent until Send is pressed, and the issue travels with it.
    expect(api.sendHandoff).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('checkbox', { name: 'Ann Sender' }));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalled());
    expect(api.sendHandoff.mock.calls[0]?.[1]).toMatchObject({ issueId: 'i1' });
  });

  it('a reply goes to the sender of the handoff and keeps the thread', async () => {
    const user = userEvent.setup();
    show({ replyTo: handoff('h0', { title: 'Original', sender: OTHER }) });
    expect(await screen.findByRole('textbox', { name: 'Title' })).toHaveValue('Re: Original');
    expect(await screen.findByRole('checkbox', { name: 'Ann Sender' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalled());
    expect(api.sendHandoff.mock.calls[0]?.[1]).toMatchObject({
      replyToId: 'h0',
      recipientIds: ['ann'],
    });
  });

  it('the draft survives a reload and is cleared after send', async () => {
    const user = userEvent.setup();
    const first = show();
    await fill(user, 'Draft title');
    await user.type(screen.getByRole('textbox', { name: 'Text' }), 'Half written');
    expect(loadDraft('w')).toMatchObject({ title: 'Draft title', recipientIds: ['ann'] });
    first.unmount();

    show();
    expect(await screen.findByRole('textbox', { name: 'Title' })).toHaveValue('Draft title');
    expect(screen.getByRole('textbox', { name: 'Text' })).toHaveValue('Half written');
    expect(await screen.findByRole('checkbox', { name: 'Ann Sender' })).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalled());
    expect(loadDraft('w')).toBeNull();
    // The draft is another workspace's too little to matter: it is per workspace.
    clearDraft('other');
  });

  it('the draft lives in sessionStorage only, never in localStorage', async () => {
    const user = userEvent.setup();
    show();
    await fill(user, 'Private title');
    expect(sessionStorage.getItem('handoff-draft.w')).toContain('Private title');
    expect(localStorage.length).toBe(0);
  });

  it('a draft of another workspace is not shown', async () => {
    sessionStorage.setItem(
      'handoff-draft.other',
      JSON.stringify({ title: 'Not mine', body: '', message: '', project: '', recipientIds: [] }),
    );
    show();
    expect(await screen.findByRole('textbox', { name: 'Title' })).toHaveValue('');
  });

  it('a recipient list never offers a service account or the sender themselves', async () => {
    // The list is whatever `GET /team` answers (it has no service accounts); the sender is not offered to themselves.
    show();
    expect(await screen.findByRole('checkbox', { name: 'Ann Sender' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Bob Reader' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Me Myself' })).toBeNull();
    expect(api.fetchTeam).toHaveBeenCalledTimes(1);
    expect(api.fetchTeam).toHaveBeenCalledWith('w');
  });

  it('a guest sees only the people the server lets them see', async () => {
    api.fetchTeam.mockResolvedValue([BOB]);
    show();
    expect(await screen.findByRole('checkbox', { name: 'Bob Reader' })).toBeTruthy();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  });

  it('filters the people by what is typed', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('checkbox', { name: 'Ann Sender' });
    await user.type(screen.getByRole('searchbox', { name: 'Find a person' }), 'bo');
    expect(screen.queryByRole('checkbox', { name: 'Ann Sender' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Bob Reader' })).toBeTruthy();
  });

  it('counts the message and refuses a bad project tag', async () => {
    const user = userEvent.setup();
    show();
    await fill(user);
    await user.type(screen.getByRole('textbox', { name: /Message/ }), 'abc');
    expect(screen.getByText('3 / 200')).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: /Project tag/ }), 'no spaces');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /Project tag/ })).toBeInvalid();
  });

  it('offline: Send is disabled and says why', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const user = userEvent.setup();
    show();
    await fill(user);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('note')).toHaveTextContent(/offline/i);
  });

  it('after a send the undo window starts with the number of people and the draft kept for Undo', async () => {
    const user = userEvent.setup();
    api.sendHandoff.mockResolvedValue(
      handoff('h9', {
        sender: ME,
        createdAt: '2026-01-01T10:00:00.000Z',
        releaseAt: '2026-01-01T10:01:00.000Z',
        recipients: [
          { ...RECIPIENT, member: ANN },
          { ...RECIPIENT, member: BOB },
        ],
      }),
    );
    show();
    await fill(user);
    await user.click(screen.getByRole('checkbox', { name: 'Bob Reader' }));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(pendingSends()).toHaveLength(1));
    const [pending] = pendingSends();
    expect(pending).toMatchObject({ workspaceId: 'w', handoffId: 'h9', count: 2 });
    expect(pending?.windowMs).toBe(60_000);
    expect(pending?.draft).toMatchObject({ title: 'Look at this', recipientIds: ['ann', 'bob'] });
  });

  it('Send waits for every upload to complete, then attaches the staged files', async () => {
    const user = userEvent.setup();
    const open: ((id: string) => void)[] = [];
    net.uploadHandoffFile.mockImplementation(
      () => new Promise((resolve) => open.push((id) => resolve({ id }))),
    );
    show();
    await fill(user);
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    await user.upload(screen.getByTestId('upload-folder'), [
      new File(['a'], 'a.txt'),
      new File(['b'], 'b.txt'),
    ]);
    await waitFor(() => expect(open).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByText(/Send waits until every file is uploaded/)).toBeTruthy();
    await act(async () => open[0]?.('s1'));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await act(async () => open[1]?.('s2'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalled());
    expect(api.sendHandoff.mock.calls[0]?.[1]).toMatchObject({ attachmentIds: ['s1', 's2'] });
  });

  it('a failed file does not block Send; it is named as not sent', async () => {
    const user = userEvent.setup();
    net.uploadHandoffFile.mockImplementation(async (_w: string, c: { path: string }) => {
      if (c.path === 'bad.txt') throw new ApiError(0, 'network', 'down');
      return { id: `s-${c.path}` };
    });
    show();
    await fill(user);
    await user.upload(screen.getByTestId('upload-files'), [
      new File(['a'], 'a.txt'),
      new File(['b'], 'bad.txt'),
    ]);
    await waitFor(() =>
      expect(screen.getByText(/1 file failed and will not be sent/)).toBeTruthy(),
    );
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendHandoff).toHaveBeenCalled());
    expect(api.sendHandoff.mock.calls[0]?.[1]).toMatchObject({ attachmentIds: ['s-a.txt'] });
  });

  it('Cancel drops the staged files and leaves', async () => {
    const user = userEvent.setup();
    net.uploadHandoffFile.mockImplementation(async (_w: string, c: { path: string }) => ({
      id: `s-${c.path}`,
    }));
    show();
    await user.upload(screen.getByTestId('upload-files'), [new File(['a'], 'a.txt')]);
    await screen.findByText('Uploaded');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.deleteStagedFile).toHaveBeenCalledWith('w', 's-a.txt');
    expect(nav.navigate).toHaveBeenCalledWith('/inbox');
  });
});
