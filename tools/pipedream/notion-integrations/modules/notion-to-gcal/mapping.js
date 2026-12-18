import { addDays, dateOnly, iso, toInstant, wallInZone } from '../../shared/dates.js';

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

export function eventFields(ev) {
  const title = ev.summary ?? '';
  if (ev.start?.date) {
    const last = addDays(ev.end.date, -1);
    return { title, isDatetime: false, start: ev.start.date, end: last === ev.start.date ? null : last, timeZone: null };
  }
  return { title, isDatetime: true, start: iso(Date.parse(ev.start.dateTime)), end: iso(Date.parse(ev.end.dateTime)), timeZone: ev.start.timeZone ?? null };
}

export function pullToNotion(ev, base, cfg) {
  if (!ev.isDatetime) {
    return { date: { start: ev.start, end: ev.end, time_zone: null }, baseline: { ...ev, derivedEnd: false, timeZone: null } };
  }
  const tz = ev.timeZone ?? base.timeZone ?? cfg.timeZone;
  const len = (f) => Date.parse(f.end) - Date.parse(f.start);
  const keepDerived = base.isDatetime && base.derivedEnd && len(ev) === len(base);
  return {
    date: { start: wallInZone(Date.parse(ev.start), tz), end: keepDerived ? null : wallInZone(Date.parse(ev.end), tz), time_zone: tz },
    baseline: { ...ev, derivedEnd: keepDerived, timeZone: tz },
  };
}
