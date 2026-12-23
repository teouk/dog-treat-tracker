'use client';
import { useSyncExternalStore } from 'react';

/*
 * Whether the window is at Tailwind's `md` width or more: tables above it,
 * cards below. Rendering only the layout in use, rather than hiding the other
 * with CSS, is what keeps the DEPO fields from existing twice.
 */
const QUERY = '(min-width: 48rem)';

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

export function useWide(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => true);
}
