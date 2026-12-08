import { describe, expect, it } from 'vitest';
import { PANEL, SLOTS, categoryCss, categorySlot } from '../src/admin/categories';
import { projectPage } from '../src/admin/views';

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
// The chip sits on --panel or --sunk. views.ts builds those two variables from PANEL, so this is the one source;
// the test below proves the rendered stylesheet really uses it.
const PANELS = { light: [PANEL.light.panel, PANEL.light.sunk], dark: [PANEL.dark.panel, PANEL.dark.sunk] } as const;

describe('category palette', () => {
  it('has eight slots with distinct colours', () => {
    expect(SLOTS).toHaveLength(8);
    expect(new Set(SLOTS.map((s) => s.light.fg)).size).toBe(8);
    expect(new Set(SLOTS.map((s) => s.dark.fg)).size).toBe(8);
  });

  for (const mode of ['light', 'dark'] as const) {
    it(`every slot is readable in ${mode} mode: text on tint >= 4.5:1, border on the page panels >= 3:1`, () => {
      for (const s of SLOTS) {
        expect(ratio(s[mode].fg, s[mode].bg), `${s.name} text`).toBeGreaterThanOrEqual(4.5);
        for (const panel of PANELS[mode]) expect(ratio(s[mode].fg, panel), `${s.name} border on ${panel}`).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it('the stylesheet the pages ship defines --panel and --sunk from the same PANEL values', () => {
    const page = String(
      projectPage({
        project: { id: 1, name: 'p', approvals_required: 0, approval_window_min: 30, archived_at: null, created_at: '' } as any,
        holds: [], messages: [], agents: [], todos: [], changes: [], now: '2026-11-18T20:00:00.000Z', nonce: 'n', tz: 'UTC',
        schedule: [], days: [{ value: '2026-11-18', label: 'Today', today: true }], day: { value: '2026-11-18', label: 'Today', today: true },
      }),
    );
    expect(page).toContain(`--panel:${PANEL.light.panel}; --sunk:${PANEL.light.sunk};`);
    expect(page).toContain(`--panel:${PANEL.dark.panel}; --sunk:${PANEL.dark.sunk};`);
  });

  it('the generated CSS defines every slot for light and for dark, and a forced-colours fallback', () => {
    const css = categoryCss();
    for (let i = 0; i < SLOTS.length; i++) expect(css.match(new RegExp(`\\.cat-${i} \\{`, 'g'))).toHaveLength(2);
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain('@media (forced-colors: active)');
  });

  it('names that exist on Object.prototype still get a real slot', () => {
    for (const n of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      for (const g of ['tag', 'from', 'kind', 'by', 'format'] as const) {
        const slot = categorySlot(g, n);
        expect(Number.isInteger(slot), `${g}:${n}`).toBe(true);
        expect(slot).toBeGreaterThanOrEqual(0);
        expect(slot).toBeLessThan(8);
      }
    }
  });

  it('a name always maps to the same slot; pinned tags have their slot; case is ignored', () => {
    expect(categorySlot('tag', 'merge')).toBe(0);
    expect(categorySlot('tag', 'MERGE')).toBe(0);
    const pinned = { merge: 0, 'deploy': 1, 'rollout': 2, report: 3, 'docs': 4, correction: 6 };
    for (const [t, slot] of Object.entries(pinned)) expect(categorySlot('tag', t), t).toBe(slot);
    expect(categorySlot('kind', 'plain')).toBe(5);
    expect(categorySlot('format', 'markdown')).toBe(3);
    expect(new Set(Object.keys(pinned).map((t) => categorySlot('tag', t))).size).toBe(6);
    const s = categorySlot('from', 'ChronoAgent');
    expect(s).toBe(categorySlot('from', 'chronoagent'));
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(8);
    // a hashed name spreads over the slots
    const used = new Set(Array.from({ length: 200 }, (_, i) => categorySlot('tag', `tag-${i}`)));
    expect(used.size).toBe(8);
  });
});
