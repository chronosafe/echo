import { beforeEach, describe, expect, it } from 'vitest';
import { registerApprovals } from '../src/domain/approvals';
import { addEvent, cancelEvent, listEvents, normalizeTags, projectTags, recordMerge, setEventApprovalsHook, setScheduleDecider, updateEvent } from '../src/domain/calendar';
import { changesSince } from '../src/domain/changelog';
import { seed, testCtx } from './helpers';
import { mcpCall } from './mcp-client';

const ctx = testCtx();
let s: Awaited<ReturnType<typeof seed>>;
let projectId: number;
const WIDE = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };
const AT = '2026-11-19T21:00:00Z';

beforeEach(async () => {
  ctx.setNow('2026-11-18T20:00:00.000Z');
  s = await seed(ctx);
  projectId = s.project.id;
  setEventApprovalsHook(null);
  setScheduleDecider(null);
});

const logged = (kind: string) => changesSince(ctx, projectId, 0).then((c) => c.filter((x) => x.kind === kind));

async function ok(token: string, tool: string, args: unknown): Promise<any> {
  const r = await mcpCall(token, tool, args);
  if (r.isError) throw new Error(`${tool} refused: ${r.text}`);
  return JSON.parse(r.text);
}

describe('calendar tags', () => {
  it('add stores tags (trimmed, lowercased, sorted, de-duplicated) and the reply and list carry them', async () => {
    const e = await addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT, tags: [' Report ', 'merge', 'report', 'deploy'] });
    expect(e.tags).toEqual(['deploy', 'merge', 'report']);
    expect(e.archived).toBe(false);
    const [row] = await listEvents(ctx, s.bobA, { projectId, ...WIDE });
    expect(row.tags).toEqual(['deploy', 'merge', 'report']);
    expect((await logged('event.added'))[0].data).toMatchObject({ tags: ['deploy', 'merge', 'report'] });
  });

  it('an event with no tags has an empty list', async () => {
    const e = await addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT });
    expect(e.tags).toEqual([]);
    expect((await logged('event.added'))[0].data).not.toHaveProperty('tags');
  });

  it('update replaces the set, [] clears it, and leaving tags out keeps them', async () => {
    const e = await addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT, tags: ['merge', 'report'] });
    expect((await updateEvent(ctx, s.bobA, e.id, { tags: ['correction'] })).tags).toEqual(['correction']);
    expect((await updateEvent(ctx, s.bobA, e.id, { title: 'renamed' })).tags).toEqual(['correction']);
    expect((await updateEvent(ctx, s.bobA, e.id, { tags: [] })).tags).toEqual([]);
    expect((await logged('event.updated')).map((c) => (c.data as any).tags)).toEqual([['correction'], undefined, []]);
  });

  it('a tag-only change on a merge event leaves its approvals alone', async () => {
    registerApprovals();
    const e = await addEvent(ctx, s.bobA, { projectId, title: 'm', startsAt: '2026-11-18T20:10:00Z', kind: 'merge', repo: 'acme/app', pr: 5, tags: ['merge'] });
    const before = await ctx.db.prepare(`SELECT * FROM event_approvers WHERE event_id = ? ORDER BY agent_id`).bind(e.id).all();
    await updateEvent(ctx, s.bobA, e.id, { tags: ['merge', 'report'] });
    expect((await ctx.db.prepare(`SELECT * FROM event_approvers WHERE event_id = ? ORDER BY agent_id`).bind(e.id).all()).results).toEqual(before.results);
    expect((await logged('event.moved'))).toHaveLength(0);
  });

  it('refuses a bad tag or too many, and leaves no event behind', async () => {
    for (const bad of ['has space', 'under_score', '', '   ', '-lead', 'x'.repeat(25), 'ünï', '<b>']) {
      await expect(addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT, tags: [bad] })).rejects.toMatchObject({ kind: 'rule', code: 'BAD_TAG', fix: expect.stringContaining('rollout') });
    }
    const nine = Array.from({ length: 9 }, (_, i) => `t${i}`);
    await expect(addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT, tags: nine })).rejects.toMatchObject({ code: 'TOO_MANY_TAGS' });
    expect(await listEvents(ctx, s.bobA, { projectId, ...WIDE })).toHaveLength(0);
    const e = await addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT, tags: ['a'] });
    await expect(updateEvent(ctx, s.bobA, e.id, { tags: nine })).rejects.toMatchObject({ code: 'TOO_MANY_TAGS' });
    expect((await listEvents(ctx, s.bobA, { projectId, ...WIDE }))[0].tags).toEqual(['a']);
    // eight distinct tags (and eight that collapse from nine inputs) are fine
    expect(normalizeTags(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'H'])).toHaveLength(8);
  });

  it('a closed event refuses a tag change', async () => {
    const e = await addEvent(ctx, s.bobA, { projectId, title: 'x', startsAt: AT, tags: ['a'] });
    await cancelEvent(ctx, s.bobA, e.id);
    await expect(updateEvent(ctx, s.bobA, e.id, { tags: ['b'] })).rejects.toMatchObject({ code: 'EVENT_CLOSED' });
    const merged = await addEvent(ctx, s.bobA, { projectId, title: 'm', startsAt: '2026-11-18T20:10:00Z', kind: 'merge', repo: 'acme/app', pr: 9, tags: ['merge'] });
    await recordMerge(ctx, { kind: 'system', name: 'github' }, { repo: 'acme/app', pr: 9, mergedAt: '2026-11-18T20:11:00Z', source: 'github' });
    await expect(updateEvent(ctx, s.bobA, merged.id, { tags: ['x'] })).rejects.toMatchObject({ code: 'EVENT_CLOSED' });
    const rows = await listEvents(ctx, s.bobA, { projectId, ...WIDE, includeCancelled: true });
    expect(rows.find((r) => r.id === e.id)!.tags).toEqual(['a']);
    expect(rows.find((r) => r.id === merged.id)!.tags).toEqual(['merge']);
  });

  it('list filters by tag, and counts per tag come from projectTags', async () => {
    await addEvent(ctx, s.bobA, { projectId, title: 'a', startsAt: AT, tags: ['merge', 'report'] });
    await addEvent(ctx, s.bobA, { projectId, title: 'b', startsAt: AT, tags: ['report'] });
    await addEvent(ctx, s.bobA, { projectId, title: 'c', startsAt: AT });
    expect((await listEvents(ctx, s.bobA, { projectId, ...WIDE, tag: 'report' })).map((e) => e.title)).toEqual(['a', 'b']);
    expect((await listEvents(ctx, s.bobA, { projectId, ...WIDE, tag: 'MERGE' })).map((e) => e.title)).toEqual(['a']);
    expect(await listEvents(ctx, s.bobA, { projectId, ...WIDE, tag: 'nothing' })).toEqual([]);
    expect(await projectTags(ctx, projectId, false)).toEqual([{ tag: 'merge', count: 1 }, { tag: 'report', count: 2 }]);
    await expect(listEvents(ctx, s.bobA, { projectId, ...WIDE, tag: 'bad tag' })).rejects.toMatchObject({ code: 'BAD_TAG' });
  });
});

