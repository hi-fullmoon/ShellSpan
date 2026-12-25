import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { ConnectionList } from '../connection-list';
import type { ConnectionProfile } from '@/types';
import { useRecentProfilesStore } from '@/stores/recentProfilesStore';
import { saveConnectionSort } from '@/lib/connections/connection-sort';
import {
  CONNECTION_TABLE_SORT_COLUMNS,
  readConnectionViewMode,
  saveConnectionViewMode,
} from '@/lib/connections/connection-view';
import { hydrateLocalState, saveLocalState } from '@/lib/preferences/local-state';
import * as tauriIpc from '@/lib/ipc/tauri';
import {
  WORKBENCH_TABLE_LAYOUT_STORAGE_KEYS,
  WORKBENCH_TABLE_SORT_STORAGE_KEYS,
  WORKBENCH_TAG_TONES,
  WORKBENCH_VIEW_STORAGE_KEYS,
  getWorkbenchTagToneClass,
  readWorkbenchTableSort,
  saveWorkbenchTableSort,
} from '../workbench-view-mode';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const makeProfile = (overrides?: Partial<ConnectionProfile>): ConnectionProfile => ({
  id: 'p1',
  name: 'My Server',
  host: '192.168.1.1',
  port: 22,
  username: 'root',
  authMethod: 'password',
  password: 'secret',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...overrides,
});

