import { SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { addEvent, archivePast, cancelEvent } from '../src/domain/calendar';
import { changesSince } from '../src/domain/changelog';
import { DEFAULT_ZONE, localDate } from '../src/admin/localtime';
import { seed, testCtx } from './helpers';

const ORIGIN = 'https://echo.test';
const ctx = testCtx();
let ip = 160;
const admin = { kind: 'admin' } as const;

async function sessionCookie(): Promise<string> {
  const res = await SELF.fetch(`${ORIGIN}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': `10.2.0.${++ip}` },
    body: new URLSearchParams({ password: 'correct horse' }),
  });
  return res.headers.get('set-cookie')!.split(';')[0]!;
}
const get = (path: string, cookie: string) => SELF.fetch(`${ORIGIN}${path}`, { redirect: 'manual', headers: { cookie } });
const post = (path: string, cookie: string, form: Record<string, string> = {}, referer?: string) =>
  SELF.fetch(`${ORIGIN}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', cookie, ...(referer ? { referer } : {}) },
    body: new URLSearchParams(form),
  });

let s: Awaited<ReturnType<typeof seed>>;
let cookie: string;
let P: string;
const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * HOUR).toISOString();

beforeEach(async () => {
  ctx.setNow(new Date().toISOString());
  s = await seed(ctx);
  cookie = await sessionCookie();
  P = `/admin/p/${s.project.id}`;
});

const TITLES = ['PastPlain', 'FuturePlain', 'CancelledPlain', 'OldMerged'];
const shown = (page: string) => TITLES.filter((t) => page.includes(`>${t}`)).sort();
const add = (title: string, h: number, extra: object = {}) => addEvent(ctx, admin, { projectId: s.project.id, title, startsAt: at(h), ...extra });

async function fill() {
  await add('PastPlain', -72, { tags: ['report'] });
  await add('FuturePlain', 48, { tags: ['merge', 'report'] });
  const cp = await add('CancelledPlain', 24, { tags: ['merge'] });
  await cancelEvent(ctx, admin, cp.id);
  const om = await add('OldMerged', -96, { kind: 'merge', repo: 'acme/app', pr: 21, tags: ['merge'] });
  await ctx.db.prepare(`UPDATE events SET merged_at = ?, merged_by = 'x' WHERE id = ?`).bind(at(-95), om.id).run();
}
const idOf = async (title: string) => (await ctx.db.prepare(`SELECT id FROM events WHERE title = ?`).bind(title).first<{ id: number }>())!.id;

