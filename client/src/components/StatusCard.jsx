import { AlertTriangle, CheckCircle2, HelpCircle, Loader2, XCircle } from 'lucide-react';
import { STATE } from '../lib/status.js';

const STYLES = {
  [STATE.UP]: { icon: CheckCircle2, ring: 'ring-emerald-200', badge: 'bg-emerald-50 text-emerald-700', label: 'Operational' },
  [STATE.DEGRADED]: { icon: AlertTriangle, ring: 'ring-amber-200', badge: 'bg-amber-50 text-amber-700', label: 'Degraded' },
  [STATE.DOWN]: { icon: XCircle, ring: 'ring-rose-200', badge: 'bg-rose-50 text-rose-700', label: 'Down' },
  [STATE.UNKNOWN]: { icon: HelpCircle, ring: 'ring-slate-200', badge: 'bg-slate-100 text-slate-600', label: 'Unknown' },
  [STATE.CHECKING]: { icon: Loader2, ring: 'ring-slate-200', badge: 'bg-slate-100 text-slate-600', label: 'Checking' },
};

export default function StatusCard({ card, Icon }) {
  const style = STYLES[card.state] ?? STYLES[STATE.UNKNOWN];
  const StateIcon = style.icon;
  return (
    <section
      data-testid={`status-${card.id}`}
      data-state={card.state}
      className={`rounded-xl bg-white p-5 shadow-sm ring-1 ${style.ring}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
            <Icon size={20} aria-hidden="true" />
          </span>
          <h2 className="text-sm font-semibold text-slate-900">{card.title}</h2>
        </div>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${style.badge}`}>
          <StateIcon size={14} className={card.state === STATE.CHECKING ? 'animate-spin' : ''} aria-hidden="true" />
          {style.label}
        </span>
      </div>
      <p className="mt-3 text-sm text-slate-600">{card.detail}</p>
    </section>
  );
}
