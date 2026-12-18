import { z } from 'zod';

export const name = z.string().min(1);
export const interval = z.number().refine((n) => n === 0 || n >= 1, 'must be 0 (off) or at least 1');
export const isZone = (tz) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};