describe('admin calendar: views and tag filter', () => {
  it('Upcoming is the default, All adds past and closed, Archived shows only archived', async () => {
    await fill();
    expect(shown(await (await get(`${P}/calendar`, cookie)).text())).toEqual(['FuturePlain']);
    expect(shown(await (await get(`${P}/calendar?show=all`, cookie)).text())).toEqual([...TITLES].sort());
    await archivePast(ctx, admin, s.project.id, at(-48));
    const upcoming = await (await get(`${P}/calendar`, cookie)).text();
    expect(shown(upcoming)).toEqual(['FuturePlain']);
    expect(upcoming).toContain('Archived (2)');
    expect(shown(await (await get(`${P}/calendar?show=all`, cookie)).text())).toEqual(['CancelledPlain', 'FuturePlain']);
    const archived = await (await get(`${P}/calendar?show=archived`, cookie)).text();
    expect(shown(archived)).toEqual(['OldMerged', 'PastPlain']);
    expect(archived).toContain('Restore');
    expect(archived).not.toContain('Clear past events</summary>');
  });

  it('?tag= filters every view and the filter chips show counts', async () => {
    await fill();
    const page = await (await get(`${P}/calendar?show=all&tag=merge`, cookie)).text();
    expect(shown(page)).toEqual(['CancelledPlain', 'FuturePlain', 'OldMerged']);
    expect(page).toContain('Clear tag filter');
    expect(page).toContain('(selected)');
    expect(shown(await (await get(`${P}/calendar?show=all&tag=report`, cookie)).text())).toEqual(['FuturePlain', 'PastPlain']);
    // the chips link to the filtered view and keep the current view
    expect(page).toContain(`href="${P}/calendar?show=all&amp;tag=report"`);
    expect(shown(await (await get(`${P}/calendar?tag=nothing`, cookie)).text())).toEqual([]);
  });

  it('a bad tag in the URL is ignored and never echoed', async () => {
    await fill();
    const page = await (await get(`${P}/calendar?tag=%3Cscript%3Ealert(1)%3C/script%3E`, cookie)).text();
    expect(page).not.toContain('<script>alert(1)');
    expect(page).not.toContain('alert(1)');
    expect(shown(page)).toEqual(['FuturePlain']);
  });

  it('rows carry chips with a printed label, and every chip has its text', async () => {
    await fill();
    const page = await (await get(`${P}/calendar?show=all`, cookie)).text();
    expect(page).toMatch(/<span class="chip cat-0"><span class="k">Tag:<\/span> merge<\/span>/);
    expect(page).toMatch(/<span class="chip cat-3"><span class="k">Tag:<\/span> report<\/span>/);
    expect(page).toMatch(/<span class="chip cat-\d"><span class="k">Kind:<\/span> merge<\/span>/);
    const chips = [...page.matchAll(/<(?:span|a) class="chip cat-\d[^"]*"[^>]*>([\s\S]*?)<\/(?:span|a)>\s*(?=<|$)/g)];
    expect(chips.length).toBeGreaterThan(4);
    for (const [, inner] of chips) expect(inner!.replace(/<[^>]+>/g, '').trim()).toMatch(/^(Tag|Kind|From|By|Format):\s*\S+/);
  });

  it('escapes hostile titles and tags', async () => {
    await ctx.db.prepare(`INSERT INTO events (project_id, title, starts_at, entered_as, kind, created_by, updated_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(s.project.id, '<img src=x onerror=alert(1)>', at(5), 'x', 'event', '<b>by</b>', ctx.now()).run();
    await ctx.db.prepare(`INSERT INTO event_tags (event_id, tag) SELECT id, '"><script>x</script>' FROM events`).run();
    const page = await (await get(`${P}/calendar`, cookie)).text();
    expect(page).not.toContain('<img src=x');
    expect(page).not.toContain('<script>x</script>');
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(page).toContain('&lt;script&gt;x&lt;/script&gt;');
  });
});

describe('admin calendar: forms', () => {
  it('adds an event with tags, edits its tags, and a bad tag is refused on the same page', async () => {
    expect((await post(`${P}/events`, cookie, { title: 'Tagged', starts_at: '2030-01-01T10:00:00Z', tags: 'Merge, report' })).status).toBe(303);
    const id = await idOf('Tagged');
    expect((await get(`${P}/calendar`, cookie).then((r) => r.text()))).toContain('Tag:</span> report');
    expect((await post(`${P}/events/${id}/tags`, cookie, { tags: 'correction' })).status).toBe(303);
    expect((await ctx.db.prepare(`SELECT tag FROM event_tags WHERE event_id = ?`).bind(id).all()).results).toEqual([{ tag: 'correction' }]);
    const bad = await post(`${P}/events/${id}/tags`, cookie, { tags: 'no good' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('BAD_TAG');
    const bad2 = await post(`${P}/events`, cookie, { title: 'x', starts_at: '2030-01-01T10:00:00Z', tags: 'a b' });
    expect(bad2.status).toBe(400);
    expect(await ctx.db.prepare(`SELECT 1 FROM events WHERE title = 'x'`).first()).toBeNull();
    expect((await post(`${P}/events/${id}/tags`, cookie, { tags: '' })).status).toBe(303);
    expect((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM event_tags WHERE event_id = ?`).bind(id).first<any>()).n).toBe(0);
  });

  it('a form on a filtered view keeps the view and tag on success and on refusal', async () => {
    await fill();
    const id = await idOf('FuturePlain');
    const page = await (await get(`${P}/calendar?show=all&tag=merge`, cookie)).text();
    const action = page.match(new RegExp(`action="(${P}/events/${id}/tags[^"]*)"`))![1]!.replace(/&amp;/g, '&');
    expect(action).toContain('show=all');
    expect(action).toContain('tag=merge');
    const ok = await post(action, cookie, { tags: 'merge' }, `${ORIGIN}${P}/calendar?show=all&tag=merge`);
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe(`${P}/calendar?show=all&tag=merge`);
    const refused = await post(action, cookie, { tags: 'bad tag' }, `${ORIGIN}${P}/calendar?show=all&tag=merge`);
    expect(refused.status).toBe(400);
    expect(shown(await refused.text())).toEqual(['CancelledPlain', 'FuturePlain', 'OldMerged']);
    // a plain page does not inherit the view
    const plain = await post(`${P}/events/${id}/tags`, cookie, { tags: 'merge' });
    expect(plain.headers.get('location')).toBe(`${P}/calendar`);
  });

  it('tags cannot be edited on a closed event, and another project\'s event is not found', async () => {
    await fill();
    const closed = await post(`${P}/events/${await idOf('CancelledPlain')}/tags`, cookie, { tags: 'x' });
    expect(closed.status).toBe(400);
    expect(await closed.text()).toContain('EVENT_CLOSED');
    const foreign = await addEvent(ctx, { kind: 'agent', agentId: s.carol.id, name: 'Carol' }, { projectId: s.other.id, title: 'f', startsAt: at(5) });
    expect((await post(`${P}/events/${foreign.id}/tags`, cookie, { tags: 'x' })).status).toBe(404);
    expect((await post(`${P}/events/${foreign.id}/restore`, cookie)).status).toBe(404);
  });
});

