const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
export const iso = (ms) => new Date(ms).toISOString();
export const dateOnly = (s) => (s ? s.slice(0, 10) : null);

export function todayInZone(tz, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function wallInZone(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

const offsetMs = (ms, tz) => Date.parse(`${wallInZone(ms, tz)}Z`) - (ms - (((ms % 1000) + 1000) % 1000));

export function zonedWallToInstant(wall, tz) {
  const guess = Date.parse(`${wall.slice(0, 19)}Z`);
  const first = guess - offsetMs(guess, tz);
  return guess - offsetMs(first, tz);
}

export function toInstant(value, tz) {
  return OFFSET.test(value) ? Date.parse(value) : zonedWallToInstant(value, tz);
}
