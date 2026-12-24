import { ExternalLink, LayoutDashboard, MoreHorizontal, Pencil, Share2, Trash2 } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { can } from '@mirro/shared/roles';
import { timeAgo } from '../lib/format.js';
import Menu from './ui/Menu.jsx';
import { RoleBadge } from './ui/misc.jsx';

/** A board in the dashboard grid. Actions shown depend on the caller's role for THAT board (the server enforces it too). */
export default function BoardCard({ board, showWorkspace = false, recent = false, onShare, onRename, onDelete }) {
  const navigate = useNavigate();
  const items = [
    { label: 'Open', icon: ExternalLink, onSelect: () => navigate(`/board/${board.id}`) },
    { label: 'Share', icon: Share2, onSelect: () => onShare(board) },
    ...(can(board.role, 'board.rename') ? [{ label: 'Rename', icon: Pencil, onSelect: () => onRename(board) }] : []),
    ...(can(board.role, 'board.delete') ? [{ separator: true }, { label: 'Delete', icon: Trash2, danger: true, onSelect: () => onDelete(board) }] : []),
  ];

  return (
    <article data-testid="board-card" data-board-id={board.id} className="group relative flex flex-col overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-slate-200 transition hover:shadow-md hover:ring-indigo-200">
      <Link to={`/board/${board.id}`} className="block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-indigo-600" aria-label={`Open board ${board.title}`}>
        <div className="flex h-28 items-center justify-center bg-slate-50 text-indigo-300 [background-image:radial-gradient(circle,_#e2e8f0_1px,_transparent_1px)] [background-size:16px_16px]">
          <LayoutDashboard size={32} aria-hidden="true" />
        </div>
      </Link>
      <div className="flex items-start gap-2 p-4">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-slate-900">
            <Link to={`/board/${board.id}`} className="hover:text-indigo-700 focus-visible:outline-2 focus-visible:outline-indigo-600">
              {board.title}
            </Link>
          </h3>
          <p className="mt-0.5 truncate text-xs text-slate-500">
            {showWorkspace && <>{board.workspaceName} · </>}
            {recent && board.lastOpenedAt ? `Opened ${timeAgo(board.lastOpenedAt)}` : `Edited ${timeAgo(board.updatedAt)}`}
          </p>
          <RoleBadge role={board.role} className="mt-2" />
        </div>
        <Menu
          label={`Actions for ${board.title}`}
          items={items}
          trigger={(props) => (
            <button type="button" {...props} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus-visible:outline-2 focus-visible:outline-indigo-600">
              <MoreHorizontal size={18} aria-hidden="true" />
            </button>
          )}
        />
      </div>
    </article>
  );
}
