import { create } from 'zustand';
import { api } from '../lib/api.js';

const LAST_KEY = 'mirro_last_workspace'; // a harmless UI preference (a workspace id), not a credential

/** Workspaces the signed-in user belongs to. Shared by the sidebar, the switcher and the dialogs. */
export const useWorkspaceStore = create((set, get) => ({
  workspaces: [],
  loaded: false,
  error: null,
  load: async () => {
    try {
      const { workspaces } = await api('/api/workspaces');
      set({ workspaces, loaded: true, error: null });
      return workspaces;
    } catch (error) {
      set({ error, loaded: true });
      return [];
    }
  },
  reset: () => set({ workspaces: [], loaded: false, error: null }),
  /** Where "Home" should go: the last used workspace if it still exists, otherwise the first one. */
  defaultId: () => {
    const { workspaces } = get();
    let last = null;
    try {
      last = localStorage.getItem(LAST_KEY);
    } catch {
      last = null;
    }
    return workspaces.find((w) => w.id === last)?.id ?? workspaces[0]?.id ?? null;
  },
  remember: (id) => {
    try {
      localStorage.setItem(LAST_KEY, id);
    } catch {
      // storage may be unavailable; the preference is optional
    }
  },
}));
