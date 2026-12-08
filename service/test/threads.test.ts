import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { changesSince } from '../src/domain/changelog';
import { runEscalations } from '../src/domain/escalation';
import {
  ackMessage,
  allMessages,
  deferMessage,
  listThreads,
  messageStatus,
  peekForHook,
  pendingMessages,
  readInbox,
  readThread,
  sendMessage,
  takeAwaitingForStop,
  takeForHook,
  withdrawMessage,
} from '../src/domain/messages';
import { setOwnerSetting } from '../src/domain/projects';
import { fakeNet, seed, testCtx } from './helpers';
import { mcpCall } from './mcp-client';

const ctx = testCtx();
let s: Awaited<ReturnType<typeof seed>>;
let projectId: number;

beforeEach(async () => {
  ctx.setNow('2026-11-18T20:00:00.000Z');
  s = await seed(ctx);
  projectId = s.project.id;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

type Who = typeof s.aliceA;
type Extra = { to?: string; body?: string; requiresAck?: boolean; replyTo?: number; supersedes?: number; requestId?: string; escalateAfterMin?: number };
const send = (from: Who, x: Extra = {}) =>
  sendMessage(ctx, from, { projectId, to: x.to ?? 'Bob', body: x.body ?? 'hello', requiresAck: x.requiresAck ?? false, ...x });
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const ids = (xs: { messageId: number }[]) => xs.map((m) => m.messageId);
const addCarol = () => env.DB.prepare(`INSERT INTO project_agents (project_id, agent_id) VALUES (?,?)`).bind(projectId, s.carol.id).run();

describe('migration 0004', () => {
  it('leaves an existing message a root: thread is its own id, nothing superseded', async () => {
    await env.DB.prepare(`INSERT INTO messages (project_id, sender_agent_id, sender_label, body, created_at) VALUES (?,?,?,?,?)`)
      .bind(projectId, s.alice.id, 'Alice', 'old one', '2026-01-01T00:00:00.000Z')
      .run();
    const old = await env.DB.prepare(`SELECT id, reply_to, thread_id, supersedes, superseded_by FROM messages`).first<any>();
    expect(old).toMatchObject({ reply_to: null, thread_id: null, supersedes: null, superseded_by: null });
    const [line] = await allMessages(ctx, projectId);
    expect(line).toMatchObject({ threadId: old.id, replyTo: null, supersedes: null, supersededBy: null });
  });

  it('refuses a second row that supersedes the same message', async () => {
    const a = await send(s.aliceA);
    const ins = (supersedes: number) =>
      env.DB.prepare(`INSERT INTO messages (project_id, sender_label, body, created_at, supersedes) VALUES (1,'x','x','t',?)`).bind(supersedes).run();
    await ins(a.messageId);
    await expect(ins(a.messageId)).rejects.toThrow();
  });

  it('a plain send does not touch the threading columns', async () => {
    const a = await send(s.aliceA);
    expect(a).toMatchObject({ threadId: a.messageId, replyTo: null, supersedes: null });
    const row = await env.DB.prepare(`SELECT thread_id, reply_to, supersedes FROM messages WHERE id = ?`).bind(a.messageId).first<any>();
    expect(row).toEqual({ thread_id: null, reply_to: null, supersedes: null });
  });
});

describe('reply_to', () => {
  it('a reply and a reply to a reply share the root as their thread', async () => {
    const root = await send(s.aliceA, { body: 'root' });
    const r1 = await send(s.bobA, { to: 'Alice', body: 'r1', replyTo: root.messageId });
    const r2 = await send(s.aliceA, { to: 'Bob', body: 'r2', replyTo: r1.messageId });
    expect(r1).toMatchObject({ threadId: root.messageId, replyTo: root.messageId });
    expect(r2).toMatchObject({ threadId: root.messageId, replyTo: r1.messageId });
    const items = await readInbox(ctx, s.bob.id, { includeAcknowledged: true });
    expect(items.map((i) => [i.messageId, i.threadId, i.replyTo])).toEqual([
      [root.messageId, root.messageId, null],
      [r2.messageId, root.messageId, r1.messageId],
    ]);
  });

  it('the sender of the parent may also reply to it (a follow-up in the same thread)', async () => {
    const root = await send(s.aliceA);
    const f = await send(s.aliceA, { replyTo: root.messageId, body: 'more' });
    expect(f.threadId).toBe(root.messageId);
  });

  it('refuses a parent the caller cannot see, in another project, or that does not exist, in the same words', async () => {
    await addCarol();
    const priv = await send(s.aliceA, { to: 'Bob' });
    const errs: string[] = [];
    for (const replyTo of [priv.messageId, 9999]) {
      const p = send(s.carolA, { to: 'Alice', replyTo });
      await expect(p).rejects.toMatchObject({ kind: 'rule', code: 'UNKNOWN_PARENT', status: 404 });
      errs.push(await p.catch((e) => e.message.replace(/\d+/, 'N')));
    }
    expect(errs[0]).toBe(errs[1]);
    // a message from another project is refused too
    await env.DB.prepare(`INSERT INTO project_agents (project_id, agent_id) VALUES (?,?)`).bind(s.other.id, s.alice.id).run();
    const otherMsg = await sendMessage(ctx, s.aliceA, { projectId: s.other.id, to: 'Carol', body: 'x', requiresAck: false });
    await expect(send(s.aliceA, { replyTo: otherMsg.messageId })).rejects.toMatchObject({ code: 'UNKNOWN_PARENT' });
    expect(await count('messages')).toBe(2);
  });

  it('refuses a withdrawn parent but allows a superseded one', async () => {
    const a = await send(s.aliceA);
    await withdrawMessage(ctx, s.aliceA, a.messageId);
    await expect(send(s.bobA, { to: 'Alice', replyTo: a.messageId })).rejects.toMatchObject({ code: 'PARENT_WITHDRAWN', status: 409 });
    const b = await send(s.aliceA);
    const b2 = await send(s.aliceA, { supersedes: b.messageId });
    const r = await send(s.bobA, { to: 'Alice', replyTo: b.messageId });
    expect(r.threadId).toBe(b.messageId);
    expect(b2.threadId).toBe(b.messageId);
  });

  it('still validates the recipient as before', async () => {
    const a = await send(s.aliceA);
    await expect(send(s.bobA, { to: 'Nobody', replyTo: a.messageId })).rejects.toMatchObject({ code: 'UNKNOWN_RECIPIENT' });
  });
});

describe('echo_inbox thread', () => {
  it('returns received and sent messages oldest first with direction, and delivers only what was received', async () => {
    const root = await send(s.aliceA, { body: 'root' });
    const reply = await send(s.bobA, { to: 'Alice', body: 'reply', replyTo: root.messageId });
    const items = await readThread(ctx, s.bob.id, reply.messageId); // any id in the thread
    expect(items.map((i) => [i.messageId, i.direction, i.threadId])).toEqual([
      [root.messageId, 'received', root.messageId],
      [reply.messageId, 'sent', root.messageId],
    ]);
    expect(items[0].deliveredAt).not.toBeNull();
    expect(items[1]).toMatchObject({ deliveredAt: null, acknowledged: false, from: 'Bob' });
    // Alice's copy of Bob's reply was not delivered by Bob's read
    const row = await env.DB.prepare(`SELECT delivered_at FROM message_recipients WHERE message_id = ? AND agent_id = ?`).bind(reply.messageId, s.alice.id).first<any>();
    expect(row.delivered_at).toBeNull();
  });

  it('includes acknowledged and superseded messages by default; include_acknowledged false keeps what waits', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    await ackMessage(ctx, s.bob.id, root.messageId, 'done');
    const fix = await send(s.aliceA, { supersedes: root.messageId, requiresAck: true });
    const all = await readThread(ctx, s.bob.id, root.messageId);
    expect(all.map((i) => [i.messageId, i.supersededBy])).toEqual([[root.messageId, fix.messageId], [fix.messageId, null]]);
    const waiting = await readThread(ctx, s.bob.id, root.messageId, { includeAcknowledged: false });
    expect(ids(waiting)).toEqual([fix.messageId]);
  });

  it('refuses a thread the caller cannot see, another project, or an unknown id', async () => {
    await addCarol();
    const root = await send(s.aliceA, { to: 'Bob' });
    await expect(readThread(ctx, s.carol.id, root.messageId)).rejects.toMatchObject({ code: 'UNKNOWN_THREAD', status: 404 });
    await expect(readThread(ctx, s.bob.id, 9999)).rejects.toMatchObject({ code: 'UNKNOWN_THREAD' });
    await expect(readThread(ctx, s.bob.id, root.messageId, { projectId: s.other.id })).rejects.toMatchObject({ code: 'UNKNOWN_THREAD' });
    await env.DB.prepare(`DELETE FROM project_agents WHERE agent_id = ?`).bind(s.carol.id).run();
  });

  it('never returns messages the caller cannot see', async () => {
    await addCarol();
    const root = await send(s.aliceA, { to: 'Bob', body: 'root' });
    await send(s.bobA, { to: 'Alice', body: 'between us', replyTo: root.messageId });
    const toCarol = await send(s.aliceA, { to: 'Carol', body: 'for carol', replyTo: root.messageId });
    const seen = await readThread(ctx, s.carol.id, toCarol.messageId);
    expect(seen.map((i) => i.body)).toEqual(['for carol']);
  });
});

describe('echo_threads', () => {
  it('does not list a lone message, lists a thread once it has a reply, and never delivers', async () => {
    const root = await send(s.aliceA, { body: 'first line\nsecond line' });
    expect(await listThreads(ctx, s.bob.id)).toEqual([]);
    const reply = await send(s.bobA, { to: 'Alice', body: 'ok', replyTo: root.messageId });
    ctx.setNow('2026-11-18T20:10:00.000Z');
    const [t] = await listThreads(ctx, s.bob.id);
    expect(t).toEqual({
      threadId: root.messageId,
      project: 'core',
      subject: 'first line',
      lastActivityAt: '2026-11-18T20:10:00.000Z'.replace('20:10', '20:00'),
      lastFrom: 'Bob',
      messageCount: 2,
      unackedCount: 1, // the root is undelivered to Bob
    });
    const undelivered = await env.DB.prepare(`SELECT COUNT(*) AS n FROM message_recipients WHERE delivered_at IS NOT NULL`).first<any>();
    expect(undelivered.n).toBe(0);
    expect(reply.threadId).toBe(root.messageId);
  });

  it('counts unacked like the inbox, drops quiet threads after recent_days, and puts waiting ones first', async () => {
    const a = await send(s.aliceA, { body: 'A', requiresAck: true });
    await send(s.bobA, { to: 'Alice', body: 'A1', replyTo: a.messageId });
    ctx.setNow('2026-11-18T20:05:00.000Z');
    const b = await send(s.aliceA, { body: 'B' });
    await send(s.bobA, { to: 'Alice', body: 'B1', replyTo: b.messageId });
    await readInbox(ctx, s.bob.id); // delivers B (plain); A still needs an ack
    const list = await listThreads(ctx, s.bob.id);
    expect(list.map((t) => [t.threadId, t.unackedCount])).toEqual([[a.messageId, 1], [b.messageId, 0]]);
    await ackMessage(ctx, s.bob.id, a.messageId);
    expect((await listThreads(ctx, s.bob.id)).map((t) => t.threadId)).toEqual([b.messageId, a.messageId]);
    ctx.setNow('2026-11-30T20:00:00.000Z');
    expect(await listThreads(ctx, s.bob.id)).toEqual([]);
    expect((await listThreads(ctx, s.bob.id, { recentDays: 30 })).map((t) => t.threadId)).toEqual([b.messageId, a.messageId]);
    expect(await listThreads(ctx, s.bob.id, { recentDays: 30, limit: 1 })).toHaveLength(1);
    expect(await listThreads(ctx, s.bob.id, { recentDays: 30, projectId: s.other.id })).toEqual([]);
  });

  it('shows (withdrawn) for a withdrawn root, uses the first visible message when the root is hidden, and never lists others\' threads', async () => {
    await addCarol();
    const root = await send(s.aliceA, { to: 'Bob', body: 'private root' });
    const toCarol = await send(s.bobA, { to: 'Carol', body: 'what carol sees first', replyTo: root.messageId });
    const [t] = await listThreads(ctx, s.carol.id);
    expect(t).toMatchObject({ threadId: root.messageId, subject: 'what carol sees first', messageCount: 1 });
    expect(await listThreads(ctx, s.alice.id)).toEqual([]); // Alice sees only her root: the reply was not sent to her
    await withdrawMessage(ctx, s.aliceA, root.messageId);
    const [t2] = await listThreads(ctx, s.bob.id);
    expect(t2).toMatchObject({ subject: '(withdrawn)', messageCount: 1 });
    expect(toCarol.threadId).toBe(root.messageId);
  });

  it('cuts a long subject at 120 characters', async () => {
    const root = await send(s.aliceA, { body: 'x'.repeat(300) });
    await send(s.bobA, { to: 'Alice', replyTo: root.messageId });
    const [t] = await listThreads(ctx, s.alice.id);
    expect(Array.from(t.subject)).toHaveLength(120);
    expect(t.subject.endsWith('...')).toBe(true);
  });
});

describe('supersedes', () => {
  it('marks the old message, joins its thread, logs it, and stores one new message', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    const fix = await send(s.aliceA, { body: 'corrected', requiresAck: true, supersedes: root.messageId });
    expect(fix).toMatchObject({ threadId: root.messageId, replyTo: null, supersedes: root.messageId });
    const old = await env.DB.prepare(`SELECT superseded_by, superseded_at FROM messages WHERE id = ?`).bind(root.messageId).first<any>();
    expect(old).toEqual({ superseded_by: fix.messageId, superseded_at: '2026-11-18T20:00:00.000Z' });
    const log = (await changesSince(ctx, projectId, 0, 500)).filter((c) => c.kind === 'message.superseded');
    expect(log).toHaveLength(1);
    expect(log[0].subjectId).toBe(root.messageId);
    expect(log[0].data).toEqual({ by: fix.messageId });
    const [st] = await messageStatus(ctx, s.alice.id, root.messageId);
    expect(st).toMatchObject({ supersededBy: fix.messageId, supersededAt: '2026-11-18T20:00:00.000Z', threadId: root.messageId });
    const [st2] = await messageStatus(ctx, s.alice.id, fix.messageId);
    expect(st2).toMatchObject({ supersedes: root.messageId });
  });

  it('a correction of a reply keeps the old reply_to and the thread', async () => {
    const root = await send(s.aliceA);
    const r = await send(s.bobA, { to: 'Alice', replyTo: root.messageId });
    const fix = await send(s.bobA, { to: 'Alice', supersedes: r.messageId });
    expect(fix).toMatchObject({ threadId: root.messageId, replyTo: root.messageId, supersedes: r.messageId });
  });

  it('refuses another sender, a missing id, another project, a non-plain message, a withdrawn one and an already corrected one', async () => {
    const a = await send(s.aliceA);
    await expect(send(s.bobA, { to: 'Alice', supersedes: a.messageId })).rejects.toMatchObject({ code: 'NOT_SENDER', status: 404 });
    await expect(send(s.aliceA, { supersedes: 9999 })).rejects.toMatchObject({ code: 'NOT_SENDER', status: 404 });
    const [e1, e2] = await Promise.all([
      send(s.bobA, { to: 'Alice', supersedes: 9999 }).catch((e) => e),
      send(s.bobA, { to: 'Alice', supersedes: a.messageId }).catch((e) => e),
    ]);
    const norm = (e: any) => ({ code: e.code, status: e.status, message: e.message.replace(/\d+/g, 'N'), fix: e.fix });
    expect(norm(e1)).toEqual(norm(e2));
    await env.DB.prepare(`UPDATE messages SET kind = 'hold' WHERE id = ?`).bind(a.messageId).run();
    await expect(send(s.aliceA, { supersedes: a.messageId })).rejects.toMatchObject({ code: 'NOT_SUPERSEDABLE', status: 409 });
    await env.DB.prepare(`UPDATE messages SET kind = 'plain' WHERE id = ?`).bind(a.messageId).run();
    const b = await send(s.aliceA);
    await withdrawMessage(ctx, s.aliceA, b.messageId);
    await expect(send(s.aliceA, { supersedes: b.messageId })).rejects.toMatchObject({ code: 'MESSAGE_WITHDRAWN' });
    const fix = await send(s.aliceA, { supersedes: a.messageId });
    await expect(send(s.aliceA, { supersedes: a.messageId })).rejects.toMatchObject({
      code: 'ALREADY_SUPERSEDED',
      message: expect.stringContaining(`message ${fix.messageId}`),
    });
    // a chain is fine: correct the correction
    const fix2 = await send(s.aliceA, { supersedes: fix.messageId });
    expect(fix2.threadId).toBe(a.messageId);
    expect(await count('messages')).toBe(4);
  });

  it('must reach everyone the old message reached; "all" and added recipients are fine', async () => {
    await addCarol();
    const a = await send(s.aliceA, { to: 'all' });
    await expect(send(s.aliceA, { to: 'Bob', supersedes: a.messageId })).rejects.toMatchObject({
      code: 'SUPERSEDE_RECIPIENTS',
      message: expect.stringContaining('Carol'),
    });
    expect(await count('messages')).toBe(1);
    const ok = await send(s.aliceA, { to: 'all', supersedes: a.messageId });
    expect(ok.recipients).toEqual(['Bob', 'Carol']);
    const b = await send(s.aliceA, { to: 'Bob' });
    const wider = await send(s.aliceA, { to: 'all', supersedes: b.messageId });
    expect(wider.recipients).toEqual(['Bob', 'Carol']);
    // a recipient who left the project no longer has to be reached
    const c = await send(s.aliceA, { to: 'all' });
    await env.DB.prepare(`DELETE FROM project_agents WHERE agent_id = ?`).bind(s.carol.id).run();
    await send(s.aliceA, { to: 'Bob', supersedes: c.messageId });
  });

  it('reply_to and supersedes together must be in the same thread', async () => {
    const t1 = await send(s.aliceA);
    const t2 = await send(s.aliceA);
    await expect(send(s.aliceA, { replyTo: t2.messageId, supersedes: t1.messageId })).rejects.toMatchObject({ code: 'SUPERSEDE_THREAD_MISMATCH' });
    const r = await send(s.bobA, { to: 'Alice', replyTo: t1.messageId });
    const fix = await send(s.aliceA, { replyTo: r.messageId, supersedes: t1.messageId });
    expect(fix).toMatchObject({ threadId: t1.messageId, replyTo: r.messageId });
  });

  it('the old message leaves the default inbox, the hook lists and the pending list, but stays in history', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    await readInbox(ctx, s.bob.id); // delivered
    expect(await takeAwaitingForStop(ctx, s.bob.id)).toHaveLength(1);
    const fix = await send(s.aliceA, { body: 'new', requiresAck: true, supersedes: root.messageId });
    expect((await peekForHook(ctx, s.bob.id)).map((p) => p.messageId)).toEqual([fix.messageId]);
    const hook = await takeForHook(ctx, s.bob.id);
    expect(ids(hook.fresh)).toEqual([fix.messageId]);
    expect(ids(hook.awaitingAck)).toEqual([]);
    expect(ids(await readInbox(ctx, s.bob.id))).toEqual([fix.messageId]);
    expect(ids(await takeAwaitingForStop(ctx, s.bob.id))).toEqual([fix.messageId]);
    expect((await pendingMessages(ctx, projectId)).map((p) => p.messageId)).toEqual([fix.messageId]);
    const hist = await readInbox(ctx, s.bob.id, { includeAcknowledged: true });
    expect(hist.map((i) => [i.messageId, i.supersededBy, i.supersedes])).toEqual([[root.messageId, fix.messageId, null], [fix.messageId, null, root.messageId]]);
  });

  it('an undelivered old message is never delivered or announced once superseded', async () => {
    const root = await send(s.aliceA);
    const fix = await send(s.aliceA, { supersedes: root.messageId });
    const hook = await takeForHook(ctx, s.bob.id);
    expect(ids(hook.fresh)).toEqual([fix.messageId]);
    const row = await env.DB.prepare(`SELECT delivered_at FROM message_recipients WHERE message_id = ?`).bind(root.messageId).first<any>();
    expect(row.delivered_at).toBeNull();
  });

  it('refuses ack and defer of the old message, pointing at the new one; an earlier ack stays', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    const root2 = await send(s.aliceA, { requiresAck: true });
    await ackMessage(ctx, s.bob.id, root2.messageId, 'done');
    const fix = await send(s.aliceA, { supersedes: root.messageId, requiresAck: true });
    const fix2 = await send(s.aliceA, { supersedes: root2.messageId, requiresAck: true });
    await expect(ackMessage(ctx, s.bob.id, root.messageId)).rejects.toMatchObject({
      code: 'MESSAGE_SUPERSEDED',
      status: 409,
      fix: expect.stringContaining(`message ${fix.messageId}`),
    });
    await expect(deferMessage(ctx, s.bob.id, root.messageId, 5, 'later')).rejects.toMatchObject({ code: 'MESSAGE_SUPERSEDED' });
    // Bob's earlier ack of root2 is kept, and he still gets the correction as a fresh unanswered item
    const kept = await env.DB.prepare(`SELECT acked_at FROM message_recipients WHERE message_id = ?`).bind(root2.messageId).first<any>();
    expect(kept.acked_at).not.toBeNull();
    expect(ids(await readInbox(ctx, s.bob.id))).toEqual([fix.messageId, fix2.messageId]);
    // no "acknowledged your message" notice for a refused ack
    expect((await readInbox(ctx, s.alice.id)).filter((i) => i.kind === 'system')).toHaveLength(1); // only the ack of root2
  });

  it('an acknowledgment retried after the message was corrected is still a quiet success', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    await ackMessage(ctx, s.bob.id, root.messageId, 'done');
    await send(s.aliceA, { supersedes: root.messageId });
    await ackMessage(ctx, s.bob.id, root.messageId, 'again');
    await expect(deferMessage(ctx, s.bob.id, root.messageId, 5, 'x')).rejects.toMatchObject({ code: 'ALREADY_ACKNOWLEDGED' });
  });

  it('echo_threads shows the correction\'s first line when the root was corrected', async () => {
    const root = await send(s.aliceA, { body: 'deploy at 5' });
    await send(s.bobA, { to: 'Alice', replyTo: root.messageId, body: 'ok' });
    await send(s.aliceA, { body: 'deploy at 6', supersedes: root.messageId });
    const [t] = await listThreads(ctx, s.bob.id);
    expect(t.subject).toBe('deploy at 6');
  });

  it('a deferral on the old message stops resurfacing', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    await deferMessage(ctx, s.bob.id, root.messageId, 5, 'later');
    const fix = await send(s.aliceA, { supersedes: root.messageId }); // plain correction: the request ends
    ctx.setNow('2026-11-18T20:10:00.000Z');
    expect(ids((await takeForHook(ctx, s.bob.id)).fresh)).toEqual([fix.messageId]);
    // the old deferral was not resurfaced (its deferred_until is untouched)
    const row = await env.DB.prepare(`SELECT deferred_until FROM message_recipients WHERE message_id = ?`).bind(root.messageId).first<any>();
    expect(row.deferred_until).not.toBeNull();
  });

  it('escalation skips the old message and still escalates the correction on its own schedule', async () => {
    await setOwnerSetting(ctx, 'notify_url', 'https://ntfy.test/owner');
    const net = fakeNet();
    const root = await send(s.aliceA, { requiresAck: true, escalateAfterMin: 5 });
    const fix = await send(s.aliceA, { body: 'fixed', requiresAck: true, escalateAfterMin: 10, supersedes: root.messageId });
    ctx.setNow('2026-11-18T20:06:00.000Z');
    expect(await runEscalations(ctx, net.fetch)).toBe(0);
    ctx.setNow('2026-11-18T20:10:00.000Z');
    expect(await runEscalations(ctx, net.fetch)).toBe(1);
    expect(net.requests[0].body).toContain('fixed');
    const esc = (await changesSince(ctx, projectId, 0, 500)).filter((c) => c.kind === 'message.escalated');
    expect(esc.map((c) => c.subjectId)).toEqual([fix.messageId]);
  });

  it('withdraw: the old (superseded) message can still be withdrawn; withdrawing the correction does not revive the old one', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    const fix = await send(s.aliceA, { requiresAck: true, supersedes: root.messageId });
    await withdrawMessage(ctx, s.aliceA, fix.messageId);
    expect(await readInbox(ctx, s.bob.id)).toEqual([]);
    const [st] = await messageStatus(ctx, s.alice.id, root.messageId);
    expect(st.supersededBy).toBe(fix.messageId);
    expect((await messageStatus(ctx, s.alice.id, fix.messageId))[0].withdrawn).toBe(true);
    const a = await send(s.aliceA);
    await send(s.aliceA, { supersedes: a.messageId });
    await withdrawMessage(ctx, s.aliceA, a.messageId);
    expect((await messageStatus(ctx, s.alice.id, a.messageId))[0].withdrawn).toBe(true);
  });

  it('corrects an acknowledged message, which cannot be withdrawn', async () => {
    const a = await send(s.aliceA, { requiresAck: true });
    await ackMessage(ctx, s.bob.id, a.messageId);
    await expect(withdrawMessage(ctx, s.aliceA, a.messageId)).rejects.toMatchObject({ code: 'ALREADY_ACKNOWLEDGED' });
    const fix = await send(s.aliceA, { supersedes: a.messageId, requiresAck: true });
    expect(fix.supersedes).toBe(a.messageId);
  });

  it('two corrections racing for the same message: exactly one is stored', async () => {
    const a = await send(s.aliceA);
    const results = await Promise.allSettled([
      send(s.aliceA, { body: 'one', supersedes: a.messageId }),
      send(s.aliceA, { body: 'two', supersedes: a.messageId }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: 'ALREADY_SUPERSEDED' });
    expect(await count('messages')).toBe(2);
    expect(await count('message_recipients')).toBe(2);
  });

  it('a correction that loses to a withdraw stores nothing', async () => {
    const a = await send(s.aliceA);
    // The old message is withdrawn after the sender's check but before the batch: emulate by racing both.
    const results = await Promise.allSettled([withdrawMessage(ctx, s.aliceA, a.messageId), send(s.aliceA, { supersedes: a.messageId })]);
    const stored = await count('messages');
    const sup = await env.DB.prepare(`SELECT superseded_by, withdrawn_at FROM messages WHERE id = ?`).bind(a.messageId).first<any>();
    if (sup.superseded_by === null) {
      expect(stored).toBe(1);
      expect(results[1].status).toBe('rejected');
    } else {
      expect(stored).toBe(2);
    }
    expect(await count('message_recipients')).toBe(stored);
  });

  it('the admin list carries the references; the pending list excludes the old message', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    const r = await send(s.bobA, { to: 'Alice', replyTo: root.messageId });
    const fix = await send(s.aliceA, { supersedes: root.messageId, requiresAck: true });
    const lines = await allMessages(ctx, projectId);
    const by = Object.fromEntries(lines.map((l) => [l.id, l]));
    expect(by[root.messageId]).toMatchObject({ supersededBy: fix.messageId, threadId: root.messageId });
    expect(by[r.messageId]).toMatchObject({ replyTo: root.messageId, threadId: root.messageId });
    expect(by[fix.messageId]).toMatchObject({ supersedes: root.messageId });
    expect((await pendingMessages(ctx, projectId)).filter((p) => p.requiresAck).map((p) => p.messageId)).toEqual([fix.messageId]);
  });
});

