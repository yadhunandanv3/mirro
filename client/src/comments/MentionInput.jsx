import { useEffect, useMemo, useRef, useState } from 'react';
import { MAX_MENTIONS, findMentions } from '@mirro/shared/comments';
import { Avatar } from '../components/ui/misc.jsx';

/** Turn a stored body (with tokens) into what the person edits: `@Name` text plus the list of people those names stand for. */
export function toEditable(body, users = {}) {
  const mentions = {};
  let out = '';
  let at = 0;
  for (const m of findMentions(body ?? '')) {
    out += body.slice(at, m.start);
    const name = users[m.userId]?.name ?? m.name;
    out += `@${name}`;
    mentions[name] = m.userId;
    at = m.end;
  }
  return { text: out + (body ?? '').slice(at), mentions };
}

/** The reverse, at send time: `@Name` of a person that was picked from the list becomes a structured token. Typed look-alikes stay plain text. */
export function toStored(text, mentions) {
  let body = text;
  let used = 0;
  for (const name of Object.keys(mentions).sort((a, b) => b.length - a.length)) {
    if (used >= MAX_MENTIONS) break;
    const re = new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu');
    if (re.test(body)) {
      body = body.replace(re, `@[${name.replace(/[[\]\n]/g, ' ')}](user:${mentions[name]})`);
      used++;
    }
  }
  return body;
}

/**
 * A textarea with @mention autocomplete. Typing `@` plus letters opens a list of board members (name and initials); Up, Down,
 * Enter or Tab choose, Escape closes. The person is remembered by id, so the stored comment holds a structured mention while the
 * box shows a readable `@Name`. The server re-checks every mention against the real membership.
 */
export default function MentionInput({ value, mentions, onChange, members = [], selfId, placeholder, rows = 3, disabled, testId = 'comment-input', onSubmit, autoFocus }) {
  const ref = useRef(null);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(null);

  const query = useMemo(() => {
    const before = value.slice(0, caret);
    const m = /(?:^|[\s(])@([^@\n]{0,30})$/u.exec(before);
    return m ? { text: m[1].trimStart(), start: before.length - m[1].length - 1 } : null;
  }, [value, caret]);
  const options = useMemo(() => {
    if (!query || dismissed === query.start) return [];
    const q = query.text.toLowerCase();
    return members.filter((p) => p.userId !== selfId && p.name.toLowerCase().includes(q)).slice(0, 6);
  }, [query, members, selfId, dismissed]);
  useEffect(() => setIndex(0), [query?.text]);

  const pick = (p) => {
    const next = `${value.slice(0, query.start)}@${p.name} ${value.slice(caret)}`;
    onChange(next, { ...mentions, [p.name]: p.userId });
    const pos = query.start + p.name.length + 2;
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  };

  const onKeyDown = (e) => {
    if (options.length) {
      if (e.key === 'ArrowDown') (e.preventDefault(), setIndex((i) => (i + 1) % options.length));
      else if (e.key === 'ArrowUp') (e.preventDefault(), setIndex((i) => (i - 1 + options.length) % options.length));
      else if (e.key === 'Enter' || e.key === 'Tab') (e.preventDefault(), pick(options[index]));
      else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), setDismissed(query.start));
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.preventDefault(), onSubmit?.());
  };

  return (
    <div className="relative">
      <textarea
        ref={ref}
        value={value}
        rows={rows}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label={placeholder}
        aria-autocomplete="list"
        aria-expanded={options.length > 0}
        data-testid={testId}
        onChange={(e) => {
          setCaret(e.target.selectionStart);
          setDismissed(null);
          onChange(e.target.value, mentions);
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => setCaret(e.target.selectionStart)}
        onClick={(e) => setCaret(e.target.selectionStart)}
        className="w-full resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-2 focus:outline-indigo-500/30 disabled:bg-slate-50"
      />
      {options.length > 0 && (
        <ul role="listbox" data-testid="mention-list" className="absolute left-0 top-full z-40 mt-1 max-h-56 w-full overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-lg">
          {options.map((p, i) => (
            <li key={p.userId} role="option" aria-selected={i === index} data-testid="mention-option" data-user-id={p.userId}>
              <button type="button" onMouseDown={(e) => (e.preventDefault(), pick(p))} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm ${i === index ? 'bg-indigo-50 text-indigo-900' : 'text-slate-700 hover:bg-slate-50'}`}>
                <Avatar name={p.name} color={p.color} size={22} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="text-xs text-slate-400">{p.role}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
