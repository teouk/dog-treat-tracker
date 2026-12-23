import type { SVGProps } from 'react';

/**
 * The app's icon set: 24-unit grid, 1.75 stroke, currentColor. Kept in one
 * file so every surface uses the same line weight.
 */
type P = SVGProps<SVGSVGElement> & { size?: number };

function Base({ size = 16, children, ...rest }: P & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const IconRefresh = (p: P) => (
  <Base {...p}><path d="M20 11a8 8 0 0 0-14.6-4.5L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.6 4.5L20 16" /><path d="M20 20v-4h-4" /></Base>
);
export const IconLayers = (p: P) => (
  <Base {...p}><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 13 9 5 9-5" /></Base>
);
export const IconChevron = (p: P) => (
  <Base {...p}><path d="m9 6 6 6-6 6" /></Base>
);
export const IconChevronDown = (p: P) => (
  <Base {...p}><path d="m6 9 6 6 6-6" /></Base>
);
export const IconSearch = (p: P) => (
  <Base {...p}><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></Base>
);
export const IconSettings = (p: P) => (
  <Base {...p}>
    <path d="M4 7h10" /><path d="M18 7h2" /><circle cx="16" cy="7" r="2" />
    <path d="M4 17h4" /><path d="M12 17h8" /><circle cx="10" cy="17" r="2" />
  </Base>
);
export const IconSun = (p: P) => (
  <Base {...p}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></Base>
);
export const IconMoon = (p: P) => (
  <Base {...p}><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" /></Base>
);
export const IconSignOut = (p: P) => (
  <Base {...p}><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" /><path d="M10 16l-4-4 4-4" /><path d="M6 12h10" /></Base>
);
export const IconPlus = (p: P) => (
  <Base {...p}><path d="M12 5v14M5 12h14" /></Base>
);
export const IconMinus = (p: P) => (
  <Base {...p}><path d="M5 12h14" /></Base>
);
export const IconCheck = (p: P) => (
  <Base {...p}><path d="m5 12.5 4.5 4.5L19 7.5" /></Base>
);
export const IconX = (p: P) => (
  <Base {...p}><path d="M6 6l12 12M18 6 6 18" /></Base>
);
export const IconAlert = (p: P) => (
  <Base {...p}><path d="M12 3.5 2.5 20h19L12 3.5Z" /><path d="M12 10v4.5" /><path d="M12 17.5v.01" /></Base>
);
export const IconPallet = (p: P) => (
  <Base {...p}><rect x="4" y="4" width="7" height="7" rx="1" /><rect x="13" y="4" width="7" height="7" rx="1" /><path d="M3 14h18" /><path d="M5 14v5M12 14v5M19 14v5" /><path d="M3 19h18" /></Base>
);
export const IconReceipt = (p: P) => (
  <Base {...p}><path d="M5 3v18l2.5-1.5L10 21l2-1.5 2 1.5 2.5-1.5L19 21V3l-2.5 1.5L14 3l-2 1.5L10 3 7.5 4.5z" /><path d="M9 9.5h6M9 13.5h6" /></Base>
);
export const IconTransfer = (p: P) => (
  <Base {...p}><path d="M3 7h13" /><path d="m12 3 4 4-4 4" /><path d="M21 17H8" /><path d="m12 13-4 4 4 4" /></Base>
);
export const IconPencil = (p: P) => (
  <Base {...p}><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></Base>
);
export const IconSortAsc = (p: P) => (
  <Base {...p}><path d="M12 19V5" /><path d="m7 10 5-5 5 5" /></Base>
);
export const IconSortDesc = (p: P) => (
  <Base {...p}><path d="M12 5v14" /><path d="m7 14 5 5 5-5" /></Base>
);
export const IconExpand = (p: P) => (
  <Base {...p}><path d="m7 9 5-5 5 5" /><path d="m7 15 5 5 5-5" /></Base>
);
export const IconCollapse = (p: P) => (
  <Base {...p}><path d="m7 4 5 5 5-5" /><path d="m7 20 5-5 5 5" /></Base>
);
export const IconLink = (p: P) => (
  <Base {...p}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></Base>
);
export const IconClock = (p: P) => (
  <Base {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></Base>
);

export const IconExternal = (p: P) => (
  <Base {...p}><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" /></Base>
);

export const IconUndo = (p: P) => (
  <Base {...p}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></Base>
);

export const IconEyeOff = (p: P) => (
  <Base {...p}>
    <path d="M3 3l18 18" /><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
    <path d="M9.9 5.1A10 10 0 0 1 12 5c5 0 9 4.5 10 7a13 13 0 0 1-2.4 3.4" />
    <path d="M6.6 6.6C4.3 8 2.6 10.2 2 12c1 2.5 5 7 10 7a9.7 9.7 0 0 0 5.4-1.6" />
  </Base>
);

/** Indeterminate progress ring, for in-flight syncs and saves. */
export function Spinner({ size = 14, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={`spin ${className}`} aria-hidden>
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
export const IconCopy = (p: P) => (
  <Base {...p}><rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" /></Base>
);
export const IconClipboardCheck = (p: P) => (
  <Base {...p}><rect x="5" y="4.5" width="14" height="16" rx="2" /><path d="M9 4.5V3.5h6v1" /><path d="m9 13 2 2 4-4.5" /></Base>
);
