import { Check, CloudOff, Loader2, Lock, TriangleAlert, Wifi, WifiOff } from 'lucide-react';
import { deriveStatus } from '../../realtime/statusModel.js';

const TONES = {
  ok: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  warn: 'bg-amber-50 text-amber-800 ring-amber-200',
  error: 'bg-rose-50 text-rose-700 ring-rose-200',
  neutral: 'bg-slate-100 text-slate-600 ring-slate-200',
};

function Pill({ testId, tone, icon: Icon, spin, children, title, statusKey }) {
  return (
    <span data-testid={testId} data-state={statusKey} title={title} className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs font-medium ring-1 ring-inset ${TONES[tone] ?? TONES.neutral}`}>
      <Icon size={13} className={spin ? 'animate-spin' : undefined} aria-hidden="true" />
      {children}
    </span>
  );
}

const CONNECTION_ICON = { connected: Wifi, offline: WifiOff, reconnecting: Loader2, connecting: Loader2, synchronizing: Loader2 };
const SAVE_ICON = { saved: Check, saving: Loader2, delayed: TriangleAlert, 'offline-saved-locally': CloudOff, 'read-only': Lock };

/** Two honest indicators: the link to the server, and whether your work is safe. */
export default function StatusPills({ status, localReady }) {
  if (!status) return <Pill testId="connection-status" statusKey="connecting" tone="neutral" icon={Loader2} spin>Connecting</Pill>;
  const { connection, save } = deriveStatus(status, { localReady });
  const spinning = ['reconnecting', 'connecting', 'synchronizing'].includes(connection.key);
  return (
    <div className="flex items-center gap-2" role="status" aria-live="polite">
      <Pill testId="connection-status" statusKey={connection.key} tone={connection.tone} icon={CONNECTION_ICON[connection.key] ?? WifiOff} spin={spinning} title={connection.detail}>
        {connection.label}
      </Pill>
      <Pill testId="save-status" statusKey={save.key} tone={save.tone} icon={SAVE_ICON[save.key] ?? Loader2} spin={save.key === 'saving'} title={save.detail}>
        {save.label}
      </Pill>
    </div>
  );
}
