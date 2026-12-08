import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDeleteProject } from '../src/domain/projects';
import { addEvent, archivePast, cancelEvent, daySchedule, listEvents, recordMerge, restoreEvent, setEventApprovalsHook, setScheduleDecider, updateEvent } from '../src/domain/calendar';
import { changesSince } from '../src/domain/changelog';
import { seed, testCtx } from './helpers';
import { mcpCall } from './mcp-client';

const ctx = testCtx();
let s: Awaited<ReturnType<typeof seed>>;
let projectId: number;
const admin = { kind: 'admin' } as const;
const github = { kind: 'system', name: 'github' } as const;
const WIDE = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };
const NOW = '2026-11-18T20:00:00.000Z';

beforeEach(async () => {
  ctx.setNow(NOW);
  s = await seed(ctx);
  projectId = s.project.id;
  setEventApprovalsHook(null);
  setScheduleDecider(null);
});

const logged = (kind: string) => changesSince(ctx, projectId, 0).then((c) => c.filter((x) => x.kind === kind));
const titles = async (o: Parameters<typeof listEvents>[2] extends infer Q ? Partial<Q> : never = {}) =>
  (await listEvents(ctx, admin, { projectId, ...WIDE, includeCancelled: true, ...o })).map((e) => e.title);
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

/** One of every kind of event, all in the past except where named. */
async function populate() {
  const past = (title: string, startsAt: string, extra: object = {}) => addEvent(ctx, admin, { projectId, title, startsAt, ...extra });
  const oldPlain = await past('old plain', '2026-10-01T10:00:00Z');
  const oldCancelled = await past('old cancelled', '2026-10-02T10:00:00Z');
  await cancelEvent(ctx, admin, oldCancelled.id);
  const oldMerged = await past('old merged', '2026-10-03T10:00:00Z', { kind: 'merge', repo: 'acme/app', pr: 1 });
  await recordMerge(ctx, github, { repo: 'acme/app', pr: 1, mergedAt: '2026-10-03T10:05:00Z', source: 'github' });
  const overdueMerge = await past('overdue unmerged', '2026-10-04T10:00:00Z', { kind: 'merge', repo: 'acme/app', pr: 2 });
  const recentPlain = await past('recent plain', '2026-11-17T10:00:00Z');
  const upcoming = await past('upcoming', '2026-11-20T10:00:00Z');
  const upcomingCancelled = await past('upcoming cancelled', '2026-11-21T10:00:00Z');
  await cancelEvent(ctx, admin, upcomingCancelled.id);
  return { oldPlain, oldCancelled, oldMerged, overdueMerge, recentPlain, upcoming, upcomingCancelled };
}

