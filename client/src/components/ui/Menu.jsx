import { useEffect, useId, useRef, useState } from 'react';

/**
 * Dropdown menu button. `trigger(props)` renders the button; `items` are { label, icon, onSelect, danger, disabled }
 * or { separator: true } or { heading: 'text' }. Closes on outside click, Escape and selection; arrow keys move.
 */
export default function Menu({ trigger, items, align = 'right', label }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => !root.current?.contains(e.target) && setOpen(false);
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        root.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    root.current?.querySelector('[role="menuitem"]:not([disabled])')?.focus();
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onMenuKey = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [...root.current.querySelectorAll('[role="menuitem"]:not([disabled])')];
    const i = all.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (i + 1) % all.length : (i - 1 + all.length) % all.length;
    all[next]?.focus();
  };

  return (
    <div ref={root} className="relative">
      {trigger({ onClick: () => setOpen((o) => !o), 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': open ? menuId : undefined, 'aria-label': label })}
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          className={`absolute z-40 mt-2 min-w-52 rounded-xl bg-white py-1.5 shadow-lg ring-1 ring-slate-200 ${align === 'right' ? 'right-0' : 'left-0'}`}
        >
          {items.map((item, i) => {
            if (item.separator) return <div key={`s${i}`} role="separator" className="my-1.5 border-t border-slate-100" />;
            if (item.heading) {
              return (
                <div key={`h${i}`} className="px-3.5 pb-1 pt-1.5 text-xs font-medium uppercase tracking-wide text-slate-400">
                  {item.heading}
                </div>
              );
            }
            const Icon = item.icon;
            return (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onSelect?.();
                }}
                className={`flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${
                  item.danger ? 'text-rose-600 hover:bg-rose-50 focus:bg-rose-50' : 'text-slate-700 hover:bg-slate-50 focus:bg-slate-50'
                }`}
              >
                {Icon && <Icon size={16} aria-hidden="true" />}
                {item.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
