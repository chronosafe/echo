// Category colours for the admin lists: a tag, a message sender or kind, a to-do's author, a document's format.
// They are separate from the six state tones (stop, wait, defer, go, info, off): a state is a round badge with a dot
// and may colour a row's left edge; a category is a square-cornered chip that always prints its label ("Tag: merge",
// "From: Alice") and never touches the row edge. Colour is never the only signal.
//
// No colour is stored anywhere. A name maps to one of eight slots: a pinned slot for the names that have one, else a
// stable hash of the name. The palette lives here so one test can check its contrast in light and dark.

/** The admin stylesheet's panel colours (views.ts builds --panel and --sunk from these); chip borders are judged against them. */
export const PANEL = { light: { panel: '#ffffff', sunk: '#f4f6f8' }, dark: { panel: '#1a222a', sunk: '#151c23' } } as const;

export type Slot = { name: string; light: { fg: string; bg: string }; dark: { fg: string; bg: string } };

export const SLOTS: Slot[] = [
  { name: 'blue', light: { fg: '#1b5fb4', bg: '#e1ecfa' }, dark: { fg: '#8ab8f0', bg: '#17283d' } },
  { name: 'magenta', light: { fg: '#9c2a74', bg: '#f8e4f0' }, dark: { fg: '#f0a0d4', bg: '#3a1c30' } },
  { name: 'brown', light: { fg: '#7a4a12', bg: '#f3e8d8' }, dark: { fg: '#e0b27a', bg: '#35280f' } },
  { name: 'olive', light: { fg: '#566b0b', bg: '#eaf0d2' }, dark: { fg: '#c4d86a', bg: '#2a3010' } },
  { name: 'indigo', light: { fg: '#3d3fa8', bg: '#e5e6f8' }, dark: { fg: '#aab0f5', bg: '#20224a' } },
  { name: 'cyan', light: { fg: '#0a6a96', bg: '#dcf0f9' }, dark: { fg: '#6fd0f0', bg: '#12303c' } },
  { name: 'rose', light: { fg: '#b02a52', bg: '#fae3ea' }, dark: { fg: '#f5a0b8', bg: '#3c1d27' } },
  { name: 'plum', light: { fg: '#6b4f7a', bg: '#efe8f3' }, dark: { fg: '#d0b4e0', bg: '#2e2236' } },
];

export type Group = 'tag' | 'from' | 'kind' | 'by' | 'format';

/** Slots fixed for the names that matter. Anything else is hashed. */
const PINNED: Record<Group, Record<string, number>> = {
  tag: { merge: 0, 'deploy': 1, 'rollout': 2, report: 3, 'docs': 4, correction: 6 },
  kind: { plain: 5, hold: 6, approval_request: 0, system: 7, event: 5 },
  format: { json: 4, markdown: 3 },
  from: {},
  by: {},
};

/** FNV-1a, 32 bit: small, stable, no dependencies. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The slot (0-7) of a category value. Case does not matter for senders or authors. */
export function categorySlot(group: Group, value: string): number {
  const key = value.toLowerCase();
  const pinned = Object.hasOwn(PINNED[group], key) ? PINNED[group][key] : undefined;
  return pinned !== undefined ? pinned : hash(`${group}:${key}`) % SLOTS.length;
}

const GROUP_LABEL: Record<Group, string> = { tag: 'Tag', from: 'From', kind: 'Kind', by: 'By', format: 'Format' };
export const groupLabel = (g: Group): string => GROUP_LABEL[g];

/** The CSS for the chips: slot variables for light and dark, the chip shape, and a forced-colours fallback. */
export function categoryCss(): string {
  const vars = (mode: 'light' | 'dark') => SLOTS.map((s, i) => `.cat-${i} { --cat-fg:${s[mode].fg}; --cat-bg:${s[mode].bg}; }`).join('\n');
  return `
/* category chips: square-cornered, always labelled; state badges are round pills */
${vars('light')}
@media (prefers-color-scheme: dark) {
${vars('dark')}
}
.chip { display: inline-flex; align-items: center; gap: 4px; padding: 0 8px 0 6px; border-radius: 4px; font-size: 13px; font-weight: 600; line-height: 20px;
  background: var(--cat-bg); color: var(--cat-fg); border: 1px solid var(--cat-fg); border-left-width: 5px; white-space: nowrap; vertical-align: 1px; text-decoration: none; }
.chip .k { font-weight: 500; }
.chip .n { font-weight: 500; margin-left: 2px; }
a.chip:hover { text-decoration: underline; }
.chip.on { outline: 2px solid var(--cat-fg); outline-offset: 1px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 0; }
.chips > .lead { font-size: 13px; font-weight: 600; color: var(--mut); margin-right: 2px; }
@media (forced-colors: active) { .chip { background: Canvas; color: CanvasText; border-color: ButtonBorder; } .chip.on { outline-color: Highlight; } }
`;
}