describe('ConnectionList', () => {
  beforeEach(() => {
    saveConnectionSort('default');
    saveConnectionViewMode('card');
    saveLocalState(WORKBENCH_TABLE_LAYOUT_STORAGE_KEYS.connections, '');
    saveWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, null);
    useRecentProfilesStore.setState({ recentIds: [], initialized: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders an empty state with a new-connection button when there are no profiles', () => {
    const onAdd = vi.fn();
    const onImport = vi.fn();
    const onExport = vi.fn();
    render(
      <ConnectionList
        profiles={[]}
        initialized={true}
        onAdd={onAdd}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={onImport}
        onExport={onExport}
      />,
    );

    expect(screen.getByText('workbench.connections.empty')).toBeInTheDocument();
    expect(
      screen.getByText('workbench.connections.emptyDescription'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'workbench.connections.new' }),
    ).toBeInTheDocument();
    const actionNames = [
      'workbench.connections.new',
      'workbench.connections.actions',
    ];
    const more = screen.getByRole('button', { name: 'workbench.connections.actions' });
    const headerActions = more.closest('[data-slot="workbench-page-header-actions"]');
    expect(within(headerActions as HTMLElement).getAllByRole('button')).toEqual(actionNames.map(name => screen.getByRole('button', { name })));
    expect(more).toHaveClass('size-8', 'bg-secondary', 'focus-visible:bg-accent', 'data-popup-open:bg-accent');
    expect(more).toHaveTextContent('');
    expect(more).not.toHaveClass('border', 'bg-background');
    for (const name of actionNames) {
      const button = screen.getByRole('button', { name });
      expect(button.querySelector('[data-icon="inline-start"]')).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'workbench.connections.import' })).not.toBeInTheDocument();
    fireEvent.click(more);
    expect(screen.getByRole('menuitem', { name: 'workbench.connections.import' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'workbench.connections.export' })).toBeInTheDocument();
    expect(screen.getByRole('menu')).toHaveClass('w-max', 'min-w-0');
    fireEvent.click(screen.getByRole('menuitem', { name: 'workbench.connections.import' }));
    expect(onImport).toHaveBeenCalledOnce();
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'workbench.connections.export' }));
    expect(onExport).toHaveBeenCalledOnce();
  });

  it('falls back to the host for blank names and keeps key authentication separate from group labels', () => {
    render(<ConnectionList
      profiles={[makeProfile({ name: '  ', authMethod: 'key', group: 'Work' })]}
      initialized onAdd={() => {}} onEdit={() => {}} onDelete={() => {}}
      onConnectTerminal={() => {}} onConnectSftp={() => {}} onDuplicate={() => {}}
      onToggleFavorite={() => {}} onImport={() => {}} onExport={() => {}}
    />);
    expect(screen.getByText('192.168.1.1')).toHaveClass('font-medium');
    expect(screen.getByLabelText('connection.form.auth.key').querySelector('svg')).toBeInTheDocument();
    expect(screen.getByText('Work').closest('[data-slot="badge"]')).toHaveClass('max-w-24');
    expect(screen.getByLabelText('connection.form.auth.key').parentElement).toHaveClass('min-w-0', 'flex-nowrap');
    expect(screen.getByLabelText('connection.form.auth.key').parentElement).not.toHaveClass('shrink-0');
  });

  it.each(['default', 'name', 'recent', 'created'] as const)('ignores saved %s sorting and keeps filtering in profile order', async (mode) => {
    saveConnectionSort(mode);
    useRecentProfilesStore.setState({ recentIds: ['a', 'z'] });
    const profiles = [
      makeProfile({ id: 'z', name: 'Zulu', favorite: true, group: 'team', createdAt: 10 }),
      makeProfile({ id: 'a', name: 'Alpha', favorite: true, group: 'team', createdAt: 30 }),
      makeProfile({ id: 'b', name: 'Beta', group: 'other', createdAt: 20 }),
    ];
    const onConnectTerminal = vi.fn();
    const onConnectSftp = vi.fn();
    const { container } = render(<ConnectionList
      profiles={profiles} initialized onAdd={() => {}} onEdit={() => {}} onDelete={() => {}}
      onConnectTerminal={onConnectTerminal} onConnectSftp={onConnectSftp} onDuplicate={() => {}}
      onToggleFavorite={() => {}} onImport={() => {}} onExport={() => {}}
    />);
    const names = () => Array.from(container.querySelectorAll('[data-connection-text="name"]')).map(el => el.textContent);
    expect(screen.queryByRole('button', { name: 'workbench.connections.sortLabel' })).not.toBeInTheDocument();
    expect(names()).toEqual(['Zulu', 'Alpha', 'Beta']);
    const groupTrigger = screen.getByRole('button', { name: 'workbench.connections.groupFilter' });
    expect(groupTrigger).toHaveClass('h-6', 'max-w-40', 'min-w-0', 'gap-1');
    const separator = groupTrigger.previousElementSibling;
    expect(separator).toHaveAttribute('data-slot', 'separator');
    expect(separator).toHaveAttribute('aria-hidden', 'true');
    expect(separator).toHaveClass('mx-0.5', 'h-3', 'data-vertical:self-center');
    expect(groupTrigger).not.toHaveClass('ml-auto', 'w-40', 'border', 'bg-accent');
    expect(groupTrigger).toHaveTextContent('workbench.connections.allGroups');
    expect(within(groupTrigger).getByText('workbench.connections.allGroups')).toHaveClass('min-w-0', 'truncate');
    expect(groupTrigger.querySelector('[data-icon="inline-start"]')).not.toBeInTheDocument();
    expect(groupTrigger.querySelector('[data-icon="inline-end"]')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'workbench.connections.connectTerminal' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'workbench.connections.connectSftp' })[0]);
    expect(onConnectTerminal).toHaveBeenCalledWith(profiles[0]);
    expect(onConnectSftp).toHaveBeenCalledWith(profiles[0]);
    for (const filter of ['favorites', 'recent']) {
      fireEvent.click(screen.getByRole('button', { name: `workbench.connections.filter.${filter}` }));
      expect(names()).toEqual(['Zulu', 'Alpha']);
    }
    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.filter.all' }));
    await userEvent.click(groupTrigger);
    const groupMenu = await screen.findByRole('menu');
    expect(groupMenu).toHaveClass('w-max', 'max-w-[min(16rem,var(--available-width))]');
    expect(groupMenu.querySelector('[data-slot="dropdown-menu-separator"]')).toHaveAttribute('data-inset', 'true');
    expect(screen.getByRole('menuitemradio', { name: 'workbench.connections.allGroups' })).toBeChecked();
    const teamGroupItem = screen.getByRole('menuitemradio', { name: 'team' });
    expect(within(teamGroupItem).getByText('team')).toHaveClass('min-w-0', 'truncate');
    await userEvent.click(teamGroupItem);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(groupTrigger).toHaveTextContent('team');
    expect(groupTrigger).toHaveClass('bg-accent', 'text-accent-foreground');
    expect(names()).toEqual(['Zulu', 'Alpha']);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Alpha' } });
    expect(names()).toEqual(['Alpha']);
  });

  it('combines multiple tag alternatives with group, activity and search filters, and clears them', async () => {
    const profiles = [
      makeProfile({ id: 'a', name: 'Alpha', group: 'Work', tags: ['production', 'database'], favorite: true }),
      makeProfile({ id: 'b', name: 'Beta', group: 'Home', tags: ['staging'], favorite: true }),
      makeProfile({ id: 'c', name: 'Gamma', group: 'Work', tags: ['staging'] }),
      makeProfile({ id: 'd', name: 'Delta', group: 'Work' }),
    ];
    const { container, rerender } = render(<ConnectionList
      profiles={profiles} initialized onAdd={() => {}} onEdit={() => {}} onDelete={() => {}}
      onConnectTerminal={() => {}} onConnectSftp={() => {}} onDuplicate={() => {}}
      onToggleFavorite={() => {}} onImport={() => {}} onExport={() => {}}
    />);
    const names = () => Array.from(container.querySelectorAll('[data-connection-text="name"]')).map(el => el.textContent);
    const trigger = screen.getByRole('button', { name: 'workbench.connections.tagFilter' });
    expect(trigger).toHaveClass('h-6', 'max-w-40', 'min-w-0', 'gap-1');
    expect(trigger).not.toHaveClass('border', 'bg-accent');
    expect(trigger).toHaveTextContent('workbench.connections.allTags');
    await userEvent.click(trigger);
    const productionTag = await screen.findByRole('menuitemcheckbox', { name: 'production' });
    const tagMenu = screen.getByRole('menu');
    expect(tagMenu).toHaveClass('w-max', 'max-w-[min(16rem,var(--available-width))]');
    expect(tagMenu.querySelector('[data-slot="dropdown-menu-separator"]')).toHaveAttribute('data-inset', 'true');
    expect(within(productionTag).getByText('production')).toHaveClass('min-w-0', 'truncate');
    expect(within(productionTag).getByText('production')).not.toHaveAttribute('title');
    await userEvent.click(productionTag);
    expect(trigger).toHaveTextContent('production');
    expect(trigger).toHaveClass('bg-accent', 'text-accent-foreground');
    expect(names()).toEqual(['Alpha']);
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'staging' }));
    expect(trigger).toHaveTextContent('workbench.connections.selectedTags');
    expect(screen.getByRole('menuitemcheckbox', { name: 'production' })).toBeChecked();
    expect(screen.getByRole('menuitemcheckbox', { name: 'staging' })).toBeChecked();
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma']);
    await userEvent.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'workbench.connections.groupFilter' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Work' }));
    expect(names()).toEqual(['Alpha', 'Gamma']);
    await userEvent.click(screen.getByRole('button', { name: 'workbench.connections.filter.favorites' }));
    expect(names()).toEqual(['Alpha']);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Gamma' } });
    expect(names()).toEqual([]);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    await userEvent.click(screen.getByRole('button', { name: 'workbench.connections.filter.all' }));
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'production' }));
    expect(names()).toEqual(['Gamma']);
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'workbench.connections.allTags' }));
    expect(names()).toEqual(['Alpha', 'Gamma', 'Delta']);
    expect(trigger).toHaveTextContent('workbench.connections.allTags');
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'production' }));
    await userEvent.keyboard('{Escape}');
    rerender(<ConnectionList
      profiles={profiles.map(profile => ({ ...profile, tags: undefined }))} initialized
      onAdd={() => {}} onEdit={() => {}} onDelete={() => {}} onConnectTerminal={() => {}}
      onConnectSftp={() => {}} onDuplicate={() => {}} onToggleFavorite={() => {}} onImport={() => {}} onExport={() => {}}
    />);
    expect(screen.queryByRole('button', { name: 'workbench.connections.tagFilter' })).not.toBeInTheDocument();
    expect(names()).toEqual(['Alpha', 'Gamma', 'Delta']);
  });

  it('keeps every advertised search field searchable without changing the selected profile', () => {
    const profile = makeProfile({
      name: 'Production', host: 'server.example.org', username: 'operator', port: 2222,
      group: 'Operations', tags: ['critical'], notes: 'nightly backup',
      jumpHost: { host: 'bastion.example.org', username: 'gateway', port: 22, authMethod: 'password' },
    });
    const onConnectTerminal = vi.fn();
    render(<ConnectionList
      profiles={[profile]} initialized onAdd={() => {}} onEdit={() => {}} onDelete={() => {}}
      onConnectTerminal={onConnectTerminal} onConnectSftp={() => {}} onDuplicate={() => {}}
      onToggleFavorite={() => {}} onImport={() => {}} onExport={() => {}}
    />);
    const search = screen.getByRole('textbox');
    for (const query of ['production', 'SERVER.EXAMPLE', 'operator', '2222', 'bastion', 'gateway', 'Operations', 'critical', 'nightly']) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByText('Production')).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.connectTerminal' }));
    expect(onConnectTerminal).toHaveBeenCalledWith(profile);
    fireEvent.change(search, { target: { value: 'does not match' } });
    expect(screen.getByText('workbench.connections.filteredEmpty')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByText('Production')).toBeInTheDocument();
  });

  it('calls onAdd when the empty-state new-connection button is clicked', () => {
    const onAdd = vi.fn();
    render(
      <ConnectionList
        profiles={[]}
        initialized={true}
        onAdd={onAdd}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'workbench.connections.new' }),
    );

    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('provides an accessible name for connection search without a native tooltip', () => {
    render(
      <ConnectionList
        profiles={[]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const search = screen.getByRole('textbox', {
      name: 'workbench.connections.searchPlaceholder',
    });
    expect(search).toHaveAttribute('data-slot', 'input-group-control');
    expect(search.parentElement).toHaveAttribute('data-slot', 'input-group');
    expect(search).not.toHaveAttribute('title');
  });

  it('renders the profile list in an auto-fill grid that scales columns on wide viewports', () => {
    const { container } = render(
      <ConnectionList
        profiles={[makeProfile()]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    expect(screen.getByText('My Server')).toBeInTheDocument();
    expect(screen.getByText('My Server')).toHaveClass('font-medium');
    expect(screen.getByText('root@192.168.1.1:22')).toHaveClass('text-muted-foreground');
    const auth = screen.getByLabelText('connection.form.auth.password');
    expect(auth).toHaveAttribute('tabindex', '0');
    expect(auth.querySelector('svg')).toBeInTheDocument();
    expect(auth).not.toHaveAttribute('data-slot', 'badge');
    expect(
      screen.queryByText('workbench.connections.empty'),
    ).not.toBeInTheDocument();

    const grid = container.querySelector('.grid');
    expect(grid).toHaveClass('w-full', 'grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))]', 'gap-3');
    expect(grid).not.toHaveAttribute('style');
    expect(grid).not.toHaveClass('items-start');
  });

  it('keeps labels on one line and exposes all tags through the overflow popover', async () => {
    const tags = ['Api', 'linux', 'tag', 'test', 'test2', 'test3', 'a-very-long-tag-that-exceeds-the-label-area'];
    const { container } = render(<ConnectionList
      profiles={[makeProfile({ group: 'Development', tags })]} initialized
      onAdd={() => {}} onEdit={() => {}} onDelete={() => {}}
      onConnectTerminal={() => {}} onConnectSftp={() => {}} onDuplicate={() => {}}
      onToggleFavorite={() => {}} onImport={() => {}} onExport={() => {}}
    />);
    expect(container.querySelector('[data-slot="connection-identity"]')).toHaveClass('min-w-[50%]');
    expect(container.querySelector('[data-slot="connection-labels"]')).toHaveClass('flex-nowrap', 'max-w-[45%]');
    expect(screen.getByText('My Server')).toBeInTheDocument();
    expect(screen.getByText('root@192.168.1.1:22')).toBeInTheDocument();
    for (const label of ['Development', tags[0]]) {
      expect(screen.getByText(label)).toHaveClass('truncate');
      expect(screen.getByText(label)).not.toHaveAttribute('title');
      expect(screen.getByText(label).closest('[data-slot="badge"]')).toHaveClass(label === 'Development' ? 'max-w-[min(6rem,40%)]' : 'max-w-24');
    }
    expect(screen.getByText('Development').closest('[data-slot="badge"]')).toHaveClass('shrink-0');
    expect(container.querySelector('.group')).toHaveClass('@container/connection-card');
    expect(screen.getByText(tags[0]).closest('[data-slot="badge"]')).toHaveClass('hidden', '@min-[25rem]/connection-card:inline-flex');
    expect(screen.queryByText('linux')).not.toBeInTheDocument();
    const more = screen.getByRole('button', { name: 'workbench.connections.moreTags' });
    expect(within(more).getByText('+7')).toHaveClass('@min-[25rem]/connection-card:hidden');
    expect(within(more).getByText('+6')).toHaveClass('hidden', '@min-[25rem]/connection-card:inline');
    await userEvent.click(more);
    const popover = await screen.findByRole('dialog', { name: 'connection.form.tags' });
    for (const tag of tags) {
      const text = within(popover).getByText(tag);
      expect(text).toHaveClass('truncate');
      expect(text).not.toHaveAttribute('title');
      expect(text.closest('[data-slot="badge"]')).toHaveClass('max-w-24');
    }
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'connection.form.tags' })).not.toBeInTheDocument());
    expect(more).toHaveFocus();
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('keeps connection-card actions aligned at the bottom of equal-height rows', () => {
    render(
      <ConnectionList
        profiles={[
          makeProfile({ id: 'with-notes', name: 'Host with notes', notes: 'Personal host' }),
          makeProfile({ id: 'without-notes', name: 'Host without notes' }),
          makeProfile({ id: 'blank-notes', name: 'Host with blank notes', notes: '   ' }),
        ]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const terminalActions = screen.getAllByRole('button', {
      name: 'workbench.connections.connectTerminal',
    });
    expect(terminalActions).toHaveLength(3);
    terminalActions.forEach((action) => {
      expect(action.closest('.mt-auto')).not.toBeNull();
    });
    for (const name of ['Host with notes', 'Host without notes', 'Host with blank notes']) {
      const card = screen.getByText(name).closest('.group');
      const notes = card?.querySelector('[data-slot="connection-notes"]');
      expect(notes).toHaveClass('min-h-4');
      if (name !== 'Host with notes') {
        expect(notes).toBeEmptyDOMElement();
        expect(notes?.querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
      }
    }
  });

  it('keeps connection notes on one line without a native title tooltip', () => {
    const notes = 'Personal server used for deployment and monitoring';
    render(
      <ConnectionList
        profiles={[makeProfile({ notes })]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const note = screen.getByText(notes);
    expect(note).toHaveClass('truncate');
    expect(note).not.toHaveClass('line-clamp-2');
    expect(note).not.toHaveAttribute('title');
  });

  it('shows the full connection notes in a tooltip when they overflow', async () => {
    const notes = 'A long operational note that does not fit on one line';
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(
      function getScrollWidth(this: HTMLElement) {
        return this.textContent === notes ? 320 : 0;
      },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(
      function getClientWidth(this: HTMLElement) {
        return this.textContent === notes ? 120 : 0;
      },
    );

    render(
      <ConnectionList
        profiles={[makeProfile({ notes })]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    await userEvent.hover(screen.getByText(notes));

    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(notes);
    });
  });

  it('does not show a connection-notes tooltip when the text fits', async () => {
    const notes = 'Short note';
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(
      function getScrollWidth(this: HTMLElement) {
        return this.textContent === notes ? 120 : 0;
      },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(
      function getClientWidth(this: HTMLElement) {
        return this.textContent === notes ? 120 : 0;
      },
    );

    render(
      <ConnectionList
        profiles={[makeProfile({ notes })]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    await userEvent.hover(screen.getByText(notes));

    expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeInTheDocument();
  });

  it('debounces repeated clicks on every profile-card action', () => {
    vi.useFakeTimers();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const onConnectTerminal = vi.fn();
    const onConnectSftp = vi.fn();
    const onDuplicate = vi.fn();
    const onToggleFavorite = vi.fn();
    render(
      <ConnectionList
        profiles={[makeProfile()]}
        initialized={true}
        onAdd={() => {}}
        onEdit={onEdit}
        onDelete={onDelete}
        onConnectTerminal={onConnectTerminal}
        onConnectSftp={onConnectSftp}
        onDuplicate={onDuplicate}
        onToggleFavorite={onToggleFavorite}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const actions = [
      ['workbench.connections.connectTerminal', onConnectTerminal, false],
      ['workbench.connections.connectSftp', onConnectSftp, false],
      ['common.edit', onEdit, true],
      ['common.duplicate', onDuplicate, true],
      ['workbench.connections.favorite', onToggleFavorite, true],
      ['common.delete', onDelete, true],
    ] as const;

    const clickAction = (accessibleName: string, inMenu: boolean): void => {
      if (!inMenu) {
        fireEvent.click(screen.getByRole('button', { name: accessibleName }));
        return;
      }
      fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.moreActions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: accessibleName }));
    };

    for (const [accessibleName, handler, inMenu] of actions) {
      clickAction(accessibleName, inMenu);
      act(() => vi.advanceTimersByTime(100));
      clickAction(accessibleName, inMenu);
      expect(handler).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(400));
      clickAction(accessibleName, inMenu);
      expect(handler).toHaveBeenCalledTimes(2);
    }
    act(() => vi.runOnlyPendingTimers());
    vi.useRealTimers();
  });

  it('filters connection assets by favorite and recent activity', () => {
    useRecentProfilesStore.setState({ recentIds: ['recent'] });
    render(
      <ConnectionList
        profiles={[
          makeProfile({ id: 'favorite', name: 'Favorite Host', favorite: true }),
          makeProfile({ id: 'recent', name: 'Recent Host' }),
        ]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.filter.favorites' }));
    expect(screen.getByText('Favorite Host')).toBeInTheDocument();
    expect(screen.queryByText('Recent Host')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.filter.recent' }));
    expect(screen.queryByText('Favorite Host')).not.toBeInTheDocument();
    expect(screen.getByText('Recent Host')).toBeInTheDocument();
  });

  it('opens a live host overview from the connection card', () => {
    render(
      <ConnectionList
        profiles={[makeProfile()]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.moreActions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'hostOverview.open' }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('hostOverview.title')).toBeInTheDocument();
    expect(screen.getByText('My Server · root@192.168.1.1:22')).toBeInTheDocument();
    expect(screen.getByText('hostOverview.forwardsDetail')).toBeInTheDocument();
  });

  it('opens remote health for the exact connection profile', () => {
    const onOpenHealth = vi.fn();
    const profile = makeProfile({ id: 'health-profile' });
    render(
      <ConnectionList
        profiles={[profile]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onOpenHealth={onOpenHealth}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.moreActions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'remoteHealth.open' }));

    expect(onOpenHealth).toHaveBeenCalledOnce();
    expect(onOpenHealth).toHaveBeenCalledWith(profile);
  });

  it('shows at most two direct action icons and groups the rest under more', () => {
    render(
      <ConnectionList
        profiles={[makeProfile()]}
        initialized={true}
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const card = screen.getByText('My Server').closest('.group');
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getAllByRole('button')).toHaveLength(3);
    const terminalButton = within(card as HTMLElement).getByRole('button', {
      name: 'workbench.connections.connectTerminal',
    });
    expect(terminalButton).not.toHaveTextContent('workbench.connections.connectTerminal');
    expect(terminalButton).not.toHaveClass('bg-app-button', 'border');
    expect(within(card as HTMLElement).getByRole('button', {
      name: 'workbench.connections.connectSftp',
    })).not.toHaveTextContent('workbench.connections.connectSftp');

    const moreButton = within(card as HTMLElement).getByRole('button', {
      name: 'workbench.connections.moreActions',
    });
    expect(moreButton).not.toHaveTextContent('workbench.connections.moreActions');
    fireEvent.click(moreButton);

    const menu = screen.getByRole('menu');
    expect(menu).toHaveClass(
      'border-app-border',
      'bg-app-surface',
      'shadow-[var(--shadow-dialog)]',
      'ring-0',
    );
    const separators = menu.querySelectorAll('[data-slot="dropdown-menu-separator"]');
    expect(separators).toHaveLength(2);
    separators.forEach((separator) => {
      expect(separator).toHaveClass('mx-0');
      expect(separator).not.toHaveClass('-mx-1');
    });

    const menuActionNames = [
      'workbench.connections.favorite',
      'common.edit',
      'common.duplicate',
      'workbench.connections.copyInfo',
      'remoteHealth.open',
      'portForward.open',
      'hostOverview.open',
      'common.delete',
    ];

    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(menuActionNames);
    expect(Array.from(menu.querySelectorAll('[data-slot="dropdown-menu-group"]')).map(
      (group) => within(group as HTMLElement).getAllByRole('menuitem').map((item) => item.textContent),
    )).toEqual([menuActionNames.slice(0, 4), menuActionNames.slice(4, 7), menuActionNames.slice(7)]);

    for (const name of menuActionNames) {
      const item = screen.getByRole('menuitem', { name });
      expect(item).toHaveClass('items-center', 'gap-1', "[&_svg:not([class*='size-'])]:size-3.5", '[&>svg]:self-center');
      expect(item).not.toHaveClass('[&>svg]:translate-y-px');
      expect(item).not.toHaveClass('[&>svg]:translate-y-[0.5px]');
      expect(item.querySelectorAll(':scope > svg')).toHaveLength(name === 'workbench.connections.copyInfo' ? 2 : 1);
      const label = item.querySelector(':scope > span');
      expect(label).toHaveAttribute('data-slot', 'menu-item-label');
      expect(label).not.toHaveClass('top-px');
    }
    expect(screen.getByRole('menuitem', { name: 'common.delete' })).toHaveAttribute('data-variant', 'destructive');
    expect(screen.queryByRole('menuitem', { name: 'deployment.openForHost' })).not.toBeInTheDocument();
  });

  it('renders the sandbox badge in the card footer row without crowding header labels', () => {
    const { container } = render(
      <ConnectionList
        profiles={[
          makeProfile({
            name: 'Production API',
            group: 'Production',
            tags: ['api', 'critical'],
            sandboxMode: 'workspaceWrite',
            jumpHost: { host: 'bastion.example.com', username: 'jump', port: 22, authMethod: 'agent' },
          }),
        ]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const sandboxBadge = container.querySelector('[data-connection-sandbox-mode="workspaceWrite"]');
    expect(sandboxBadge).not.toBeNull();
    expect(sandboxBadge?.closest('[data-slot="connection-labels"]')).toBeNull();
    expect(sandboxBadge?.closest('.mt-auto')).not.toBeNull();
    expect(sandboxBadge).toHaveClass('min-w-0', 'shrink');
    expect(screen.getByText('connection.form.jumpHost', { selector: 'span' }).closest('[data-slot="badge"]')).toHaveClass(
      'hidden',
      '@min-[25rem]/connection-card:inline-flex',
    );
  });

  it('renders distinct translated labels and SVG icons for agent and keyboardInteractive auth methods', () => {
    render(
      <ConnectionList
        profiles={[
          makeProfile({ id: 'p-agent', name: 'Agent Host', authMethod: 'agent' }),
          makeProfile({ id: 'p-kbd', name: 'Interactive Host', authMethod: 'keyboardInteractive' }),
        ]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    expect(screen.getByLabelText('connection.form.auth.agent').querySelector('svg')).toBeInTheDocument();
    expect(screen.getByLabelText('connection.form.auth.keyboardInteractive').querySelector('svg')).toBeInTheDocument();
  });

  it('switches between card and table views and persists the selection locally', async () => {
    const profiles = [
      makeProfile({
        id: 'p1',
        name: 'Production API',
        host: '10.0.0.10',
        port: 2222,
        username: 'deploy',
        authMethod: 'key',
        favorite: true,
        group: 'Production',
        tags: ['api', 'critical', 'eu-west'],
        notes: 'Primary production gateway',
        sandboxMode: 'workspaceWrite',
        jumpHost: { host: 'bastion.example.com', username: 'jump', port: 22, authMethod: 'agent' },
      }),
      makeProfile({
        id: 'p2',
        name: 'Staging Box',
        host: '10.0.0.2',
        port: 22,
        username: 'root',
        authMethod: 'password',
      }),
    ];
    const onConnectTerminal = vi.fn();
    const onConnectSftp = vi.fn();
    const onEdit = vi.fn();

    const { unmount } = render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={onEdit}
        onDelete={() => {}}
        onConnectTerminal={onConnectTerminal}
        onConnectSftp={onConnectSftp}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const viewGroup = screen.getByRole('group', { name: 'workbench.connections.viewMode' });
    expect(viewGroup).toHaveClass('ml-auto', 'h-6', 'rounded-md');
    const cardToggle = within(viewGroup).getByRole('button', { name: 'workbench.connections.view.card' });
    const tableToggle = within(viewGroup).getByRole('button', { name: 'workbench.connections.view.table' });
    expect(cardToggle).toHaveClass('size-5', 'rounded-[calc(var(--radius-md)-2px)]');
    expect(cardToggle).not.toHaveClass('rounded-md', 'rounded-lg');
    expect(tableToggle).toHaveClass('size-5', 'rounded-[calc(var(--radius-md)-2px)]');
    expect(tableToggle).not.toHaveClass('rounded-md', 'rounded-lg');
    expect(cardToggle).toHaveAttribute('aria-pressed', 'true');
    expect(tableToggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await userEvent.click(tableToggle);

    expect(readConnectionViewMode()).toBe('table');
    expect(tableToggle).toHaveAttribute('aria-pressed', 'true');
    const table = screen.getByRole('table', { name: 'workbench.connections.title' });
    expect(table).toBeInTheDocument();
    expect(table.closest('[data-slot="table-container"]')).toHaveClass('overflow-visible');
    expect(table.closest('[data-slot="table-container"]')).not.toHaveClass('overflow-x-auto');
    expect(table.closest('[data-slot="scroll-area-content"]')).toHaveClass('flex', 'min-h-full', 'w-full', 'flex-col');
    expect(table.closest('[data-slot="scroll-area-viewport"]')).toHaveClass('scroll-pt-8');
    expect(table.querySelector('thead')).toHaveClass(
      'sticky',
      'top-0',
      'z-10',
      'bg-background',
      'in-data-[overflow-y-start]:shadow-[0_1px_4px_rgba(0,0,0,0.06)]',
    );
    expect(table.closest('[data-slot="connection-table"]')).toHaveClass(
      '[&_table]:border-separate',
      '[&_table]:border-spacing-0',
    );
    const tableRows = within(table).getAllByRole('row');
    expect(tableRows).toHaveLength(3);
    expect(tableRows[0]).toHaveClass('bg-muted/75', 'dark:bg-muted/80');
    expect(tableRows[0]).not.toHaveClass('bg-background');
    expect(tableRows[1]).toHaveClass('bg-card', 'dark:bg-background');
    const columnHeaders = within(tableRows[0]).getAllByRole('columnheader');
    expect(columnHeaders[0]).toHaveClass(
      'border-b',
      'border-app-border/60',
      'font-semibold',
      'text-muted-foreground',
      'in-data-[has-overflow-y]:last:pr-4',
    );
    expect(columnHeaders[3]).toHaveTextContent('workbench.connections.table.group');
    expect(columnHeaders[4]).toHaveTextContent('workbench.connections.table.tags');
    const firstRowCells = within(tableRows[1]).getAllByRole('cell');
    expect(firstRowCells[0]).toHaveClass('border-b', 'border-app-border/45');
    expect(firstRowCells[firstRowCells.length - 1]).toHaveClass(
      'border-b',
      'border-app-border/45',
      'in-data-[has-overflow-y]:last:pr-4',
    );
    expect(within(firstRowCells[3]).getByText('Production')).toBeInTheDocument();
    expect(within(firstRowCells[3]).queryByText('api')).not.toBeInTheDocument();
    expect(within(firstRowCells[4]).getByText('api')).toBeInTheDocument();
    expect(within(firstRowCells[4]).queryByText('Production')).not.toBeInTheDocument();
    const secondRowCells = within(tableRows[2]).getAllByRole('cell');
    expect(secondRowCells[3]).toHaveTextContent('—');
    expect(secondRowCells[4]).toHaveTextContent('—');
    expect(table.querySelector('[data-connection-text="address"]')).toHaveTextContent('deploy@10.0.0.10:2222');
    const narrowAddressFallback = within(table).getAllByText('deploy@10.0.0.10:2222').find(
      (element) => element.getAttribute('data-connection-text') !== 'address',
    );
    expect(narrowAddressFallback).toHaveClass('@min-[36rem]:hidden');
    expect(within(table).getByText('connection.form.jumpHost: jump@bastion.example.com:22')).toBeInTheDocument();
    expect(within(table).getByText('connection.form.auth.key')).toBeInTheDocument();
    expect(within(table).getByText('Production')).toBeInTheDocument();
    expect(within(table).getByText('Primary production gateway')).toBeInTheDocument();
    expect(table.querySelector('[data-connection-sandbox-mode="workspaceWrite"]')).not.toBeNull();
    expect(table.querySelector('[title]')).toBeNull();

    // Overflow tags popover works in table view
    const moreTags = within(table).getByRole('button', { name: 'workbench.connections.moreTags' });
    expect(moreTags).toHaveTextContent('+2');
    await userEvent.click(moreTags);
    const tagPopover = await screen.findByRole('dialog', { name: 'connection.form.tags' });
    expect(within(tagPopover).getByText('eu-west')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');

    // Direct actions and dropdown menu work in table view
    const firstRow = within(table).getAllByRole('row')[1];
    fireEvent.click(within(firstRow).getByRole('button', { name: 'workbench.connections.connectTerminal' }));
    fireEvent.click(within(firstRow).getByRole('button', { name: 'workbench.connections.connectSftp' }));
    expect(onConnectTerminal).toHaveBeenCalledWith(profiles[0]);
    expect(onConnectSftp).toHaveBeenCalledWith(profiles[0]);
    fireEvent.click(within(firstRow).getByRole('button', { name: 'workbench.connections.moreActions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'common.edit' }));
    expect(onEdit).toHaveBeenCalledWith(profiles[0]);

    // Clicking the already-active toggle keeps table mode selected
    await userEvent.click(tableToggle);
    expect(readConnectionViewMode()).toBe('table');
    expect(screen.getByRole('table', { name: 'workbench.connections.title' })).toBeInTheDocument();

    // Remounting restores saved table preference from local state
    unmount();
    render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );
    expect(screen.getByRole('table', { name: 'workbench.connections.title' })).toBeInTheDocument();

    // Switching back to card persists 'card'
    await userEvent.click(screen.getByRole('button', { name: 'workbench.connections.view.card' }));
    expect(readConnectionViewMode()).toBe('card');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('sorts table rows by column in three-state cycles and keeps ungrouped rows last', async () => {
    saveConnectionViewMode('table');
    const profiles = [
      makeProfile({ id: 's10', name: 'Server 10', host: '10.0.0.10', group: 'Staging', authMethod: 'password' }),
      makeProfile({ id: 's2', name: 'Server 2', host: '10.0.0.2', authMethod: 'key' }),
      makeProfile({ id: 'alpha', name: 'Alpha', host: '10.0.0.1', group: 'Production', authMethod: 'agent' }),
    ];

    const { container } = render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const rowNames = () =>
      Array.from(container.querySelectorAll('[data-connection-text="name"]')).map((el) => el.textContent);

    expect(rowNames()).toEqual(['Server 10', 'Server 2', 'Alpha']);

    // Sort by name: asc -> desc -> none
    const sortButtons = within(screen.getByRole('table')).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    });
    const [nameSortBtn, addressSortBtn, , groupSortBtn] = sortButtons;

    await userEvent.click(nameSortBtn);
    expect(nameSortBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(rowNames()).toEqual(['Alpha', 'Server 2', 'Server 10']);

    await userEvent.click(nameSortBtn);
    expect(nameSortBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(rowNames()).toEqual(['Server 10', 'Server 2', 'Alpha']);

    await userEvent.click(nameSortBtn);
    expect(nameSortBtn.closest('th')).toHaveAttribute('aria-sort', 'none');
    expect(rowNames()).toEqual(['Server 10', 'Server 2', 'Alpha']);

    // Sort by address uses natural numeric sorting
    await userEvent.click(addressSortBtn);
    expect(rowNames()).toEqual(['Alpha', 'Server 2', 'Server 10']);

    // Sort by group keeps ungrouped rows at the bottom in both directions
    await userEvent.click(groupSortBtn);
    expect(rowNames()).toEqual(['Alpha', 'Server 10', 'Server 2']);
    await userEvent.click(groupSortBtn);
    expect(rowNames()).toEqual(['Server 10', 'Alpha', 'Server 2']);
  });

  it('persists table sort across remounts, clears on third click, and ignores invalid stored sort values', async () => {
    saveConnectionViewMode('table');
    const profiles = [
      makeProfile({ id: 's10', name: 'Server 10', host: '10.0.0.10', group: 'Staging', authMethod: 'password' }),
      makeProfile({ id: 's2', name: 'Server 2', host: '10.0.0.2', authMethod: 'key' }),
      makeProfile({ id: 'alpha', name: 'Alpha', host: '10.0.0.1', group: 'Production', authMethod: 'agent' }),
    ];

    const renderList = () => render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const first = renderList();
    const firstGroupSortBtn = within(screen.getByRole('table')).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    })[3];

    await userEvent.click(firstGroupSortBtn);
    await userEvent.click(firstGroupSortBtn);
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, CONNECTION_TABLE_SORT_COLUMNS),
    ).toEqual({ column: 'group', direction: 'desc' });
    first.unmount();

    const second = renderList();
    const secondGroupSortBtn = within(screen.getByRole('table')).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    })[3];
    expect(secondGroupSortBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(
      Array.from(second.container.querySelectorAll('[data-connection-text="name"]')).map((el) => el.textContent),
    ).toEqual(['Server 10', 'Alpha', 'Server 2']);

    await userEvent.click(secondGroupSortBtn);
    expect(secondGroupSortBtn.closest('th')).toHaveAttribute('aria-sort', 'none');
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, CONNECTION_TABLE_SORT_COLUMNS),
    ).toBeNull();
    second.unmount();

    saveLocalState(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, '{"column":"unknown","direction":"asc"}');
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, CONNECTION_TABLE_SORT_COLUMNS),
    ).toBeNull();
    saveLocalState(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, '{"column":"group","direction":"up"}');
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, CONNECTION_TABLE_SORT_COLUMNS),
    ).toBeNull();
    saveLocalState(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, '{invalid-json');
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, CONNECTION_TABLE_SORT_COLUMNS),
    ).toBeNull();

    const third = renderList();
    expect(
      Array.from(third.container.querySelectorAll('[data-connection-text="name"]')).map((el) => el.textContent),
    ).toEqual(['Server 10', 'Server 2', 'Alpha']);
  });

  it('applies hydrated table sort when untouched and preserves user sort chosen before hydration', async () => {
    saveConnectionViewMode('table');
    const profiles = [
      makeProfile({ id: 's10', name: 'Server 10', host: '10.0.0.10', group: 'Staging', authMethod: 'password' }),
      makeProfile({ id: 's2', name: 'Server 2', host: '10.0.0.2', authMethod: 'key' }),
      makeProfile({ id: 'alpha', name: 'Alpha', host: '10.0.0.1', group: 'Production', authMethod: 'agent' }),
    ];

    const renderList = () => render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const hydratedEntries: [string, string][] = [
      [WORKBENCH_VIEW_STORAGE_KEYS.connections, 'table'],
      [WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, JSON.stringify({ column: 'group', direction: 'desc' })],
    ];
    vi.spyOn(tauriIpc, 'invokeLoadUiPreferences').mockResolvedValue(hydratedEntries);

    // 1. Untouched table adopts the hydrated sort once local state loads.
    const untouched = renderList();
    vi.spyOn(tauriIpc, 'isTauriRuntime').mockReturnValueOnce(true);
    await act(async () => {
      await hydrateLocalState();
    });
    const hydratedGroupSortBtn = within(screen.getByRole('table')).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    })[3];
    expect(hydratedGroupSortBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(
      Array.from(untouched.container.querySelectorAll('[data-connection-text="name"]')).map((el) => el.textContent),
    ).toEqual(['Server 10', 'Alpha', 'Server 2']);
    untouched.unmount();

    // 2. If the user sorts before hydration finishes, hydration does not overwrite it.
    saveWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.connections, null);
    const interacted = renderList();
    const sortButtons = within(screen.getByRole('table')).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    });
    await userEvent.click(sortButtons[0]);
    expect(sortButtons[0].closest('th')).toHaveAttribute('aria-sort', 'ascending');

    vi.spyOn(tauriIpc, 'isTauriRuntime').mockReturnValueOnce(true);
    await act(async () => {
      await hydrateLocalState();
    });
    expect(sortButtons[0].closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(sortButtons[3].closest('th')).toHaveAttribute('aria-sort', 'none');
    expect(
      Array.from(interacted.container.querySelectorAll('[data-connection-text="name"]')).map((el) => el.textContent),
    ).toEqual(['Alpha', 'Server 2', 'Server 10']);
  });

  it('falls back to card view when local view preference is invalid', () => {
    saveLocalState('shellspan.connections.viewMode', 'invalid');
    expect(readConnectionViewMode()).toBe('card');
  });

  it('supports reordering and resizing connection table columns with local persistence while keeping actions pinned', () => {
    saveConnectionViewMode('table');
    const profiles = [
      makeProfile({
        id: 'p1',
        name: 'Gateway',
        host: '10.0.0.1',
        group: 'prod',
        notes: 'Primary node',
      }),
    ];

    const { unmount } = render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const getColumnOrder = () =>
      Array.from(screen.getByRole('table').querySelectorAll('th[data-workbench-column-id]')).map((el) =>
        el.getAttribute('data-workbench-column-id'),
      );

    expect(getColumnOrder()).toEqual(['name', 'address', 'auth', 'group', 'tags', 'notes']);

    // Reorder 'name' right by one slot via keyboard and resize via pointer drag
    const nameHead = screen.getByRole('table').querySelector('th[data-workbench-column-id="name"]') as HTMLTableCellElement;
    fireEvent.keyDown(nameHead, { key: 'ArrowRight', altKey: true });
    expect(getColumnOrder()).toEqual(['address', 'name', 'auth', 'group', 'tags', 'notes']);

    // Actions header remains last and un-draggable
    const allHeaders = within(screen.getByRole('table')).getAllByRole('columnheader');
    expect(allHeaders[allHeaders.length - 1]).toHaveTextContent('workbench.connections.table.actions');
    expect(allHeaders[allHeaders.length - 1]).not.toHaveAttribute('data-workbench-column-id');

    const firstResizer = within(screen.getByRole('table')).getAllByRole('separator')[0];
    const initialAddressWidth = (
      screen.getByRole('table').querySelector('th[data-workbench-column-id="address"]') as HTMLTableCellElement
    ).style.width;
    fireEvent.pointerDown(firstResizer, { button: 0, clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 160 });
    fireEvent.pointerUp(window, { clientX: 160 });

    const resizedAddressWidth = (
      screen.getByRole('table').querySelector('th[data-workbench-column-id="address"]') as HTMLTableCellElement
    ).style.width;
    expect(resizedAddressWidth).not.toBe(initialAddressWidth);

    // Persists across remount and keeps row cell order aligned with header order
    unmount();
    render(
      <ConnectionList
        profiles={profiles}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    expect(getColumnOrder()).toEqual(['address', 'name', 'auth', 'group', 'tags', 'notes']);
    expect(
      (screen.getByRole('table').querySelector('th[data-workbench-column-id="address"]') as HTMLTableCellElement).style
        .width,
    ).toBe(resizedAddressWidth);
    const firstRowCells = within(
      screen.getByRole('table').querySelectorAll<HTMLTableRowElement>('tbody tr')[0],
    ).getAllByRole('cell');
    expect(firstRowCells[0].querySelector('[data-connection-text="address"]')).not.toBeNull();
    expect(firstRowCells[1].querySelector('[data-connection-text="name"]')).not.toBeNull();
  });

  it('renders connection tags and jump-host badges as borderless tinted pills in card and table views', async () => {
    const profile = makeProfile({
      id: 'tinted-1',
      name: 'Gateway',
      group: 'Core',
      tags: ['work', 'vpn'],
      jumpHost: {
        host: 'bastion.example.com',
        port: 22,
        username: 'jump',
        authMethod: 'key',
      },
    });

    const { rerender } = render(
      <ConnectionList
        profiles={[profile]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const cardTag = screen.getByText('work').closest('[data-slot="badge"]');
    const cardJumpHost = screen.getByText('connection.form.jumpHost', { selector: 'span' }).closest('[data-slot="badge"]');
    const cardMoreTags = screen.getByRole('button', { name: 'workbench.connections.moreTags' });

    expect(cardTag).toHaveAttribute('data-variant', 'secondary');
    expect(cardTag).toHaveClass('border-transparent', ...getWorkbenchTagToneClass('work').split(' '));
    expect(cardJumpHost).toHaveAttribute('data-variant', 'secondary');
    expect(cardJumpHost).toHaveClass('border-transparent', ...WORKBENCH_TAG_TONES.indigo.split(' '));
    expect(cardMoreTags).toHaveAttribute('data-variant', 'secondary');
    expect(cardMoreTags).toHaveClass('border-transparent');

    await userEvent.click(cardMoreTags);
    const cardPopover = await screen.findByRole('dialog', { name: 'connection.form.tags' });
    const popoverVpn = within(cardPopover).getByText('vpn').closest('[data-slot="badge"]');
    expect(popoverVpn).toHaveAttribute('data-variant', 'secondary');
    expect(popoverVpn).toHaveClass('border-transparent', ...getWorkbenchTagToneClass('VPN').split(' '));
    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByRole('button', { name: 'workbench.connections.view.table' }));
    rerender(
      <ConnectionList
        profiles={[profile]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const table = screen.getByRole('table', { name: 'workbench.connections.title' });
    const tableTag = within(table).getByText('work').closest('[data-slot="badge"]');
    const tableMoreTags = within(table).getByRole('button', { name: 'workbench.connections.moreTags' });

    expect(tableTag).toHaveAttribute('data-variant', 'secondary');
    expect(tableTag).toHaveClass('border-transparent', ...getWorkbenchTagToneClass('work').split(' '));
    expect(tableMoreTags).toHaveAttribute('data-variant', 'secondary');
    expect(tableMoreTags).toHaveClass('border-transparent');

    await userEvent.click(tableMoreTags);
    const tablePopover = await screen.findByRole('dialog', { name: 'connection.form.tags' });
    const tablePopoverWork = within(tablePopover).getByText('work').closest('[data-slot="badge"]');
    expect(tablePopoverWork).toHaveAttribute('data-variant', 'secondary');
    expect(tablePopoverWork).toHaveClass('border-transparent', ...getWorkbenchTagToneClass('work').split(' '));
  });

  it('exposes Agent Security in the connection actions menu and invokes onOpenAgentSecurity', async () => {
    const profile = makeProfile({ id: 'p-sec', name: 'Prod API' });
    const onOpenAgentSecurity = vi.fn();

    render(
      <ConnectionList
        profiles={[profile]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onOpenAgentSecurity={onOpenAgentSecurity}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const moreButton = screen.getByRole('button', { name: 'workbench.connections.moreActions' });
    fireEvent.click(moreButton);

    const securityItem = await screen.findByRole('menuitem', { name: 'workbench.connections.agentSecurity' });
    fireEvent.click(securityItem);

    expect(onOpenAgentSecurity).toHaveBeenCalledTimes(1);
    expect(onOpenAgentSecurity).toHaveBeenCalledWith(profile);
  });

  it('exposes ~/.ssh/config sync in the more-actions menu and empty state', () => {
    const onSyncSshConfig = vi.fn();
    const { rerender } = render(
      <ConnectionList
        profiles={[]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
        onSyncSshConfig={onSyncSshConfig}
      />,
    );

    const more = screen.getByRole('button', { name: 'workbench.connections.actions' });
    const headerActions = more.closest('[data-slot="workbench-page-header-actions"]') as HTMLElement;
    expect(within(headerActions).queryByRole('button', { name: 'workbench.connections.syncSshConfig' })).not.toBeInTheDocument();

    const emptySyncButton = screen.getByRole('button', { name: 'workbench.connections.syncSshConfig' });
    expect(emptySyncButton).toHaveAttribute('data-variant', 'soft');
    expect(emptySyncButton).toHaveClass('h-8', 'gap-1');
    fireEvent.click(emptySyncButton);
    expect(onSyncSshConfig).toHaveBeenCalledTimes(1);

    fireEvent.click(more);
    const syncMenuItem = screen.getByRole('menuitem', { name: 'workbench.connections.syncSshConfig' });
    expect(syncMenuItem).toBeInTheDocument();
    fireEvent.click(syncMenuItem);
    expect(onSyncSshConfig).toHaveBeenCalledTimes(2);

    rerender(
      <ConnectionList
        profiles={[makeProfile()]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
        onSyncSshConfig={onSyncSshConfig}
        syncingSshConfig={true}
      />,
    );

    expect(screen.queryByRole('button', { name: 'workbench.connections.syncSshConfig' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.actions' }));
    const busyMenuItem = screen.getByRole('menuitem', { name: 'workbench.connections.syncSshConfig' });
    expect(busyMenuItem).toHaveAttribute('aria-disabled', 'true');
    expect(busyMenuItem.querySelector('svg')).toHaveClass('animate-spin');
  });

  it('displays the localized label for synced SSH Config groups in cards, filter menu, and search', async () => {
    render(
      <ConnectionList
        profiles={[
          makeProfile({ id: 'p-ssh', name: 'abu-server', group: 'SSH Config' }),
          makeProfile({ id: 'p-work', name: 'work-box', group: 'Work' }),
        ]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    expect(screen.getByText('workbench.connections.sshConfigGroup')).toBeInTheDocument();
    expect(screen.queryByText('SSH Config')).not.toBeInTheDocument();

    const groupTrigger = screen.getByRole('button', { name: 'workbench.connections.groupFilter' });
    fireEvent.click(groupTrigger);
    const sshGroupOption = await screen.findByRole('menuitemradio', {
      name: 'workbench.connections.sshConfigGroup',
    });
    fireEvent.click(sshGroupOption);

    expect(screen.getByText('abu-server')).toBeInTheDocument();
    expect(screen.queryByText('work-box')).not.toBeInTheDocument();
    expect(groupTrigger).toHaveTextContent('workbench.connections.sshConfigGroup');
  });

  it('copies non-sensitive connection info from the Copy info submenu with toast feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    render(
      <ConnectionList
        profiles={[
          makeProfile({
            name: 'Prod API',
            host: '172.16.0.102',
            port: 2222,
            username: 'xhlis',
            password: 'do-not-copy-password',
            group: 'work',
            tags: ['prod'],
            notes: 'Main gateway',
          }),
        ]}
        initialized
        onAdd={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onConnectTerminal={() => {}}
        onConnectSftp={() => {}}
        onDuplicate={() => {}}
        onToggleFavorite={() => {}}
        onImport={() => {}}
        onExport={() => {}}
      />,
    );

    const openCopySubmenu = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.moreActions' }));
      const copyTrigger = await screen.findByRole('menuitem', { name: 'workbench.connections.copyInfo' });
      fireEvent.click(copyTrigger);
    };

    await openCopySubmenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'workbench.connections.copySshCommand' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('ssh -p 2222 xhlis@172.16.0.102'));
    expect(successSpy).toHaveBeenLastCalledWith('workbench.connections.copiedSshCommand');

    await openCopySubmenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'workbench.connections.copyAddress' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('xhlis@172.16.0.102:2222'));
    expect(successSpy).toHaveBeenLastCalledWith('workbench.connections.copiedAddress');

    await openCopySubmenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'workbench.connections.copyHost' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('172.16.0.102'));
    expect(successSpy).toHaveBeenLastCalledWith('workbench.connections.copiedHost');

    await openCopySubmenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'workbench.connections.copySummary' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(4));
    const copiedSummary = writeText.mock.calls[3]?.[0] as string;
    expect(copiedSummary).toContain('Prod API');
    expect(copiedSummary).toContain('ssh -p 2222 xhlis@172.16.0.102');
    expect(copiedSummary).toContain('Main gateway');
    expect(copiedSummary).not.toContain('do-not-copy-password');
    expect(successSpy).toHaveBeenLastCalledWith('workbench.connections.copiedSummary');

    writeText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await openCopySubmenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'workbench.connections.copyHost' }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('common.copyFailed'));
  });
});
