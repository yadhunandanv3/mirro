import { SearchX } from 'lucide-react';
import { useAsync } from '../hooks/useAsync.js';
import { api } from '../lib/api.js';
import BoardGrid from './BoardGrid.jsx';
import { EmptyState, ErrorState, Spinner } from './ui/misc.jsx';

/** Server-side search across every board the user can access (own workspaces and boards shared with them). */
export default function SearchResults({ query, version, actions }) {
  const { data, error, loading, reload } = useAsync(() => api(`/api/boards?q=${encodeURIComponent(query)}`), [query, version]);
  return (
    <section aria-labelledby="search-heading">
      <h1 id="search-heading" className="text-xl font-semibold tracking-tight text-slate-900">
        Results for “{query}”
      </h1>
      <div className="mt-6">
        {loading && !data ? (
          <Spinner label="Searching" className="py-16" />
        ) : error ? (
          <ErrorState error={error} onRetry={reload} />
        ) : data.boards.length === 0 ? (
          <EmptyState icon={SearchX} title="No boards found">
            Nothing matches “{query}”. Try a different word, or check the spelling.
          </EmptyState>
        ) : (
          <BoardGrid boards={data.boards} actions={actions} showWorkspace />
        )}
      </div>
    </section>
  );
}
