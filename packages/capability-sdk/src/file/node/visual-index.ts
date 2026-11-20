import type { FilePreviewResult } from './office/preview.ts';
import { CodedError, ERROR_CODES } from '../../errors.ts';


export function fileVisualScreenshotId(pageNumber: number) {
  return `screenshot-${String(pageNumber).padStart(4, '0')}`;
}

/** One index contract for render results and explicit index pagination. */
export function createFileVisualIndex(input: {
  artifactId: string;
  fileName: string;
  preview: FilePreviewResult;
  offset?: number;
  limit?: number;
  /** Render returns every entry; explicit index requests remain paginated. */
  complete?: boolean;
}) {
  const screenshotCount = input.preview.pageCount;
  if (typeof screenshotCount !== 'number' || !Number.isSafeInteger(screenshotCount) || screenshotCount < 1) {
    throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'A file visual index requires a valid rendered page count.');
  }
  const offset = input.complete ? 0 : Math.min(Math.max(0, Math.floor(input.offset || 0)), screenshotCount);
  const limit = input.complete ? screenshotCount : Math.min(Math.max(1, Math.floor(input.limit || 100)), 200);
  const end = Math.min(screenshotCount, offset + limit);
  const screenshots = Array.from({ length: end - offset }, (_, index) => {
    const pageNumber = offset + index + 1;
    return { screenshotId: fileVisualScreenshotId(pageNumber), pageNumber };
  });
  const affected = new Set(input.preview.automaticChecks?.filter((check) => check.issues.length).map((check) => check.pageNumber));
  const reviewBatch = input.complete
    ? [...screenshots.filter((entry) => affected.has(entry.pageNumber)), ...screenshots.filter((entry) => !affected.has(entry.pageNumber))].slice(0, 8)
      .sort((left, right) => left.pageNumber - right.pageNumber)
    : screenshots.slice(0, 8);
  return {
    kind: 'file-visual-index' as const,
    artifactId: input.artifactId,
    fileName: input.fileName,
    screenshotCount,
    screenshots,
    offset,
    nextOffset: end < screenshotCount ? end : null,
    nextRead: screenshots.length ? {
      action: 'visualRead' as const,
      artifactId: input.artifactId,
      screenshotIds: reviewBatch.map((screenshot) => screenshot.screenshotId),
    } : null,
    renderer: input.preview.renderer,
    warning: input.preview.warning,
    automaticChecks: input.preview.automaticChecks || [],
    automaticCheckScope: 'render-integrity-only: dimensions and near-blank detection; this is not a visual-quality verdict',
    instruction: 'Use nextRead directly. The first batch prioritizes flagged pages when available; continue with the remaining pages in batches of one to eight screenshotIds. Use visualIndex with nextOffset only for additional index entries. An index does not mean the pages have been reviewed.',
  };
}
