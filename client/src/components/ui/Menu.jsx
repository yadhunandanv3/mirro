import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const MARGIN = 8; // minimum distance between the menu and the viewport edge
const GAP = 6; // distance between the trigger and the menu

// Only one menu is open at a time: opening one closes the previous one.
let closeActive = null;

/**
 * Where the menu goes: below the trigger (flipped above when there is more room above), aligned to the trigger's right or left edge,
 * then clamped into the viewport. If the menu is taller than the room it gets a maximum height and scrolls.
 * Pure function so it can be unit-tested.
 */
export function placeMenu(trigger, size, viewport, align = 'right') {
  const spaceBelow = viewport.height - trigger.bottom - GAP - MARGIN;
  const spaceAbove = trigger.top - GAP - MARGIN;
  const below = size.height <= spaceBelow || spaceBelow >= spaceAbove;
  const room = below ? spaceBelow : spaceAbove;
  const height = Math.min(size.height, Math.max(room, 96));
  const top = below ? trigger.bottom + GAP : trigger.top - GAP - height;
  let left = align === 'right' ? trigger.right - size.width : trigger.left;
  left = Math.max(MARGIN, Math.min(left, viewport.width - size.width - MARGIN));
  return { top: Math.max(MARGIN, top), left, maxHeight: Math.max(room, 96), flipped: !below };
}

/**
 * Dropdown menu button. `trigger(props)` renders the button; `items` are { label, icon, onSelect, danger, disabled, testId }
 * or { separator: true } or { heading: 'text' }.
 *
 * The menu is rendered in a portal on document.body with fixed positioning, so no ancestor's `overflow: hidden`, transform or stacking
 * context can clip it (a board card clips its thumbnail's rounded corners). It is anchored to the trigger, flips upward near the bottom
 * of the screen, stays inside the viewport, follows the trigger while the page scrolls or resizes, and closes on outside click, Escape,
 * Tab and selection. Arrow keys, Home and End move between items; focus returns to the trigger on Escape and after a selection.
 */
export default function Menu({ trigger, items, align = 'right', label }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const root = useRef(null);
  const panel = useRef(null);
  const menuId = useId();

  const close = useCallback(() => setOpen(false), []);
  const triggerButton = () => root.current?.querySelector('button');

  const reposition = useCallback(() => {
    const t = triggerButton();
    const p = panel.current;
    if (!t || !p) return;
    const r = t.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return setOpen(false); // the trigger scrolled out of sight
    // measure the natural size without a height limit, then place
    p.style.maxHeight = 'none';
    const size = { width: p.offsetWidth, height: p.scrollHeight };
    setPos(placeMenu(r, size, { width: window.innerWidth, height: window.innerHeight }, align));
  }, [align]);

  useLayoutEffect(() => {
    if (open) reposition();
    else setPos(null);
  }, [open, reposition, items.length]);

  useEffect(() => {
    if (!open) return undefined;
    closeActive?.();
    closeActive = close;
    const onDown = (e) => {
      if (root.current?.contains(e.target) || panel.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerButton()?.focus();
      } else if (e.key === 'Tab') setOpen(false);
    };
    let frame = 0;
    const onMove = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reposition);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true); // capture: scrolling in any container moves the trigger
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
      cancelAnimationFrame(frame);
      if (closeActive === close) closeActive = null;
    };
  }, [open, reposition, close]);

  // focus the first item once the menu has been placed (a hidden element cannot take focus)
  const focused = useRef(false);
  useEffect(() => {
    if (!open) focused.current = false;
    else if (pos && !focused.current) {
      focused.current = true;
      panel.current?.querySelector('[role="menuitem"]:not([disabled])')?.focus();
    }
  }, [open, pos]);

  const onMenuKey = (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const all = [...panel.current.querySelectorAll('[role="menuitem"]:not([disabled])')];
    if (!all.length) return;
    const i = all.indexOf(document.activeElement);
    let next = 0;
    if (e.key === 'ArrowDown') next = (i + 1) % all.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + all.length) % all.length;
    else if (e.key === 'End') next = all.length - 1;
    all[next]?.focus();
  };

  return (
    <div ref={root} className="relative">
      {trigger({ onClick: () => setOpen((o) => !o), 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': open ? menuId : undefined, 'aria-label': label })}
      {open &&
        createPortal(
          <div
            ref={panel}
            id={menuId}
            role="menu"
            aria-label={label}
            data-testid="menu-panel"
            onKeyDown={onMenuKey}
            // events of a portal bubble through React's tree to the card or header that contains the trigger; a menu click must never open the card
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            style={pos ? { position: 'fixed', top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { position: 'fixed', top: 0, left: 0, visibility: 'hidden' }}
            className="z-[60] min-w-52 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl bg-white py-1.5 shadow-lg ring-1 ring-slate-200"
          >
            {items.map((item, i) => {
              if (item.separator) return <div key={`s${i}`} role="separator" className="my-1.5 border-t border-slate-100" />;
              if (item.heading) {
                return (
                  <div key={`h${i}`} role="presentation" className="px-3.5 pb-1 pt-1.5 text-xs font-medium uppercase tracking-wide text-slate-400">
                    {item.heading}
                  </div>
                );
              }
              if (item.info) {
                return (
                  <div key={`i${i}`} role="presentation" data-testid={item.testId} className="px-3.5 py-1.5 text-xs text-slate-500">
                    {item.info}
                  </div>
                );
              }
              const Icon = item.icon;
              return (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  data-testid={item.testId}
                  disabled={item.disabled}
                  onClick={() => {
                    setOpen(false);
                    triggerButton()?.focus(); // a dialog opened by the action remembers the trigger, not a menu item that is about to disappear
                    item.onSelect?.();
                  }}
                  className={`flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${
                    item.danger ? 'text-rose-600 hover:bg-rose-50 focus:bg-rose-50' : 'text-slate-700 hover:bg-slate-50 focus:bg-slate-50'
                  }`}
                >
                  {Icon && <Icon size={16} aria-hidden="true" />}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.badge ? <span className="rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold text-white">{item.badge}</span> : null}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}
