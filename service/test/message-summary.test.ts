import { describe, expect, it } from 'vitest';
import { SUMMARY_MAX, summarizeMessage } from '../src/admin/message-summary';

describe('summarizeMessage', () => {
  it('a message that fits is shown whole, with nothing more', () => {
    expect(summarizeMessage('Merge window moved to 9 PM.')).toEqual({ summary: 'Merge window moved to 9 PM.', more: false });
    expect(summarizeMessage('no final stop')).toEqual({ summary: 'no final stop', more: false });
  });

  it('a warning in a later sentence of a short message stays visible', () => {
    expect(summarizeMessage('PR #42 approved. Do NOT merge until the cache reset finishes.')).toEqual({
      summary: 'PR #42 approved. Do NOT merge until the cache reset finishes.',
      more: false,
    });
    expect(summarizeMessage('OK to go ahead. Do NOT ship before 9 PM.').summary).toContain('Do NOT ship before 9 PM.');
  });

  it('collapses whitespace and line breaks into single spaces', () => {
    expect(summarizeMessage('a   b\t\tc').summary).toBe('a b c');
    expect(summarizeMessage('Release notes\n\n- one\n- two')).toEqual({ summary: 'Release notes - one - two', more: false });
    expect(summarizeMessage('\n\n  Only line  \r\n\r\n').summary).toBe('Only line');
  });

  it('a message of exactly the limit is whole; one character more is cut', () => {
    expect(summarizeMessage('x'.repeat(SUMMARY_MAX))).toEqual({ summary: 'x'.repeat(SUMMARY_MAX), more: false });
    expect(summarizeMessage('x'.repeat(SUMMARY_MAX + 1)).more).toBe(true);
  });

  it('cuts a long message at a word boundary with an ellipsis, and says there is more', () => {
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const r = summarizeMessage(words);
    expect(r.more).toBe(true);
    expect(r.summary.endsWith('…')).toBe(true);
    expect(Array.from(r.summary).length).toBeLessThanOrEqual(SUMMARY_MAX + 1);
    expect(words.startsWith(r.summary.slice(0, -1))).toBe(true);
    expect(r.summary.slice(0, -1)).toMatch(/word\d+$/); // not cut inside a word
  });

  it('a very long single word is cut hard at the limit', () => {
    const r = summarizeMessage('x'.repeat(900));
    expect(Array.from(r.summary)).toHaveLength(SUMMARY_MAX + 1);
    expect(r.more).toBe(true);
  });

  it('never splits a multi-byte character', () => {
    const r = summarizeMessage('\u{1F600}'.repeat(500));
    expect(Array.from(r.summary)).toHaveLength(SUMMARY_MAX + 1);
    expect(r.summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(r.summary).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('an empty or blank message has a placeholder', () => {
    expect(summarizeMessage('')).toEqual({ summary: '(empty message)', more: false });
    expect(summarizeMessage(' \n\t ').summary).toBe('(empty message)');
  });
});
