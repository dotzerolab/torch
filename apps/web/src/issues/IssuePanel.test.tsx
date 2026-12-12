// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { IssueDetail } from './IssueDetail.tsx';
import { IssuePanel } from './IssuePanel.tsx';
import { IssuePeek } from './IssuePeek.tsx';
import type { IssueRow } from './model/engine.ts';
import { makeData, makeRow } from './testing.ts';

const hub = vi.hoisted(() => ({
  rows: [] as unknown[],
  ready: true,
  detail: {
    description: 'Hello',
    subscriberIds: [] as string[],
    relations: [] as unknown[],
    links: [] as unknown[],
    activity: [] as unknown[],
    ready: true,
  },
}));
const mocks = vi.hoisted(() => ({
  updateIssue: vi.fn(),
  saveDescription: vi.fn(),
  setSubscribed: vi.fn(),
  setArchived: vi.fn(),
  addRelation: vi.fn(),
  removeRelation: vi.fn(),
  addLink: vi.fn(),
  removeLink: vi.fn(),
}));

vi.mock('./data.ts', async (importOriginal) => {
  const testing = await import('./testing.ts');
  return {
    ...(await importOriginal<typeof import('./data.ts')>()),
    useTeamData: () => testing.makeData(),
    useIssueRows: () => ({ rows: hub.rows, ready: hub.ready }),
  };
});
vi.mock('./useIssueDetail.ts', () => ({ useIssueDetail: () => hub.detail }));
vi.mock('../sync/shapes.ts', () => ({ useShape: () => ({ stub: true }) }));
vi.mock('./mutate.ts', () => mocks);
// The thread and the files belong to their own screens (and their own tests): here only what the panel hands them matters.
vi.mock('../comments/index.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../comments/index.ts')>('../comments/index.ts');
  return {
    ...actual,
    CommentThread: (props: Record<string, unknown>) => (
      <div data-testid="comment-thread" data-props={JSON.stringify(props)} />
    ),
  };
});
vi.mock('../attachments/index.ts', () => ({
  AttachmentList: (props: Record<string, unknown>) => (
    <div data-testid="attachment-list" data-props={JSON.stringify(props)} />
  ),
}));

const team = { id: 't', key: 'ENG', name: 'Engineering' } as SyncedTeam;
const shell = {
  workspace: { id: 'w', memberId: 'me' },
  teams: [team],
  teamsReady: true,
  team,
} as never;

const guestShell = {
  workspace: { id: 'w', memberId: 'me', role: 'guest' },
  teams: [team],
  teamsReady: true,
  team,
} as never;

function wrap(children: React.ReactNode, value: unknown = shell) {
  return (
    <LocaleProvider locale="en">
      <ShellContext.Provider value={value as never}>
        <ToastProvider>{children}</ToastProvider>
      </ShellContext.Provider>
    </LocaleProvider>
  );
}

beforeEach(() => {
  hub.rows = [makeRow(3), makeRow(4)];
  hub.ready = true;
  hub.detail = {
    description: 'Hello',
    subscriberIds: [],
    relations: [],
    links: [],
    activity: [],
    ready: true,
  };
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(undefined);
  window.history.replaceState({}, '', '/');
  void makeData;
});

