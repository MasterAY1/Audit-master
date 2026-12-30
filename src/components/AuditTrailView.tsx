import React, { useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import type {
  AuditBucketStats,
  AuditLogEntry,
  DailyReceipt,
  Organization,
  ReconciliationRun,
  StatementLine,
  UserRole,
} from '../types/recon';
import {
  exportReconciliationExcel,
  exportReconciliationPdf,
  formatNaira,
} from '../utils/exportAudit';

interface AuditTrailViewProps {
  org: Organization;
  run: ReconciliationRun | null;
  stats: AuditBucketStats;
  receipts: DailyReceipt[];
  lines: StatementLine[];
  auditLogs: AuditLogEntry[];
  activeRole: UserRole;
  onSignOffPeriod: (note: string) => void;
}

export const AuditTrailView: React.FC<AuditTrailViewProps> = ({
  org,
  run,
  stats,
  receipts,
  lines,
  auditLogs,
  activeRole,
  onSignOffPeriod,
}) => {
  const [signOffNote, setSignOffNote] = useState('');
  const [signOffError, setSignOffError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const isManager = activeRole === 'BRANCH_MANAGER' || activeRole === 'SUPER_ADMIN';
  const isSignedOff = run?.status === 'SIGNED_OFF';

  const handleSignOff = () => {
    if (!run) {
      setSignOffError('Upload and reconcile a bank statement before signing off a period.');
      return;
    }
    if (!isManager) {
      setSignOffError(
        'Segregation of Duties: Switch active role to Branch Manager to sign off and lock this audit period.'
      );
      return;
    }
    if (signOffNote.trim().length < 5) {
      setSignOffError('Provide a brief Branch Manager sign-off attestation note.');
      return;
    }
    setSignOffError(null);
    onSignOffPeriod(signOffNote.trim());
    setSignOffNote('');
  };

  const handleExcelExport = () => {
    if (!run) return;
    exportReconciliationExcel({ org, run, stats, receipts, lines, auditLogs });
    setExportNotice('Downloaded formatted Excel (.xlsx) Audit Pack.');
  };

  const handlePdfExport = () => {
    if (!run) return;
    exportReconciliationPdf({ org, run, stats, receipts, auditLogs });
    setExportNotice('Downloaded signed PDF Management Audit Pack.');
  };

  return (
    <div className="space-y-6">
      {/* Branch Manager Sign-Off & One-Click Audit Pack Export */}
      <section className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-6">
          <div className="space-y-2 max-w-xl">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                Period Sign-Off & One-Click Audit Pack
              </h2>
              {!run ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-slate-100 text-slate-600 border border-slate-200 rounded whitespace-nowrap shrink-0">
                  No Reconciliation Run Yet
                </span>
              ) : isSignedOff ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded whitespace-nowrap shrink-0">
                  <Lock className="w-3 h-3 shrink-0" />
                  Signed Off & Locked
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded whitespace-nowrap shrink-0">
                  Awaiting Manager Sign-Off
                </span>
              )}
            </div>
            {run ? (
              <p className="text-xs text-slate-600 leading-relaxed">
                Period <span className="tabular-mono font-medium">{run.periodStart}</span> to{' '}
                <span className="tabular-mono font-medium">{run.periodEnd}</span> · Verified{' '}
                <span className="tabular-mono font-semibold text-emerald-700">
                  {formatNaira(stats.verifiedValue)}
                </span>{' '}
                · Flagged Reversals{' '}
                <span className="tabular-mono font-semibold text-red-700">
                  {formatNaira(stats.reversedValue)}
                </span>{' '}
                · Unclaimed Suspense{' '}
                <span className="tabular-mono font-semibold text-indigo-700">
                  {formatNaira(stats.unclaimedValue)}
                </span>
              </p>
            ) : (
              <p className="text-xs text-slate-600 leading-relaxed">
                Upload a bank statement and run two-stage reconciliation to generate an auditable period summary and exportable Excel/PDF packs.
              </p>
            )}
            {isSignedOff && run?.signedOffByName && (
              <p className="text-xs text-emerald-800 font-medium">
                Approved by {run.signedOffByName} on{' '}
                <span className="tabular-mono">
                  {run.signedOffAt?.slice(0, 16).replace('T', ' ')}
                </span>
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={!run}
              onClick={handleExcelExport}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <FileSpreadsheet className="w-4 h-4 text-emerald-700" />
              Export Excel (.xlsx)
            </button>
            <button
              type="button"
              disabled={!run}
              onClick={handlePdfExport}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <FileText className="w-4 h-4" />
              Export Audit PDF
            </button>
          </div>
        </div>

        {exportNotice && (
          <div className="mt-4 px-3.5 py-2.5 rounded bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2">
            <Download className="w-4 h-4 shrink-0" />
            {exportNotice}
          </div>
        )}

        {run && !isSignedOff && (
          <div className="mt-5 pt-5 border-t border-slate-100 flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
            <div className="flex-1">
              <label
                htmlFor="manager-signoff-note"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                Branch Manager Sign-Off Attestation
              </label>
              <input
                id="manager-signoff-note"
                type="text"
                value={signOffNote}
                onChange={(e) => {
                  setSignOffNote(e.target.value);
                  if (signOffError) setSignOffError(null);
                }}
                placeholder="Enter attestation note to approve and lock this reconciliation period..."
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:bg-white focus:border-teal-600"
              />
              {signOffError && (
                <p className="text-xs text-red-700 mt-1" role="alert">
                  {signOffError}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={handleSignOff}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors whitespace-nowrap h-[34px]"
            >
              <CheckCircle2 className="w-4 h-4" />
              Approve & Lock Period
            </button>
          </div>
        )}
      </section>

      {/* Immutable Audit Trail Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Immutable Audit Trail
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Append-only log recording every AI match, reversal alert, duplicate block, manual override, and manager sign-off.
            </p>
          </div>
          <span className="tabular-mono text-xs text-slate-500 whitespace-nowrap shrink-0">
            {auditLogs.length} events
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Timestamp (UTC)
                </th>
                <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Actor & Role
                </th>
                <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Action
                </th>
                <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Entity
                </th>
                <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Audit Note / Evidence
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-[13px]">
              {auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-xs text-slate-500">
                    No audit events recorded yet. Actions will appear here automatically as receipts are logged, statements reconciled, and exceptions resolved.
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td className="px-5 py-3 tabular-mono text-xs text-slate-600 whitespace-nowrap">
                      {log.createdAt.slice(0, 19).replace('T', ' ')}
                    </td>
                    <td className="px-5 py-3 whitespace-nowrap">
                      <span className="font-medium text-slate-900">{log.actorName}</span>
                      <span className="text-xs text-slate-500 ml-1.5">· {log.actorRole}</span>
                    </td>
                    <td className="px-5 py-3 tabular-mono text-xs font-medium text-slate-800 whitespace-nowrap">
                      {log.action}
                    </td>
                    <td className="px-5 py-3 tabular-mono text-xs text-slate-600 whitespace-nowrap">
                      {log.entityType} / {log.entityId}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-700 leading-relaxed max-w-md">
                      {log.reasonNote}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* CBN & NDPC 2027 Compliance Controls */}
      <section className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex items-center gap-2 mb-4">
          <ShieldCheck className="w-5 h-5 text-teal-600" />
          <h3 className="text-sm font-semibold text-slate-900">
            CBN 2027 & NDPC Regulatory Readiness Controls
          </h3>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 text-xs text-slate-600">
          <div>
            <div className="font-semibold text-slate-900 mb-1">
              AI PII Tokenization Active
            </div>
            <p className="leading-relaxed">
              Raw 10-digit NUBAN account numbers, Nigerian phone numbers, and emails are redacted prior to Stage 2 AI fuzzy matching.
            </p>
          </div>
          <div>
            <div className="font-semibold text-slate-900 mb-1">
              Segregation of Duties (RBAC)
            </div>
            <p className="leading-relaxed">
              Tellers log receipts, Auditors resolve flagged reversals with mandatory notes, and only Branch Managers lock signed-off audit periods.
            </p>
          </div>
          <div>
            <div className="font-semibold text-slate-900 mb-1">
              Multi-Tenant Isolation ({org.rcNumber})
            </div>
            <p className="leading-relaxed">
              Every ledger record is scoped by tenant organization ID, enabling Tenant #1 internal deployment alongside external SaaS MFBs.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
};
