import { ShieldAlert } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { EmptyState, ErrorState, Logo, Spinner } from '../components/ui/misc.jsx';
import { useAsync } from '../hooks/useAsync.js';
import { api } from '../lib/api.js';
import { takePrefetchedBoard } from '../lib/boardPrefetch.js';

// The canvas (Konva, Yjs) is loaded only when a board is opened, so the dashboard and sign-in pages stay small.
const BoardWorkspace = lazy(() => import('../components/board/BoardWorkspace.jsx'));

/** The board page: loads the board's metadata (which also enforces access) and then opens the collaborative workspace. */
export default function BoardPage() {
  const { boardId } = useParams();
  // The metadata request may already be on its way (evaluation address): use it once; if it failed, ask normally (the server decides access either way).
  const { data, error, loading, reload } = useAsync(() => takePrefetchedBoard(boardId)?.catch(() => api(`/api/boards/${boardId}`)) ?? api(`/api/boards/${boardId}`), [boardId]);
  const [renamed, setRenamed] = useState(null);
  const board = data?.board;
  const title = renamed ?? board?.title;
  const setTitle = setRenamed;

  useEffect(() => {
    if (!board) return undefined;
    document.title = `${title ?? board.title} · Mirro`;
    return () => {
      document.title = 'Mirro';
    };
  }, [board, boardId, title]);

  if (loading && !data) return <div className="flex min-h-screen items-center justify-center bg-slate-50"><Spinner label="Opening board" /></div>;

  if (error) {
    const denied = error.status === 403;
    const missing = error.status === 404;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-slate-50 px-4">
        <Logo />
        <div className="w-full max-w-md">
          {denied || missing ? (
            <EmptyState
              icon={ShieldAlert}
              title={denied ? "You don't have access to this board" : 'Board not found'}
              action={
                <Link to="/" className="inline-flex h-10 items-center rounded-lg bg-indigo-600 px-4 text-sm font-medium text-white hover:bg-indigo-700">
                  Back to dashboard
                </Link>
              }
            >
              {denied ? 'Ask an owner of the board to share it with you.' : 'It may have been deleted, or the link may be wrong.'}
            </EmptyState>
          ) : (
            <ErrorState error={error} onRetry={reload} />
          )}
        </div>
      </div>
    );
  }

  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-white"><Spinner label="Opening board" /></div>}>
      <BoardWorkspace board={{ ...board, title }} onTitleChange={setTitle} />
    </Suspense>
  );
}
