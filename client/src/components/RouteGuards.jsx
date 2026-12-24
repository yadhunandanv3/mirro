import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { safeReturnTo } from '../lib/format.js';
import { useAuthStore } from '../stores/authStore.js';
import { FullPageSpinner } from './ui/misc.jsx';

/** Signed-in users only. Anonymous visitors are sent to /login and returned here afterwards. */
export function ProtectedRoute() {
  const status = useAuthStore((s) => s.status);
  const location = useLocation();
  if (status === 'loading') return <FullPageSpinner label="Restoring your session" />;
  if (status === 'anonymous') {
    const returnTo = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?returnTo=${encodeURIComponent(returnTo)}`} replace />;
  }
  return <Outlet />;
}

/** Login and register pages: signed-in users go straight to where they were heading. */
export function PublicOnlyRoute() {
  const status = useAuthStore((s) => s.status);
  const { search } = useLocation();
  if (status === 'loading') return <FullPageSpinner label="Loading" />;
  if (status === 'authenticated') return <Navigate to={safeReturnTo(new URLSearchParams(search).get('returnTo')) ?? '/'} replace />;
  return <Outlet />;
}