describe('request_id with reply_to and supersedes', () => {
  it('a retry returns the original with its thread fields and stores nothing new', async () => {
    const root = await send(s.aliceA);
    const first = await send(s.bobA, { to: 'Alice', replyTo: root.messageId, requestId: 'r1' });
    const again = await send(s.bobA, { to: 'Alice', replyTo: root.messageId, requestId: 'r1' });
    expect(again).toEqual({ ...first, duplicate: true });
    expect(first).toMatchObject({ duplicate: false, threadId: root.messageId, replyTo: root.messageId });
    expect(await count('messages')).toBe(2);
  });

  it('a different reply_to, different supersedes, or one present vs absent is REQUEST_ID_REUSED', async () => {
    const a = await send(s.aliceA);
    const b = await send(s.aliceA);
    await send(s.bobA, { to: 'Alice', replyTo: a.messageId, requestId: 'rr' });
    for (const x of [{ replyTo: b.messageId }, {}, { supersedes: a.messageId }]) {
      await expect(send(s.bobA, { to: 'Alice', requestId: 'rr', ...x })).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', status: 409 });
    }
    await send(s.aliceA, { supersedes: a.messageId, requestId: 'ss' });
    for (const x of [{ supersedes: b.messageId }, {}, { replyTo: b.messageId }]) {
      await expect(send(s.aliceA, { requestId: 'ss', ...x })).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
    }
    // the same supersedes with a derived (omitted) reply_to is the same request
    expect((await send(s.aliceA, { supersedes: a.messageId, requestId: 'ss' })).duplicate).toBe(true);
  });

  it('retrying a correction after it landed returns the original even though the old message is now superseded, and after a withdraw', async () => {
    const a = await send(s.aliceA);
    const first = await send(s.aliceA, { supersedes: a.messageId, requestId: 'fix' });
    const again = await send(s.aliceA, { supersedes: a.messageId, requestId: 'fix' });
    expect(again).toMatchObject({ messageId: first.messageId, duplicate: true, supersedes: a.messageId, threadId: a.messageId });
    await withdrawMessage(ctx, s.aliceA, first.messageId);
    expect((await send(s.aliceA, { supersedes: a.messageId, requestId: 'fix' })).duplicate).toBe(true);
    // a different request_id against the same old message is refused
    await expect(send(s.aliceA, { supersedes: a.messageId, requestId: 'other' })).rejects.toMatchObject({ code: 'ALREADY_SUPERSEDED' });
    expect(await count('messages')).toBe(2);
  });

  it('two concurrent sends of the same correction with the same request_id store one message', async () => {
    const a = await send(s.aliceA);
    const rs = await Promise.all([
      send(s.aliceA, { supersedes: a.messageId, requestId: 'same' }),
      send(s.aliceA, { supersedes: a.messageId, requestId: 'same' }),
    ]);
    expect(rs[0].messageId).toBe(rs[1].messageId);
    expect(await count('messages')).toBe(2);
  });
});

