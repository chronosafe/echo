import type { Ctx } from '../ctx';
import { EchoError, ruleError } from '../errors';
import { addMinutes, parseZonedTime } from '../time';
import type { Actor } from '../types';
import { actorLabel } from '../types';
import { changeStmt } from './changelog';
import { requireMember } from './projects';

export const MAX_MESSAGE_BYTES = 8192;

export type MessageKind = 'plain' | 'hold' | 'approval_request' | 'system';

export type SendInput = {
  projectId: number;
  to: string;
  body: string;
  requiresAck: boolean;
  escalateAfterMin?: number;
  /**
   * Internal only: an absolute UTC ISO time, set by domain code (approval requests).
   * Never exposed through an API or MCP schema. Exclusive with escalateAfterMin; needs requiresAck.
   */
  escalateAt?: string;
  kind?: MessageKind;
  refId?: number;
  /**
   * Client-chosen idempotency key (agent senders only). Repeating it from the same sender in the same project
   * stores nothing new and returns the original message with duplicate: true.
   */
  requestId?: string;
  /** A parent message the caller can see in the same project; the new message joins its thread. Agents only. */
  replyTo?: number;
  /** One of the caller's own earlier plain messages that this one corrects. Agents only. */
  supersedes?: number;
};

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export type InboxItem = {
  messageId: number;
  projectId: number;
  projectName: string;
  kind: MessageKind;
  refId: number | null;
  from: string;
  body: string;
  requiresAck: boolean;
  sentAt: string;
  deliveredAt: string | null;
  deferredUntil: string | null;
  acknowledged: boolean;
  /** The root message's id (this message's own id when it is a root). */
  threadId: number;
  replyTo: number | null;
  /** The older message this one corrects. */
  supersedes: number | null;
  /** Set when a newer message corrects this one: it no longer awaits an acknowledgment. */
  supersededBy: number | null;
  /** 'sent' only in a thread view, for the caller's own messages. */
  direction: 'received' | 'sent';
};

export type SentStatus = {
  messageId: number;
  sentAt: string;
  withdrawn: boolean;
  threadId: number;
  replyTo: number | null;
  supersedes: number | null;
  supersededBy: number | null;
  supersededAt: string | null;
  escalateAt: string | null;
  recipients: {
    name: string;
    delivered: boolean;
    deferredUntil: string | null;
    deferReason: string | null;
    acknowledged: boolean;
    note: string | null;
    escalated: boolean;
  }[];
};

export type PendingRow = {
  messageId: number;
  projectId: number;
  from: string;
  body: string;
  sentAt: string;
  escalateAt: string | null;
  requiresAck: boolean;
  recipientId: number;
  recipient: string;
  deliveredAt: string | null;
  deferredUntil: string | null;
  deferReason: string | null;
  escalatedAt: string | null;
  lastCheckedInAt: string | null;
};

const ECHO: Actor = { kind: 'system', name: 'Echo' };
const ADMIN: Actor = { kind: 'admin' };

// ---------------------------------------------------------------- helpers