describe('archive past events', () => {
  it('hides finished events before the cutoff, and nothing else', async () => {
    await populate();
    const n = await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    expect(n).toBe(3);
    expect(await titles()).toEqual(['overdue unmerged', 'recent plain', 'upcoming', 'upcoming cancelled']);
    expect(await titles({ archived: 'only' })).toEqual(['old plain', 'old cancelled', 'old merged']);
    expect(await titles({ archived: 'include' })).toHaveLength(7);
  });

  it('a cutoff in the future is capped at now: upcoming events and overdue merge slots stay', async () => {
    const e = await populate();
    const n = await archivePast(ctx, admin, projectId, '2030-01-01T00:00:00Z');
    expect(n).toBe(4); // old plain, old cancelled, old merged, recent plain (it started before now)
    const left = await titles();
    expect(left).toEqual(['overdue unmerged', 'upcoming', 'upcoming cancelled']);
    expect(left).not.toContain(e.recentPlain.title);
  });

  it('is exact at the boundary: an event starting at the cutoff is not archived', async () => {
    await addEvent(ctx, admin, { projectId, title: 'edge', startsAt: '2026-11-01T00:00:00Z' });
    expect(await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z')).toBe(0);
    expect(await archivePast(ctx, admin, projectId, '2026-11-01T00:00:01Z')).toBe(1);
  });

  it('never deletes: row counts stay the same, archived_at is set, and a second run does nothing', async () => {
    await populate();
    const before = { events: await count('events'), approvers: await count('event_approvers'), log: (await changesSince(ctx, projectId, 0)).length };
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    expect(await count('events')).toBe(before.events);
    expect(await count('event_approvers')).toBe(before.approvers);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE archived_at IS NOT NULL`).first<{ n: number }>())!.n).toBe(3);
    expect(await logged('events.archived')).toHaveLength(1);
    expect((await changesSince(ctx, projectId, 0)).length).toBe(before.log + 1);
    expect(await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z')).toBe(0);
    expect(await logged('events.archived')).toHaveLength(1); // a no-op logs nothing
  });

  it('only touches the named project', async () => {
    await populate();
    await addEvent(ctx, { kind: 'agent', agentId: s.carol.id, name: 'Carol' }, { projectId: s.other.id, title: 'other old', startsAt: '2026-10-01T10:00:00Z' });
    await archivePast(ctx, admin, projectId, '2026-11-18T00:00:00Z');
    expect(await listEvents(ctx, admin, { projectId: s.other.id, ...WIDE })).toHaveLength(1);
  });

  it('a bad date is refused', async () => {
    await expect(archivePast(ctx, admin, projectId, 'yesterday')).rejects.toBeTruthy();
    await expect(archivePast(ctx, admin, projectId, '2026-11-01T00:00:00')).rejects.toMatchObject({ code: 'TIME_NEEDS_ZONE' });
  });

  it('restore brings an event back; restoring a visible one is refused', async () => {
    const e = await populate();
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    await restoreEvent(ctx, admin, e.oldPlain.id, projectId);
    expect(await titles()).toContain('old plain');
    expect(await logged('event.restored')).toHaveLength(1);
    await expect(restoreEvent(ctx, admin, e.oldPlain.id, projectId)).rejects.toMatchObject({ code: 'NOT_ARCHIVED' });
    await expect(restoreEvent(ctx, admin, e.oldPlain.id, s.other.id)).rejects.toMatchObject({ code: 'EVENT_NOT_FOUND' });
  });

  it('keeps merge handling intact: a merge for an archived PR is not duplicated, schedules and approvals still work', async () => {
    const e = await populate();
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    const again = await recordMerge(ctx, github, { repo: 'acme/app', pr: 1, mergedAt: '2026-10-09T00:00:00Z', source: 'hook' });
    expect(again!.id).toBe(e.oldMerged.id);
    expect(again!.mergedAt).toBe('2026-10-03T10:05:00.000Z');
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE pr_number = 1`).first<{ n: number }>())!.n).toBe(1);
    // the schedule of the archived day still shows the merged slot (history of a merge is never lost from its day)
    const day = await daySchedule(ctx, projectId, '2026-10-03T00:00:00Z', '2026-10-04T00:00:00Z');
    expect(day.map((r) => r.id)).toEqual([e.oldMerged.id]);
    // the overdue unmerged slot is still there to be merged
    const late = await recordMerge(ctx, github, { repo: 'acme/app', pr: 2, mergedAt: '2026-11-18T19:00:00Z', source: 'github' });
    expect(late!.id).toBe(e.overdueMerge.id);
    expect(late!.afterTheFact).toBe(false);
  });

  it('an event that predates the migration (no tags, NULL archived_at) still loads, updates, cancels and merges', async () => {
    await env.DB.prepare(
      `INSERT INTO events (project_id, title, starts_at, entered_as, kind, repo_id, pr_number, created_by, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).bind(projectId, 'legacy', '2026-11-19T10:00:00.000Z', '2026-11-19T10:00:00Z', 'merge', s.repo.id, 77, 'Bob', NOW).run();
    const [row] = await listEvents(ctx, admin, { projectId, ...WIDE });
    expect(row).toMatchObject({ title: 'legacy', tags: [], archived: false });
    const m = await recordMerge(ctx, github, { repo: 'acme/app', pr: 77, mergedAt: '2026-11-19T10:01:00Z', source: 'github' });
    expect(m!.id).toBe(row.id);
  });

  it('the log entry says how many events were hidden; a no-op adds none', async () => {
    await populate();
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    expect((await logged('events.archived'))[0].data).toMatchObject({ count: 3, before: '2026-11-01T00:00:00.000Z' });
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    expect(await logged('events.archived')).toHaveLength(1);
    ctx.setNow('2026-11-19T20:00:00.000Z');
    await addEvent(ctx, admin, { projectId, title: 'later', startsAt: '2026-11-19T21:00:00Z' });
    ctx.setNow('2026-11-19T22:00:00.000Z');
    await archivePast(ctx, admin, projectId, '2026-11-19T22:00:00Z');
    const log = await logged('events.archived');
    expect(log.map((c) => (c.data as any).count)).toEqual([3, 2]); // 'recent plain' and 'later'
  });

  describe('a clear-past that lands between an update\'s read and its write', () => {
    /** A ctx whose first batch runs `before` first: the other writer gets in after the read and before the write. */
    function racing(before: () => Promise<unknown>) {
      let fired = false;
      const db = new Proxy(ctx.db, {
        get(target, prop) {
          if (prop === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              if (!fired) {
                fired = true;
                await before();
              }
              return target.batch(stmts);
            };
          }
          const v = (target as any)[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      return { ...ctx, db } as typeof ctx;
    }

    it('a move cannot leave an upcoming event archived: EVENT_ARCHIVED, and nothing changes', async () => {
      const e = await addEvent(ctx, admin, { projectId, title: 'yesterday', startsAt: '2026-11-17T10:00:00Z', tags: ['a'] });
      const rctx = racing(() => archivePast(ctx, admin, projectId, '2026-11-18T00:00:00Z'));
      await expect(updateEvent(rctx, admin, e.id, { startsAt: '2026-11-25T10:00:00Z', tags: ['b'] })).rejects.toMatchObject({
        code: 'EVENT_ARCHIVED',
        status: 409,
        fix: expect.stringContaining('restore'),
      });
      const row = await env.DB.prepare(`SELECT starts_at, archived_at FROM events WHERE id = ?`).bind(e.id).first<any>();
      expect(row.starts_at).toBe('2026-11-17T10:00:00.000Z');
      expect(row.archived_at).not.toBeNull();
      expect((await env.DB.prepare(`SELECT tag FROM event_tags WHERE event_id = ?`).bind(e.id).all()).results).toEqual([{ tag: 'a' }]);
      expect(await logged('event.moved')).toHaveLength(0);
    });

    it('a tag-only change loses the same race cleanly', async () => {
      const e = await addEvent(ctx, admin, { projectId, title: 'yesterday', startsAt: '2026-11-17T10:00:00Z', tags: ['a'] });
      const rctx = racing(() => archivePast(ctx, admin, projectId, '2026-11-18T00:00:00Z'));
      await expect(updateEvent(rctx, admin, e.id, { tags: ['b'] })).rejects.toMatchObject({ code: 'EVENT_ARCHIVED' });
      expect((await env.DB.prepare(`SELECT tag FROM event_tags WHERE event_id = ?`).bind(e.id).all()).results).toEqual([{ tag: 'a' }]);
    });
  });

  it('an archived event cannot be changed (it would reappear hidden); restore it first', async () => {
    const e = await populate();
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    await expect(updateEvent(ctx, admin, e.oldPlain.id, { startsAt: '2026-12-25T10:00:00Z' })).rejects.toMatchObject({ code: 'EVENT_ARCHIVED' });
    await expect(updateEvent(ctx, admin, e.oldPlain.id, { tags: ['x'] })).rejects.toMatchObject({ code: 'EVENT_ARCHIVED' });
    await restoreEvent(ctx, admin, e.oldPlain.id, projectId);
    expect((await updateEvent(ctx, admin, e.oldPlain.id, { startsAt: '2026-12-25T10:00:00Z' })).archived).toBe(false);
  });

  it('the agent tool hides archived events unless asked', async () => {
    await populate();
    await archivePast(ctx, admin, projectId, '2026-11-01T00:00:00Z');
    const args = { project: 'core', from: WIDE.from, to: WIDE.to, include_cancelled: true };
    const list = async (extra: object) => JSON.parse((await mcpCall(s.alice.token, 'echo_calendar_list', { ...args, ...extra })).text);
    expect((await list({})).map((e: any) => e.title)).toEqual(['overdue unmerged', 'recent plain', 'upcoming', 'upcoming cancelled']);
    const all = await list({ include_archived: true });
    expect(all).toHaveLength(7);
    expect(all.filter((e: any) => e.archived).map((e: any) => e.title)).toEqual(['old plain', 'old cancelled', 'old merged']);
  });

  it('deleting a project removes its event tags too', async () => {
    await addEvent(ctx, admin, { projectId: s.other.id, title: 't', startsAt: '2026-11-19T10:00:00Z', tags: ['report'] });
    await env.DB.prepare(`UPDATE projects SET archived_at = ? WHERE id = ?`).bind(NOW, s.other.id).run();
    expect(await count('event_tags')).toBe(1);
    await adminDeleteProject(ctx, s.other.id);
    expect(await count('event_tags')).toBe(0);
  });
});
