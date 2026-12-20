import type { CapturePeriod, HistoricalDatePatch } from './types.js';

export const seasonNames = { spring: '春季', summer: '夏季', autumn: '秋季', winter: '冬季' } as const;

function validYear(year: unknown): year is number {
  return typeof year === 'number' && Number.isInteger(year) && year >= 1 && year <= 9999;
}

function validPeriod(period: CapturePeriod): boolean {
  const { startYear, endYear, season } = period;
  if (season !== null && (typeof season !== 'string' || !Object.hasOwn(seasonNames, season))) return false;
  if (startYear === null) return endYear === null && season !== null;
  return validYear(startYear) && validYear(endYear) && endYear >= startYear;
}

export function periodKey(period: CapturePeriod): string {
  const year = (value: number | null) => String(value ?? 0).padStart(4, '0');
  return `${year(period.startYear)}~${year(period.endYear)}~${period.season ?? ''}`;
}

export function parsePeriodKey(key: unknown): CapturePeriod | null {
  if (typeof key !== 'string') return null;
  const fields = /^(\d{4})~(\d{4})~(spring|summer|autumn|winter)?$/.exec(key);
  if (!fields) return null;
  const period: CapturePeriod = {
    startYear: Number(fields[1]) || null, endYear: Number(fields[2]) || null,
    season: fields[3] as CapturePeriod['season'] || null,
  };
  return validPeriod(period) ? period : null;
}

export function describePeriod({ startYear, endYear, season }: CapturePeriod): string {
  const year = startYear === null ? '年份不详' : startYear === endYear ? `约 ${startYear} 年` : `${startYear}–${endYear} 年`;
  return season ? `${year} · ${seasonNames[season]}` : year;
}

export function validateHistoricalDate(patch: HistoricalDatePatch): string | null {
  const { estimatedDate, scanDate } = patch;
  if (estimatedDate !== undefined && estimatedDate !== null) {
    if (typeof estimatedDate !== 'object' || !validPeriod(estimatedDate)) return '请填写有效的年份范围，或选择一个季节';
    if (estimatedDate.basis != null && (typeof estimatedDate.basis !== 'string' || estimatedDate.basis.length > 1000)) {
      return '判断依据最多可填写 1000 字';
    }
  }
  if (scanDate !== undefined && scanDate !== null) {
    if (typeof scanDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(scanDate) || scanDate.startsWith('0000')) return '扫描日期无效';
    const date = new Date(scanDate + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== scanDate) return '扫描日期无效';
  }
  return null;
}
