import { create } from 'zustand';

/**
 * In-memory session. The access token lives ONLY here: it is never written to localStorage, sessionStorage,
 * cookies or a URL. A page reload clears it; the HttpOnly refresh cookie then restores the session.
 * status: 'loading' (restoring) | 'authenticated' | 'anonymous'
 */
export const useAuthStore = create((set) => ({
  status: 'loading',
  user: null,
  accessToken: null,
  setSession: ({ user, accessToken }) => set({ status: 'authenticated', user, accessToken }),
  clear: () => set({ status: 'anonymous', user: null, accessToken: null }),
}));
