import { parsePeriodKey } from '../../../shared/dateEstimate';
import type { MediaFilterParams, MediaType } from './types';

export interface Capacity { total: number | null; free: number | null }
export interface Overview {
  months: { month: string; type: MediaType; count: number; bytes: number }[];
  devices: { name: string; count: number }[];
  visits: { day: string; city: string; count: number; taken: number; latitude: number | null; longitude: number | null }[];
}

export function overviewTotals(rows: Overview['months']) {
  const totals = { photo: 0, video: 0, bytes: 0 };
  const periods = new Map<string, typeof totals>();
  for (const row of rows) {
    const period = periods.get(row.month) ?? { photo: 0, video: 0, bytes: 0 };
    period[row.type] += row.count;
    period.bytes += row.bytes;
    totals[row.type] += row.count;
    totals.bytes += row.bytes;
    periods.set(row.month, period);
  }
  const months = Array.from(periods, ([month, sum]) => ({ month, ...sum, count: sum.photo + sum.video }));
  const available = new Set<string>();
  for (const { month } of months) {
    const period = parsePeriodKey(month);
    if (period?.startYear && period.endYear) {
      const step = period.endYear - period.startYear > 50 ? period.endYear - period.startYear : 1;
      for (let y = period.startYear; y <= period.endYear; y += step) available.add(String(y).padStart(4, '0'));
    } else if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) available.add(month.slice(0, 4));
  }
  const years = [...available].sort().reverse();
  return { ...totals, count: totals.photo + totals.video, years, months };
}

export function periodFilter(value: string): MediaFilterParams | null {
  if (parsePeriodKey(value)) return { overviewBucket: value };
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const day = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value) return null;
    return { dateFrom: value, dateTo: value };
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null;
  // Start from a full ISO day to preserve pre-1900 dates, including leap years.
  const end = new Date(value + '-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { dateFrom: value + '-01', dateTo: end.toISOString().slice(0, 10) };
}
