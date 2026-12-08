import type { Ctx } from '../ctx';
import type { MessageKind } from './messages';

// The admin Messages page reads here, not through messages.ts: it needs notes, defer reasons and the request id, which
// the agent-facing readers do not return. Read-only.

export type AdminRecipient = {
  name: string;
  deliveredAt: string | null;
  ackedAt: string | null;
  ackedBy: string | null;
  ackNote: string | null;
  deferredUntil: string | null;
  deferReason: string | null;
  escalatedAt: string | null;
};

export type AdminMessageLine = {
  id: number;
  from: string;
  body: string;
  kind: MessageKind;
  requiresAck: boolean;
  escalateAt: string | null;
  requestId: string | null;
  sentAt: string;
  withdrawnAt: string | null;
  /** Thread markers (Phase 1): the message this answers, the one it corrects, and who corrected it. */
  replyTo: number | null;
  supersedes: number | null;
  supersededBy: number | null;
  supersededAt: string | null;
  recipients: AdminRecipient[];
};

/** The newest `limit` messages of a project, newest first, each with every recipient's full delivery state. */
export async function adminMessageLines(ctx: Ctx, projectId: number, limit = 200): Promise<AdminMessageLine[]> {
  const { results: msgs } = await ctx.db
    .prepare(
      `SELECT id, sender_label, body, kind, requires_ack, escalate_at, request_id, created_at, withdrawn_at,
              reply_to, supersedes, superseded_by, superseded_at
       FROM messages WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .bind(projectId, limit)
    .all<{
      id: number; sender_label: string; body: string; kind: MessageKind; requires_ack: number; escalate_at: string | null;
      request_id: string | null; created_at: string; withdrawn_at: string | null;
      reply_to: number | null; supersedes: number | null; superseded_by: number | null; superseded_at: string | null;
    }>();
  if (!msgs.length) return [];
  const { results: recs } = await ctx.db
    .prepare(
      `SELECT r.message_id, a.name, r.delivered_at, r.acked_at, r.acked_by, r.ack_note, r.deferred_until, r.defer_reason, r.escalated_at
       FROM message_recipients r JOIN agents a ON a.id = r.agent_id
       WHERE r.message_id IN (SELECT id FROM messages WHERE project_id = ? ORDER BY id DESC LIMIT ?) ORDER BY r.message_id, a.name`,
    )
    .bind(projectId, limit)
    .all<{
      message_id: number; name: string; delivered_at: string | null; acked_at: string | null; acked_by: string | null; ack_note: string | null;
      deferred_until: string | null; defer_reason: string | null; escalated_at: string | null;
    }>();
  const byMessage = new Map<number, AdminRecipient[]>();
  for (const r of recs) {
    const list = byMessage.get(r.message_id) ?? [];
    list.push({
      name: r.name, deliveredAt: r.delivered_at, ackedAt: r.acked_at, ackedBy: r.acked_by, ackNote: r.ack_note,
      deferredUntil: r.deferred_until, deferReason: r.defer_reason, escalatedAt: r.escalated_at,
    });
    byMessage.set(r.message_id, list);
  }
  return msgs.map((m) => ({
    id: m.id,
    from: m.sender_label,
    body: m.body,
    kind: m.kind,
    requiresAck: m.requires_ack === 1,
    escalateAt: m.escalate_at,
    requestId: m.request_id,
    sentAt: m.created_at,
    withdrawnAt: m.withdrawn_at,
    replyTo: m.reply_to,
    supersedes: m.supersedes,
    supersededBy: m.superseded_by,
    supersededAt: m.superseded_at,
    recipients: byMessage.get(m.id) ?? [],
  }));
}
