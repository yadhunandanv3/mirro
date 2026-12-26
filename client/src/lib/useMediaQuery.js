import { useSyncExternalStore } from 'react';

/** Subscribes to a CSS media query (for layout decisions that CSS classes alone cannot express, such as how many avatars to render). */
export function useMediaQuery(query) {
  const subscribe = (notify) => {
    const m = window.matchMedia(query);
    m.addEventListener('change', notify);
    return () => m.removeEventListener('change', notify);
  };
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}
