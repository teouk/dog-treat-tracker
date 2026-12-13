/** The shelf box a SKU lives in, as written on the box: #Y33. */
export default function BoxBadge({ box, className = '' }: { box: string | null | undefined; className?: string }) {
  if (!box) return null;
  return (
    <span
      title={`Box ${box}`}
      className={`inline-flex shrink-0 items-center rounded border border-line bg-sunken px-1 font-mono text-[11px] font-semibold leading-4 text-ink-2 ${className}`}
    >
      #{box}
    </span>
  );
}

/** A family's boxes: one badge when they share a box, else a short note. */
export function boxesOf(items: Array<{ box_no: string | null }>): string[] {
  return [...new Set(items.map(i => i.box_no).filter((b): b is string => !!b))];
}
