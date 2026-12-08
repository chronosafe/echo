// A short form of a message for a list row, cut from its own text (no AI, no guessing): the start of the message with
// whitespace collapsed. A message that fits is shown whole, so a warning in a short message is never hidden behind a
// click. A longer one is cut at a word boundary with an ellipsis, and `more` says so. The full text is always kept
// by the caller behind a "More detail" disclosure.

export const SUMMARY_MAX = 300;

export type MessageSummary = { summary: string; more: boolean };

export function summarizeMessage(body: string): MessageSummary {
  const text = body.replace(/\s+/g, ' ').trim();
  if (text === '') return { summary: '(empty message)', more: false };
  const chars = Array.from(text);
  if (chars.length <= SUMMARY_MAX) return { summary: text, more: false };
  const head = chars.slice(0, SUMMARY_MAX).join('');
  const sp = head.lastIndexOf(' ');
  return { summary: `${(sp >= SUMMARY_MAX / 2 ? head.slice(0, sp) : head).trimEnd()}\u2026`, more: true };
}