describe('admin calendar: clear past events', () => {
  const today = () => new Date().toISOString().slice(0, 10);

  it('needs the confirmation box and a date, then archives and says how many', async () => {
    await fill();
    const noBox = await post(`${P}/calendar/archive-past`, cookie, { before: today() });
    expect(noBox.status).toBe(400);
    expect(await noBox.text()).toContain('CONFIRM_NEEDED');
    for (const before of ['', 'soon', '2026-13-45', '2026-1-1', '2026-02-31']) {
      const res = await post(`${P}/calendar/archive-past`, cookie, { before, confirm: 'yes' });
      expect(res.status, before).toBe(400);
      expect(await res.text()).toContain('BAD_DATE');
    }
    expect((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE archived_at IS NOT NULL`).first<any>()).n).toBe(0);
    const ok = await post(`${P}/calendar/archive-past`, cookie, { before: today(), confirm: 'yes' });
    expect(ok.status).toBe(303);
    // PastPlain, OldMerged and the cancelled one that starts tomorrow is not before the cutoff (capped at now)
    expect(ok.headers.get('location')).toBe(`${P}/calendar?cleared=2`);
    const page = await (await get(ok.headers.get('location')!, cookie)).text();
    expect(page).toContain('Archived 2 events');
    expect(shown(await (await get(`${P}/calendar?show=all`, cookie)).text())).toEqual(['CancelledPlain', 'FuturePlain']);
    expect((await changesSince(ctx, s.project.id, 0)).map((c) => c.kind)).toContain('events.archived');
  });

  it('a future date cannot archive anything upcoming; the notice only ever shows a number', async () => {
    await fill();
    const res = await post(`${P}/calendar/archive-past`, cookie, { before: '2099-01-01', confirm: 'yes' });
    expect(res.headers.get('location')).toBe(`${P}/calendar?cleared=2`);
    expect(shown(await (await get(`${P}/calendar?show=all`, cookie)).text())).toEqual(['CancelledPlain', 'FuturePlain']);
    const evil = await (await get(`${P}/calendar?cleared=%3Cscript%3E`, cookie)).text();
    expect(evil).not.toContain('Archived <');
    expect(evil).not.toMatch(/Archived \S+ events?\./);
  });

  it('restore brings an archived event back and goes back to the archive view', async () => {
    await fill();
    await archivePast(ctx, admin, s.project.id, at(-48));
    const id = await idOf('PastPlain');
    const res = await post(`${P}/events/${id}/restore?show=archived`, cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${P}/calendar?show=archived`);
    expect(shown(await (await get(`${P}/calendar?show=all`, cookie)).text())).toContain('PastPlain');
    const again = await post(`${P}/events/${id}/restore`, cookie);
    expect(again.status).toBe(409);
  });

  it('the project page schedule still shows a merged slot whose event was archived', async () => {
    const slot = await add('MergedTwoDaysAgo', -48, { kind: 'merge', repo: 'acme/app', pr: 31 });
    await ctx.db.prepare(`UPDATE events SET merged_at = ?, merged_by = 'x' WHERE id = ?`).bind(at(-47.9), slot.id).run();
    await archivePast(ctx, admin, s.project.id, at(-24));
    expect((await ctx.db.prepare(`SELECT archived_at FROM events WHERE id = ?`).bind(slot.id).first<any>()).archived_at).not.toBeNull();
    const day = localDate(Date.now() - 48 * HOUR, DEFAULT_ZONE);
    const page = await (await get(`${P}?day=${day}`, cookie)).text();
    expect(page).toContain('acme/app#31');
    expect(page).toContain('merged');
  });

  it('the confirm refusal says the events can be restored, not that it cannot be undone', async () => {
    const res = await post(`${P}/calendar/archive-past`, cookie, { before: '2026-01-01' });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('CONFIRM_NEEDED');
    expect(text).toContain('you can restore them');
    expect(text).not.toContain('cannot be undone');
  });

  it('tag chip counts match the rows the current view shows', async () => {
    await fill();
    const count = (page: string, tag: string) => page.match(new RegExp(`Tag:</span> ${tag}<span class="n">\\((\\d+)\\)</span>`))?.[1];
    const upcoming = await (await get(`${P}/calendar`, cookie)).text();
    expect([count(upcoming, 'merge'), count(upcoming, 'report')]).toEqual(['1', '1']); // FuturePlain only
    const all = await (await get(`${P}/calendar?show=all`, cookie)).text();
    expect([count(all, 'merge'), count(all, 'report')]).toEqual(['3', '2']);
    // with a tag chosen the other chips keep their counts for the view
    const filtered = await (await get(`${P}/calendar?show=all&tag=report`, cookie)).text();
    expect(count(filtered, 'merge')).toBe('3');
    await archivePast(ctx, admin, s.project.id, at(-48));
    const archived = await (await get(`${P}/calendar?show=archived`, cookie)).text();
    expect([count(archived, 'merge'), count(archived, 'report')]).toEqual(['1', '1']); // OldMerged, PastPlain
  });
});
