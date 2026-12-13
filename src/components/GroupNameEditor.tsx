'use client';
import { useState } from 'react';
import { IconPencil } from '@/components/Icons';

type Props = {
  groupKey: string;
  name: string;
  /** Shorter form shown in the table (see lib/product-name); `name` is what gets edited. */
  display?: string;
  isOverride: boolean;
  onSaved: (groupKey: string, name: string, isOverride: boolean) => void;
  /** Makes the name open the product's details. The rename pencil stays separate. */
  onOpen?: () => void;
};

/**
 * Inline rename for a product group. Amazon listing titles are long SEO
 * strings, so the derived header is a best guess — this lets it be corrected
 * once and stored, without touching the underlying listing.
 */
export default function GroupNameEditor({ groupKey, name, display, isOverride, onSaved, onOpen }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);

  async function save(next: string | null) {
    setBusy(true);
    try {
      const res = await fetch('/api/groups', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ group_key: groupKey, display_name: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) onSaved(groupKey, next ?? '', !!data.display_name);
    } finally {
      setBusy(false);
      setEditing(false);
    }
  }

  if (editing) {
    return (
      <span className="inline-flex items-center gap-2" onClick={e => e.stopPropagation()}>
        <input
          autoFocus
          value={draft}
          disabled={busy}
          aria-label="Product name"
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') save(draft.trim() || null);
            if (e.key === 'Escape') { setDraft(name); setEditing(false); }
          }}
          className="w-64 rounded-md border border-kraft bg-raised px-2 py-1 text-sm font-semibold text-ink outline-none"
        />
        <button
          onClick={() => save(draft.trim() || null)}
          disabled={busy}
          className="text-xs font-semibold text-kraft hover:underline"
        >
          Save name
        </button>
        {isOverride && (
          <button
            onClick={() => save(null)}
            disabled={busy}
            className="text-xs font-medium text-ink-2 hover:text-ink"
            title="Go back to the name from the shop's catalogue or the listing"
          >
            Reset
          </button>
        )}
      </span>
    );
  }

  return (
    <span className="group/name inline-flex min-w-0 items-center gap-1.5">
      {onOpen ? (
        // Out of the tab order: the SKU beneath is the keyboard route to the same details.
        <button
          type="button"
          tabIndex={-1}
          onClick={onOpen}
          className="truncate text-left font-semibold text-ink transition-colors hover:text-kraft"
          title={display && display !== name ? name : undefined}
        >
          {display || name}
        </button>
      ) : (
        <span className="truncate font-semibold text-ink" title={display && display !== name ? name : undefined}>
          {display || name}
        </span>
      )}
      <button
        onClick={e => { e.stopPropagation(); setDraft(name); setEditing(true); }}
        className="shrink-0 rounded p-0.5 text-ink-3 opacity-0 transition-opacity hover:text-kraft focus:opacity-100 group-hover/name:opacity-100"
        aria-label={`Rename ${name}`}
        title="Rename product"
      >
        <IconPencil size={14} />
      </button>
    </span>
  );
}
