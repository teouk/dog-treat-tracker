'use client';
import { useCallback, useSyncExternalStore } from 'react';
import { IconMoon, IconSun } from '@/components/Icons';

/**
 * The theme lives on <html> (set by the inline script in layout.tsx before
 * paint). Reading it with useSyncExternalStore keeps React in step with that
 * external DOM state without a setState-in-effect round trip, which was
 * rendering the wrong icon on the first frame.
 */
function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

const getSnapshot = () => document.documentElement.classList.contains('dark');
// Dark is the server-rendered default (see layout.tsx).
const getServerSnapshot = () => true;

export default function ThemeToggle() {
  const dark = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const toggle = useCallback(() => {
    const next = !document.documentElement.classList.contains('dark');
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      // Private mode or blocked storage — the toggle still applies for this session.
    }
  }, []);

  const label = dark ? 'Switch to light theme' : 'Switch to dark theme';
  return (
    <button
      onClick={toggle}
      className="grid h-9 w-9 place-items-center rounded-md text-ink-2 transition-colors hover:bg-raised hover:text-ink"
      title={label}
      aria-label={label}
    >
      {dark ? <IconSun size={18} /> : <IconMoon size={18} />}
    </button>
  );
}
