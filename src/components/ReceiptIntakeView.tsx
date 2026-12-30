import React, { useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertOctagon,
  Banknote,
  Building,
  CheckCircle2,
  CreditCard,
  Download,
  FileImage,
  FileSpreadsheet,
  Loader2,
  ScanLine,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Upload,
} from 'lucide-react';
import {
  PAYMENT_CHANNEL_LABELS,
  type Branch,
  type DailyReceipt,
  type OcrExtractionResult,
  type PaymentChannel,
} from '../types/recon';
import {
  parseTellerClientRows,
  splitCsvLine,
  type ParsedTellerClientRow,
} from '../engine/parser';
import { formatNaira } from '../utils/exportAudit';
import { postApiJson } from '../utils/apiClient';

interface ReceiptIntakeViewProps {
  branches: Branch[];
  defaultBranchId: string;
  recentReceipts: DailyReceipt[];
  prefillLine?: {
    amount: number;
    date: string;
    nipSessionId?: string;
    referenceCode?: string;
    paymentChannel?: PaymentChannel;
    narration: string;
  } | null;
  onClearPrefill?: () => void;
  onLogReceipt: (input: {
    branchId: string;
    customerName: string;
    paidByName: string;
    paymentChannel: PaymentChannel;
    expectedAmount: number;
    transactionDate: string;
    nipSessionId: string;
    referenceCode: string;
    aiExtracted: boolean;
  }) => { ok: boolean; error?: string; duplicateCustomer?: string; matchedStatus?: string };
  onBulkImportReceipts?: (
    branchId: string,
    rows: ParsedTellerClientRow[]
  ) => {
    importedCount: number;
    verifiedCount: number;
    reversedCount: number;
    blockedCount: number;
  };
}

const CHANNEL_OPTIONS: Array<{
  id: PaymentChannel;
  label: string;
  shortLabel: string;
  icon: React.FC<{ className?: string }>;
  paidByLabel: string;
  paidByPlaceholder: string;
  refLabel: string;
  refPlaceholder: string;
}> = [
  {
    id: 'BANK_TRANSFER',
    label: 'Bank App Transfer',
    shortLabel: 'Bank App',
    icon: Building,
    paidByLabel: 'Paid-By Name (Sender / Third Party)',
    paidByPlaceholder: 'Optional if paid via relative or business account',
    refLabel: '30-Digit NIP Session ID',
    refPlaceholder: 'Enter 30-digit NIP Session ID',
  },
  {
    id: 'FINTECH_TRANSFER',
    label: 'Fintech Transfer',
    shortLabel: 'Fintech',
    icon: Smartphone,
    paidByLabel: 'Fintech Sender (OPay / PalmPay / Moniepoint / Kuda)',
    paidByPlaceholder: 'Sender account name shown on fintech receipt',
    refLabel: '30-Digit NIP Session ID',
    refPlaceholder: 'Enter 30-digit NIP Session ID',
  },
  {
    id: 'CASH_DEPOSIT',
    label: 'Cash Deposit',
    shortLabel: 'Cash Deposit',
    icon: Banknote,
    paidByLabel: 'Depositor Name (Cash Deposit Slip)',
    paidByPlaceholder: 'Name of person who deposited cash at bank counter',
    refLabel: 'Teller / Deposit Slip Reference',
    refPlaceholder: 'e.g. SLIP-884210 or Teller Ref',
  },
  {
    id: 'POS_TERMINAL',
    label: 'POS Terminal',
    shortLabel: 'POS Terminal',
    icon: CreditCard,
    paidByLabel: 'Cardholder / POS Agent Name',
    paidByPlaceholder: 'POS agent or cardholder name (if available)',
    refLabel: 'POS RRN / STAN / Terminal ID',
    refPlaceholder: 'e.g. RRN 000491827364 or TID 2033AB12',
  },
];

async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result ?? '');
      resolve(result.replace(/^data:[^;]+;base64,/, ''));
    };
    reader.onerror = () => reject(new Error('Could not read receipt image file.'));
    reader.readAsDataURL(blob);
  });
}