describe('IssuePanel', () => {
  it('shows the issue of the identifier', () => {
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="page"
          onClose={() => {}}
        />,
      ),
    );
    expect(screen.getByRole('textbox', { name: /Title of ENG-3/ })).toHaveValue('Issue 3');
    expect(screen.getByTestId('issue-description')).toHaveTextContent('Hello');
  });

  it('a title edit PATCHes and shows at once', async () => {
    const user = userEvent.setup();
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    const title = screen.getByRole('textbox', { name: /Title of ENG-3/ });
    await user.clear(title);
    await user.type(title, 'Fresh{Enter}');
    expect(mocks.updateIssue).toHaveBeenCalledWith(
      { stub: true },
      expect.objectContaining({ id: 'i3' }),
      { title: 'Fresh' },
    );
    expect(title).toHaveValue('Fresh');
  });

  it('a refused write shows the server refusal in words', async () => {
    mocks.updateIssue.mockRejectedValue(new ApiError(403, 'forbidden', 'no'));
    const user = userEvent.setup();
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    await user.click(screen.getByRole('button', { name: /Priority/ }));
    await user.click(await screen.findByRole('option', { name: /^Urgent/ }));
    expect(await screen.findByTestId('panel-error')).toBeInTheDocument();
  });

  it('a saved description shows at once; a refused one shows a message and keeps the editor', async () => {
    const user = userEvent.setup();
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    await user.click(screen.getByTestId('issue-description'));
    await user.clear(screen.getByRole('textbox', { name: 'Description' }));
    await user.type(screen.getByRole('textbox', { name: 'Description' }), 'Brand new');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mocks.saveDescription).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'i3' }),
      'Brand new',
    );
    expect(await screen.findByTestId('issue-description')).toHaveTextContent('Brand new');

    mocks.saveDescription.mockRejectedValue(new ApiError(409, 'issue_archived', 'archived'));
    await user.click(screen.getByTestId('issue-description'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue('Brand new');
  });

  it('subscribe toggles at once and goes back when refused', async () => {
    const user = userEvent.setup();
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Subscribe' }));
    expect(mocks.setSubscribed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'i3' }),
      'me',
      true,
    );
    expect(screen.getByRole('button', { name: 'Unsubscribe' })).toBeInTheDocument();
    mocks.setSubscribed.mockRejectedValue(new ApiError(403, 'forbidden', 'no'));
    await user.click(screen.getByRole('button', { name: 'Unsubscribe' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Unsubscribe' })).toBeInTheDocument(),
    );
  });

  it('an archived issue is read-only', () => {
    hub.rows = [makeRow(3, { archived_at: '2026-11-01T00:00:00Z' })];
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    expect(screen.getByText('This issue is archived and read-only.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Title of ENG-3/ })).toHaveAttribute('readonly');
  });

  it('an unknown number and another team show the same state', () => {
    const { unmount } = render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-99"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    const unknown = screen.getByTestId('issue-not-found').textContent;
    unmount();
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="OPS-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );
    expect(screen.getByTestId('issue-not-found').textContent).toBe(unknown);
  });

  it('an issue that leaves the collection closes the panel with a toast', async () => {
    const onClose = vi.fn();
    const { rerender } = render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={onClose}
        />,
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
    hub.rows = [makeRow(4)];
    rerender(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={onClose}
        />,
      ),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.getByText('This issue is no longer available.')).toBeInTheDocument();
  });
});

