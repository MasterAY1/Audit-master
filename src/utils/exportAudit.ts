import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  PAYMENT_CHANNEL_LABELS,
  type AuditBucketStats,
  type AuditLogEntry,
  type DailyReceipt,
  type Organization,
  type ReconciliationRun,
  type StatementLine,
} from '../types/recon';

export function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatNairaAscii(amount: number): string {
  return `NGN ${amount.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function exportReconciliationExcel(params: {
  org: Organization;
  run: ReconciliationRun;
  stats: AuditBucketStats;
  receipts: DailyReceipt[];
  lines: StatementLine[];
  auditLogs: AuditLogEntry[];
}): void {
  const { org, run, stats, receipts, lines, auditLogs } = params;
  const wb = XLSX.utils.book_new();

  // Sheet 1: Executive Summary
  const summaryRows = [
    ['KoboClear Recon — Bank Reconciliation Audit Pack'],
    ['Institution', org.name],
    ['RC Number', org.rcNumber],
    ['Period', `${run.periodStart} to ${run.periodEnd}`],
    ['Run Status', run.status],
    ['Signed Off By', run.signedOffByName ?? 'Pending Branch Manager Sign-Off'],
    ['Signed Off At', run.signedOffAt ?? '—'],
    [],
    ['Audit Bucket', 'Transaction Count', 'Total Value (NGN)'],
    ['Total Logged Receipts', stats.totalLoggedCount, stats.totalLoggedValue],
    ['Verified Credits', stats.verifiedCount, stats.verifiedValue],
    ['Flagged Reversals', stats.reversedCount, stats.reversedValue],
    ['Unverified / Missing', stats.unverifiedCount, stats.unverifiedValue],
    ['Unclaimed Suspense Credits', stats.unclaimedCount, stats.unclaimedValue],
  ];
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary');

  // Sheet 2: Reconciled Receipts
  const receiptRows = receipts.map((r) => ({
    ReceiptID: r.id,
    Date: r.transactionDate,
    Customer: r.customerName,
    Channel: r.paymentChannel ? PAYMENT_CHANNEL_LABELS[r.paymentChannel] : 'Bank App Transfer',
    PaidBy: r.paidByName ?? '',
    AmountNGN: r.expectedAmount,
    NIPSessionID: r.nipSessionId ?? '',
    ReferenceCode: r.referenceCode ?? '',
    Status: r.status,
    MatchStage: r.matchStage ?? '',
    ConfidencePct: r.aiConfidence ?? '',
    LoggedBy: r.loggedByName,
    AuditorNote: r.auditNote ?? '',
    ResolvedBy: r.resolvedByName ?? '',
  }));
  const wsReceipts = XLSX.utils.json_to_sheet(receiptRows);
  XLSX.utils.book_append_sheet(wb, wsReceipts, 'Receipts');

  // Sheet 3: Unclaimed Suspense Credits
  const suspenseRows = lines
    .filter((l) => l.credit > 0 && l.claimStatus === 'UNCLAIMED')
    .map((l) => ({
      LineID: l.id,
      Bank: l.bankName,
      Channel: l.paymentChannel ? PAYMENT_CHANNEL_LABELS[l.paymentChannel] : 'Bank App Transfer',
      Date: l.txDate,
      CreditNGN: l.credit,
      Narration: l.narration,
      NIPSessionID: l.extractedSessionId ?? '',
      ReferenceCode: l.extractedReference ?? '',
    }));
  const wsSuspense = XLSX.utils.json_to_sheet(suspenseRows);
  XLSX.utils.book_append_sheet(wb, wsSuspense, 'Unclaimed Suspense');

  // Sheet 4: Immutable Audit Trail
  const logRows = auditLogs.map((a) => ({
    Timestamp: a.createdAt,
    Actor: a.actorName,
    Role: a.actorRole,
    Action: a.action,
    EntityType: a.entityType,
    EntityID: a.entityId,
    Note: a.reasonNote,
  }));
  const wsLogs = XLSX.utils.json_to_sheet(logRows);
  XLSX.utils.book_append_sheet(wb, wsLogs, 'Audit Trail');

  const safeOrg = org.name.replace(/[^a-zA-Z0-9]+/g, '_');
  XLSX.writeFile(wb, `${safeOrg}_Recon_Audit_${run.periodEnd}.xlsx`);
}

export function exportReconciliationPdf(params: {
  org: Organization;
  run: ReconciliationRun;
  stats: AuditBucketStats;
  receipts: DailyReceipt[];
  auditLogs: AuditLogEntry[];
}): void {
  const { org, run, stats, receipts, auditLogs } = params;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });

  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, 595, 76, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text(org.name, 40, 32);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(
    `Automated Bank Reconciliation Audit Pack  |  ${org.rcNumber}  |  Period: ${run.periodStart} to ${run.periodEnd}`,
    40,
    52
  );

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('1. Reconciliation Summary (4-Bucket Ledger)', 40, 106);

  autoTable(doc, {
    startY: 116,
    head: [['Audit Bucket', 'Count', 'Total Value (NGN)']],
    body: [
      ['Total Logged Receipts', String(stats.totalLoggedCount), formatNairaAscii(stats.totalLoggedValue)],
      ['Verified Credits', String(stats.verifiedCount), formatNairaAscii(stats.verifiedValue)],
      ['Flagged Reversals', String(stats.reversedCount), formatNairaAscii(stats.reversedValue)],
      ['Unverified / Missing', String(stats.unverifiedCount), formatNairaAscii(stats.unverifiedValue)],
      ['Unclaimed Suspense Credits', String(stats.unclaimedCount), formatNairaAscii(stats.unclaimedValue)],
    ],
    theme: 'grid',
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 9 },
    styles: { fontSize: 9, cellPadding: 6 },
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
  });

  const afterSummaryY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 260;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('2. Exceptions & Reconciled Receipt Ledger', 40, afterSummaryY + 26);

  autoTable(doc, {
    startY: afterSummaryY + 36,
    head: [['Date', 'Customer', 'Amount', 'Status', 'NIP Session / Note']],
    body: receipts.map((r) => [
      r.transactionDate,
      r.customerName,
      formatNairaAscii(r.expectedAmount),
      r.status,
      r.auditNote ? r.auditNote.slice(0, 48) : (r.nipSessionId ?? 'No Session ID'),
    ]),
    theme: 'striped',
    headStyles: { fillColor: [13, 148, 136], textColor: 255, fontSize: 8.5 },
    styles: { fontSize: 8, cellPadding: 5 },
    columnStyles: { 2: { halign: 'right' } },
  });

  const afterTableY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 480;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('3. Audit Trail & Branch Manager Sign-Off', 40, Math.min(afterTableY + 26, 680));

  autoTable(doc, {
    startY: Math.min(afterTableY + 36, 690),
    head: [['Time', 'Actor', 'Action', 'Reason / Audit Note']],
    body: auditLogs.slice(0, 10).map((a) => [
      a.createdAt.slice(0, 16).replace('T', ' '),
      `${a.actorName} (${a.actorRole})`,
      a.action,
      a.reasonNote.slice(0, 72),
    ]),
    theme: 'grid',
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 8 },
    styles: { fontSize: 7.5, cellPadding: 4 },
  });

  const finalY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 760;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(
    `Sign-Off Status: ${run.status}   |   Approved By: ${run.signedOffByName ?? 'Pending Approval'}   |   CBN/NDPC Compliant Audit Pack`,
    40,
    Math.min(finalY + 28, 815)
  );

  const safeOrg = org.name.replace(/[^a-zA-Z0-9]+/g, '_');
  doc.save(`${safeOrg}_Audit_Pack_${run.periodEnd}.pdf`);
}
