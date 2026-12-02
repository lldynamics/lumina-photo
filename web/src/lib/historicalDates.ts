import type { CapturePeriod, HistoricalDatePatch, MediaDetail } from './types';
import { validateHistoricalDate } from '../../../server/src/dateEstimate';

export interface HistoricalDateDraft {
  mode: 'year' | 'range' | 'season' | 'clear' | 'scan';
  first: string;
  last: string;
  season: CapturePeriod['season'];
  basis: string;
  editScanDate: boolean;
  scanDate: string;
}

export function historicalDateDraft(item?: MediaDetail): HistoricalDateDraft {
  const period = item?.estimatedDate;
  return {
    mode: !period ? (item?.scanDate ? 'scan' : 'year') : period.startYear === null ? 'season' : period.startYear === period.endYear ? 'year' : 'range',
    first: period?.startYear?.toString() ?? '',
    last: period?.endYear?.toString() ?? '',
    season: period?.season ?? null,
    basis: item?.estimateBasis ?? '',
    editScanDate: false,
    scanDate: item?.scanDate ?? '',
  };
}

export function historicalDatePatch(draft: HistoricalDateDraft): HistoricalDatePatch {
  const { mode, first, last, season, basis } = draft;
  const startYear = mode === 'season' ? null : Number(first);
  const endYear = mode === 'range' ? Number(last) : startYear;
  const patch: HistoricalDatePatch = {
    estimatedDate: mode === 'scan' ? undefined : mode === 'clear' ? null : { startYear, endYear, season, basis: basis.trim() || null },
  };
  if (mode === 'scan' || draft.editScanDate) patch.scanDate = draft.scanDate || null;
  const error = validateHistoricalDate(patch);
  if (error) throw new Error(error);
  return patch;
}
