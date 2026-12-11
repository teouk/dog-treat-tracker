/**
 * Display names for the Inventory table.
 *
 * Many listing titles open with the same Amazon SEO filler — "100% All-Natural",
 * "All Natural Dog Chew – …" — so a column of them reads as one long repeat
 * and the words that tell products apart ("Beef Collagen Sticks", "Lamb Lung")
 * sit halfway along. This trims that opening for display only: the stored
 * name, search and renaming all keep the full title.
 */

// Only "Natural" introduced by "100%" or "All" counts as filler; a product that
// is simply called "Natural …" keeps its name. An optional "Dog Chew(s)" and
// any separator after the filler go with it.
const FILLER =
  /^\s*(?:100\s*%\s*(?:all[\s-]*)?natural|all[\s-]*natural)(?:\s+dog\s+chews?)?\b[\s,:;|–—-]*/i;

export function displayName(full: string): string {
  const name = full ?? '';
  const match = FILLER.exec(name);
  if (!match) return name;

  const rest = name.slice(match[0].length).trim();
  // Too little left to identify the product: keep the title as it is.
  if (rest.split(/\s+/).filter(Boolean).length < 2) return name;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