export const ReceiptIntakeView: React.FC<ReceiptIntakeViewProps> = ({
  branches,
  defaultBranchId,
  recentReceipts,
  prefillLine,
  onClearPrefill,
  onLogReceipt,
  onBulkImportReceipts,
}) => {
  const todayIso = new Date().toISOString().slice(0, 10);
  const [branchId, setBranchId] = useState(defaultBranchId || branches[0]?.id || '');
  const [paymentChannel, setPaymentChannel] = useState<PaymentChannel>(
    prefillLine?.paymentChannel ?? 'BANK_TRANSFER'
  );
  const [customerName, setCustomerName] = useState(
    prefillLine ? prefillLine.narration.split('/').slice(-2, -1)[0] || '' : ''
  );
  const [paidByName, setPaidByName] = useState('');
  const [amount, setAmount] = useState(prefillLine ? String(prefillLine.amount) : '');
  const [transactionDate, setTransactionDate] = useState(
    prefillLine?.date || todayIso
  );
  const [nipSessionId, setNipSessionId] = useState(prefillLine?.nipSessionId || '');
  const [referenceCode, setReferenceCode] = useState(prefillLine?.referenceCode || '');

  const [aiExtracted, setAiExtracted] = useState(false);
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrMeta, setOcrMeta] = useState<OcrExtractionResult | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [bulkStatus, setBulkStatus] = useState<string | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);

  const [formError, setFormError] = useState<string | null>(null);
  const [duplicateAlert, setDuplicateAlert] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const bulkFileInputRef = useRef<HTMLInputElement>(null);

  const activeChannelConfig =
    CHANNEL_OPTIONS.find((c) => c.id === paymentChannel) ?? CHANNEL_OPTIONS[0];
  const usesSessionId =
    paymentChannel === 'BANK_TRANSFER' || paymentChannel === 'FINTECH_TRANSFER';

  const runOcrExtraction = async (base64: string, mimeType: string) => {
    setOcrLoading(true);
    setOcrError(null);
    setDuplicateAlert(null);
    setSuccessMsg(null);
    try {
      const extracted = await postApiJson<OcrExtractionResult>(
        '/api/v1/receipts/ocr',
        { imageBase64: base64, mimeType }
      );
      setOcrMeta(extracted);
      setAiExtracted(true);

      if (
        extracted.paymentChannel &&
        CHANNEL_OPTIONS.some((c) => c.id === extracted.paymentChannel)
      ) {
        setPaymentChannel(extracted.paymentChannel);
      }
      if (extracted.amount && extracted.amount > 0) {
        setAmount(String(extracted.amount));
      }
      if (extracted.senderName) {
        setPaidByName(extracted.senderName);
      }
      if (extracted.customerHint) {
        setCustomerName(extracted.customerHint);
      } else if (extracted.senderName && !customerName) {
        setCustomerName(extracted.senderName);
      }
      if (extracted.transactionDate && /^\d{4}-\d{2}-\d{2}$/.test(extracted.transactionDate)) {
        setTransactionDate(extracted.transactionDate);
      }
      if (extracted.nipSessionId) {
        setNipSessionId(extracted.nipSessionId.replace(/\s+/g, ''));
      }
      if (extracted.referenceCode) {
        setReferenceCode(extracted.referenceCode.trim().toUpperCase());
      }
    } catch (err: unknown) {
      setOcrError(
        err instanceof Error
          ? err.message
          : 'Unable to extract payment proof via AI OCR.'
      );
    } finally {
      setOcrLoading(false);
    }
  };

  const handleFileSelected = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      setOcrError('Please upload a JPG, PNG, or WebP screenshot, deposit slip, or POS receipt photo.');
      return;
    }
    const localUrl = URL.createObjectURL(file);
    setPreviewUrl(localUrl);
    try {
      const base64 = await blobToBase64(file);
      await runOcrExtraction(base64, file.type);
    } catch (err: unknown) {
      setOcrError(err instanceof Error ? err.message : 'Failed to read image file.');
    }
  };

  const handleDownloadTellerTemplate = () => {
    const headerOnly =
      'Date,Client Name,Paid By / Depositor,Payment Channel,Amount (NGN),NIP Session ID,POS RRN / Cash Slip Ref\n';
    const blob = new Blob([headerOnly], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'teller_client_payments_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleBulkUpload = async (file: File) => {
    setBulkError(null);
    setBulkStatus(null);
    if (!onBulkImportReceipts) return;

    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    try {
      let rows: string[][] = [];
      if (ext === 'csv' || ext === 'txt') {
        const text = await file.text();
        rows = text
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map(splitCsvLine);
      } else if (ext === 'xlsx' || ext === 'xls') {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array' });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false });
      } else {
        throw new Error('Upload a CSV or Excel (.xlsx) Teller client transaction sheet.');
      }

      const parsedRows = parseTellerClientRows(rows);
      if (parsedRows.length === 0) {
        throw new Error(
          'No valid Teller client rows found. Include Client Name and Amount columns (download the blank template for reference).'
        );
      }

      const summary = onBulkImportReceipts(
        branchId || branches[0]?.id || '',
        parsedRows
      );
      setBulkStatus(
        `Imported ${summary.importedCount} Teller client transactions from ${file.name} — ${summary.verifiedCount} immediately verified against statement, ${summary.reversedCount} flagged reversed${
          summary.blockedCount > 0 ? `, ${summary.blockedCount} duplicate references blocked` : ''
        }.`
      );
    } catch (err: unknown) {
      setBulkError(
        err instanceof Error ? err.message : 'Could not import Teller client sheet.'
      );
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setDuplicateAlert(null);
    setSuccessMsg(null);

    const trimmedCustomer = customerName.trim();
    const numericAmount = Number.parseFloat(amount);

    if (trimmedCustomer.length < 2) {
      setFormError('Client / Customer Name is required (at least 2 characters).');
      return;
    }
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      setFormError('Enter a valid Naira amount greater than 0.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(transactionDate)) {
      setFormError('Enter a valid transaction date (YYYY-MM-DD).');
      return;
    }

    const result = onLogReceipt({
      branchId: branchId || branches[0]?.id || '',
      customerName: trimmedCustomer,
      paidByName: paidByName.trim(),
      paymentChannel,
      expectedAmount: Math.round(numericAmount * 100) / 100,
      transactionDate,
      nipSessionId: usesSessionId ? nipSessionId.trim() : '',
      referenceCode: !usesSessionId ? referenceCode.trim().toUpperCase() : '',
      aiExtracted,
    });

    if (!result.ok) {
      setDuplicateAlert(result.error || 'Duplicate claim blocked.');
      return;
    }

    setSuccessMsg(
      result.matchedStatus === 'VERIFIED'
        ? `${PAYMENT_CHANNEL_LABELS[paymentChannel]} logged and immediately VERIFIED against bank statement for ${trimmedCustomer} (${formatNaira(numericAmount)}).`
        : result.matchedStatus === 'REVERSED'
        ? `${PAYMENT_CHANNEL_LABELS[paymentChannel]} logged for ${trimmedCustomer}, and IMMEDIATELY FLAGGED REVERSED due to a matching bank debit reversal.`
        : `${PAYMENT_CHANNEL_LABELS[paymentChannel]} logged for ${trimmedCustomer} (${formatNaira(numericAmount)}) and queued for monthly statement verification.`
    );

    setCustomerName('');
    setPaidByName('');
    setAmount('');
    setNipSessionId('');
    setReferenceCode('');
    setAiExtracted(false);
    setOcrMeta(null);
    setPreviewUrl(null);
    onClearPrefill?.();
  };

  return (
    <div className="space-y-6">
      {prefillLine && (
        <div className="px-4 py-3 bg-indigo-50 border border-indigo-200 rounded-lg flex flex-wrap items-center justify-between gap-3 text-xs text-indigo-900">
          <div>
            Matching bank statement credit of{' '}
            <span className="tabular-mono font-semibold">
              {formatNaira(prefillLine.amount)}
            </span>{' '}
            from <span className="tabular-mono">{prefillLine.date}</span>
            {prefillLine.paymentChannel
              ? ` (${PAYMENT_CHANNEL_LABELS[prefillLine.paymentChannel]})`
              : ''}
            . Confirm the Teller client name below to lock this credit.
          </div>
          {onClearPrefill && (
            <button
              type="button"
              onClick={onClearPrefill}
              className="font-medium text-indigo-700 hover:text-indigo-900 underline"
            >
              Clear Prefill
            </button>
          )}
        </div>
      )}

      {/* Bulk Teller Client Import Strip */}
      {onBulkImportReceipts && (
        <section className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-start gap-3">
            <FileSpreadsheet className="w-5 h-5 text-teal-600 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Bulk Import Teller Client Payments (Monthly CSV / Excel)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Upload a Teller sheet of client transfers, fintech inflows, cash deposits, and POS payments to check every client against your monthly bank statement at once.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <input
              ref={bulkFileInputRef}
              type="file"
              accept=".csv,.xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void handleBulkUpload(f);
              }}
            />
            <button
              type="button"
              onClick={() => bulkFileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              Import Teller Sheet
            </button>
            <button
              type="button"
              onClick={handleDownloadTellerTemplate}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Template CSV
            </button>
          </div>
        </section>
      )}

      {bulkStatus && (
        <div
          role="status"
          className="p-3.5 rounded-md bg-emerald-50 border border-emerald-200 flex items-center gap-2.5 text-xs text-emerald-900"
        >
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          {bulkStatus}
        </div>
      )}

      {bulkError && (
        <div
          role="alert"
          className="p-3.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-800"
        >
          {bulkError}
        </div>
      )}

      {/* Split Layout: Multi-Channel Teller Client Form (Left) + Screenshot / Slip / POS OCR (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Left: Multi-Channel Teller Entry Form */}
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between"
          noValidate
        >
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Log Teller Client Payment
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Verify client deposits made via commercial bank app, fintech app, cash deposit slip, or POS terminal.
                </p>
              </div>
              {aiExtracted && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded">
                  <Sparkles className="w-3.5 h-3.5" />
                  AI Extracted
                </span>
              )}
            </div>

            {/* 4 Payment Channel Selector */}
            <div>
              <span className="block text-xs font-semibold text-slate-700 mb-2">
                Payment Channel <span className="text-red-600">*</span>
              </span>
              <div
                className="grid grid-cols-2 sm:grid-cols-4 gap-2"
                role="radiogroup"
                aria-label="Payment channel"
              >
                {CHANNEL_OPTIONS.map((ch) => {
                  const Icon = ch.icon;
                  const active = paymentChannel === ch.id;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setPaymentChannel(ch.id)}
                      className={`flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-white hover:border-slate-300'
                      }`}
                    >
                      <Icon
                        className={`w-3.5 h-3.5 shrink-0 ${
                          active ? 'text-teal-400' : 'text-slate-500'
                        }`}
                      />
                      <span>{ch.shortLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {duplicateAlert && (
              <div
                role="alert"
                className="p-4 rounded-md bg-red-50 border border-red-200 flex items-start gap-3"
              >
                <AlertOctagon className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
                <div className="text-xs text-red-900">
                  <div className="font-semibold">
                    Duplicate Claim Blocked — Fraud Prevention Guard
                  </div>
                  <p className="mt-1 text-red-800 leading-relaxed">
                    {duplicateAlert}
                  </p>
                </div>
              </div>
            )}

            {formError && (
              <div
                role="alert"
                className="p-3.5 rounded-md bg-amber-50 border border-amber-200 flex items-center gap-2.5 text-xs text-amber-900"
              >
                <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" />
                {formError}
              </div>
            )}

            {successMsg && (
              <div
                role="status"
                className="p-3.5 rounded-md bg-emerald-50 border border-emerald-200 flex items-center gap-2.5 text-xs text-emerald-900"
              >
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                {successMsg}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="receipt-customer-name"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Teller Client Name <span className="text-red-600">*</span>
                </label>
                <input
                  id="receipt-customer-name"
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Enter client full name"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="receipt-paid-by"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  {activeChannelConfig.paidByLabel}
                </label>
                <input
                  id="receipt-paid-by"
                  type="text"
                  value={paidByName}
                  onChange={(e) => setPaidByName(e.target.value)}
                  placeholder={activeChannelConfig.paidByPlaceholder}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                />
              </div>

              <div>
                <label
                  htmlFor="receipt-amount"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Expected Amount (NGN) <span className="text-red-600">*</span>
                </label>
                <input
                  id="receipt-amount"
                  type="number"
                  step="0.01"
                  min="1"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-3 py-2 text-sm tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="receipt-date"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Transaction Date <span className="text-red-600">*</span>
                </label>
                <input
                  id="receipt-date"
                  type="date"
                  value={transactionDate}
                  onChange={(e) => setTransactionDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="receipt-branch"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Branch / Teller Unit
                </label>
                <select
                  id="receipt-branch"
                  value={branchId}
                  onChange={(e) => setBranchId(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                >
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="receipt-session-id"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  {activeChannelConfig.refLabel}
                </label>
                {usesSessionId ? (
                  <input
                    id="receipt-session-id"
                    type="text"
                    value={nipSessionId}
                    onChange={(e) => setNipSessionId(e.target.value)}
                    placeholder={activeChannelConfig.refPlaceholder}
                    className="w-full px-3 py-2 text-xs tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                  />
                ) : (
                  <input
                    id="receipt-session-id"
                    type="text"
                    value={referenceCode}
                    onChange={(e) => setReferenceCode(e.target.value)}
                    placeholder={activeChannelConfig.refPlaceholder}
                    className="w-full px-3 py-2 text-xs tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                  />
                )}
              </div>
            </div>
          </div>

          <div className="mt-6 pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-slate-500">
              Duplicate NIP Session IDs, POS RRNs, and cash slip refs are automatically blocked.
            </span>
            <button
              type="submit"
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors whitespace-nowrap"
            >
              Log & Check Payment
            </button>
          </div>
        </form>

        {/* Right: Payment Proof OCR Zone (Transfer Screenshots, Cash Deposit Slips, POS Receipts) */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  AI Payment Proof OCR
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Upload bank app alerts, fintech screenshots, cash deposit slips, or POS receipts.
                </p>
              </div>
              <ScanLine className="w-5 h-5 text-teal-600 shrink-0" />
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleFileSelected(file);
              }}
              className={`mt-4 border-2 border-dashed rounded-lg p-5 text-center transition-colors ${
                isDragging
                  ? 'border-teal-600 bg-teal-50/40'
                  : 'border-slate-300 bg-slate-50/60'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleFileSelected(file);
                }}
              />

              {previewUrl ? (
                <div className="space-y-3">
                  <div className="max-h-56 overflow-hidden rounded border border-slate-200 bg-white flex items-center justify-center">
                    <img
                      src={previewUrl}
                      alt="Uploaded payment receipt or deposit slip"
                      referrerPolicy="no-referrer"
                      className="max-h-56 w-auto object-contain"
                    />
                  </div>
                  {ocrLoading && (
                    <div className="inline-flex items-center gap-2 text-xs font-medium text-teal-700">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Detecting channel & reading receipt details with Gemini OCR...
                    </div>
                  )}
                  {ocrMeta && !ocrLoading && (
                    <div className="text-left p-3 rounded bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
                      <div className="font-semibold">
                        Extracted ({ocrMeta.confidence}% confidence) ·{' '}
                        {ocrMeta.paymentChannel
                          ? PAYMENT_CHANNEL_LABELS[ocrMeta.paymentChannel]
                          : ocrMeta.bankName}
                      </div>
                      <p className="mt-0.5 text-emerald-800">{ocrMeta.rawSummary}</p>
                    </div>
                  )}
                </div>
              ) : (
                <div className="py-6">
                  <FileImage className="w-8 h-8 text-slate-400 mx-auto mb-2.5" />
                  <p className="text-sm font-medium text-slate-800">
                    Drop transfer screenshot, cash deposit slip, or POS receipt
                  </p>
                  <p className="text-xs text-slate-500 mt-1">
                    JPG, PNG, or WebP up to 10MB
                  </p>
                </div>
              )}

              {ocrError && (
                <div
                  role="alert"
                  className="mt-3 p-3 rounded bg-red-50 border border-red-200 text-xs text-red-800 text-left"
                >
                  {ocrError}
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={ocrLoading}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload Proof Image
                </button>
              </div>
            </div>
          </div>

          <p className="text-xs text-slate-500 mt-4 leading-relaxed">
            AI automatically identifies whether the proof is a commercial bank transfer, fintech alert, cash deposit slip, or POS printout and fills the reference trace for exact statement matching.
          </p>
        </div>
      </div>

      {/* Recent Teller Entries */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">
            Recent Teller Client Entries
          </h3>
          <span className="tabular-mono text-xs text-slate-500">
            Showing latest {Math.min(recentReceipts.length, 6)} of {recentReceipts.length}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Date
                </th>
                <th className="px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Client
                </th>
                <th className="px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Channel
                </th>
                <th className="px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                  Amount
                </th>
                <th className="px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Trace Reference
                </th>
                <th className="px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Status
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-[13px]">
              {recentReceipts.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-xs text-slate-500">
                    No Teller client payments logged yet. Submit a payment above, upload a receipt image, or import a Teller CSV/Excel sheet.
                  </td>
                </tr>
              ) : (
                recentReceipts.slice(0, 6).map((r) => (
                  <tr key={r.id}>
                    <td className="px-5 py-3 tabular-mono text-slate-600 whitespace-nowrap">
                      {r.transactionDate}
                    </td>
                    <td className="px-5 py-3 font-medium text-slate-900">
                      <div>{r.customerName}</div>
                      {r.paidByName && (
                        <div className="text-xs text-slate-500 font-normal">
                          Paid by {r.paidByName}
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-700 whitespace-nowrap">
                      {r.paymentChannel
                        ? PAYMENT_CHANNEL_LABELS[r.paymentChannel]
                        : 'Bank App Transfer'}
                    </td>
                    <td className="px-5 py-3 tabular-mono font-semibold text-slate-900 text-right whitespace-nowrap">
                      {formatNaira(r.expectedAmount)}
                    </td>
                    <td className="px-5 py-3 tabular-mono text-xs text-slate-600">
                      {r.nipSessionId || r.referenceCode || 'None'}
                    </td>
                    <td className="px-5 py-3 text-xs font-medium text-slate-700">
                      {r.status}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