describe('calendar tools', () => {
  const ARGS = { project: 'core', from: WIDE.from, to: WIDE.to };

  it('add and update take tags and reply with them', async () => {
    const e = await ok(s.alice.token, 'echo_calendar_add', { project: 'core', title: 't', starts_at: AT, tags: ['Rollout', 'merge'] });
    expect(e.tags).toEqual(['merge', 'rollout']);
    const u = await ok(s.alice.token, 'echo_calendar_update', { event_id: e.id, tags: ['report'] });
    expect(u.tags).toEqual(['report']);
    const bad = await mcpCall(s.alice.token, 'echo_calendar_add', { project: 'core', title: 't', starts_at: AT, tags: ['no way'] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('BAD_TAG');
    const many = await mcpCall(s.alice.token, 'echo_calendar_update', { event_id: e.id, tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] });
    expect(many.text).toContain('TOO_MANY_TAGS');
    const unknown = await mcpCall(s.alice.token, 'echo_calendar_add', { project: 'core', title: 't', starts_at: AT, colour: 'red' });
    expect(unknown.text).toContain('BAD_REQUEST');
  });

  it('list leaves out cancelled events by default and shows them with include_cancelled', async () => {
    const keep = await ok(s.alice.token, 'echo_calendar_add', { project: 'core', title: 'keep', starts_at: AT });
    const gone = await ok(s.alice.token, 'echo_calendar_add', { project: 'core', title: 'gone', starts_at: AT });
    await ok(s.alice.token, 'echo_calendar_cancel', { event_id: gone.id });
    expect((await ok(s.bob.token, 'echo_calendar_list', ARGS)).map((e: any) => e.id)).toEqual([keep.id]);
    expect((await ok(s.bob.token, 'echo_calendar_list', { ...ARGS, include_cancelled: false })).map((e: any) => e.id)).toEqual([keep.id]);
    const all = await ok(s.bob.token, 'echo_calendar_list', { ...ARGS, include_cancelled: true });
    expect(all.map((e: any) => [e.id, e.cancelled])).toEqual([[keep.id, false], [gone.id, true]]);
  });

  it('list filters by tag and still enforces membership', async () => {
    await ok(s.alice.token, 'echo_calendar_add', { project: 'core', title: 'a', starts_at: AT, tags: ['report'] });
    await ok(s.alice.token, 'echo_calendar_add', { project: 'core', title: 'b', starts_at: AT });
    expect((await ok(s.bob.token, 'echo_calendar_list', { ...ARGS, tag: 'report' })).map((e: any) => e.title)).toEqual(['a']);
    const other = await mcpCall(s.carol.token, 'echo_calendar_list', ARGS);
    expect(other.isError).toBe(true);
  });

  it('the descriptions say the default changed and explain tags', async () => {
    const { json } = await (await import('./mcp-client')).mcpRaw(s.alice.token, 'tools/list', {});
    const by: Record<string, any> = Object.fromEntries(json.result.tools.map((t: any) => [t.name, t]));
    expect(by.echo_calendar_list.description).toMatch(/Cancelled events are left out unless you pass include_cancelled: true \(this changed/);
    expect(by.echo_calendar_list.description).toMatch(/include_archived/);
    expect(Object.keys(by.echo_calendar_list.inputSchema.properties)).toEqual(expect.arrayContaining(['tag', 'include_cancelled', 'include_archived']));
    expect(by.echo_calendar_add.description).toMatch(/rollout/);
    expect(by.echo_calendar_update.description).toMatch(/replaces the whole set/);
    for (const t of ['echo_calendar_add', 'echo_calendar_update']) expect(Object.keys(by[t].inputSchema.properties)).toContain('tags');
  });
});