describe('MCP tools', () => {
  async function ok(token: string, tool: string, args: unknown): Promise<any> {
    const r = await mcpCall(token, tool, args);
    return JSON.parse(r.text);
  }
  const a = (extra: object) => ({ project: 'core', to: 'Bob', body: 'hi', requires_ack: false, ...extra });

  it('send, reply, correct, thread, threads and status end to end, in each tool\'s casing', async () => {
    const root = await ok(s.alice.token, 'echo_send_message', a({ body: 'first line\nmore', requires_ack: true }));
    expect(root).toEqual({ message_id: root.message_id, recipients: ['Bob'], thread_id: root.message_id });
    const reply = await ok(s.bob.token, 'echo_send_message', a({ to: 'Alice', body: 'on it', reply_to: root.message_id }));
    expect(reply).toEqual({ message_id: reply.message_id, recipients: ['Alice'], thread_id: root.message_id, reply_to: root.message_id });
    const fix = await ok(s.alice.token, 'echo_send_message', a({ body: 'fixed', supersedes: root.message_id, requires_ack: true }));
    expect(fix).toMatchObject({ thread_id: root.message_id, supersedes: root.message_id });
    expect(fix).not.toHaveProperty('reply_to');

    const inbox = await ok(s.bob.token, 'echo_inbox', { project: 'core' });
    expect(inbox.map((i: any) => i.messageId)).toEqual([fix.message_id]);
    const thread = await ok(s.bob.token, 'echo_inbox', { thread: reply.message_id });
    expect(thread.map((i: any) => [i.messageId, i.direction, i.threadId, i.supersededBy])).toEqual([
      [root.message_id, 'received', root.message_id, fix.message_id],
      [reply.message_id, 'sent', root.message_id, null],
      [fix.message_id, 'received', root.message_id, null],
    ]);
    const threads = await ok(s.bob.token, 'echo_threads', {});
    expect(threads).toEqual([
      {
        thread_id: root.message_id,
        project: 'core',
        subject: 'fixed',
        last_activity_at: expect.any(String),
        last_from: 'Alice',
        message_count: 3,
        unacked_count: 1,
      },
    ]);
    const st = await ok(s.alice.token, 'echo_message_status', { message_id: root.message_id });
    expect(st[0]).toMatchObject({ supersededBy: fix.message_id, threadId: root.message_id, replyTo: null });
    const refused = await mcpCall(s.bob.token, 'echo_ack_message', { message_id: root.message_id });
    expect(refused.text).toMatch(/MESSAGE_SUPERSEDED/);
  });

  it('refuses an unknown argument and a non-integer reply_to as BAD_REQUEST, and tells agents about the fields', async () => {
    expect((await mcpCall(s.alice.token, 'echo_send_message', a({ reply_to: 'x' }))).text).toMatch(/BAD_REQUEST/);
    expect((await mcpCall(s.alice.token, 'echo_threads', { nope: 1 })).text).toMatch(/BAD_REQUEST/);
    expect((await mcpCall(s.alice.token, 'echo_threads', { limit: 0 })).text).toMatch(/BAD_REQUEST/);
  });
});

