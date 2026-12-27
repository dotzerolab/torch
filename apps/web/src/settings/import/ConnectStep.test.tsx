// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { LocaleProvider } from '../../design/locale.tsx';
import { connectAnswer, makeKey, slowMocks } from './fixtures.ts';

const api = vi.hoisted(() => ({ connectToLinear: vi.fn() }));
vi.mock('./api.ts', () => api);
slowMocks(api);

const { ConnectStep } = await import('./ConnectStep.tsx');

const storageDump = () =>
  JSON.stringify([
    ...Object.entries(localStorage),
    ...Object.entries(sessionStorage),
    window.location.href,
  ]);

function show(props: Partial<Parameters<typeof ConnectStep>[0]> = {}, locale: 'en' | 'it' = 'en') {
  const onConnected = vi.fn();
  render(
    <LocaleProvider locale={locale}>
      <ConnectStep
        workspaceId="w1"
        workspaceName="Acme Foods"
        onConnected={onConnected}
        {...props}
      />
    </LocaleProvider>,
  );
  return { onConnected };
}

const field = () => screen.getByLabelText('Linear API key') as HTMLInputElement;

async function typeAndSend(key: string) {
  await userEvent.type(field(), key);
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
}

beforeEach(() => {
  api.connectToLinear.mockReset();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

describe('ConnectStep: the key', () => {
  it('is a password field that asks the browser to remember nothing', () => {
    show();

    expect(field()).toHaveAttribute('type', 'password');
    expect(field()).toHaveAttribute('autocomplete', 'off');
    expect(field()).toHaveAttribute('spellcheck', 'false');
  });

  it('is in no storage, query cache or DOM after sending, and is not passed up', async () => {
    const key = makeKey();
    const logged: unknown[][] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args)),
    );
    api.connectToLinear.mockResolvedValue(connectAnswer());
    const { onConnected } = show();

    await typeAndSend(key);

    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(api.connectToLinear).toHaveBeenCalledExactlyOnceWith('w1', key);
    expect(field().value).toBe('');
    expect(document.documentElement.outerHTML).not.toContain(key);
    expect(storageDump()).not.toContain(key);
    expect(JSON.stringify(onConnected.mock.calls)).not.toContain(key);
    expect(JSON.stringify(logged)).not.toContain(key);
    for (const spy of spies) spy.mockRestore();
  });

  it('is gone from the field while the request is still running', async () => {
    const key = makeKey();
    let answer: (value: unknown) => void = () => {};
    api.connectToLinear.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    show();

    await typeAndSend(key);

    expect(field().value).toBe('');
    expect(document.documentElement.outerHTML).not.toContain(key);
    answer(connectAnswer());
  });

  it('is cleared when the answer is a refusal too, and no message carries it', async () => {
    const key = makeKey();
    // A server that (wrongly) echoed the key in its message must not get it onto the screen.
    api.connectToLinear.mockRejectedValue(new ApiError(401, 'unauthorized', `bad key ${key}`));
    const { onConnected } = show();

    await typeAndSend(key);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Linear did not accept the key. Check that it is a personal API key that has not been revoked, and type it again.',
    );
    expect(onConnected).not.toHaveBeenCalled();
    expect(field().value).toBe('');
    expect(document.documentElement.outerHTML).not.toContain(key);
    expect(storageDump()).not.toContain(key);
  });

  it('is not sent when it is not the shape of a key', async () => {
    show();

    await userEvent.type(field(), 'too short');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The key is 20 to 200 characters long, with no spaces.',
    );
    expect(api.connectToLinear).not.toHaveBeenCalled();
    // Short text is still the person's own words: it is cleared as well, so nothing about a key stays on screen.
    expect(field().value).toBe('');
  });

  it('says in three lines what will happen, and how to make the key', () => {
    show();

    expect(screen.getByText(/Nothing is ever written to Linear\./)).toBeInTheDocument();
    expect(screen.getByText(/The check changes nothing here\./)).toBeInTheDocument();
    expect(
      screen.getByText(/You can repeat the import while your team still works/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /permission "Read only" and access to all teams.*member of every private team/,
      ),
    ).toBeInTheDocument();
  });
});

describe('ConnectStep: where the data goes', () => {
  it('says above the field which workspace the data will be imported into', () => {
    show();

    const sentence = screen.getByText('The data will be imported into Acme Foods.');
    expect(
      sentence.compareDocumentPosition(field()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('says it in Italian', () => {
    show({}, 'it');

    expect(screen.getByText('I dati verranno importati in Acme Foods.')).toBeInTheDocument();
  });

  it('a name is text: nothing in it is markup', () => {
    show({ workspaceName: '<b>Bold</b> & Co' });

    expect(
      screen.getByText('The data will be imported into <b>Bold</b> & Co.'),
    ).toBeInTheDocument();
    expect(document.querySelector('b')).toBeNull();
  });
});

describe('ConnectStep: answers in plain words', () => {
  it.each([
    ['busy', "Linear's limit has been reached. Try again in a few minutes."],
    [
      'tls_checks_off',
      'This server runs with certificate checks turned off, so it refuses to send a key to Linear. Turn the checks back on and try again.',
    ],
    [
      'unreachable',
      'Linear did not answer, or answered something unexpected. Try again in a moment.',
    ],
    ['forbidden', 'Only owners and admins can import.'],
  ])('%s', async (code, words) => {
    api.connectToLinear.mockRejectedValue(new ApiError(409, code, 'developer text'));
    show();

    await typeAndSend(makeKey());

    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(screen.queryByText('developer text')).not.toBeInTheDocument();
  });

  it('sign_in_again offers a button that goes to the sign-in page', async () => {
    api.connectToLinear.mockRejectedValue(new ApiError(403, 'sign_in_again', 'developer text'));
    show();

    await typeAndSend(makeKey());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You signed in more than an hour ago.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(window.location.pathname).toBe('/login');
  });

  it('a rate limit says how long to wait', async () => {
    api.connectToLinear.mockRejectedValue(new ApiError(429, 'rate_limited', 'x', 600));
    show();

    await typeAndSend(makeKey());

    expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 10 min.');
  });

  it('speaks Italian', async () => {
    api.connectToLinear.mockRejectedValue(new ApiError(503, 'busy', 'x'));
    show({}, 'it');

    await userEvent.type(screen.getByLabelText('Chiave API di Linear'), makeKey());
    await userEvent.click(screen.getByRole('button', { name: 'Collega' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'È stato raggiunto il limite di Linear. Riprova tra qualche minuto.',
    );
  });

  it('keeps the button from sending twice while it waits', async () => {
    api.connectToLinear.mockReturnValue(new Promise(() => {}));
    show();

    await typeAndSend(makeKey());
    await userEvent.click(screen.getByRole('button', { name: 'Connecting…' }));

    expect(api.connectToLinear).toHaveBeenCalledTimes(1);
  });
});

describe('ConnectStep: when a connection is already open', () => {
  it('says who it is connected to and asks for the key again to list the teams', () => {
    show({
      connection: {
        id: 'c1',
        orgName: 'Example Org',
        orgUrlKeys: ['example-org'],
        keyOwnerName: 'Kim Key',
        createdAt: '2026-12-25T10:00:00.000Z',
        expiresAt: '2026-12-26T10:00:00.000Z',
        keyPresent: true,
        mine: true,
      },
    });

    expect(screen.getByTestId('import-open-connection')).toHaveTextContent(
      /Connected to Example Org as Kim Key\. The key is removed by .+ at the latest\. Type the key again to choose the teams/,
    );
  });
});
