import { Cpu, Database, RefreshCw, Server, Shapes, Wifi } from 'lucide-react';
import StatusCard from '../components/StatusCard.jsx';
import { useSystemStatus } from '../hooks/useSystemStatus.js';
import { API_URL, WS_URL } from '../lib/config.js';
import { deriveCards } from '../lib/status.js';

const ICONS = { express: Server, mysql: Database, realtime: Wifi, worker: Cpu };

export default function StatusPage() {
  const { api, ws, checkedAt, checking, refresh } = useSystemStatus();
  const cards = deriveCards({ api, ws });

  return (
    <main className="mx-auto flex min-h-full max-w-3xl flex-col px-6 py-12">
      <header className="flex items-center gap-3">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-600 text-white">
          <Shapes size={22} aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Mirro</h1>
          <p className="text-sm text-slate-500">Development status · Phase 0 foundation</p>
        </div>
      </header>

      <div className="mt-8 grid gap-4 sm:grid-cols-2" data-testid="status-grid">
        {cards.map((card) => (
          <StatusCard key={card.id} card={card} Icon={ICONS[card.id]} />
        ))}
      </div>

      <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500">
        <div className="space-y-0.5">
          <p>API: {API_URL}</p>
          <p>Realtime: {WS_URL}</p>
          <p>{checkedAt ? `Last checked ${checkedAt.toLocaleTimeString()}` : 'Waiting for the first check…'}</p>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={checking}
          className="inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-sm ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-60"
        >
          <RefreshCw size={16} className={checking ? 'animate-spin' : ''} aria-hidden="true" />
          Re-check
        </button>
      </footer>
    </main>
  );
}