describe('IssuePanel for a guest, who edits only the issues they created', () => {
  const asGuest = (variant: 'peek' | 'page' = 'peek') =>
    wrap(
      <IssuePanel
        workspaceId="w"
        team={team}
        identifier="ENG-3"
        variant={variant}
        onClose={() => {}}
      />,
      guestShell,
    );
  const somebodyElses = () => {
    hub.rows = [makeRow(3, { creator_id: 'a-member' }), makeRow(4, { creator_id: 'me' })];
    hub.detail = {
      ...hub.detail,
      relations: [
        {
          id: 'r1',
          workspace_id: 'w',
          issue_id: 'i3',
          related_issue_id: 'i4',
          type: 'related',
          created_by: 'a-member',
          created_at: '2026-11-01T00:00:00Z',
        },
      ],
      links: [
        {
          id: 'l1',
          workspace_id: 'w',
          team_id: 't',
          issue_id: 'i3',
          url: 'https://example.test/spec',
          title: 'Spec',
          created_by: 'a-member',
          created_at: '2026-11-01T00:00:00Z',
        },
      ],
    };
  };

  it("the panel of somebody else's issue shows the title and the description as text, with no editor, picker, archive, relation or link control", async () => {
    somebodyElses();
    const user = userEvent.setup();
    render(asGuest());

    // Title and description are text.
    expect(screen.queryByRole('textbox', { name: /Title of ENG-3/ })).not.toBeInTheDocument();
    expect(screen.getByText('Issue 3')).toBeInTheDocument();
    expect(screen.getByTestId('issue-description')).toHaveTextContent('Hello');
    await user.click(screen.getByTestId('issue-description'));
    expect(screen.queryByRole('textbox', { name: 'Description' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    // The properties are text: nothing to press.
    for (const name of [/State/, /Priority/, /Assignee/, /Labels/, /Due date/, /Estimate/]) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    expect(screen.getByText('Priority')).toBeInTheDocument();
    // Archive is not in the menu.
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Archive' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Copy link/ })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    // The relation and the link are listed, with nothing to add or remove.
    expect(screen.getByTestId('relation-related')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Spec' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Relation type' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'URL' })).not.toBeInTheDocument();
    // What a guest may still do: comment and attach (their panels get no read-only mark), follow, add a sub-issue.
    const thread = JSON.parse(screen.getByTestId('comment-thread').dataset.props ?? '{}');
    expect(thread.readOnly).toBe(false);
    const files = JSON.parse(screen.getByTestId('attachment-list').dataset.props ?? '{}');
    expect(files.readOnly).toBe(false);
    expect(screen.getByRole('button', { name: 'Add sub-issue' })).toBeInTheDocument();
  });

  it("the panel of the guest's own issue has the editor, the pickers, archive, relations and links", async () => {
    somebodyElses();
    hub.rows = [makeRow(3, { creator_id: 'me' }), makeRow(4, { creator_id: 'me' })];
    const user = userEvent.setup();
    render(asGuest());

    expect(screen.getByRole('textbox', { name: /Title of ENG-3/ })).toHaveValue('Issue 3');
    for (const name of [/State/, /Priority/, /Assignee/, /Labels/, /Due date/, /Estimate/]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    await user.click(screen.getByTestId('issue-description'));
    expect(screen.getByRole('textbox', { name: 'Description' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('combobox', { name: 'Relation type' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Remove/ }).length).toBeGreaterThan(0);
  });

  it("a guest can follow an issue themself and cannot add another subscriber to somebody else's", async () => {
    somebodyElses();
    const user = userEvent.setup();
    render(asGuest());

    await user.click(screen.getByRole('button', { name: 'Subscribe' }));
    expect(mocks.setSubscribed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'i3' }),
      'me',
      true,
    );
    expect(screen.queryByRole('combobox', { name: 'Add a follower' })).not.toBeInTheDocument();
  });

  it('a guest adds another follower to an issue they created', () => {
    hub.rows = [makeRow(3, { creator_id: 'me' })];
    render(asGuest());

    expect(screen.getByRole('combobox', { name: 'Add a follower' })).toBeInTheDocument();
  });

  it('an archived issue of somebody else has no Unarchive button for a guest', () => {
    hub.rows = [makeRow(3, { creator_id: 'a-member', archived_at: '2026-11-01T00:00:00Z' })];
    render(asGuest());

    expect(screen.getByText('This issue is archived and read-only.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Unarchive' })).not.toBeInTheDocument();
  });

  it('a member keeps every control on an issue somebody else created', async () => {
    hub.rows = [makeRow(3, { creator_id: 'a-member' })];
    const user = userEvent.setup();
    render(
      wrap(
        <IssuePanel
          workspaceId="w"
          team={team}
          identifier="ENG-3"
          variant="peek"
          onClose={() => {}}
        />,
      ),
    );

    expect(screen.getByRole('textbox', { name: /Title of ENG-3/ })).toHaveValue('Issue 3');
    expect(screen.getByRole('button', { name: /Priority/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeInTheDocument();
  });
});

describe('IssuePeek', () => {
  it('Escape closes it', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(wrap(<IssuePeek workspaceId="w" team={team} identifier="ENG-3" onClose={onClose} />));
    expect(screen.getByTestId('issue-peek')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('IssueDetail', () => {
  const page = (identifier: string, teams: SyncedTeam[] = [team], teamsReady = true) =>
    wrap(
      <IssueDetail workspaceId="w" teams={teams} teamsReady={teamsReady} identifier={identifier} />,
    );

  it('shows the issue as a page', () => {
    render(page('ENG-3'));
    expect(screen.getByRole('link', { name: 'Engineering' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Title of ENG-3/ })).toHaveValue('Issue 3');
  });

  it('an unknown number, an unknown team and a team the person cannot see are one state', () => {
    const states = ['ENG-99', 'ZZZ-1', 'nonsense'].map((identifier) => {
      const { unmount } = render(page(identifier));
      const text = screen.getByTestId('issue-not-found').textContent;
      unmount();
      return text;
    });
    expect(new Set(states).size).toBe(1);
    // The team exists on the server but is not among the person's teams.
    render(page('ENG-3', []));
    expect(screen.getByTestId('issue-not-found').textContent).toBe(states[0]);
  });

  it('waits for the teams before it says anything', () => {
    render(page('ENG-3', [], false));
    expect(screen.queryByTestId('issue-not-found')).not.toBeInTheDocument();
  });

  it('goes back to the team when the issue leaves', async () => {
    window.history.replaceState({}, '', '/issues/ENG-3');
    const { rerender } = render(page('ENG-3'));
    hub.rows = [];
    rerender(page('ENG-3'));
    await waitFor(() => expect(window.location.pathname).toBe('/teams/ENG'));
    void act;
    void (null as IssueRow | null);
  });

  describe('comments and files of the issue', () => {
    const props = (id: string) =>
      JSON.parse(screen.getByTestId(id).getAttribute('data-props') ?? '{}') as Record<
        string,
        unknown
      >;

    it('peek shows the comment thread and attachment list for the issue', () => {
      hub.rows = [makeRow(3)];
      render(wrap(<IssuePeek workspaceId="w" team={team} identifier="ENG-3" onClose={() => {}} />));

      expect(props('comment-thread')).toMatchObject({
        workspaceId: 'w',
        teamId: 't',
        issueId: 'i3',
        issueIdentifier: 'ENG-3',
        readOnly: false,
        compact: true,
      });
      expect(props('attachment-list')).toMatchObject({
        workspaceId: 'w',
        teamId: 't',
        issueId: 'i3',
        readOnly: false,
      });
    });

    it('the page of the issue has the full thread, not the compact one', () => {
      hub.rows = [makeRow(3)];
      render(
        wrap(
          <IssuePanel
            workspaceId="w"
            team={team}
            identifier="ENG-3"
            variant="page"
            onClose={() => {}}
          />,
        ),
      );

      expect(props('comment-thread').compact).toBe(false);
    });

    it('archived issue passes readOnly to both', () => {
      hub.rows = [makeRow(3, { archived_at: '2026-11-20T00:00:00Z' })];
      render(wrap(<IssuePeek workspaceId="w" team={team} identifier="ENG-3" onClose={() => {}} />));

      expect(props('comment-thread').readOnly).toBe(true);
      expect(props('attachment-list').readOnly).toBe(true);
    });

    it('the files come right after the description, the thread after the activity', () => {
      hub.rows = [makeRow(3)];
      render(wrap(<IssuePeek workspaceId="w" team={team} identifier="ENG-3" onClose={() => {}} />));

      const order = [
        ...document.querySelectorAll('[data-testid], .issue-panel__description-block'),
      ].map((element) => element.getAttribute('data-testid') ?? 'description');
      expect(order.indexOf('attachment-list')).toBeGreaterThan(order.indexOf('issue-description'));
      expect(order.indexOf('comment-thread')).toBeGreaterThan(order.indexOf('attachment-list'));
    });
  });
});
