import { beforeEach, describe, expect, it } from 'vitest';
import { approveMerge, mergeDecision, pendingApprovals, registerApprovals } from '../src/domain/approvals';
import { addEvent, archivePast, daySchedule, recordMerge } from '../src/domain/calendar';
import { describe as describeDecision } from '../src/github/status';
import { seedApprovals, testCtx } from './helpers';

// With approvals required (the project that matters most), archived rows must change nothing about what is pending
// or what the echo/merge decision says.

const ctx = testCtx();
let s: Awaited<ReturnType<typeof seedApprovals>>;
let projectId: number;
const admin = { kind: 'admin' } as const;
const github = { kind: 'system', name: 'github' } as const;

beforeEach(async () => {
  ctx.setNow('2026-11-18T20:00:00.000Z');
  s = await seedApprovals(ctx);
  projectId = s.project.id;
  registerApprovals();
});

describe('archived rows and approvals', () => {
  it('pending approvals, merge decisions and the day schedule are the same with archived events present', async () => {
    // an old merge, approved and merged, then archived
    const old = await addEvent(ctx, s.bobA, { projectId, title: 'old', startsAt: '2026-11-10T20:00:00Z', kind: 'merge', repo: 'acme/app', pr: 700 });
    await recordMerge(ctx, github, { repo: 'acme/app', pr: 700, mergedAt: '2026-11-10T20:05:00Z', source: 'github' });
    // a live one that needs Alice's approval, 10 minutes ahead
    const live = await addEvent(ctx, s.bobA, { projectId, title: 'live', startsAt: '2026-11-18T20:10:00Z', kind: 'merge', repo: 'acme/app', pr: 709 });

    const snapshot = async () => ({
      pending: await pendingApprovals(ctx, s.alice.id),
      decision709: await mergeDecision(ctx, 'acme/app', 709),
      status709: describeDecision(await mergeDecision(ctx, 'acme/app', 709)),
      decision700: await mergeDecision(ctx, 'acme/app', 700),
      today: (await daySchedule(ctx, projectId, '2026-11-18T00:00:00Z', '2026-11-19T00:00:00Z')).map((r) => [r.id, r.status]),
      oldDay: (await daySchedule(ctx, projectId, '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z')).map((r) => [r.id, r.status]),
    });
    const before = await snapshot();
    expect(before.pending.map((p) => p.eventId)).toEqual([live.id]);
    expect(before.oldDay).toEqual([[old.id, 'merged']]);

    expect(await archivePast(ctx, admin, projectId, '2026-11-18T20:00:00Z')).toBe(1); // only the old merged one
    expect(await snapshot()).toEqual(before);

    // approving the live one still works and still flows to the decision
    await approveMerge(ctx, s.alice.id, live.id);
    expect(await pendingApprovals(ctx, s.alice.id)).toEqual([]);
    expect(before.decision709.allowed).toBe(false); // unapproved
    expect((await mergeDecision(ctx, 'acme/app', 709)).allowed).toBe(true); // approved, as without any archive
  });

  it('a pending merge slot, overdue or not, is never archived, even by a future cutoff', async () => {
    const overdue = await addEvent(ctx, s.bobA, { projectId, title: 'overdue', startsAt: '2026-11-18T19:00:00Z', kind: 'merge', repo: 'acme/app', pr: 710 });
    expect(await archivePast(ctx, admin, projectId, '2030-01-01T00:00:00Z')).toBe(0);
    expect((await ctx.db.prepare(`SELECT archived_at FROM events WHERE id = ?`).bind(overdue.id).first<any>()).archived_at).toBeNull();
    expect((await daySchedule(ctx, projectId, '2026-11-18T00:00:00Z', '2026-11-19T00:00:00Z')).map((r) => r.id)).toEqual([overdue.id]);
  });
});
