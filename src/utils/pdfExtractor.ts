import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  isMoneyToken,
  type PdfPositionedItem,
  type PdfPositionedRow,
} from '../engine/parser';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface ExtractedPdfContent {
  pageCount: number;
  rows: PdfPositionedRow[];
  plainText: string;
  hasSelectableText: boolean;
}

export interface PdfExtractionOptions {
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function createAbortError(): Error {
  const err = new Error('Upload cancelled.');
  err.name = 'AbortError';
  return err;
}

function withRaceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const timer = window.setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    const onAbort = () => {
      window.clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (val) => {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Extracts text items with (x, y) coordinates from every page of a PDF directly in the browser.
 * Includes strict timeouts, cancellation, non-blocking page yields, and money-column boundary protection.
 */
export async function extractPdfContentInBrowser(
  file: File,
  options: PdfExtractionOptions = {}
): Promise<ExtractedPdfContent> {
  const { onProgress, signal, timeoutMs = 18_000 } = options;
  if (signal?.aborted) throw createAbortError();

  onProgress?.('Opening PDF statement in browser...');
  const arrayBuffer = await file.arrayBuffer();
  if (signal?.aborted) throw createAbortError();

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    useSystemFonts: true,
  });

  let pdf: pdfjsLib.PDFDocumentProxy;
  try {
    pdf = await withRaceTimeout(
      loadingTask.promise,
      Math.min(timeoutMs, 12_000),
      'Browser PDF reader timed out opening this file.',
      signal
    );
  } catch (err) {
    void loadingTask.destroy().catch(() => undefined);
    throw err;
  }

  const allRows: PdfPositionedRow[] = [];
  const plainLines: string[] = [];
  let totalCharCount = 0;

  try {
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      if (signal?.aborted) throw createAbortError();
      onProgress?.(`Reading PDF page ${pageNum} of ${pdf.numPages}...`);

      const page = await withRaceTimeout(
        pdf.getPage(pageNum),
        6_000,
        `Timed out reading PDF page ${pageNum}.`,
        signal
      );
      const textContent = await withRaceTimeout(
        page.getTextContent(),
        6_000,
        `Timed out extracting text from PDF page ${pageNum}.`,
        signal
      );

      const rawItems: Array<{ text: string; x: number; y: number; width: number }> = [];
      for (const item of textContent.items) {
        if (!('str' in item)) continue;
        const text = item.str.trim();
        if (!text) continue;
        const transform = item.transform as number[];
        const x = Number(transform?.[4] ?? 0);
        const y = Number(transform?.[5] ?? 0);
        const width = Number(item.width ?? 0);
        totalCharCount += text.length;
        rawItems.push({ text, x, y, width });
      }

      // Group items onto visual horizontal rows (Y descending on PDF coordinate space)
      rawItems.sort((a, b) => {
        if (Math.abs(a.y - b.y) > 3.2) return b.y - a.y;
        return a.x - b.x;
      });

      const pageRows: Array<{ y: number; items: PdfPositionedItem[] }> = [];
      for (const it of rawItems) {
        const existingRow = pageRows.find((r) => Math.abs(r.y - it.y) <= 3.2);
        if (existingRow) {
          existingRow.items.push({ text: it.text, x: it.x, width: it.width });
        } else {
          pageRows.push({
            y: it.y,
            items: [{ text: it.text, x: it.x, width: it.width }],
          });
        }
      }

      for (const row of pageRows) {
        row.items.sort((a, b) => a.x - b.x);
        // Merge only tightly adjacent text fragments inside the same cell, NEVER merging distinct money columns
        const merged: PdfPositionedItem[] = [];
        for (const item of row.items) {
          const prev = merged[merged.length - 1];
          const gap = prev ? item.x - (prev.x + prev.width) : Infinity;
          const canMerge =
            prev &&
            gap < 3.5 &&
            !isMoneyToken(prev.text) &&
            !isMoneyToken(item.text);

          if (canMerge) {
            prev.text = `${prev.text} ${item.text}`.replace(/\s+/g, ' ').trim();
            prev.width = Math.max(prev.width, item.x + item.width - prev.x);
          } else {
            merged.push({ ...item });
          }
        }

        const rowText = merged.map((m) => m.text).join(' | ');
        if (rowText.trim()) {
          allRows.push({ page: pageNum, y: row.y, items: merged });
          plainLines.push(rowText);
        }
      }

      page.cleanup();

      // Yield briefly to keep mobile browsers responsive on multi-page PDFs
      if (pageNum % 4 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  } finally {
    void loadingTask.destroy().catch(() => undefined);
  }

  return {
    pageCount: pdf.numPages,
    rows: allRows,
    plainText: plainLines.join('\n'),
    hasSelectableText: totalCharCount >= 40,
  };
}
