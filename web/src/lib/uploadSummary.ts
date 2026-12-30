import type { ImportResult } from './types';

export const UPLOAD_DETAIL_LIMIT = 100;

export function addDuplicate(result: ImportResult, item: ImportResult['duplicates'][number]) {
  if (result.duplicates.length < UPLOAD_DETAIL_LIMIT) result.duplicates.push(item);
  else if (item.existingMediaId > 0) (result.additionalDuplicateIds ??= []).push(item.existingMediaId);
}

export function addUploadError(result: ImportResult, message: string) {
  if (result.errors.length < UPLOAD_DETAIL_LIMIT) result.errors.push(message);
}

// Only the run-local accumulator is mutated. Keep retry files and album targets complete.
export function accumulateUploadResult(result: ImportResult, batch: ImportResult) {
  result.totalScanned += batch.totalScanned;
  result.importedCount += batch.importedCount;
  result.duplicateCount += batch.duplicateCount;
  result.skippedUnsupported += batch.skippedUnsupported;
  result.errorCount += batch.errorCount;
  result.importedBytes += batch.importedBytes;
  result.unsupportedFiles.push(...(batch.unsupportedFiles ?? []).slice(0, Math.max(0, UPLOAD_DETAIL_LIMIT - result.unsupportedFiles.length)));
  for (const duplicate of batch.duplicates) addDuplicate(result, duplicate);
  for (const id of batch.additionalDuplicateIds ?? []) (result.additionalDuplicateIds ??= []).push(id);
  for (const message of batch.errors) addUploadError(result, message);
}