function bytesOf(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** To-do and event titles share the message limit (8,192 bytes of UTF-8). */
export function checkTitleSize(title: string, what: 'to-do' | 'event'): void {
  const n = bytesOf(title);
  if (n > MAX_MESSAGE_BYTES) {
    throw ruleError(
      'TITLE_TOO_LARGE',
      `The ${what} title is ${n} bytes; the limit is ${MAX_MESSAGE_BYTES}.`,
      `Keep the title short: ${what} titles are limited to ${MAX_MESSAGE_BYTES} bytes. Put the detail in a project document (echo_doc_save) and name the document in the title.`,
    );
  }
}

function minutesOk(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 1440;
}

function badMinutes(n: number) {
  return ruleError('BAD_MINUTES', `${n} minutes is not allowed.`, 'Use a whole number of minutes from 1 to 1440.');
}

function excerpt(body: string): string {
  const one = body.replace(/\s+/g, ' ').trim();
  return one.length > 80 ? one.slice(0, 77) + '...' : one;
}

export type NewMessage = {
  projectId: number;
  senderAgentId: number | null;
  label: string;
  body: string;
  requiresAck: boolean;
  escalateAt: string | null;
  kind: MessageKind;
  refId: number | null;
  recipientIds: number[];
  /** Set only for an idempotent send: the insert then does nothing on a conflict and the rest of the group is skipped. */
  requestId?: string | null;
  /** Threading, only for a reply or a correction (sendMessage has validated them). */
  replyTo?: number | null;
  threadId?: number | null;
  /**
   * A correction: the insert applies only if the old message is still the sender's own plain message, not withdrawn and
   * not superseded, and the same batch then marks it superseded. Everything after the insert is guarded.
   */
  supersedes?: number | null;
};

/**
 * Statements that store one message, its recipient rows and its change entry.
 * They must run in one db.batch(); D1 runs a batch as one transaction, so the
 * MAX(id) lookups below see the message inserted by the first statement.
 */
export function newMessageStmts(ctx: Ctx, actor: Actor, m: NewMessage, guarded = false): D1PreparedStatement[] {
  // guarded: every statement runs only if the one before it changed a row, so the whole group is
  // skipped when the statement ahead of it in the batch did not apply.
  // With a requestId the first insert is unguarded but ignored on a conflict with the unique request_id index
  // (changes() is then 0), so every later statement is guarded and the whole group is skipped.
  const idem = m.requestId != null;
  const sup = m.supersedes != null;
  const threaded = m.replyTo != null || m.threadId != null || sup;
  const rest = guarded || idem || sup;
  const g = rest ? ' WHERE changes() > 0' : '';
  // The request_id and threading columns are named only in this INSERT when used. Reads name the threading columns,
  // so migration 0004 must be applied before the Worker is deployed (docs/setup.md).
  const extraCols = [...(idem ? ['request_id'] : []), ...(threaded ? ['reply_to', 'thread_id', 'supersedes'] : [])];
  const cols = `project_id, sender_agent_id, sender_label, body, requires_ack, escalate_at, kind, ref_id, created_at${extraCols.map((c) => ', ' + c).join('')}`;
  const marks = '?,?,?,?,?,?,?,?,?' + ',?'.repeat(extraCols.length);
  const binds: (string | number | null)[] = [
    m.projectId, m.senderAgentId, m.label, m.body, m.requiresAck ? 1 : 0, m.escalateAt, m.kind, m.refId, ctx.now(),
    ...(idem ? [m.requestId!] : []),
    ...(threaded ? [m.replyTo ?? null, m.threadId ?? null, m.supersedes ?? null] : []),
  ];
  let insertSql: string;
  if (sup) {
    // Conditional: the old message must still be the sender's own live plain message. Zero rows inserted means the
    // rest of the group is skipped (every later statement is guarded by changes()).
    binds.push(m.supersedes!, m.projectId, m.senderAgentId);
    insertSql = `INSERT INTO messages (${cols})
           SELECT ${marks} WHERE EXISTS (SELECT 1 FROM messages WHERE id = ? AND project_id = ? AND sender_agent_id = ?
             AND kind = 'plain' AND withdrawn_at IS NULL AND superseded_by IS NULL)
           ON CONFLICT DO NOTHING`;
  } else if (guarded) {
    insertSql = `INSERT INTO messages (${cols})
           SELECT ${marks}${g}`;
  } else {
    insertSql = `INSERT INTO messages (${cols})
           VALUES (${marks})${idem ? ' ON CONFLICT DO NOTHING' : ''}`;
  }
  const insert = ctx.db.prepare(insertSql).bind(...binds);
  return [
    insert,
    ...m.recipientIds.map((id) =>
      ctx.db
        .prepare(
          rest
            ? `INSERT INTO message_recipients (message_id, agent_id) SELECT (SELECT MAX(id) FROM messages), ?${g}`
            : `INSERT INTO message_recipients (message_id, agent_id) VALUES ((SELECT MAX(id) FROM messages), ?)`,
        )
        .bind(id),
    ),
    changeStmt(
      ctx,
      { projectId: m.projectId, actor, kind: 'message.sent', data: { to: m.recipientIds, requiresAck: m.requiresAck, kind: m.kind } },
      { guarded: rest },
    ),
    ctx.db.prepare(
      `UPDATE change_log SET subject_id = (SELECT MAX(id) FROM messages)
       WHERE seq = (SELECT MAX(seq) FROM change_log)${rest ? ' AND changes() > 0' : ''}`,
    ),
    ...(sup
      ? [
          ctx.db
            .prepare(
              `UPDATE messages SET superseded_by = (SELECT MAX(id) FROM messages), superseded_at = ?
               WHERE id = ? AND superseded_by IS NULL AND changes() > 0`,
            )
            .bind(ctx.now(), m.supersedes!),
          ctx.db
            .prepare(
              `INSERT INTO change_log (project_id, at, actor, kind, subject_id, data)
               SELECT ?,?,?,?,?, json_object('by', (SELECT MAX(id) FROM messages)) WHERE changes() > 0`,
            )
            .bind(m.projectId, ctx.now(), actorLabel(actor), 'message.superseded', m.supersedes!),
        ]
      : []),
  ];
}

/** A message from Echo to the original sender, or no statements when the sender is not an agent. */
export function noticeStmts(ctx: Ctx, original: { project_id: number; sender_agent_id: number | null }, body: string): D1PreparedStatement[] {
  if (original.sender_agent_id === null) return [];
  return newMessageStmts(
    ctx,
    ECHO,
    {
      projectId: original.project_id,
      senderAgentId: null,
      label: 'Echo',
      body,
      requiresAck: false,
      escalateAt: null,
      kind: 'system',
      refId: null,
      recipientIds: [original.sender_agent_id],
    },
    true,
  );
}

type ItemRow = {
  message_id: number;
  project_id: number;
  project_name: string;
  kind: MessageKind;
  ref_id: number | null;
  sender_label: string;
  body: string;
  requires_ack: number;
  created_at: string;
  delivered_at: string | null;
  deferred_until: string | null;
  acked_at: string | null;
  thread_id: number | null;
  reply_to: number | null;
  supersedes: number | null;
  superseded_by: number | null;
};

const ITEM_SELECT = `
  SELECT m.id AS message_id, m.project_id, p.name AS project_name, m.kind, m.ref_id, m.sender_label, m.body,
         m.requires_ack, m.created_at, r.delivered_at, r.deferred_until, r.acked_at,
         m.thread_id, m.reply_to, m.supersedes, m.superseded_by
  FROM message_recipients r
  JOIN messages m ON m.id = r.message_id
  JOIN projects p ON p.id = m.project_id
  JOIN project_agents pa ON pa.project_id = m.project_id AND pa.agent_id = r.agent_id
  WHERE r.agent_id = ? AND m.withdrawn_at IS NULL`;

function toItem(r: ItemRow): InboxItem {
  return {
    messageId: r.message_id,
    projectId: r.project_id,
    projectName: r.project_name,
    kind: r.kind,
    refId: r.ref_id,
    from: r.sender_label,
    body: r.body,
    requiresAck: r.requires_ack === 1,
    sentAt: r.created_at,
    deliveredAt: r.delivered_at,
    deferredUntil: r.deferred_until,
    acknowledged: r.acked_at !== null,
    threadId: r.thread_id ?? r.message_id,
    replyTo: r.reply_to,
    supersedes: r.supersedes,
    supersededBy: r.superseded_by,
    direction: 'received',
  };
}

async function itemsByIds(ctx: Ctx, agentId: number, messageIds: number[]): Promise<InboxItem[]> {
  if (!messageIds.length) return [];
  const { results } = await ctx.db
    .prepare(`${ITEM_SELECT} AND m.id IN (SELECT value FROM json_each(?)) ORDER BY m.id`)
    .bind(agentId, JSON.stringify(messageIds))
    .all<ItemRow>();
  return results.map(toItem);
}

/**
 * For an UPDATE of message_recipients: the row's message is not withdrawn or superseded and the agent (?1) is still in its
 * project. Correlated, so each candidate row looks its message up by id instead of reading every message.
 */
const VISIBLE_IDS = `EXISTS (
  SELECT 1 FROM messages m JOIN project_agents pa ON pa.project_id = m.project_id AND pa.agent_id = ?1
  WHERE m.id = message_recipients.message_id AND m.withdrawn_at IS NULL AND m.superseded_by IS NULL)`;

/** Deferred items whose time has passed come back: the deferral is cleared and they are reported once. */
async function resurfaceDeferred(ctx: Ctx, agentId: number): Promise<number[]> {
  const { results } = await ctx.db
    .prepare(
      `UPDATE message_recipients SET deferred_until = NULL
       WHERE agent_id = ?1 AND deferred_until IS NOT NULL AND deferred_until <= ?2 AND acked_at IS NULL AND ${VISIBLE_IDS}
       RETURNING message_id`,
    )
    .bind(agentId, ctx.now())
    .all<{ message_id: number }>();
  return results.map((r) => r.message_id);
}

/**
 * One UPDATE decides who delivered each item; only the rows it returns are fresh. The change entries
 * ride in the same batch, one per (message, agent), and only for rows this batch delivered.
 */
async function deliver(ctx: Ctx, agentId: number, onlyIds?: number[]): Promise<number[]> {
  const filter = onlyIds ? ` AND message_id IN (SELECT value FROM json_each(?3))` : '';
  const upd = ctx.db.prepare(
    `UPDATE message_recipients SET delivered_at = ?2
     WHERE agent_id = ?1 AND delivered_at IS NULL AND acked_at IS NULL AND ${VISIBLE_IDS}${filter}
     RETURNING message_id`,
  );
  const log = ctx.db.prepare(
    `INSERT INTO change_log (project_id, at, actor, kind, subject_id, data)
     SELECT m.project_id, ?2, a.name, 'message.delivered', r.message_id, NULL
     FROM message_recipients r JOIN messages m ON m.id = r.message_id JOIN agents a ON a.id = r.agent_id
     WHERE r.agent_id = ?1 AND r.delivered_at = ?2 AND r.acked_at IS NULL AND r.deferred_until IS NULL${
       onlyIds ? ' AND r.message_id IN (SELECT value FROM json_each(?3))' : ''
     }
       AND NOT EXISTS (SELECT 1 FROM change_log c WHERE c.kind = 'message.delivered' AND c.subject_id = r.message_id AND c.actor = a.name)`,
  );
  const args = onlyIds ? [agentId, ctx.now(), JSON.stringify(onlyIds)] : [agentId, ctx.now()];
  const [res] = await ctx.db.batch([upd.bind(...args), log.bind(...args)]);
  return (res.results as { message_id: number }[]).map((r) => r.message_id);
}

// ---------------------------------------------------------------- send

export type SendResult = {
  messageId: number;
  recipients: string[];
  duplicate?: boolean;
  threadId: number;
  replyTo: number | null;
  supersedes: number | null;
};

/** The message this sender already stored under the request id, as a repeat's reply; refuses a different message. */
async function existingByRequestId(ctx: Ctx, projectId: number, senderId: number, requestId: string, input: SendInput): Promise<SendResult | null> {
  const row = await ctx.db
    .prepare('SELECT * FROM messages WHERE project_id = ? AND sender_agent_id = ? AND request_id = ?')
    .bind(projectId, senderId, requestId)
    .first<{ id: number; body: string; requires_ack: number; reply_to?: number | null; thread_id?: number | null; supersedes?: number | null }>();
  if (!row) return null;
  const { results } = await ctx.db
    .prepare('SELECT a.name FROM message_recipients r JOIN agents a ON a.id = r.agent_id WHERE r.message_id = ? ORDER BY a.name')
    .bind(row.id)
    .all<{ name: string }>();
  // A named recipient must be one the original went to ("all" is not compared: it expands with membership).
  const want = input.to.trim().toLowerCase();
  const otherRecipient = input.to !== 'all' && !results.some((r) => r.name.toLowerCase() === want);
  // A reply_to left out next to a supersedes is derived from the old message, so only an explicit one is compared.
  const replyDiffers = (input.replyTo !== undefined || input.supersedes === undefined) && (row.reply_to ?? null) !== (input.replyTo ?? null);
  const supersedesDiffers = (row.supersedes ?? null) !== (input.supersedes ?? null);
  if (row.body !== input.body || (row.requires_ack === 1) !== input.requiresAck || otherRecipient || replyDiffers || supersedesDiffers) {
    throw ruleError(
      'REQUEST_ID_REUSED',
      `request_id "${requestId}" was already used for a different message (message ${row.id}); nothing was sent.`,
      `To retry message ${row.id}, send exactly the same to, body, requires_ack, reply_to and supersedes with the same request_id. To send a new message, use a new request_id.`,
      409,
    );
  }
  return {
    messageId: row.id,
    recipients: results.map((r) => r.name),
    duplicate: true,
    threadId: row.thread_id ?? row.id,
    replyTo: row.reply_to ?? null,
    supersedes: row.supersedes ?? null,
  };
}

type OldRow = {
  id: number;
  project_id: number;
  sender_agent_id: number | null;
  kind: MessageKind;
  withdrawn_at: string | null;
  superseded_by: number | null;
  thread_id: number | null;
  reply_to: number | null;
};

/** Refuses with the specific reason when a message cannot be corrected by this sender (also used after a lost race). */
async function loadSupersedable(ctx: Ctx, senderId: number, projectId: number, id: number): Promise<OldRow> {
  const old = await ctx.db
    .prepare(`SELECT id, project_id, sender_agent_id, kind, withdrawn_at, superseded_by, thread_id, reply_to FROM messages WHERE id = ?`)
    .bind(id)
    .first<OldRow>();
  if (!old || old.project_id !== projectId) {
    throw ruleError('NOT_SENDER', `There is no message ${id} that you sent in this project.`, 'You can only correct your own messages. Check the id, or reply to the message (reply_to).', 404);
  }
  if (old.sender_agent_id !== senderId) {
    // Same answer as a missing message, so ids cannot be probed for who sent them.
    throw ruleError('NOT_SENDER', `There is no message ${id} that you sent in this project.`, 'You can only correct your own messages. Check the id, or reply to the message (reply_to).', 404);
  }
  if (old.kind !== 'plain') {
    throw ruleError('NOT_SUPERSEDABLE', `Message ${id} is a ${old.kind} message.`, 'Only plain messages can be corrected. Holds and approvals have their own tools.', 409);
  }
  if (old.withdrawn_at) {
    throw ruleError('MESSAGE_WITHDRAWN', `Message ${id} was withdrawn.`, 'A withdrawn message cannot be corrected. Send a new message.', 409);
  }
  if (old.superseded_by !== null) {
    throw ruleError(
      'ALREADY_SUPERSEDED',
      `Message ${id} was already corrected by message ${old.superseded_by}.`,
      `Correct message ${old.superseded_by} instead (supersedes: ${old.superseded_by}), or reply to it.`,
      409,
    );
  }
  return old;
}

/** The parent of a reply: it must be in this project and be one the caller sent or received. */
async function loadParent(ctx: Ctx, agentId: number, projectId: number, id: number): Promise<{ id: number; thread_id: number | null; withdrawn_at: string | null }> {
  const p = await ctx.db
    .prepare(
      `SELECT m.id, m.thread_id, m.withdrawn_at FROM messages m
       WHERE m.id = ?1 AND m.project_id = ?2
         AND (m.sender_agent_id = ?3 OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_id = m.id AND r.agent_id = ?3))`,
    )
    .bind(id, projectId, agentId)
    .first<{ id: number; thread_id: number | null; withdrawn_at: string | null }>();
  if (!p) {
    throw ruleError('UNKNOWN_PARENT', `There is no message ${id} that you can reply to in this project.`, 'reply_to must be a message you sent or received in this project; check the id in your inbox.', 404);
  }
  if (p.withdrawn_at) {
    throw ruleError('PARENT_WITHDRAWN', `Message ${id} was withdrawn.`, 'Send a new message instead of replying to it.', 409);
  }
  return p;
}

export async function sendMessage(ctx: Ctx, actor: Actor, input: SendInput): Promise<SendResult> {
  if (!input.body.trim()) {
    throw ruleError('EMPTY_MESSAGE', 'The message is empty.', 'Write the message text, then send it again.');
  }
  const n = bytesOf(input.body);
  if (n > MAX_MESSAGE_BYTES) {
    throw ruleError(
      'MESSAGE_TOO_LARGE',
      `The message is ${n} bytes; the limit is ${MAX_MESSAGE_BYTES}.`,
      `Messages are limited to ${MAX_MESSAGE_BYTES} bytes; this one is ${n} bytes. Save the long content as a project document (echo_doc_save) and send a short message naming the document.`,
    );
  }

  let escalateAt: string | null = null;
  if (input.escalateAfterMin !== undefined && input.escalateAt !== undefined) {
    throw ruleError('BAD_ESCALATION', 'Both an escalation delay and an escalation time were given.', 'Give only escalateAfterMin.');
  }
  if ((input.escalateAfterMin !== undefined || input.escalateAt !== undefined) && !input.requiresAck) {
    throw ruleError(
      'ESCALATION_NEEDS_ACK',
      'Escalation only applies to a message that requires acknowledgment.',
      'Set requiresAck to true, or leave out the escalation.',
    );
  }
  if (input.escalateAfterMin !== undefined) {
    if (!minutesOk(input.escalateAfterMin)) throw badMinutes(input.escalateAfterMin);
    escalateAt = addMinutes(ctx.now(), input.escalateAfterMin);
  } else if (input.escalateAt !== undefined) {
    escalateAt = parseZonedTime(input.escalateAt).utc;
  }

  if (actor.kind === 'agent') await requireMember(ctx, actor.agentId, input.projectId);
  const senderId = actor.kind === 'agent' ? actor.agentId : null;
  if ((input.replyTo !== undefined || input.supersedes !== undefined) && senderId === null) {
    throw ruleError('THREADS_NEED_AGENT', 'reply_to and supersedes can only be sent by an agent.', 'Send the message as an agent.');
  }

  const requestId = input.requestId;
  if (requestId !== undefined) {
    if (senderId === null || !REQUEST_ID_PATTERN.test(requestId)) {
      throw ruleError('BAD_REQUEST_ID', 'request_id must be 1 to 64 characters from A-Z a-z 0-9 . _ : - .', 'Use a short id such as "ack-pr-42-1", and send it from an agent.');
    }
    const prior = await existingByRequestId(ctx, input.projectId, senderId, requestId, input);
    if (prior) return prior;
  }

  const { results: members } = await ctx.db
    .prepare(
      `SELECT a.id, a.name FROM agents a JOIN project_agents pa ON pa.agent_id = a.id
       WHERE pa.project_id = ? AND a.revoked_at IS NULL ORDER BY a.name`,
    )
    .bind(input.projectId)
    .all<{ id: number; name: string }>();

  let targets: { id: number; name: string }[];
  if (input.to === 'all') {
    targets = members.filter((m) => m.id !== senderId);
    if (!targets.length) {
      throw ruleError('NO_RECIPIENTS', 'There is nobody else in this project to send to.', 'Ask the owner to add agents to the project, or name a recipient.');
    }
  } else {
    const want = input.to.trim().toLowerCase();
    const hit = members.find((m) => m.name.toLowerCase() === want);
    if (!hit) {
      throw ruleError(
        'UNKNOWN_RECIPIENT',
        `"${input.to}" is not an agent in this project.`,
        `Send to one of: ${members.map((m) => m.name).join(', ') || '(no agents)'}, or to "all".`,
        404,
      );
    }
    targets = [hit];
  }

  // Threading, validated after the retry lookup so a retry never trips on state its own first send changed.
  let replyTo: number | null = null;
  let threadId: number | null = null;
  if (input.replyTo !== undefined) {
    const parent = await loadParent(ctx, senderId!, input.projectId, input.replyTo);
    replyTo = parent.id;
    threadId = parent.thread_id ?? parent.id;
  }
  if (input.supersedes !== undefined) {
    const old = await loadSupersedable(ctx, senderId!, input.projectId, input.supersedes);
    const oldThread = old.thread_id ?? old.id;
    if (replyTo === null) {
      replyTo = old.reply_to;
      threadId = oldThread;
    } else if (threadId !== oldThread) {
      throw ruleError(
        'SUPERSEDE_THREAD_MISMATCH',
        `Message ${old.id} is in thread ${oldThread}, but reply_to ${replyTo} is in thread ${threadId}.`,
        'A correction stays in its original thread: leave out reply_to, or reply to a message in the same thread.',
        409,
      );
    }
    // A correction must reach everyone the original reached who is still in the project.
    const { results: before } = await ctx.db
      .prepare(
        `SELECT a.id, a.name FROM message_recipients r JOIN agents a ON a.id = r.agent_id
         JOIN project_agents pa ON pa.agent_id = a.id AND pa.project_id = ?2
         WHERE r.message_id = ?1 AND a.revoked_at IS NULL ORDER BY a.name`,
      )
      .bind(old.id, input.projectId)
      .all<{ id: number; name: string }>();
    const missing = before.filter((b) => b.id !== senderId && !targets.some((t) => t.id === b.id)).map((b) => b.name);
    if (missing.length) {
      throw ruleError(
        'SUPERSEDE_RECIPIENTS',
        `The correction would not reach ${missing.join(', ')}, who received message ${old.id}.`,
        `Send the correction to "all", or to a recipient list that includes ${missing.join(', ')}. You may add recipients.`,
        409,
      );
    }
  }

  const results = await ctx.db.batch(
    newMessageStmts(ctx, actor, {
      projectId: input.projectId,
      senderAgentId: senderId,
      label: actorLabel(actor),
      body: input.body,
      requiresAck: input.requiresAck,
      escalateAt,
      kind: input.kind ?? 'plain',
      refId: input.refId ?? null,
      recipientIds: targets.map((t) => t.id),
      requestId: requestId ?? null,
      replyTo,
      threadId,
      supersedes: input.supersedes ?? null,
    }),
  );
  const threading = (id: number) => ({ threadId: threadId ?? id, replyTo, supersedes: input.supersedes ?? null });
  if (results[0].meta.changes === 0) {
    if (requestId !== undefined) {
      // Lost a race with a concurrent send of the same request id: the unique index kept one row, so answer with that one.
      const prior = await existingByRequestId(ctx, input.projectId, senderId!, requestId, input);
      if (prior) return prior;
    }
    // A correction that lost a race (the old message was corrected or withdrawn since the check, or the unique index
    // on supersedes turned a rival into zero changes): say why.
    if (input.supersedes !== undefined) await loadSupersedable(ctx, senderId!, input.projectId, input.supersedes);
    throw ruleError('SEND_NOT_STORED', 'The message was not stored.', 'Retry with the same request_id.', 503);
  }
  const messageId = results[0].meta.last_row_id as number;
  if (requestId !== undefined) {
    return { messageId, recipients: targets.map((t) => t.name), duplicate: false, ...threading(messageId) };
  }
  return { messageId, recipients: targets.map((t) => t.name), ...threading(messageId) };
}

// ---------------------------------------------------------------- reading

export async function readInbox(
  ctx: Ctx,
  agentId: number,
  opts: { projectId?: number; includeAcknowledged?: boolean } = {},
): Promise<InboxItem[]> {
  if (opts.projectId !== undefined) await requireMember(ctx, agentId, opts.projectId);
  await resurfaceDeferred(ctx, agentId);
  const where =
    (opts.projectId !== undefined ? ' AND m.project_id = ?' : '') +
    (opts.includeAcknowledged ? '' : ' AND m.superseded_by IS NULL AND r.acked_at IS NULL AND (r.delivered_at IS NULL OR m.requires_ack = 1)');
  const binds: number[] = [agentId];
  if (opts.projectId !== undefined) binds.push(opts.projectId);
  const { results } = await ctx.db.prepare(`${ITEM_SELECT}${where} ORDER BY m.id`).bind(...binds).all<ItemRow>();
  const undelivered = results.filter((r) => r.delivered_at === null).map((r) => r.message_id);
  await deliver(ctx, agentId, undelivered);
  return itemsByIds(ctx, agentId, results.map((r) => r.message_id));
}

export async function takeForHook(ctx: Ctx, agentId: number): Promise<{ fresh: InboxItem[]; awaitingAck: InboxItem[] }> {
  const back = await resurfaceDeferred(ctx, agentId);
  const delivered = await deliver(ctx, agentId);
  const fresh = await itemsByIds(ctx, agentId, [...new Set([...delivered, ...back])]);

  // A fresh item shows in awaitingAck from the second take on.
  const freshIds = new Set(fresh.map((i) => i.messageId));
  return { fresh, awaitingAck: (await awaitingAckFor(ctx, agentId)).filter((i) => !freshIds.has(i.messageId)) };
}

/**
 * Read-only mirror of what the next takeForHook would report as fresh: messages not yet delivered to this agent,
 * plus deferred ones whose time has passed. Same visibility rules (ITEM_SELECT). Writes nothing: no delivery
 * mark, no resurface, no change-log entry. Delivered messages that only await an ack are not counted.
 * Returns ids and sender labels only, never bodies.
 */
export async function peekForHook(ctx: Ctx, agentId: number): Promise<{ messageId: number; from: string }[]> {
  const { results } = await ctx.db
    .prepare(
      `${ITEM_SELECT} AND m.superseded_by IS NULL AND r.acked_at IS NULL
       AND (r.delivered_at IS NULL OR (r.deferred_until IS NOT NULL AND r.deferred_until <= ?)) ORDER BY m.id`,
    )
    .bind(agentId, ctx.now())
    .all<ItemRow>();
  return results.map((r) => ({ messageId: r.message_id, from: r.sender_label }));
}

async function awaitingRows(ctx: Ctx, agentId: number, deliveredOnly: boolean): Promise<ItemRow[]> {
  const { results } = await ctx.db
    .prepare(
      `${ITEM_SELECT} AND m.superseded_by IS NULL AND m.requires_ack = 1 AND r.acked_at IS NULL${deliveredOnly ? ' AND r.delivered_at IS NOT NULL' : ''}
       AND (r.deferred_until IS NULL OR r.deferred_until <= ?) ORDER BY m.id`,
    )
    .bind(agentId, ctx.now())
    .all<ItemRow>();
  return results;
}

/** Delivered, unacknowledged, requires-ack messages that are not deferred right now. Read-only. */
export async function awaitingAckFor(ctx: Ctx, agentId: number): Promise<InboxItem[]> {
  return (await awaitingRows(ctx, agentId, true)).map(toItem);
}

/**
 * For the Stop hook: every unacknowledged, non-deferred requires-ack message, delivered or not. Undelivered ones
 * are marked delivered here (the hook prints them). Plain messages are left alone for the next poll.
 */
export async function takeAwaitingForStop(ctx: Ctx, agentId: number): Promise<InboxItem[]> {
  const rows = await awaitingRows(ctx, agentId, false);
  const undelivered = rows.filter((r) => r.delivered_at === null).map((r) => r.message_id);
  if (undelivered.length) await deliver(ctx, agentId, undelivered);
  return itemsByIds(ctx, agentId, rows.map((r) => r.message_id));
}

// ---------------------------------------------------------------- defer and acknowledge

type RecipientRow = {
  project_id: number;
  sender_agent_id: number | null;
  body: string;
  requires_ack: number;
  withdrawn_at: string | null;
  superseded_by: number | null;
  acked_at: string | null;
  agent_name: string;
};

async function loadRecipient(ctx: Ctx, agentId: number, messageId: number): Promise<RecipientRow> {
  const row = await ctx.db
    .prepare(
      `SELECT m.project_id, m.sender_agent_id, m.body, m.requires_ack, m.withdrawn_at, m.superseded_by, r.acked_at, a.name AS agent_name
       FROM message_recipients r JOIN messages m ON m.id = r.message_id JOIN agents a ON a.id = r.agent_id
       WHERE r.message_id = ? AND r.agent_id = ?`,
    )
    .bind(messageId, agentId)
    .first<RecipientRow>();
  if (!row) {
    throw ruleError('NOT_RECIPIENT', `Message ${messageId} was not sent to you.`, 'Check the message id in your inbox.', 403);
  }
  if (row.withdrawn_at) {
    throw ruleError('MESSAGE_WITHDRAWN', `Message ${messageId} was withdrawn by its sender.`, 'Nothing more is needed for it.', 409);
  }
  // An already-acknowledged row keeps its idempotent retry (acknowledge returns, defer says ALREADY_ACKNOWLEDGED).
  if (row.superseded_by !== null && !row.acked_at) {
    throw ruleError(
      'MESSAGE_SUPERSEDED',
      `Message ${messageId} was corrected by message ${row.superseded_by}.`,
      `Read and acknowledge message ${row.superseded_by} instead; message ${messageId} no longer needs an answer.`,
      409,
    );
  }
  return row;
}

export async function deferMessage(ctx: Ctx, agentId: number, messageId: number, forMinutes: number, reason: string): Promise<void> {
  const why = reason.trim();
  if (!why) {
    throw ruleError('REASON_REQUIRED', 'A deferral needs a reason.', 'Say why you cannot act yet, for example "waiting on the owner".');
  }
  if (!minutesOk(forMinutes)) throw badMinutes(forMinutes);
  const row = await loadRecipient(ctx, agentId, messageId);
  if (!row.requires_ack) {
    throw ruleError('NOT_DEFERRABLE', `Message ${messageId} does not require acknowledgment.`, 'Only messages that require acknowledgment can be deferred; just read it.');
  }
  if (row.acked_at) {
    throw ruleError('ALREADY_ACKNOWLEDGED', `Message ${messageId} is already acknowledged.`, 'Nothing more is needed for it.', 409);
  }
  const until = addMinutes(ctx.now(), forMinutes);
  const actor: Actor = { kind: 'agent', agentId, name: row.agent_name };
  await ctx.db.batch([
    ctx.db
      .prepare(
        `UPDATE message_recipients SET deferred_until = ?, defer_reason = ?, delivered_at = COALESCE(delivered_at, ?)
         WHERE message_id = ? AND agent_id = ? AND acked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM messages WHERE id = ? AND (withdrawn_at IS NOT NULL OR superseded_by IS NOT NULL))`,
      )
      .bind(until, why, ctx.now(), messageId, agentId, messageId),
    changeStmt(ctx, { projectId: row.project_id, actor, kind: 'message.deferred', subjectId: messageId, data: { until, reason: why } }, { guarded: true }),
    ...noticeStmts(
      ctx,
      row,
      `${row.agent_name} deferred your message #${messageId} ("${excerpt(row.body)}") until ${until}: ${why}`,
    ),
  ]);
}

/** The statements that acknowledge one recipient row: the update, then its change_log entry guarded by changes(). */
function ackRecipientStmts(
  ctx: Ctx,
  row: Pick<RecipientRow, 'project_id'>,
  agentId: number,
  messageId: number,
  n: string | null,
  by: { actor: Actor; label: string },
  /** Only when this hold acknowledgment landed: a refused hold acknowledgment must change nothing. */
  holdAck?: { holdId: number; at: string },
): D1PreparedStatement[] {
  const binds: (string | number | null)[] = [ctx.now(), n, by.label, ctx.now(), messageId, agentId, messageId];
  if (holdAck) binds.push(holdAck.holdId, holdAck.at, by.label);
  return [
    ctx.db
      .prepare(
        `UPDATE message_recipients
         SET acked_at = ?, ack_note = ?, acked_by = ?, deferred_until = NULL, delivered_at = COALESCE(delivered_at, ?)
         WHERE message_id = ? AND agent_id = ? AND acked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM messages WHERE id = ? AND (withdrawn_at IS NOT NULL OR superseded_by IS NOT NULL))` +
          (holdAck ? ` AND EXISTS (SELECT 1 FROM holds WHERE id = ? AND acked_at = ? AND acked_by = ?)` : ''),
      )
      .bind(...binds),
    changeStmt(ctx, { projectId: row.project_id, actor: by.actor, kind: 'message.acknowledged', subjectId: messageId, data: { agentId, note: n } }, { guarded: true }),
  ];
}

async function acknowledge(
  ctx: Ctx,
  agentId: number,
  messageId: number,
  note: string | undefined,
  by: { actor: Actor; label: string },
  notify: boolean,
): Promise<void> {
  const row = await loadRecipient(ctx, agentId, messageId);
  if (row.acked_at) return; // already acknowledged: retrying is safe and sends nothing more
  const n = note?.trim() || null;
  const onBehalf = by.actor.kind === 'agent' && by.actor.agentId === agentId ? '' : ` on behalf of ${row.agent_name}`;
  const text =
    `${by.label} acknowledged your message #${messageId} ("${excerpt(row.body)}")${onBehalf}` + (n ? `: ${n}` : '.');
  await ctx.db.batch([
    ...ackRecipientStmts(ctx, row, agentId, messageId, n, by),
    ...(notify && row.requires_ack ? noticeStmts(ctx, row, text) : []),
  ]);
}

/**
 * For a hold acknowledgment: the statements that also acknowledge this agent's own recipient row of the hold's
 * message. They are the ones the normal message acknowledgment builds, with no notice to the sender, because the
 * hold acknowledgment's notice already tells them. None when the agent has no row, or it is withdrawn or already
 * acknowledged. Put them last in the batch: they end in an entry guarded by changes().
 */
export async function ackOwnRecipientStmts(
  ctx: Ctx,
  actor: Extract<Actor, { kind: 'agent' }>,
  label: string,
  messageId: number,
  note: string,
  holdAck: { holdId: number; at: string },
): Promise<D1PreparedStatement[]> {
  let row: RecipientRow;
  try {
    row = await loadRecipient(ctx, actor.agentId, messageId);
  } catch (e) {
    if (e instanceof EchoError && (e.code === 'NOT_RECIPIENT' || e.code === 'MESSAGE_WITHDRAWN' || e.code === 'MESSAGE_SUPERSEDED')) return [];
    throw e;
  }
  if (row.acked_at) return [];
  return ackRecipientStmts(ctx, row, actor.agentId, messageId, note, { actor, label }, holdAck);
}

export async function ackMessage(ctx: Ctx, agentId: number, messageId: number, note?: string): Promise<void> {
  const a = await ctx.db.prepare(`SELECT name FROM agents WHERE id = ?`).bind(agentId).first<{ name: string }>();
  const name = a?.name ?? String(agentId);
  await acknowledge(ctx, agentId, messageId, note, { actor: { kind: 'agent', agentId, name }, label: name }, true);
}

/** For approvals: acknowledges a request message without telling the sender. */
export async function ackMessageInternal(ctx: Ctx, agentId: number, messageId: number, note: string): Promise<void> {
  const a = await ctx.db.prepare(`SELECT name FROM agents WHERE id = ?`).bind(agentId).first<{ name: string }>();
  const name = a?.name ?? String(agentId);
  await acknowledge(ctx, agentId, messageId, note, { actor: { kind: 'agent', agentId, name }, label: name }, false);
}

export async function adminAckMessage(ctx: Ctx, messageId: number, agentId: number): Promise<void> {
  await acknowledge(ctx, agentId, messageId, undefined, { actor: ADMIN, label: 'admin' }, true);
}

// ---------------------------------------------------------------- status, withdraw, pending

export async function messageStatus(ctx: Ctx, agentId: number, messageId?: number): Promise<SentStatus[]> {
  type StatusMsg = {
    id: number; created_at: string; withdrawn_at: string | null; escalate_at: string | null;
    thread_id: number | null; reply_to: number | null; supersedes: number | null; superseded_by: number | null; superseded_at: string | null;
  };
  const COLS = 'id, created_at, withdrawn_at, escalate_at, thread_id, reply_to, supersedes, superseded_by, superseded_at';
  let msgs: StatusMsg[];
  if (messageId !== undefined) {
    const m = await ctx.db
      .prepare(`SELECT ${COLS}, sender_agent_id FROM messages WHERE id = ?`)
      .bind(messageId)
      .first<StatusMsg & { sender_agent_id: number | null }>();
    if (!m || m.sender_agent_id !== agentId) {
      throw ruleError('NOT_SENDER', `You did not send message ${messageId}.`, 'Status is only available for messages you sent.', 403);
    }
    msgs = [m];
  } else {
    const { results } = await ctx.db
      .prepare(
        `SELECT ${COLS} FROM messages
         WHERE sender_agent_id = ? ORDER BY id DESC LIMIT 50`,
      )
      .bind(agentId)
      .all<StatusMsg>();
    msgs = results;
  }
  if (!msgs.length) return [];
  const { results: rec } = await ctx.db
    .prepare(
      `SELECT r.message_id, a.name, r.delivered_at, r.deferred_until, r.defer_reason, r.acked_at, r.ack_note, r.escalated_at
       FROM message_recipients r JOIN agents a ON a.id = r.agent_id
       WHERE r.message_id IN (SELECT value FROM json_each(?)) ORDER BY a.name`,
    )
    .bind(JSON.stringify(msgs.map((m) => m.id)))
    .all<{
      message_id: number; name: string; delivered_at: string | null; deferred_until: string | null; defer_reason: string | null;
      acked_at: string | null; ack_note: string | null; escalated_at: string | null;
    }>();
  return msgs.map((m) => ({
    messageId: m.id,
    sentAt: m.created_at,
    withdrawn: m.withdrawn_at !== null,
    threadId: m.thread_id ?? m.id,
    replyTo: m.reply_to,
    supersedes: m.supersedes,
    supersededBy: m.superseded_by,
    supersededAt: m.superseded_at,
    escalateAt: m.escalate_at,
    recipients: rec
      .filter((r) => r.message_id === m.id)
      .map((r) => ({
        name: r.name,
        delivered: r.delivered_at !== null,
        deferredUntil: r.deferred_until,
        deferReason: r.defer_reason,
        acknowledged: r.acked_at !== null,
        note: r.ack_note,
        escalated: r.escalated_at !== null,
      })),
  }));
}

export async function withdrawMessage(ctx: Ctx, actor: Actor, messageId: number): Promise<void> {
  const m = await ctx.db
    .prepare(`SELECT project_id, sender_agent_id, withdrawn_at FROM messages WHERE id = ?`)
    .bind(messageId)
    .first<{ project_id: number; sender_agent_id: number | null; withdrawn_at: string | null }>();
  if (!m) throw ruleError('NOT_SENDER', `There is no message ${messageId} that you sent.`, 'Check the message id.', 404);
  if (actor.kind === 'agent' ? m.sender_agent_id !== actor.agentId : actor.kind !== 'admin') {
    throw ruleError('NOT_SENDER', `You did not send message ${messageId}.`, 'Only the sender or the admin can withdraw a message.', 403);
  }
  if (m.withdrawn_at) return;
  const refused = () =>
    ruleError('ALREADY_ACKNOWLEDGED', `Message ${messageId} has already been acknowledged.`, 'An acknowledged message cannot be withdrawn. Send a follow-up message instead.', 409);

  // The guard is inside the UPDATE, so an acknowledgment that lands first wins; the change entry
  // is written in the same batch and only if the UPDATE applied.
  const [res] = await ctx.db.batch([
    ctx.db
      .prepare(
        `UPDATE messages SET withdrawn_at = ?
         WHERE id = ? AND withdrawn_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM message_recipients WHERE message_id = ? AND acked_at IS NOT NULL)`,
      )
      .bind(ctx.now(), messageId, messageId),
    changeStmt(ctx, { projectId: m.project_id, actor, kind: 'message.withdrawn', subjectId: messageId }, { guarded: true }),
  ]);
  if (!res.meta.changes) {
    const now = await ctx.db.prepare(`SELECT withdrawn_at FROM messages WHERE id = ?`).bind(messageId).first<{ withdrawn_at: string | null }>();
    if (now?.withdrawn_at) return; // someone else withdrew it first
    throw refused();
  }
}

/**
 * Admin page: recipient rows still waiting, oldest first: requires-ack ones not yet acknowledged, and plain ones not
 * yet delivered.
 */
export async function pendingMessages(ctx: Ctx, projectId: number): Promise<PendingRow[]> {
  const { results } = await ctx.db
    .prepare(
      `SELECT m.id AS message_id, m.project_id, m.sender_label, m.body, m.created_at, m.escalate_at, m.requires_ack,
              a.id AS recipient_id, a.name AS recipient, r.delivered_at, r.deferred_until, r.defer_reason,
              r.escalated_at, a.last_checked_in_at
       FROM message_recipients r
       JOIN messages m ON m.id = r.message_id
       JOIN agents a ON a.id = r.agent_id
       WHERE m.project_id = ? AND m.withdrawn_at IS NULL AND m.superseded_by IS NULL AND r.acked_at IS NULL AND (m.requires_ack = 1 OR r.delivered_at IS NULL)
       ORDER BY m.id, a.name`,
    )
    .bind(projectId)
    .all<{
      message_id: number; project_id: number; sender_label: string; body: string; created_at: string; escalate_at: string | null;
      requires_ack: number; recipient_id: number; recipient: string; delivered_at: string | null; deferred_until: string | null; defer_reason: string | null;
      escalated_at: string | null; last_checked_in_at: string | null;
    }>();
  return results.map((r) => ({
    messageId: r.message_id,
    projectId: r.project_id,
    from: r.sender_label,
    body: r.body,
    sentAt: r.created_at,
    escalateAt: r.escalate_at,
    requiresAck: r.requires_ack === 1,
    recipientId: r.recipient_id,
    recipient: r.recipient,
    deliveredAt: r.delivered_at,
    deferredUntil: r.deferred_until,
    deferReason: r.defer_reason,
    escalatedAt: r.escalated_at,
    lastCheckedInAt: r.last_checked_in_at,
  }));
}

export type MessageLine = {
  id: number;
  from: string;
  body: string;
  kind: MessageKind;
  requiresAck: boolean;
  sentAt: string;
  withdrawnAt: string | null;
  threadId: number;
  replyTo: number | null;
  supersedes: number | null;
  supersededBy: number | null;
  supersededAt: string | null;
  recipients: { name: string; deliveredAt: string | null; ackedAt: string | null; ackedBy: string | null; deferredUntil: string | null; escalatedAt: string | null }[];
};

/** Admin page: the newest `limit` messages of a project, newest first, each with every recipient's state. */
export async function allMessages(ctx: Ctx, projectId: number, limit = 200): Promise<MessageLine[]> {
  const { results: msgs } = await ctx.db
    .prepare(
      `SELECT id, sender_label, body, kind, requires_ack, created_at, withdrawn_at, thread_id, reply_to, supersedes, superseded_by, superseded_at
       FROM messages WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .bind(projectId, limit)
    .all<{
      id: number; sender_label: string; body: string; kind: MessageKind; requires_ack: number; created_at: string; withdrawn_at: string | null;
      thread_id: number | null; reply_to: number | null; supersedes: number | null; superseded_by: number | null; superseded_at: string | null;
    }>();
  if (!msgs.length) return [];
  const { results: recs } = await ctx.db
    .prepare(
      `SELECT r.message_id, a.name, r.delivered_at, r.acked_at, r.acked_by, r.deferred_until, r.escalated_at
       FROM message_recipients r JOIN agents a ON a.id = r.agent_id
       WHERE r.message_id IN (SELECT id FROM messages WHERE project_id = ? ORDER BY id DESC LIMIT ?) ORDER BY r.message_id, a.name`,
    )
    .bind(projectId, limit)
    .all<{ message_id: number; name: string; delivered_at: string | null; acked_at: string | null; acked_by: string | null; deferred_until: string | null; escalated_at: string | null }>();
  return msgs.map((m) => ({
    id: m.id,
    from: m.sender_label,
    body: m.body,
    kind: m.kind,
    requiresAck: m.requires_ack === 1,
    sentAt: m.created_at,
    withdrawnAt: m.withdrawn_at,
    threadId: m.thread_id ?? m.id,
    replyTo: m.reply_to,
    supersedes: m.supersedes,
    supersededBy: m.superseded_by,
    supersededAt: m.superseded_at,
    recipients: recs
      .filter((r) => r.message_id === m.id)
      .map((r) => ({ name: r.name, deliveredAt: r.delivered_at, ackedAt: r.acked_at, ackedBy: r.acked_by, deferredUntil: r.deferred_until, escalatedAt: r.escalated_at })),
  }));
}

// ---------------------------------------------------------------- threads

/** The first line of a message, whitespace collapsed, at most 120 characters. */
function subjectOf(body: string): string {
  const line = body.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l) ?? '';
  const chars = Array.from(line);
  return chars.length > 120 ? chars.slice(0, 117).join('') + '...' : line;
}

function noThread(id: number) {
  return ruleError('UNKNOWN_THREAD', `There is no thread containing message ${id} that you can see.`, 'Give the id of a message you sent or received (the thread_id from echo_threads or an inbox item).', 404);
}

/**
 * One thread as the caller sees it, oldest first: the messages sent to them (read semantics as the inbox: reading
 * delivers) and the messages they sent (direction 'sent', nothing delivered). Superseded messages are included with
 * supersededBy. By default the whole conversation is returned; includeAcknowledged: false keeps only what still waits.
 */
export async function readThread(
  ctx: Ctx,
  agentId: number,
  messageId: number,
  opts: { projectId?: number; includeAcknowledged?: boolean } = {},
): Promise<InboxItem[]> {
  // The id must be a message the caller sent or received (as for reply_to), so a thread id never leaks.
  const any = await ctx.db
    .prepare(
      `SELECT m.id, m.project_id, m.thread_id FROM messages m
       JOIN project_agents pa ON pa.project_id = m.project_id AND pa.agent_id = ?2
       WHERE m.id = ?1 AND (m.sender_agent_id = ?2 OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_id = m.id AND r.agent_id = ?2))`,
    )
    .bind(messageId, agentId)
    .first<{ id: number; project_id: number; thread_id: number | null }>();
  if (!any || (opts.projectId !== undefined && opts.projectId !== any.project_id)) throw noThread(messageId);
  const tid = any.thread_id ?? any.id;
  const all = opts.includeAcknowledged !== false;

  // No resurfaceDeferred here: it works on all of the caller's rows, and this read shows only one thread.
  const { results: recv } = await ctx.db
    .prepare(
      `${ITEM_SELECT} AND (m.id = ? OR m.thread_id = ?)${all ? '' : ' AND m.superseded_by IS NULL AND r.acked_at IS NULL AND (r.delivered_at IS NULL OR m.requires_ack = 1)'} ORDER BY m.id`,
    )
    .bind(agentId, tid, tid)
    .all<ItemRow>();
  await deliver(ctx, agentId, recv.filter((r) => r.delivered_at === null && r.superseded_by === null).map((r) => r.message_id));
  const items = await itemsByIds(ctx, agentId, recv.map((r) => r.message_id));

  if (all) {
    const have = new Set(items.map((i) => i.messageId));
    const { results: sent } = await ctx.db
      .prepare(
        `SELECT m.id AS message_id, m.project_id, p.name AS project_name, m.kind, m.ref_id, m.sender_label, m.body,
                m.requires_ack, m.created_at, NULL AS delivered_at, NULL AS deferred_until, NULL AS acked_at,
                m.thread_id, m.reply_to, m.supersedes, m.superseded_by
         FROM messages m JOIN projects p ON p.id = m.project_id
         JOIN project_agents pa ON pa.project_id = m.project_id AND pa.agent_id = ?1
         WHERE m.sender_agent_id = ?1 AND m.withdrawn_at IS NULL AND (m.id = ?2 OR m.thread_id = ?2) ORDER BY m.id`,
      )
      .bind(agentId, tid)
      .all<ItemRow>();
    for (const r of sent) if (!have.has(r.message_id)) items.push({ ...toItem(r), direction: 'sent' });
    items.sort((a, b) => a.messageId - b.messageId);
  }
  return items;
}

export type ThreadSummary = {
  threadId: number;
  project: string;
  subject: string;
  lastActivityAt: string;
  lastFrom: string;
  messageCount: number;
  unackedCount: number;
};

/**
 * Threads (a root with at least one reply or correction) the caller sent or received messages in, that either still
 * wait on them or had activity in the last recentDays. Unanswered first, then newest. Read-only: delivers nothing.
 */
export async function listThreads(
  ctx: Ctx,
  agentId: number,
  opts: { projectId?: number; recentDays?: number; limit?: number } = {},
): Promise<ThreadSummary[]> {
  const recentDays = opts.recentDays ?? 7;
  const limit = opts.limit ?? 20;
  const cutoff = new Date(Date.parse(ctx.now()) - recentDays * 86_400_000).toISOString();
  const VIS = `FROM messages m
    JOIN projects p ON p.id = m.project_id
    JOIN project_agents pa ON pa.project_id = m.project_id AND pa.agent_id = ?1
    LEFT JOIN message_recipients r ON r.message_id = m.id AND r.agent_id = ?1
    WHERE (m.sender_agent_id = ?1 OR r.agent_id IS NOT NULL)${opts.projectId !== undefined ? ' AND m.project_id = ?2' : ''}`;
  const pre = opts.projectId !== undefined ? [agentId, opts.projectId] : [agentId];
  const n = pre.length;
  const { results: agg } = await ctx.db
    .prepare(
      `SELECT COALESCE(m.thread_id, m.id) AS tid, MAX(m.created_at) AS last_at,
              SUM(CASE WHEN r.agent_id IS NOT NULL AND r.acked_at IS NULL AND m.superseded_by IS NULL
                        AND (m.requires_ack = 1 OR r.delivered_at IS NULL) THEN 1 ELSE 0 END) AS unacked
       ${VIS} AND m.withdrawn_at IS NULL
       GROUP BY tid
       HAVING SUM(CASE WHEN m.thread_id IS NOT NULL THEN 1 ELSE 0 END) > 0 AND (unacked > 0 OR last_at >= ?${n + 1})
       ORDER BY (unacked > 0) DESC, last_at DESC, tid DESC LIMIT ?${n + 2}`,
    )
    .bind(...pre, cutoff, limit)
    .all<{ tid: number; last_at: string; unacked: number }>();
  if (!agg.length) return [];

  // The messages of those threads that the caller can see (a withdrawn root is kept to say so).
  const { results: rows } = await ctx.db
    .prepare(
      `SELECT m.id, COALESCE(m.thread_id, m.id) AS tid, p.name AS project, m.sender_label, m.body, m.created_at, m.withdrawn_at, m.supersedes, m.superseded_by
       ${VIS} AND COALESCE(m.thread_id, m.id) IN (SELECT value FROM json_each(?${n + 1}))
       ORDER BY m.id`,
    )
    .bind(...pre, JSON.stringify(agg.map((a) => a.tid)))
    .all<{ id: number; tid: number; project: string; sender_label: string; body: string; created_at: string; withdrawn_at: string | null; supersedes: number | null; superseded_by: number | null }>();
  return agg.map((a) => {
    const mine = rows.filter((r) => r.tid === a.tid);
    const live = mine.filter((r) => !r.withdrawn_at);
    const root = mine.find((r) => r.id === a.tid);
    // A corrected root shows its correction's first line (follow the chain among messages the caller can see).
    let subjectRow = root ?? live[0];
    for (let hop = 0; hop < 50 && subjectRow?.superseded_by != null; hop++) {
      const next = live.find((r) => r.id === subjectRow!.superseded_by);
      if (!next) break;
      subjectRow = next;
    }
    const last = live[live.length - 1];
    if (!last) return null;
    return {
      threadId: a.tid,
      project: subjectRow?.project ?? last.project,
      subject: root?.withdrawn_at ? '(withdrawn)' : subjectOf(subjectRow?.body ?? ''),
      lastActivityAt: a.last_at,
      lastFrom: last.sender_label,
      messageCount: live.length,
      unackedCount: a.unacked,
    };
  }).filter((t): t is ThreadSummary => t !== null);
}
