import { addDays, dateOnly, iso, toInstant, wallInZone } from './dates.js';

export function taskFields(t, cfg) {
  const isDatetime = t.start.includes('T');
  if (!isDatetime) {
    return { title: t.title, isDatetime, start: dateOnly(t.start), end: t.end ? dateOnly(t.end) : null, derivedEnd: false, timeZone: null };
  }
  const tz = t.timeZone ?? cfg.timeZone;
  const start = toInstant(t.start, tz);
  const minutes = t.durationMinutes ?? cfg.calendar.defaultDurationMinutes;
  const end = t.end ? toInstant(t.end, tz) : start + minutes * 60_000;
  return { title: t.title, isDatetime, start: iso(start), end: iso(end), derivedEnd: !t.end, timeZone: tz };
}

export function toEventTimes(f) {
  if (!f.isDatetime) return { start: { date: f.start }, end: { date: addDays(f.end ?? f.start, 1) } };
  return {
    start: { dateTime: wallInZone(Date.parse(f.start), f.timeZone), timeZone: f.timeZone },
    end: { dateTime: wallInZone(Date.parse(f.end), f.timeZone), timeZone: f.timeZone },
  };
}

export const sameFields = (a, b) =>
  a.title === b.title && a.isDatetime === b.isDatetime && a.start === b.start && (a.end ?? null) === (b.end ?? null);
