import { LinkIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Logo, Spinner } from '../components/ui/misc.jsx';
import { api } from '../lib/api.js';
import { ROLE_LABELS } from '../lib/format.js';
import { toast } from '../stores/toastStore.js';

const MESSAGES = {
  invalid_link: 'This invitation link is not valid. Check that you copied the whole link.',
  link_expired: 'This invitation link has expired. Ask the board owner for a new one.',
  link_revoked: 'This invitation link was revoked by the board owner. Ask them for a new one.',
};

/** Accepts an invitation. Only reachable when signed in: anonymous visitors are sent to /login and returned here. */
export default function JoinPage() {
  const { token } = useParams();
  const navigate = useNavigate();
  const started = useRef(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice in development; redeeming once is enough
    started.current = true;
    api(`/api/share/${encodeURIComponent(token)}/redeem`, { method: 'POST' })
      .then((res) => {
        toast.success(res.changed ? `You joined “${res.boardTitle}” as ${ROLE_LABELS[res.role].toLowerCase()}` : `You already have ${ROLE_LABELS[res.role].toLowerCase()} access to “${res.boardTitle}”`);
        navigate(`/board/${res.boardId}`, { replace: true });
      })
      .catch((err) => setError(err));
  }, [token, navigate]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-8 bg-slate-50 px-4">
      <Logo size={34} />
      <div className="w-full max-w-md rounded-2xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
        {error ? (
          <div role="alert">
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-rose-50 text-rose-600">
              <LinkIcon size={24} aria-hidden="true" />
            </span>
            <h1 className="mt-4 text-lg font-semibold text-slate-900">Can't open this invitation</h1>
            <p className="mt-2 text-sm text-slate-600">{MESSAGES[error.code] ?? error.message}</p>
            <Link to="/" className="mt-6 inline-flex h-10 items-center rounded-lg bg-indigo-600 px-4 text-sm font-medium text-white hover:bg-indigo-700">
              Go to dashboard
            </Link>
          </div>
        ) : (
          <>
            <h1 className="text-lg font-semibold text-slate-900">Joining board</h1>
            <Spinner label="Checking your invitation" className="mt-4" />
          </>
        )}
      </div>
    </div>
  );
}
