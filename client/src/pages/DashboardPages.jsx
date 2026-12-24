import { Clock, LayoutDashboard, Plus, Settings, Users } from 'lucide-react';
import { Link, Navigate, useOutletContext, useParams } from 'react-router-dom';
import { can } from '@mirro/shared/roles';
import BoardGrid from '../components/BoardGrid.jsx';
import Button from '../components/ui/Button.jsx';
import { EmptyState, ErrorState, RoleBadge, Spinner } from '../components/ui/misc.jsx';
import { useAsync } from '../hooks/useAsync.js';
import { api } from '../lib/api.js';
import { useWorkspaceStore } from '../stores/workspaceStore.js';

/** "/" sends people to their last used workspace. */
export function HomeRedirect() {
  const { workspaces, defaultId } = useWorkspaceStore();
  const { actions } = useOutletContext();
  const id = defaultId();
  if (id) return <Navigate to={`/w/${id}`} replace />;
  if (!workspaces.length) {
    return (
      <EmptyState icon={LayoutDashboard} title="You are not in a workspace yet" action={<Button onClick={actions.createWorkspace}>Create a workspace</Button>}>
        Workspaces hold your boards. Create one to get started.
      </EmptyState>
    );
  }
  return null;
}

function PageHeader({ title, subtitle, children }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">{title}</h1>
        {subtitle && <div className="mt-1 text-sm text-slate-500">{subtitle}</div>}
      </div>
      {children}
    </div>
  );
}

export function WorkspaceHome() {
  const { workspaceId } = useParams();
  const { version, actions, workspaces } = useOutletContext();
  const workspace = workspaces.find((w) => w.id === workspaceId);
  const boards = useAsync(() => (workspace ? api(`/api/workspaces/${workspaceId}/boards`) : Promise.resolve(null)), [workspaceId, version, Boolean(workspace)]);

  if (!workspace) {
    return (
      <EmptyState icon={LayoutDashboard} title="Workspace not found" action={<Link to="/" className="text-sm font-medium text-indigo-600 hover:text-indigo-700">Go to your workspaces</Link>}>
        It may have been deleted, or you may no longer be a member.
      </EmptyState>
    );
  }
  const canCreate = can(workspace.role, 'workspace.create_board');
  return (
    <>
      <PageHeader
        title={workspace.name}
        subtitle={
          <span className="inline-flex items-center gap-2">
            <RoleBadge role={workspace.role} />
            <span>
              {workspace.boardCount} board{workspace.boardCount === 1 ? '' : 's'} · {workspace.memberCount} member{workspace.memberCount === 1 ? '' : 's'}
            </span>
          </span>
        }
      >
        <Button variant="secondary" onClick={actions.workspaceSettings}>
          {workspace.role === 'owner' ? <Settings size={16} aria-hidden="true" /> : <Users size={16} aria-hidden="true" />}
          {workspace.role === 'owner' ? 'Settings' : 'Members'}
        </Button>
      </PageHeader>
      {boards.loading && !boards.data ? (
        <Spinner label="Loading boards" className="py-20" />
      ) : boards.error ? (
        <ErrorState error={boards.error} onRetry={boards.reload} />
      ) : boards.data.boards.length === 0 ? (
        <EmptyState
          icon={LayoutDashboard}
          title="No boards yet"
          action={canCreate ? <Button onClick={actions.createBoard}><Plus size={16} aria-hidden="true" /> Create your first board</Button> : null}
        >
          {canCreate ? 'Boards are shared canvases for brainstorming, retros and system design.' : 'Boards created in this workspace will appear here.'}
        </EmptyState>
      ) : (
        <BoardGrid boards={boards.data.boards} actions={actions} />
      )}
    </>
  );
}

export function RecentBoards() {
  const { version, actions } = useOutletContext();
  const { data, error, loading, reload } = useAsync(() => api('/api/boards/recent'), [version]);
  return (
    <>
      <PageHeader title="Recent boards" subtitle="Boards you opened lately, across every workspace." />
      {loading && !data ? (
        <Spinner label="Loading recent boards" className="py-20" />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : data.boards.length === 0 ? (
        <EmptyState icon={Clock} title="Nothing opened yet">
          Boards you open will show up here so you can jump back in.
        </EmptyState>
      ) : (
        <BoardGrid boards={data.boards} actions={actions} showWorkspace recent />
      )}
    </>
  );
}

export function SharedBoards() {
  const { version, actions } = useOutletContext();
  const { data, error, loading, reload } = useAsync(() => api('/api/boards/shared'), [version]);
  return (
    <>
      <PageHeader title="Shared with me" subtitle="Boards other people invited you to, outside your own workspaces." />
      {loading && !data ? (
        <Spinner label="Loading shared boards" className="py-20" />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : data.boards.length === 0 ? (
        <EmptyState icon={Users} title="No shared boards yet">
          When someone shares a board link with you and you open it, the board appears here.
        </EmptyState>
      ) : (
        <BoardGrid boards={data.boards} actions={actions} showWorkspace />
      )}
    </>
  );
}
