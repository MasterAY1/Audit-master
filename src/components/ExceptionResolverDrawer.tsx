import React, { useEffect, useState } from 'react';
import {
  AlertOctagon,
  ArrowDown,
  CheckCircle2,
  ShieldAlert,
  X,
  XCircle,
  Sparkles,
} from 'lucide-react';
import {
  PAYMENT_CHANNEL_LABELS,
  type DailyReceipt,
  type StatementLine,
  type UserRole,
} from '../types/recon';
import { formatNaira } from '../utils/exportAudit';

interface ExceptionResolverDrawerProps {
  receipt: DailyReceipt | null;
  matchedCreditLine: StatementLine | null;
  reversalDebitLine: StatementLine | null;
  unclaimedCredits: StatementLine[];
  activeRole: UserRole;
  isPeriodLocked: boolean;
  onClose: () => void;
  onResolve: (params: {
    receiptId: string;
    action: 'CONFIRM_REVERSAL' | 'MANUAL_OVERRIDE' | 'REJECT_CLAIM';
    note: string;
    overrideCreditLineId?: string | null;
  }) => void;
}

export const ExceptionResolverDrawer: React.FC<ExceptionResolverDrawerProps> = ({
  receipt,
  matchedCreditLine,
  reversalDebitLine,
  unclaimedCredits,
  activeRole,
  isPeriodLocked,
  onClose,
  onResolve,
}) => {
  const [auditNote, setAuditNote] = useState('');
  const [selectedOverrideLineId, setSelectedOverrideLineId] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setAuditNote(receipt?.auditNote ?? '');
    setSelectedOverrideLineId('');
    setErrorMsg(null);
  }, [receipt?.id]);

  useEffect(() => {
    if (!receipt) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [receipt, onClose]);

  if (!receipt) return null;

  const canResolve = activeRole !== 'OFFICER' && !isPeriodLocked;

  const handleAction = (
    action: 'CONFIRM_REVERSAL' | 'MANUAL_OVERRIDE' | 'REJECT_CLAIM'
  ) => {
    if (!canResolve) {
      setErrorMsg(
        isPeriodLocked
          ? 'This reconciliation period is signed off and locked.'
          : 'Segregation of Duties: Only an Auditor or Branch Manager can resolve exceptions.'
      );
      return;
    }
    if (auditNote.trim().length < 5) {
      setErrorMsg(
        'Mandatory Auditor Note required (at least 5 characters) for CBN/NDPC audit trail.'
      );
      return;
    }
    setErrorMsg(null);
    onResolve({
      receiptId: receipt.id,
      action,
      note: auditNote.trim(),
      overrideCreditLineId: selectedOverrideLineId || matchedCreditLine?.id || null,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/35"
      role="dialog"
      aria-modal="true"
      aria-labelledby="resolver-drawer-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[560px] bg-slate-50 h-full border-l border-slate-200 flex flex-col shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 bg-white border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2
              id="resolver-drawer-title"
              className="text-base font-semibold text-slate-900"
            >
              Exception Resolver
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-mono">
              {receipt.id} · {receipt.status}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close exception resolver"
            className="p-2 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Comparison Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Top Card: Officer's Logged Receipt */}
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex items-center justify-between gap-2 mb-3">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Officer&apos;s Logged Receipt
              </span>
              <span className="tabular-mono text-xs text-slate-500">
                {receipt.transactionDate}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <div>
                <div className="text-base font-semibold text-slate-900">
                  {receipt.customerName}
                </div>
                {receipt.paidByName && (
                  <div className="text-xs text-slate-600 mt-0.5">
                    Paid By: <span className="font-medium">{receipt.paidByName}</span>
                  </div>
                )}
              </div>
              <div className="tabular-mono text-xl font-bold text-slate-900 whitespace-nowrap">
                {formatNaira(receipt.expectedAmount)}
              </div>
            </div>
            <div className="mt-4 pt-3 border-t border-slate-100 grid grid-cols-2 gap-3 text-xs">
              <div>
                <div className="text-slate-500">Payment Channel</div>
                <div className="font-medium text-slate-800 mt-0.5">
                  {PAYMENT_CHANNEL_LABELS[receipt.paymentChannel ?? 'BANK_TRANSFER']}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Logged By Officer</div>
                <div className="font-medium text-slate-800 mt-0.5">
                  {receipt.loggedByName}
                </div>
              </div>
              <div className="col-span-2">
                <div className="text-slate-500">
                  {receipt.nipSessionId
                    ? 'NIP Session ID'
                    : receipt.referenceCode
                    ? 'POS RRN / Cash Deposit Slip Ref'
                    : 'NIP Session ID / Channel Ref'}
                </div>
                <div className="tabular-mono text-slate-800 mt-0.5 break-all">
                  {receipt.nipSessionId || receipt.referenceCode || 'Not supplied'}
                </div>
              </div>
            </div>
          </div>

          {/* Middle Card: Bank Statement Credit + Red Reversal Connector */}
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex items-center justify-between gap-2 mb-3">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Bank Statement Trace
              </span>
              {receipt.aiConfidence != null && (
                <span className="tabular-mono text-xs font-medium text-slate-600">
                  {receipt.aiConfidence}% engine confidence
                </span>
              )}
            </div>

            {matchedCreditLine ? (
              <div className="space-y-3">
                {/* Credit Entry */}
                <div className="p-3.5 rounded-md bg-emerald-50/70 border border-emerald-200">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-emerald-800">
                      Bank Credit · {matchedCreditLine.bankName}
                      {matchedCreditLine.paymentChannel
                        ? ` · ${PAYMENT_CHANNEL_LABELS[matchedCreditLine.paymentChannel]}`
                        : ''}
                    </span>
                    <span className="tabular-mono text-sm font-bold text-emerald-700">
                      +{formatNaira(matchedCreditLine.credit)}
                    </span>
                  </div>
                  <div className="tabular-mono text-xs text-slate-700 mt-1.5 break-words">
                    {matchedCreditLine.narration}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-mono">
                    {matchedCreditLine.txDate}
                    {matchedCreditLine.txTime ? ` · ${matchedCreditLine.txTime}` : ''}
                  </div>
                </div>

                {/* Highlighted Red Connector to Silent Debit Reversal */}
                {reversalDebitLine && (
                  <>
                    <div className="flex items-center justify-center gap-2 text-red-700 py-0.5">
                      <div className="h-px flex-1 bg-red-200" />
                      <span className="inline-flex items-center gap-1 text-xs font-semibold">
                        <ArrowDown className="w-3.5 h-3.5" />
                        Detected Silent Debit Reversal
                      </span>
                      <div className="h-px flex-1 bg-red-200" />
                    </div>

                    <div className="p-3.5 rounded-md bg-red-50 border border-red-200">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-800">
                          <AlertOctagon className="w-4 h-4 shrink-0" />
                          Debit Reversal · {reversalDebitLine.bankName}
                        </span>
                        <span className="tabular-mono text-sm font-bold text-red-700">
                          -{formatNaira(reversalDebitLine.debit)}
                        </span>
                      </div>
                      <div className="tabular-mono text-xs text-red-900 mt-1.5 break-words">
                        {reversalDebitLine.narration}
                      </div>
                      <div className="text-xs text-red-700 mt-1 tabular-mono">
                        {reversalDebitLine.txDate}
                        {reversalDebitLine.txTime ? ` · ${reversalDebitLine.txTime}` : ''}
                      </div>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="p-4 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-2">
                <div className="font-semibold flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" />
                  No settled bank credit matched this receipt
                </div>
                <p className="text-amber-800 leading-relaxed">
                  Verify whether the customer paid via a third-party POS agent or link an unclaimed suspense credit below before overriding.
                </p>

                {unclaimedCredits.length > 0 && (
                  <div className="pt-2">
                    <label
                      htmlFor="override-suspense-select"
                      className="block text-[11px] font-semibold uppercase tracking-wider text-amber-900 mb-1"
                    >
                      Optional: Link Unclaimed Suspense Credit
                    </label>
                    <select
                      id="override-suspense-select"
                      value={selectedOverrideLineId}
                      onChange={(e) => setSelectedOverrideLineId(e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-white border border-amber-300 rounded-md text-slate-900"
                    >
                      <option value="">-- Select unclaimed credit line (optional) --</option>
                      {unclaimedCredits.map((line) => (
                        <option key={line.id} value={line.id}>
                          {line.txDate} · {formatNaira(line.credit)} · {line.narration.slice(0, 44)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}

            {/* AI Plain-English Explanation */}
            {receipt.aiExplanation && (
              <div className="mt-4 pt-3.5 border-t border-slate-100">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1">
                  <Sparkles className="w-3.5 h-3.5 text-teal-600" />
                  Reconciliation Engine Analysis
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {receipt.aiExplanation}
                </p>
              </div>
            )}

            {receipt.resolvedByName && (
              <div className="mt-3 pt-3 border-t border-slate-100 text-xs text-slate-500">
                Last reviewed by <span className="font-medium text-slate-800">{receipt.resolvedByName}</span>
                {receipt.resolvedAt ? ` on ${receipt.resolvedAt.slice(0, 16).replace('T', ' ')}` : ''}
              </div>
            )}
          </div>
        </div>

        {/* Sticky Footer: Mandatory Auditor Note + Human-in-the-Loop Controls */}
        <div className="p-5 bg-white border-t border-slate-200 space-y-3 shrink-0">
          {!canResolve && (
            <div className="px-3 py-2 rounded bg-amber-50 border border-amber-200 text-xs text-amber-800">
              {isPeriodLocked
                ? 'Period is signed off by Branch Manager. Resolutions are locked.'
                : 'Segregation of Duties active: Switch role to Auditor or Branch Manager to resolve exceptions.'}
            </div>
          )}

          <div>
            <label
              htmlFor="auditor-resolution-note"
              className="block text-xs font-semibold text-slate-700 mb-1.5"
            >
              Mandatory Auditor Note <span className="text-red-600">*</span>
            </label>
            <textarea
              id="auditor-resolution-note"
              rows={2}
              value={auditNote}
              onChange={(e) => {
                setAuditNote(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              placeholder="Document verification proof, customer call confirmation, or reversal clawback action..."
              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-teal-600"
            />
            {errorMsg && (
              <p className="text-xs text-red-700 mt-1" role="alert">
                {errorMsg}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleAction('CONFIRM_REVERSAL')}
              disabled={!canResolve}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-red-600 rounded-md hover:bg-red-700 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <AlertOctagon className="w-3.5 h-3.5" />
              Confirm Reversal
            </button>
            <button
              type="button"
              onClick={() => handleAction('MANUAL_OVERRIDE')}
              disabled={!canResolve}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Mark Verified (Override)
            </button>
            <button
              type="button"
              onClick={() => handleAction('REJECT_CLAIM')}
              disabled={!canResolve}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <XCircle className="w-3.5 h-3.5" />
              Reject Claim
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
