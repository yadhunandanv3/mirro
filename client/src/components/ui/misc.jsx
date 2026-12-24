import { AlertCircle, CheckCircle2, Info, Loader2, X } from 'lucide-react';
import { useToastStore } from '../../stores/toastStore.js';
import { ROLE_LABELS, initials } from '../../lib/format.js';

export function Spinner({ label = 'Loading', className = '' }) {
  return (
    <div role="status" className={`flex items-center justify-center gap-2 text-sm text-slate-500 ${className}`}>
      <Loader2 size={18} className="animate-spin text-indigo-600" aria-hidden="true" />
      <span>{label}…</span>
    </div>
  );
}

export function FullPageSpinner({ label }) {
  return (
    <div className="flex h-full min-h-screen items-center justify-center bg-slate-50">
      <Spinner label={label} />
    </div>
  );
}

const ROLE_STYLES = {
  owner: 'bg-indigo-50 text-indigo-700 ring-indigo-200',
  editor: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  commenter: 'bg-amber-50 text-amber-700 ring-amber-200',
  viewer: 'bg-slate-100 text-slate-600 ring-slate-200',
};

export function RoleBadge({ role, className = '' }) {
  return (
    <span data-testid="role-badge" data-role={role} className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${ROLE_STYLES[role] ?? ROLE_STYLES.viewer} ${className}`}>
      {ROLE_LABELS[role] ?? role}
    </span>
  );
}

export function Avatar({ name, color = '#4F46E5', size = 32 }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 select-none items-center justify-center rounded-full font-medium text-white"
      style={{ width: size, height: size, backgroundColor: color, fontSize: size * 0.4 }}
    >
      {initials(name)}
    </span>
  );
}

/** Mirro mark: two offset rounded squares, as if a board and its reflection. */
export function Logo({ size = 28, withText = true, className = '' }) {
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="6" fill="#4F46E5" />
        <rect x="10" y="10" width="20" height="20" rx="6" fill="#4F46E5" fillOpacity="0.22" stroke="#4F46E5" strokeWidth="2" />
      </svg>
      {withText && <span className="text-lg font-semibold tracking-tight text-slate-900">Mirro</span>}
    </span>
  );
}

export function EmptyState({ icon: Icon, title, children, action }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-14 text-center">
      {Icon && (
        <span className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
          <Icon size={24} aria-hidden="true" />
        </span>
      )}
      <h2 className="text-base font-semibold text-slate-900">{title}</h2>
      <p className="mt-1.5 max-w-sm text-sm text-slate-500">{children}</p>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = 'Something went wrong', error, onRetry }) {
  return (
    <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 px-6 py-8 text-center">
      <AlertCircle className="mx-auto text-rose-500" size={28} aria-hidden="true" />
      <h2 className="mt-3 text-base font-semibold text-rose-900">{title}</h2>
      <p className="mt-1 text-sm text-rose-700">{error?.message ?? 'Please try again.'}</p>
      {onRetry && (
        <button type="button" onClick={onRetry} className="mt-4 rounded-lg bg-white px-3 py-1.5 text-sm font-medium text-rose-700 shadow-sm ring-1 ring-rose-200 hover:bg-rose-100">
          Try again
        </button>
      )}
    </div>
  );
}

const TOAST_ICONS = { success: CheckCircle2, error: AlertCircle, info: Info };
const TOAST_COLORS = { success: 'text-emerald-500', error: 'text-rose-500', info: 'text-indigo-500' };

export function Toaster() {
  const { toasts, dismiss } = useToastStore();
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {toasts.map((t) => {
        const Icon = TOAST_ICONS[t.kind] ?? Info;
        return (
          <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'} className="pointer-events-auto flex items-start gap-3 rounded-xl bg-white p-3.5 text-sm text-slate-700 shadow-lg ring-1 ring-slate-200">
            <Icon size={18} className={`mt-0.5 shrink-0 ${TOAST_COLORS[t.kind]}`} aria-hidden="true" />
            <p className="flex-1">{t.message}</p>
            <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss notification" className="text-slate-400 hover:text-slate-600">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
