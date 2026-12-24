import { Check, ChevronsUpDown, Clock, Home, LogOut, Menu as MenuIcon, Plus, Search, Settings, Users, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { NavLink, Outlet, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { can } from '@mirro/shared/roles';
import { api, logout } from '../lib/api.js';
import { useAuthStore } from '../stores/authStore.js';
import { toast } from '../stores/toastStore.js';
import { useWorkspaceStore } from '../stores/workspaceStore.js';
import { ConfirmDialog, CreateBoardDialog, TextPromptDialog } from './dialogs/BasicDialogs.jsx';
import ShareDialog from './dialogs/ShareDialog.jsx';
import WorkspaceSettingsDialog from './dialogs/WorkspaceSettingsDialog.jsx';
import Button from './ui/Button.jsx';
import Menu from './ui/Menu.jsx';
import { Avatar, Logo } from './ui/misc.jsx';
import NotificationBell from '../notifications/NotificationBell.jsx';
import SearchResults from './SearchResults.jsx';

const navClass = ({ isActive }) =>
  `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-indigo-600 ${
    isActive ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
  }`;

/**
 * Dashboard shell: sidebar (workspace switcher + navigation), top bar (search, new board, profile) and the dialogs
 * that every dashboard page shares. Pages receive `useOutletContext()` = { version, actions }.
 */
export default function DashboardLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const routeWorkspaceId = useMatch('/w/:workspaceId')?.params.workspaceId;
  const user = useAuthStore((s) => s.user);
  const { workspaces, loaded, load, defaultId, remember, reset } = useWorkspaceStore();

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState(null);
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setSidebarOpen(false), [location.pathname]);

  const current = workspaces.find((w) => w.id === routeWorkspaceId) ?? workspaces.find((w) => w.id === defaultId()) ?? null;
  useEffect(() => {
    if (routeWorkspaceId && workspaces.some((w) => w.id === routeWorkspaceId)) remember(routeWorkspaceId);
  }, [routeWorkspaceId, workspaces, remember]);

  const creatable = useMemo(() => workspaces.filter((w) => can(w.role, 'workspace.create_board')), [workspaces]);
  const close = () => setDialog(null);

  const actions = useMemo(
    () => ({
      share: (board) => setDialog({ type: 'share', board }),
      rename: (board) => setDialog({ type: 'renameBoard', board }),
      remove: (board) => setDialog({ type: 'deleteBoard', board }),
      createBoard: () => setDialog({ type: 'createBoard' }),
      createWorkspace: () => setDialog({ type: 'createWorkspace' }),
      workspaceSettings: () => setDialog({ type: 'workspaceSettings' }),
    }),
    [],
  );

  async function signOut() {
    try {
      await logout();
    } finally {
      reset();
      navigate('/login', { replace: true });
    }
  }

  const switcherItems = [
    { heading: 'Workspaces' },
    ...workspaces.map((w) => ({ label: w.name, icon: w.id === current?.id ? Check : undefined, onSelect: () => navigate(`/w/${w.id}`) })),
    { separator: true },
    { label: 'Create workspace', icon: Plus, onSelect: actions.createWorkspace },
    ...(current ? [{ label: 'Workspace settings', icon: Settings, onSelect: actions.workspaceSettings }] : []),
  ];

  const sidebar = (
    <nav aria-label="Main" className="flex h-full flex-col gap-6 p-4">
      <div className="flex items-center justify-between">
        <Logo />
        <button type="button" onClick={() => setSidebarOpen(false)} aria-label="Close menu" className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 lg:hidden">
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <Menu
        align="left"
        label="Switch workspace"
        items={switcherItems}
        trigger={(props) => (
          <button type="button" {...props} data-testid="workspace-switcher" className="flex w-full items-center gap-3 rounded-xl bg-slate-50 px-3 py-2.5 text-left ring-1 ring-slate-200 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-sm font-semibold text-white">{(current?.name ?? '?')[0]?.toUpperCase()}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-slate-900">{current?.name ?? 'Loading…'}</span>
              <span className="block text-xs text-slate-500">{current ? `${current.memberCount} member${current.memberCount === 1 ? '' : 's'}` : ' '}</span>
            </span>
            <ChevronsUpDown size={16} className="text-slate-400" aria-hidden="true" />
          </button>
        )}
      />

      <div className="flex flex-col gap-1">
        <NavLink to={current ? `/w/${current.id}` : '/'} end className={({ isActive }) => navClass({ isActive: isActive && Boolean(routeWorkspaceId) })}>
          <Home size={18} aria-hidden="true" /> Home
        </NavLink>
        <NavLink to="/recent" className={navClass}>
          <Clock size={18} aria-hidden="true" /> Recent boards
        </NavLink>
        <NavLink to="/shared" className={navClass}>
          <Users size={18} aria-hidden="true" /> Shared with me
        </NavLink>
      </div>
      <div className="mt-auto">
        <Button variant="secondary" className="w-full" onClick={actions.createWorkspace}>
          <Plus size={16} aria-hidden="true" /> New workspace
        </Button>
      </div>
    </nav>
  );

  return (
    <div className="min-h-screen bg-slate-50">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 border-r border-slate-200 bg-white lg:block">{sidebar}</aside>
      {sidebarOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-slate-900/40" onClick={() => setSidebarOpen(false)} aria-hidden="true" />
          <aside className="absolute inset-y-0 left-0 w-72 max-w-[85vw] bg-white shadow-xl">{sidebar}</aside>
        </div>
      )}

      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-slate-200 bg-white/95 px-4 backdrop-blur sm:px-6">
          <button type="button" onClick={() => setSidebarOpen(true)} aria-label="Open menu" className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 lg:hidden">
            <MenuIcon size={20} aria-hidden="true" />
          </button>
          <div className="relative max-w-md flex-1">
            <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input
              type="search"
              role="searchbox"
              aria-label="Search boards"
              placeholder="Search all your boards"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="block w-full rounded-lg border-0 bg-slate-100 py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-500 focus:bg-white focus:ring-2 focus:ring-inset focus:ring-indigo-600"
            />
          </div>
          <div className="ml-auto flex items-center gap-3">
            <Button onClick={actions.createBoard} disabled={!creatable.length} title={creatable.length ? undefined : 'You need editor access to a workspace to create boards'}>
              <Plus size={16} aria-hidden="true" /> <span className="hidden sm:inline">New board</span>
              <span className="sm:hidden">New</span>
            </Button>
            <NotificationBell />
            <Menu
              label="Account menu"
              items={[{ heading: user.email }, { label: 'Log out', icon: LogOut, onSelect: signOut }]}
              trigger={(props) => (
                <button type="button" {...props} data-testid="profile-menu" className="flex items-center gap-2 rounded-full p-0.5 hover:ring-2 hover:ring-indigo-200 focus-visible:outline-2 focus-visible:outline-indigo-600">
                  <Avatar name={user.name} color={user.color} size={36} />
                  <span className="sr-only">{user.name}</span>
                </button>
              )}
            />
          </div>
        </header>

        <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
          {query ? <SearchResults query={query} version={version} actions={actions} /> : loaded ? <Outlet context={{ version, actions, current, workspaces }} /> : null}
        </main>
      </div>

      {dialog?.type === 'createWorkspace' && (
        <TextPromptDialog
          title="Create a workspace"
          description="Workspaces group boards and the people who work on them."
          label="Workspace name"
          placeholder="e.g. Product team"
          submitLabel="Create workspace"
          onClose={close}
          onSubmit={async (name) => {
            const { workspace } = await api('/api/workspaces', { method: 'POST', body: { name } });
            await load();
            close();
            toast.success(`Workspace “${workspace.name}” created`);
            navigate(`/w/${workspace.id}`);
          }}
        />
      )}
      {dialog?.type === 'createBoard' && (
        <CreateBoardDialog
          workspaces={creatable}
          defaultWorkspaceId={creatable.some((w) => w.id === current?.id) ? current.id : creatable[0]?.id}
          onClose={close}
          onSubmit={async ({ title, workspaceId }) => {
            const { board } = await api(`/api/workspaces/${workspaceId}/boards`, { method: 'POST', body: { title } });
            close();
            load();
            navigate(`/board/${board.id}`);
          }}
        />
      )}
      {dialog?.type === 'renameBoard' && (
        <TextPromptDialog
          title="Rename board"
          label="Board name"
          initial={dialog.board.title}
          submitLabel="Save"
          onClose={close}
          onSubmit={async (title) => {
            await api(`/api/boards/${dialog.board.id}`, { method: 'PATCH', body: { title } });
            close();
            bump();
            toast.success('Board renamed');
          }}
        />
      )}
      {dialog?.type === 'deleteBoard' && (
        <ConfirmDialog
          title="Delete board?"
          confirmLabel="Delete board"
          onClose={close}
          onConfirm={async () => {
            await api(`/api/boards/${dialog.board.id}`, { method: 'DELETE' });
            close();
            bump();
            load();
            toast.success('Board deleted');
          }}
        >
          <p>
            “{dialog.board.title}” will disappear for everyone who has access to it.
          </p>
        </ConfirmDialog>
      )}
      {dialog?.type === 'share' && <ShareDialog boardId={dialog.board.id} boardTitle={dialog.board.title} onClose={() => { close(); bump(); }} />}
      {dialog?.type === 'workspaceSettings' && current && (
        <WorkspaceSettingsDialog
          workspace={current}
          onClose={() => { close(); bump(); }}
          onRenamed={bump}
          onDeleted={() => { close(); navigate('/', { replace: true }); }}
          onLeft={() => { close(); navigate('/', { replace: true }); }}
        />
      )}
    </div>
  );
}