describe('thread reads: visibility and empty results', () => {
  it('a thread with nothing waiting reads as [] when include_acknowledged is false', async () => {
    const root = await send(s.aliceA, { requiresAck: true });
    await ackMessage(ctx, s.bob.id, root.messageId);
    await send(s.bobA, { to: 'Alice', replyTo: root.messageId });
    expect(await readThread(ctx, s.bob.id, root.messageId, { includeAcknowledged: false })).toEqual([]);
    expect((await readThread(ctx, s.bob.id, root.messageId)).length).toBe(2);
  });

  it('a message the caller neither sent nor received does not resolve to its thread', async () => {
    await addCarol();
    const root = await send(s.aliceA, { to: 'Bob' });
    await send(s.bobA, { to: 'Carol', replyTo: root.messageId }); // Carol is in thread T
    const hidden = await send(s.aliceA, { to: 'Bob', replyTo: root.messageId }); // Carol cannot see this one
    await expect(readThread(ctx, s.carol.id, hidden.messageId)).rejects.toMatchObject({ code: 'UNKNOWN_THREAD', status: 404 });
    await expect(readThread(ctx, s.carol.id, root.messageId)).rejects.toMatchObject({ code: 'UNKNOWN_THREAD' });
  });

  it('a thread read does not clear a due deferral in another thread', async () => {
    const other = await send(s.aliceA, { requiresAck: true });
    await deferMessage(ctx, s.bob.id, other.messageId, 5, 'later');
    const t = await send(s.aliceA);
    ctx.setNow('2026-11-18T20:10:00.000Z');
    await readThread(ctx, s.bob.id, t.messageId);
    const row = await env.DB.prepare(`SELECT deferred_until FROM message_recipients WHERE message_id = ?`).bind(other.messageId).first<any>();
    expect(row.deferred_until).not.toBeNull();
    expect(ids(await readInbox(ctx, s.bob.id)).includes(other.messageId)).toBe(true); // the inbox still resurfaces it
  });
});

