import { Check, CloudOff, Loader2, Lock, TriangleAlert, Wifi, WifiOff } from 'lucide-react';
import { deriveStatus } from '../../realtime/statusModel.js';

const TONES = {
  ok: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  warn: 'bg-amber-50 text-amber-800 ring-amber-200',
  error: 'bg-rose-50 text-rose-700 ring-rose-200',
  neutral: 'bg-slate-100 text-slate-600 ring-slate-200',
};

/**
 * One status pill. Below the xl breakpoint only the icon is drawn (the words stay available to screen readers and in the tooltip), so the
 * header fits narrow windows. `phoneHidden` hides the pill below sm: on a phone only the more important of the two is shown.
 */
function Pill({ testId, tone, icon: Icon, spin, children, title, statusKey, phoneHidden = false }) {
  return (
    <span data-testid={testId} data-state={statusKey} title={title} className={`${phoneHidden ? 'hidden sm:inline-flex' : 'inline-flex'} h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-1.5 text-xs font-medium ring-1 ring-inset xl:px-2.5 ${TONES[tone] ?? TONES.neutral}`}>
      <Icon size={13} className={spin ? 'animate-spin' : undefined} aria-hidden="true" />
      <span className="sr-only xl:not-sr-only">{children}</span>
    </span>
  );
}

const CONNECTION_ICON = { connected: Wifi, offline: WifiOff, reconnecting: Loader2, connecting: Loader2, synchronizing: Loader2 };
const SAVE_ICON = { saved: Check, saving: Loader2, delayed: TriangleAlert, rejected: TriangleAlert, 'offline-saved-locally': CloudOff, 'read-only': Lock };

/** Two honest indicators: the link to the server, and whether your work is safe. */
export default function StatusPills({ status, localReady }) {
  if (!status) return <Pill testId="connection-status" statusKey="connecting" tone="neutral" icon={Loader2} spin>Connecting</Pill>;
  const { connection, save } = deriveStatus(status, { localReady });
  const spinning = ['reconnecting', 'connecting', 'synchronizing'].includes(connection.key);
  return (
    <div className="flex shrink-0 items-center gap-1 xl:gap-2" role="status" aria-live="polite">
      {/* on a phone: the connection pill only when something is wrong, otherwise the save pill */}
      <Pill phoneHidden={connection.key === 'connected'} testId="connection-status" statusKey={connection.key} tone={connection.tone} icon={CONNECTION_ICON[connection.key] ?? WifiOff} spin={spinning} title={connection.detail}>
        {connection.label}
      </Pill>
      <Pill phoneHidden={connection.key !== 'connected'} testId="save-status" statusKey={save.key} tone={save.tone} icon={SAVE_ICON[save.key] ?? Loader2} spin={save.key === 'saving'} title={save.detail}>
        {save.label}
      </Pill>
    </div>
  );
}
