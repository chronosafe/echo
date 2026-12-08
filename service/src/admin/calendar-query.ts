import { normalizeTags } from '../domain/calendar';

/** Which calendar the owner is looking at: Upcoming (default), everything not archived, or the archive; maybe one tag. */
export type CalendarQuery = { view: 'upcoming' | 'all' | 'archived'; tag?: string };

export const DEFAULT_CALENDAR: CalendarQuery = { view: 'upcoming' };

/** Reads ?show= and ?tag= from a URL (the page's own, or a Referer). Anything unexpected is ignored, never echoed. */
export function parseCalendarQuery(url: string | null | undefined): CalendarQuery {
  if (!url) return DEFAULT_CALENDAR;
  let p: URLSearchParams;
  try {
    p = new URL(url, 'https://echo.invalid').searchParams;
  } catch {
    return DEFAULT_CALENDAR;
  }
  const show = p.get('show');
  const view = show === 'all' ? 'all' : show === 'archived' ? 'archived' : 'upcoming';
  let tag: string | undefined;
  const t = p.get('tag');
  if (t) {
    try {
      tag = normalizeTags([t])[0];
    } catch {
      tag = undefined;
    }
  }
  return tag ? { view, tag } : { view };
}

/** "" for the default view, else "?show=all&tag=merge" (and any extra parameters); every value is URL-encoded. */
export function calendarQs(q: CalendarQuery, extra: Record<string, string> = {}): string {
  const p = new URLSearchParams();
  if (q.view !== 'upcoming') p.set('show', q.view);
  if (q.tag) p.set('tag', q.tag);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
}
