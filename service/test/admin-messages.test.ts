import { SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { saveDocument } from '../src/domain/documents';
import { ackMessage, deferMessage, sendMessage, withdrawMessage } from '../src/domain/messages';
import { addTodo } from '../src/domain/todos';
import { seed, testCtx } from './helpers';

const ORIGIN = 'https://echo.test';
const ctx = testCtx();
let ip = 190;

async function sessionCookie(): Promise<string> {
  const res = await SELF.fetch(`${ORIGIN}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': `10.3.0.${++ip}` },
    body: new URLSearchParams({ password: 'correct horse' }),
  });
  return res.headers.get('set-cookie')!.split(';')[0]!;
}
const get = async (path: string, cookie: string) => (await SELF.fetch(`${ORIGIN}${path}`, { redirect: 'manual', headers: { cookie } })).text();

let s: Awaited<ReturnType<typeof seed>>;
let cookie: string;
let P: string;
beforeEach(async () => {
  ctx.setNow(new Date().toISOString());
  s = await seed(ctx);
  cookie = await sessionCookie();
  P = `/admin/p/${s.project.id}`;
});

const send = (body: string, extra: object = {}) => sendMessage(ctx, s.aliceA, { projectId: s.project.id, to: 'Bob', body, requiresAck: true, ...extra });
/** The HTML of one message row, from its number cell to the next row. */
const rowOf = (page: string, id: number) => page.split('<tr').find((r) => r.includes(`<td class="num">#${id}</td>`)) ?? '';

describe('admin messages page: summary and more detail', () => {
  it('shows one summary line per message and keeps the whole text behind More detail', async () => {
    const tail = 'The window moved to 9 PM because CI was slow. '.repeat(10);
    const body = `Please re-approve PR 12. ${tail}\n\nSecond paragraph: C:\\tmp\\build.`;
    const m = await send(body, { requestId: 'ack-pr-12-1' });
    const row = rowOf(await get(`${P}/messages`, cookie), m.messageId);
    const [before, after] = row.split('<details');
    expect(before).toContain('<div class="body">Please re-approve PR 12. The window moved');
    expect(before).toContain('\u2026</div>');
    expect(before).not.toContain('Second paragraph');
    expect(after).toContain('More detail (more)');
    expect(after).toContain('Second paragraph');
    expect(after).toContain('<code>ack-pr-12-1</code>');
    expect(after).toContain('<h4>Full message</h4>');
    expect(after).toContain('Control and invisible characters are shown as');
  });

  it('a warning in the second sentence of a short message is visible without opening anything', async () => {
    const m = await send('PR #42 approved. Do NOT merge until the cache reset finishes.');
    const row = rowOf(await get(`${P}/messages`, cookie), m.messageId);
    expect(row.split('<details')[0]).toContain('PR #42 approved. Do NOT merge until the cache reset finishes.');
  });

  it('the summary line does not double backslashes (the raw view does, and says so)', async () => {
    const m = await send('Path is C:\\tmp\\x now.');
    const [before, after] = rowOf(await get(`${P}/messages`, cookie), m.messageId).split('<details');
    expect(before).toContain('C:\\tmp\\x');
    expect(before).not.toContain('C:\\\\tmp');
    expect(after).toContain('C:\\\\tmp');
  });

  it('thread markers (reply, corrects, superseded) sit in the row under the summary, which is dimmed when superseded', async () => {
    const root = await send('plan v1');
    const reply = await sendMessage(ctx, s.bobA, { projectId: s.project.id, to: 'Alice', body: 'ok', requiresAck: false, replyTo: root.messageId });
    const fix = await send('plan v2', { supersedes: root.messageId });
    const page = await get(`${P}/messages`, cookie);
    const [r0, r1, r2] = [root, reply, fix].map((m) => rowOf(page, m.messageId));
    expect(r1).toContain(`reply to #${root.messageId}`);
    expect(r2).toContain(`corrects #${root.messageId}`);
    expect(r0).toContain(`superseded by #${fix.messageId}`);
    expect(r0).toContain('class="t-off dim"');
    expect(r0).toContain('<div class="body">plan v1</div>');
    expect(r0).toContain('More detail');
  });

  it('a short one-sentence message has no "(more)"', async () => {
    const m = await send('Ready.');
    const row = rowOf(await get(`${P}/messages`, cookie), m.messageId);
    expect(row).toContain('More detail</summary>');
    expect(row).not.toContain('(more)');
  });

  it('More detail lists every recipient: delivered, deferred with reason, acknowledged with note and who', async () => {
    const m = await sendMessage(ctx, s.aliceA, { projectId: s.project.id, to: 'all', body: 'Hello everyone.', requiresAck: true, escalateAfterMin: 30 });
    expect(m.recipients.length).toBeGreaterThan(0);
    await ackMessage(ctx, s.bob.id, m.messageId, 'done, re-approved');
    const second = await sendMessage(ctx, s.bobA, { projectId: s.project.id, to: 'Alice', body: 'Can you look?', requiresAck: true });
    await deferMessage(ctx, s.alice.id, second.messageId, 60, 'in a review');
    const page = await get(`${P}/messages`, cookie);
    const a = rowOf(page, m.messageId);
    expect(a).toContain('Bob');
    expect(a).toContain('note: done, re-approved');
    expect(a).toContain('acknowledged');
    expect(a).toContain('escalates');
    const b = rowOf(page, second.messageId);
    expect(b).toContain('reason: in a review');
    expect(b).toContain('deferred');
    expect(b).toContain('<span class="k">From:</span> Bob');
  });

  it('shows the request id, the exact UTC time, and "none" when there is no request id', async () => {
    const m = await send('One.');
    const row = rowOf(await get(`${P}/messages`, cookie), m.messageId);
    expect(row).toContain('Request id');
    expect(row).toMatch(/Request id<\/dt><dd><span class="mut">none<\/span>/);
    expect(row).toMatch(/Sent \(UTC\)<\/dt><dd><code>\d{4}-\d{2}-\d{2}T[\d:.]+Z<\/code>/);
  });

  it('keeps the state tones: withdrawn rows are dim and off, escalated or waiting ones keep their tone', async () => {
    const waiting = await send('Waiting one.');
    const gone = await send('Withdrawn one.');
    await withdrawMessage(ctx, { kind: 'agent', agentId: s.alice.id, name: 'Alice' }, gone.messageId);
    const page = await get(`${P}/messages`, cookie);
    expect(rowOf(page, waiting.messageId)).toMatch(/^[^>]*class="t-wait/);
    expect(rowOf(page, gone.messageId)).toMatch(/class="t-off dim"/);
    expect(rowOf(page, gone.messageId)).toContain('withdrawn');
  });

  it('escapes hostile text everywhere, and shows invisible characters instead of hiding them', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const m = await send(`${evil} \u202Efdp.exe tail. More.`);
    // The tool refuses such a request id, but the page must still be safe if one is ever stored.
    await ctx.db.prepare(`UPDATE messages SET request_id = ? WHERE id = ?`).bind('rid:<b>', m.messageId).run();
    await ackMessage(ctx, s.bob.id, m.messageId, `<script>note</script>\u200B`);
    const page = await get(`${P}/messages`, cookie);
    expect(page).not.toContain('<img src=x');
    expect(page).not.toContain('<script>note');
    expect(page).not.toContain('<b>');
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(page).toContain('&lt;script&gt;note&lt;/script&gt;');
    expect(page).toContain('\\u{202E}');
    expect(page).toContain('\\u{200B}');
    expect(page).not.toContain('\u202E');
    expect(page).toContain('rid:&lt;b&gt;');
  });

  it('the visible part of a long message stays short', async () => {
    const long = `${'word '.repeat(1000)}end.`;
    const m = await send(long);
    const page = await get(`${P}/messages`, cookie);
    const row = rowOf(page, m.messageId);
    const [before] = row.split('<details');
    expect(before.length).toBeLessThan(1500);
    expect(before).toContain('…');
  });

  it('From and Kind chips carry their label text and a slot class', async () => {
    const m = await send('Hi.');
    const row = rowOf(await get(`${P}/messages`, cookie), m.messageId);
    expect(row).toMatch(/<span class="chip cat-\d"><span class="k">From:<\/span> Alice<\/span>/);
    expect(row).toMatch(/<span class="chip cat-5"><span class="k">Kind:<\/span> plain<\/span>/);
  });
});

describe('admin overview: waiting messages', () => {
  it('shows the summary with the full text one click away, and short one-sentence messages whole', async () => {
    await send('Short one. With a warning: do NOT merge.');
    const long = `First part here. ${'More words follow. '.repeat(40)}the-very-end`;
    await send(long);
    const page = await get(P, cookie);
    expect(page).toContain('<div class="body">Short one. With a warning: do NOT merge.</div>');
    expect(page).toMatch(/<div class="body">First part here\. More words follow\.[^<]*\u2026<\/div><details class="full"><summary>Full text \(more\)<\/summary><div class="body">First part here\.[^<]*the-very-end<\/div>/);
  });
});

describe('other list chips', () => {
  it('to-dos carry a By chip and documents a Format chip, with their text', async () => {
    await addTodo(ctx, s.aliceA, s.project.id, 'do it');
    await saveDocument(ctx, s.aliceA, { projectId: s.project.id, name: 'notes', format: 'markdown', content: '# hi' });
    await saveDocument(ctx, s.aliceA, { projectId: s.project.id, name: 'data', format: 'json', content: '{}' });
    expect(await get(`${P}/todos`, cookie)).toMatch(/<span class="chip cat-\d"><span class="k">By:<\/span> Alice<\/span>/);
    const docs = await get(`${P}/documents`, cookie);
    expect(docs).toMatch(/<span class="chip cat-3"><span class="k">Format:<\/span> markdown<\/span>/);
    expect(docs).toMatch(/<span class="chip cat-4"><span class="k">Format:<\/span> json<\/span>/);
  });
});
