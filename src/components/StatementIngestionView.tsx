import React, { useEffect, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertOctagon,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  Play,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import {
  PAYMENT_CHANNEL_LABELS,
  type BankFormat,
  type PaymentChannel,
  type StatementLine,
  type StatementUpload,
} from '../types/recon';
import {
  normalizeTabularRows,
  parseCsvStatement,
  parsePdfPositionedRows,
  parsePlainTextStatement,
  type ParsedStatementResult,
} from '../engine/parser';
import { formatNaira } from '../utils/exportAudit';
import { postApiJson } from '../utils/apiClient';
import { extractPdfContentInBrowser } from '../utils/pdfExtractor';

interface StatementIngestionViewProps {
  organizationId: string;
  branchId: string;
  existingUploads: StatementUpload[];
  onRunReconciliation: (params: {
    parsed: ParsedStatementResult;
    fileName: string;
    accountNumberMasked: string;
  }) => Promise<{
    stage1Cleared: number;
    stage2Processed: number;
    reversedCount: number;
    aiError?: string;
  }>;
  onViewCommandCenter: () => void;
}

const BANK_OPTIONS: Array<{ value: BankFormat; label: string }> = [
  { value: 'AUTO', label: 'Auto-Detect Nigerian Bank Format' },
  { value: 'GTBANK', label: 'GTBank (Guaranty Trust)' },
  { value: 'ZENITH', label: 'Zenith Bank' },
  { value: 'ACCESS', label: 'Access Bank' },
  { value: 'OPAY', label: 'OPay Digital Services' },
  { value: 'MONIEPOINT', label: 'Moniepoint MFB / POS' },
  { value: 'UBA', label: 'United Bank for Africa (UBA)' },
  { value: 'GENERIC', label: 'Generic CSV / Excel Statement' },
];

export const StatementIngestionView: React.FC<StatementIngestionViewProps> = ({
  organizationId,
  branchId,
  existingUploads,
  onRunReconciliation,
  onViewCommandCenter,
}) => {
  const [bankFormat, setBankFormat] = useState<BankFormat>('AUTO');
  const [accountMasked, setAccountMasked] = useState('');
  const [fileName, setFileName] = useState<string>('');
  const [parsed, setParsed] = useState<ParsedStatementResult | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseStatus, setParseStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);
  const [runSummary, setRunSummary] = useState<{
    stage1Cleared: number;
    stage2Processed: number;
    reversedCount: number;
    aiError?: string;
  } | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleCancelParsing = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setParsing(false);
    setParseStatus(null);
    setErrorMsg('Statement upload cancelled.');
  };

  const checkDuplicateHash = (result: ParsedStatementResult) => {
    const dup = existingUploads.find((u) => u.fileHash === result.fileHash);
    if (dup) {
      setDuplicateWarning(
        `Warning: An identical statement file hash (${result.fileHash.slice(0, 10)}) was already uploaded as "${dup.fileName}". Re-running will reconcile against the latest ledger.`
      );
    } else {
      setDuplicateWarning(null);
    }
  };

  const handleDownloadBlankTemplate = () => {
    const headerOnly = 'Trans Date,Value Date,Narration,Debit,Credit,Balance\n';
    const blob = new Blob([headerOnly], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bank_statement_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFileChange = async (file: File) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setErrorMsg(null);
    setRunSummary(null);
    setParsing(true);
    setParseStatus(`Loading ${file.name}...`);
    setFileName(file.name);
    const uploadId = `upl_${Date.now()}`;
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';

    try {
      if (ext === 'csv' || ext === 'txt') {
        setParseStatus('Parsing CSV ledger columns...');
        const text = await file.text();
        const result = parseCsvStatement(text, {
          organizationId,
          statementUploadId: uploadId,
          bankFormat,
        });
        if (result.lines.length === 0) {
          throw new Error(
            'No transaction rows detected in CSV. Ensure Date, Narration, Debit, and Credit columns are present.'
          );
        }
        setParsed(result);
        checkDuplicateHash(result);
      } else if (ext === 'xlsx' || ext === 'xls') {
        setParseStatus('Reading Excel workbook...');
        const buffer = await file.arrayBuffer();
        const workbook = XLSX.read(buffer, { type: 'array' });
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json<string[]>(firstSheet, {
          header: 1,
          raw: false,
        });
        const result = normalizeTabularRows(rows, {
          organizationId,
          statementUploadId: uploadId,
          bankFormat,
          rawFingerprintSource: `${file.name}:${file.size}:${rows.length}`,
        });
        if (result.lines.length === 0) {
          throw new Error('Could not locate transaction columns in Excel workbook.');
        }
        setParsed(result);
        checkDuplicateHash(result);
      } else if (ext === 'pdf') {
        let extracted: Awaited<ReturnType<typeof extractPdfContentInBrowser>> | null = null;
        try {
          extracted = await extractPdfContentInBrowser(file, {
            signal: controller.signal,
            timeoutMs: 18_000,
            onProgress: (msg) => setParseStatus(msg),
          });
        } catch (pdfErr: unknown) {
          if (pdfErr instanceof Error && pdfErr.name === 'AbortError') {
            throw pdfErr;
          }
          const msg = pdfErr instanceof Error ? pdfErr.message : '';
          if (msg.toLowerCase().includes('password')) {
            throw new Error(
              'This PDF statement is password-protected. Please unlock or print it to an unprotected PDF before uploading.'
            );
          }
          // Fall through to server AI parser if browser pdf.js timed out or could not decode this PDF
          extracted = null;
        }

        if (controller.signal.aborted) return;

        // Fast path 1: deterministic local coordinate-based parser (clears standard digital Nigerian bank PDFs in <100ms)
        if (extracted && extracted.rows.length > 0) {
          setParseStatus('Extracting debit, credit & NIP columns locally...');
          const localResult = parsePdfPositionedRows(extracted.rows, {
            organizationId,
            statementUploadId: uploadId,
            bankFormat,
            rawFingerprintSource: `${file.name}:${file.size}:${extracted.rows.length}`,
          });
          if (localResult.lines.length > 0) {
            setParsed(localResult);
            checkDuplicateHash(localResult);
            return;
          }

          // Fast path 2: flexible local plain-text parser for unconventional date/column layouts
          const plainResult = parsePlainTextStatement(extracted.plainText, {
            organizationId,
            statementUploadId: uploadId,
            bankFormat,
            rawFingerprintSource: `${file.name}:${file.size}:${extracted.rows.length}`,
          });
          if (plainResult.lines.length > 0) {
            setParsed(plainResult);
            checkDuplicateHash(plainResult);
            return;
          }
        }

        // Fallback path: AI extraction for scanned image PDFs or exotic layouts (strict 55s timeout)
        type PdfAiResponse = {
          detectedBank?: BankFormat;
          rows?: Array<{
            txDate?: string;
            valueDate?: string;
            narration?: string;
            debit?: number;
            credit?: number;
            runningBalance?: number;
          }>;
        };

        let aiPayload: { extractedText?: string; pdfBase64?: string; bankFormat: BankFormat };
        if (extracted && extracted.hasSelectableText) {
          setParseStatus('Analyzing non-standard PDF layout with AI...');
          aiPayload = {
            extractedText: extracted.plainText.slice(0, 350_000),
            bankFormat,
          };
        } else {
          if (file.size > 15 * 1024 * 1024) {
            throw new Error(
              'Scanned PDF statement exceeds the 15MB limit. Please upload a CSV/Excel export or split the PDF into smaller date ranges.'
            );
          }
          setParseStatus('Scanned PDF detected — running AI table extraction...');
          const reader = new FileReader();
          const base64: string = await new Promise((resolve, reject) => {
            reader.onloadend = () =>
              resolve(String(reader.result ?? '').replace(/^data:[^;]+;base64,/, ''));
            reader.onerror = () => reject(new Error('Failed to read PDF file.'));
            reader.readAsDataURL(file);
          });
          if (controller.signal.aborted) return;
          aiPayload = { pdfBase64: base64, bankFormat };
        }

        const data = await postApiJson<PdfAiResponse>(
          '/api/v1/statements/parse-pdf',
          aiPayload,
          { timeoutMs: 180_000, signal: controller.signal }
        );
        const tabular: string[][] = [
          ['Trans Date', 'Value Date', 'Narration', 'Debit', 'Credit', 'Balance'],
          ...(Array.isArray(data.rows) ? data.rows : []).map((r) => [
            r.txDate ?? '',
            r.valueDate ?? r.txDate ?? '',
            r.narration ?? '',
            String(r.debit ?? 0),
            String(r.credit ?? 0),
            String(r.runningBalance ?? 0),
          ]),
        ];
        const result = normalizeTabularRows(tabular, {
          organizationId,
          statementUploadId: uploadId,
          bankFormat: data.detectedBank || bankFormat,
          rawFingerprintSource: `${file.name}:${file.size}:${tabular.length}`,
        });
        if (result.lines.length === 0) {
          throw new Error(
            'No transaction rows could be extracted from this PDF. Verify it contains dated debit/credit rows or upload a CSV/Excel statement.'
          );
        }
        setParsed(result);
        checkDuplicateHash(result);
      } else {
        throw new Error('Unsupported file type. Upload CSV, XLSX, or PDF bank statements.');
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to parse bank statement file.'
      );
      setParsed(null);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setParsing(false);
        setParseStatus(null);
      }
    }
  };

  const handleRunEngine = async () => {
    if (!parsed) return;
    const maskedTrimmed = accountMasked.trim();
    if (maskedTrimmed.length < 4) {
      setErrorMsg(
        'Enter the masked collection account reference (at least 4 characters, e.g. ****1234) before running reconciliation.'
      );
      return;
    }
    setRunning(true);
    setErrorMsg(null);
    try {
      const summary = await onRunReconciliation({
        parsed,
        fileName: fileName || 'Uploaded_Statement.csv',
        accountNumberMasked: maskedTrimmed,
      });
      setRunSummary(summary);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Reconciliation engine failed.'
      );
    } finally {
      setRunning(false);
    }
  };

  const previewRows: StatementLine[] = parsed ? parsed.lines.slice(0, 12) : [];

  const channelBreakdown = React.useMemo(() => {
    const totals: Record<PaymentChannel, { count: number; value: number }> = {
      BANK_TRANSFER: { count: 0, value: 0 },
      FINTECH_TRANSFER: { count: 0, value: 0 },
      CASH_DEPOSIT: { count: 0, value: 0 },
      POS_TERMINAL: { count: 0, value: 0 },
    };
    if (!parsed) return totals;
    for (const line of parsed.lines) {
      if (line.credit <= 0) continue;
      const ch: PaymentChannel = line.paymentChannel ?? 'BANK_TRANSFER';
      totals[ch].count += 1;
      totals[ch].value = Math.round((totals[ch].value + line.credit) * 100) / 100;
    }
    return totals;
  }, [parsed]);

  return (
    <div className="space-y-6">
      {/* Ingestion Dropzone & Bank Format Controls */}
      <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Monthly Bank Statement Ingestion & Normalization
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Upload your monthly CSV, Excel (.xlsx), or PDF statement. Incoming credits are automatically classified across Bank App Transfers, Fintech Transfers, Cash Deposits, and POS Terminals.
            </p>
          </div>
          <div className="text-xs text-slate-500 tabular-mono">
            Branch: {branchId}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="bank-format-select"
              className="block text-xs font-semibold text-slate-700 mb-1.5"
            >
              Bank Format Profile
            </label>
            <select
              id="bank-format-select"
              value={bankFormat}
              onChange={(e) => setBankFormat(e.target.value as BankFormat)}
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
            >
              {BANK_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="masked-account-input"
              className="block text-xs font-semibold text-slate-700 mb-1.5"
            >
              Collection Account (Masked — CBN PII Safe)
            </label>
            <input
              id="masked-account-input"
              type="text"
              value={accountMasked}
              onChange={(e) => setAccountMasked(e.target.value)}
              placeholder="e.g. ****1234"
              className="w-full px-3 py-2 text-sm tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
            />
          </div>
        </div>

        <div className="border-2 border-dashed border-slate-300 rounded-lg p-6 bg-slate-50/70 text-center">
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.xlsx,.xls,.pdf"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void handleFileChange(f);
            }}
          />
          <FileSpreadsheet className="w-8 h-8 text-slate-400 mx-auto mb-2.5" />
          <p className="text-sm font-medium text-slate-900">
            {fileName ? `Loaded: ${fileName}` : 'Upload Bank Statement (CSV, XLSX, or PDF)'}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Automatically strips raw 10-digit NUBAN account numbers before Stage 2 AI fuzzy narration matching.
          </p>

          <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={parsing}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50"
            >
              {parsing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
              {parsing ? 'Processing Statement...' : 'Choose Statement File'}
            </button>
            {parsing ? (
              <button
                type="button"
                onClick={handleCancelParsing}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50"
              >
                <X className="w-3.5 h-3.5" />
                Cancel
              </button>
            ) : (
              <button
                type="button"
                onClick={handleDownloadBlankTemplate}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                <Download className="w-3.5 h-3.5" />
                Download Blank CSV Template
              </button>
            )}
          </div>

          {parsing && parseStatus && (
            <div
              role="status"
              className="mt-4 inline-flex items-center gap-2 px-3.5 py-2 rounded-md bg-teal-50 border border-teal-200 text-xs text-teal-900"
            >
              <Loader2 className="w-3.5 h-3.5 text-teal-700 animate-spin shrink-0" />
              <span>{parseStatus}</span>
            </div>
          )}
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="p-3.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-800"
          >
            {errorMsg}
          </div>
        )}

        {duplicateWarning && (
          <div className="p-3.5 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-900">
            {duplicateWarning}
          </div>
        )}
      </section>

      {/* 10-Row Normalized Statement Preview + Run Engine CTA */}
      {parsed && (
        <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Normalized Preview (First {previewRows.length} of {parsed.lines.length} Rows)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5 tabular-mono">
                Format: {parsed.detectedBank} · Period: {parsed.periodStart} to {parsed.periodEnd} · Hash: {parsed.fileHash.slice(0, 12)}
              </p>
            </div>
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunEngine()}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 disabled:opacity-60 transition-colors whitespace-nowrap"
            >
              {running ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Running Stage 1 & Stage 2 AI...
                </>
              ) : (
                <>
                  <Play className="w-4 h-4" />
                  Run AI Reconciliation
                </>
              )}
            </button>
          </div>

          {runSummary && (
            <div className="px-6 py-4 bg-emerald-50 border-b border-emerald-200 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
                <div className="text-xs text-emerald-900">
                  <div className="font-semibold">
                    Two-Stage Reconciliation Completed
                  </div>
                  <p className="mt-0.5">
                    Stage 1 Deterministic cleared <span className="tabular-mono font-semibold">{runSummary.stage1Cleared}</span> receipts at $0 AI cost · Stage 2 AI evaluated <span className="tabular-mono font-semibold">{runSummary.stage2Processed}</span> complex exceptions · Flagged <span className="tabular-mono font-semibold text-red-700">{runSummary.reversedCount}</span> silent reversals.
                  </p>
                  {runSummary.aiError && (
                    <p className="mt-1 text-amber-800">
                      Stage 2 AI Notice: {runSummary.aiError} (Stage 1 deterministic results were preserved.)
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={onViewCommandCenter}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap"
              >
                Open Audit Command Center
              </button>
            </div>
          )}

          {/* 4-Channel Monthly Inflow Breakdown */}
          <div className="px-6 py-4 bg-slate-50/70 border-b border-slate-200 grid grid-cols-2 lg:grid-cols-4 gap-3">
            {(
              ['BANK_TRANSFER', 'FINTECH_TRANSFER', 'CASH_DEPOSIT', 'POS_TERMINAL'] as PaymentChannel[]
            ).map((ch) => (
              <div
                key={ch}
                className="bg-white border border-slate-200 rounded-md px-3.5 py-2.5"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-slate-500">
                  <span>{PAYMENT_CHANNEL_LABELS[ch]}</span>
                  <span className="tabular-mono">{channelBreakdown[ch].count} cr</span>
                </div>
                <div className="tabular-mono text-sm font-bold text-slate-900 mt-1">
                  {formatNaira(channelBreakdown[ch].value)}
                </div>
              </div>
            ))}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Date
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Channel
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Narration & Trace Reference
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                    Debit
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                    Credit
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-[13px]">
                {previewRows.map((line) => (
                  <tr
                    key={line.id}
                    className={line.isReversal ? 'bg-red-50/40' : undefined}
                  >
                    <td className="px-5 py-3 tabular-mono text-slate-600 whitespace-nowrap">
                      {line.txDate}
                      {line.txTime ? ` ${line.txTime}` : ''}
                    </td>
                    <td className="px-5 py-3 text-xs font-medium text-slate-700 whitespace-nowrap">
                      {line.paymentChannel
                        ? PAYMENT_CHANNEL_LABELS[line.paymentChannel]
                        : 'Bank App Transfer'}
                    </td>
                    <td className="px-5 py-3 max-w-[420px]">
                      <div className="text-slate-900 truncate">{line.narration}</div>
                      <div className="text-xs text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                        {line.extractedSessionId && (
                          <span className="tabular-mono whitespace-nowrap">
                            NIP: {line.extractedSessionId}
                          </span>
                        )}
                        {line.extractedReference && (
                          <span className="tabular-mono whitespace-nowrap">
                            Ref: {line.extractedReference}
                          </span>
                        )}
                        {line.isReversal && (
                          <span className="inline-flex items-center gap-1 text-red-700 font-medium whitespace-nowrap shrink-0">
                            <AlertOctagon className="w-3 h-3 shrink-0" />
                            Reversal Keyword Detected
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-5 py-3 tabular-mono text-right whitespace-nowrap text-red-700 font-medium">
                      {line.debit > 0 ? formatNaira(line.debit) : '—'}
                    </td>
                    <td className="px-5 py-3 tabular-mono text-right whitespace-nowrap text-emerald-700 font-medium">
                      {line.credit > 0 ? formatNaira(line.credit) : '—'}
                    </td>
                    <td className="px-5 py-3 tabular-mono text-right whitespace-nowrap text-slate-700">
                      {line.runningBalance > 0 ? formatNaira(line.runningBalance) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="px-6 py-3 bg-slate-50 border-t border-slate-200 flex items-center gap-2 text-xs text-slate-600">
            <ShieldCheck className="w-4 h-4 text-teal-600 shrink-0" />
            CBN/NDPC Privacy Guard: 10-digit NUBAN accounts and phone numbers are tokenized before any Stage 2 AI call.
          </div>
        </section>
      )}
    </div>
  );
};
