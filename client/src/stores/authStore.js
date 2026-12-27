import { create } from 'zustand';
import { discardEarlySocket } from '../realtime/earlySocket.js';

/**
 * In-memory session. The access token lives ONLY here: it is never written to localStorage, sessionStorage,
 * cookies or a URL. A page reload clears it; the HttpOnly refresh cookie then restores the session.
 * status: 'loading' (restoring) | 'authenticated' | 'anonymous'
 */
export const useAuthStore = create((set) => ({
  status: 'loading',
  user: null,
  accessToken: null,
  // Counts sign-ins and sign-outs. A refresh remembers the number it started under and is only applied if it is still the same, so an
  // answer that arrives after a logout (or another sign-in) can never bring the old session back.
  epoch: 0,
  setSession: ({ user, accessToken }) => set((s) => ({ status: 'authenticated', user, accessToken, epoch: s.epoch + 1 })),
  clear: () => {
    discardEarlySocket(); // a realtime connection opened for the ended session is closed with it
    set((s) => ({ status: 'anonymous', user: null, accessToken: null, epoch: s.epoch + 1 }));
  },
  /** Applies the result of a refresh that started under `epoch`. Returns false (and changes nothing) when the session changed meanwhile. */
  applyRefresh: (epoch, { user, accessToken }) => {
    if (useAuthStore.getState().epoch !== epoch) return false;
    set({ status: 'authenticated', user, accessToken });
    return true;
  },
}));