describe('the correction guard holds when the world changes just before the batch', () => {
  /** Runs `during` once, immediately before the first db.batch of `run`, then lets the batch through. */
  async function interleave<T>(during: () => Promise<void>, run: () => Promise<T>): Promise<T> {
    const real = ctx.db;
    let fired = false;
    ctx.db = new Proxy(real, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            if (!fired) {
              fired = true;
              await during();
            }
            return real.batch(stmts);
          };
        }
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    try {
      return await run();
    } finally {
      ctx.db = real;
    }
  }
  const raw = (sql: string, ...b: unknown[]) => env.DB.prepare(sql).bind(...b).run();
  const nothingStored = async (before: { m: number; r: number }) => {
    expect(await count('messages')).toBe(before.m);
    expect(await count('message_recipients')).toBe(before.r);
  };

  it('old message withdrawn in the gap: MESSAGE_WITHDRAWN, nothing stored, old not marked superseded', async () => {
    const a = await send(s.aliceA);
    const before = { m: await count('messages'), r: await count('message_recipients') };
    const p = interleave(
      () => raw(`UPDATE messages SET withdrawn_at = ? WHERE id = ?`, ctx.now(), a.messageId).then(() => {}),
      () => send(s.aliceA, { supersedes: a.messageId }),
    );
    await expect(p).rejects.toMatchObject({ code: 'MESSAGE_WITHDRAWN' });
    await nothingStored(before);
    expect((await env.DB.prepare(`SELECT superseded_by FROM messages WHERE id = ?`).bind(a.messageId).first<any>()).superseded_by).toBeNull();
  });

  it('old message marked superseded by a rival that landed in the gap (no rival row to trip the unique index): ALREADY_SUPERSEDED, nothing stored', async () => {
    const a = await send(s.aliceA);
    const before = { m: await count('messages'), r: await count('message_recipients') };
    const p = interleave(
      () => raw(`UPDATE messages SET superseded_by = 999 WHERE id = ?`, a.messageId).then(() => {}),
      () => send(s.aliceA, { supersedes: a.messageId }),
    );
    await expect(p).rejects.toMatchObject({ code: 'ALREADY_SUPERSEDED' });
    await nothingStored(before);
  });

  it('a real rival correction inserted in the gap: ALREADY_SUPERSEDED, only the rival is stored', async () => {
    const a = await send(s.aliceA);
    const p = interleave(
      async () => {
        await raw(`INSERT INTO messages (project_id, sender_agent_id, sender_label, body, created_at, supersedes) VALUES (?,?,?,?,?,?)`, projectId, s.alice.id, 'Alice', 'rival', ctx.now(), a.messageId);
        await raw(`UPDATE messages SET superseded_by = (SELECT MAX(id) FROM messages) WHERE id = ?`, a.messageId);
      },
      () => send(s.aliceA, { body: 'late', supersedes: a.messageId }),
    );
    await expect(p).rejects.toMatchObject({ code: 'ALREADY_SUPERSEDED' });
    expect(await count('messages')).toBe(2);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE body = 'late'`).first<any>()).n).toBe(0);
  });

  it('old message turned into a non-plain message in the gap: refused, nothing stored', async () => {
    const a = await send(s.aliceA);
    const before = { m: await count('messages'), r: await count('message_recipients') };
    const p = interleave(
      () => raw(`UPDATE messages SET kind = 'hold' WHERE id = ?`, a.messageId).then(() => {}),
      () => send(s.aliceA, { supersedes: a.messageId }),
    );
    await expect(p).rejects.toMatchObject({ code: 'NOT_SUPERSEDABLE' });
    await nothingStored(before);
  });

  it('the same request_id stored in the gap: the original comes back with duplicate: true', async () => {
    const a = await send(s.aliceA);
    let rivalId = 0;
    const r = await interleave(
      async () => {
        const row = await env.DB.prepare(
          `INSERT INTO messages (project_id, sender_agent_id, sender_label, body, created_at, supersedes, request_id, thread_id) VALUES (?,?,?,?,?,?,?,?) RETURNING id`,
        ).bind(projectId, s.alice.id, 'Alice', 'hello', ctx.now(), a.messageId, 'gap', a.messageId).first<{ id: number }>();
        rivalId = row!.id;
        await raw(`INSERT INTO message_recipients (message_id, agent_id) VALUES (?,?)`, rivalId, s.bob.id);
        await raw(`UPDATE messages SET superseded_by = ? WHERE id = ?`, rivalId, a.messageId);
      },
      () => send(s.aliceA, { supersedes: a.messageId, requestId: 'gap' }),
    );
    expect(r).toMatchObject({ messageId: rivalId, duplicate: true, supersedes: a.messageId });
    expect(await count('messages')).toBe(2);
  });
});
