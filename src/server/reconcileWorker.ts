import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AuditBucketStats,
  BankFormat,
  DailyReceipt,
  DailyTellerDeclaration,
  DailyVarianceSummary,
  PaymentChannel,
  Stage2Verdict,
  StatementLine,
  StatementMathCheck,
  TellerTieOutResult,
  TransactionDirection,
} from '../types/recon';
import {
  hasReversalKeyword,
  isBankChargeNarration,
  normalizeTabularRows,
  parseCsvStatement,
  verifyStatementRunningBalance,
} from '../engine/parser';
import {
  applyStage2Verdicts,
  buildChunkedStage2Payloads,
  computeAuditStats,
  computeDailyVarianceSummary,
  computeTellerTieOuts,
  runStage1Reconciliation,
  type Stage1Result,
  type Stage2PayloadItem,
} from '../engine/matcher';
import { resolveDataDir } from './apiKeyStore';
import {
  extractReadableError,
  generateStructuredJson as defaultGenerateStructuredJson,
  type StructuredJsonRequest,
} from './llmClient';

export const STAGE2_SYSTEM_INSTRUCTION =
  'You are a senior Nigerian Microfinance Bank (MFB) & corporate bank reconciliation auditor. ' +
  'You receive ONLY PII-tokenized unmatched book/teller records (both DEPOSIT inflows and WITHDRAWAL/disbursement outflows), unclaimed monthly bank statement credit lines, and debit lines across 4 payment channels: BANK_TRANSFER (other bank apps/NIP), FINTECH_TRANSFER (OPay, PalmPay, Moniepoint, Kuda), CASH_DEPOSIT (branch counter teller cash lodgements), and POS_TERMINAL (POS terminal settlements/RRN/TID). ' +
  'Evaluate each unmatched record against candidate bank statement lines with high precision:\n' +
  '1. For direction="DEPOSIT", match against candidateCredits. Account for abbreviated or reordered Nigerian names (e.g., "ADENUGA A." -> "Adenuga Ayomide"), third-party paidByName, cash deposit officer names ("CASH DEP BY ..."), POS Terminal references (RRN/STAN/TID), T+1 to T+2 settlement drift, and minor fee/EMTL/MDR drift (e.g., ₦50 stamp duty) ONLY when name/ref and date strongly align.\n' +
  '2. For direction="WITHDRAWAL", match against non-reversal, non-bank-charge candidateDebits (loan disbursements, customer withdrawals, branch transfers). Set matchedLineId (and matchedCreditLineId null).\n' +
  '3. CRITICALLY scan candidateDebits for any matching silent reversal (RVSL/, AUTO-REV, NIP REV, POS dispense error/chargeback, or matching amount/name within 0-3 days after the credit). If a deposit credit was later reversed, verdict MUST be "REVERSED" with reversalDebitLineId set.\n' +
  '4. NEVER assign the same matchedCreditLineId or matchedLineId to two different records (strict 1:1 lock).\n' +
  '5. If no credible statement line exists, return verdict "UNVERIFIED" with matchedCreditLineId null, matchedLineId null, and explain clearly.';

export const STAGE2_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          receiptId: { type: 'string' },
          direction: { type: 'string', enum: ['DEPOSIT', 'WITHDRAWAL'] },
          verdict: { type: 'string', enum: ['VERIFIED', 'REVERSED', 'UNVERIFIED'] },
          matchedCreditLineId: { type: ['string', 'null'] },
          matchedLineId: { type: ['string', 'null'] },
          reversalDebitLineId: { type: ['string', 'null'] },
          confidence: { type: 'integer' },
          explanation: { type: 'string' },
        },
        required: ['receiptId', 'verdict', 'confidence', 'explanation'],
      },
    },
  },
  required: ['verdicts'],
};

export interface ReconciliationInput {
  organizationId?: string;
  branchId?: string;
  bankFormat?: BankFormat;
  bankAccountKey?: string;
  statementUploadId?: string;
  openingBalance?: number;
  statementLines?: Partial<StatementLine>[];
  statementCsv?: string;
  statementRows?: string[][];
  receipts?: Partial<DailyReceipt>[];
  dailyDeposits?: Partial<DailyReceipt>[];
  dailyWithdrawals?: Partial<DailyReceipt>[];
  tellerDeclarations?: Array<{
    officerName: string;
    branchId?: string;
    bankAccountKey?: string;
    date: string;
    declaredAppDepositTotal: number;
    items: Partial<DailyReceipt>[];
  }>;
  useAi?: boolean;
  batchSize?: number;
  dayWindow?: number;
  minAutoVerifyConfidence?: number;
  sync?: boolean;
}

export interface ReconciliationReport {
  detectedBank: Exclude<BankFormat, 'AUTO'>;
  bankAccountKey?: string;
  periodStart: string;
  periodEnd: string;
  mathCheck: StatementMathCheck;
  stats: AuditBucketStats;
  dailySummary: DailyVarianceSummary[];
  tellerTieOuts: TellerTieOutResult[];
  receipts: DailyReceipt[];
  statementLines: StatementLine[];
  stage1ClearedCount: number;
  stage2ProcessedCount: number;
  stage2BatchesRun: number;
  aiUsed: boolean;
  aiWarning?: string | null;
  verdicts: Stage2Verdict[];
  completedAt: string;
}

export interface JobProgress {
  phase: 'QUEUED' | 'PARSING' | 'STAGE_1' | 'STAGE_2_AI' | 'FINALIZING' | 'COMPLETED' | 'FAILED';
  completedBatches: number;
  totalBatches: number;
  stage1Cleared: number;
  unmatchedCount: number;
}

export interface ReconciliationJobRecord {
  jobId: string;
  companyId: string;
  companyName: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  progress: JobProgress;
  aiWarning?: string | null;
  error?: string | null;
  result?: ReconciliationReport | null;
}

export interface ReconcileWorkerOptions {
  dataDir?: string;
  maxConcurrent?: number;
  llmGenerate?: <T>(req: StructuredJsonRequest) => Promise<T>;
}

const VALID_JOB_ID = /^[a-zA-Z0-9_-]{8,80}$/;

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function normalizeReceipt(
  raw: Partial<DailyReceipt>,
  idx: number,
  defaults: {
    organizationId: string;
    branchId: string;
    direction?: TransactionDirection;
    bankAccountKey?: string;
  }
): DailyReceipt {
  const dir: TransactionDirection =
    defaults.direction ?? (raw.direction === 'WITHDRAWAL' ? 'WITHDRAWAL' : 'DEPOSIT');
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `${dir === 'WITHDRAWAL' ? 'wdr' : 'dep'}_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`;
  const expectedAmount = Number(raw.expectedAmount ?? 0);
  const channel: PaymentChannel = raw.paymentChannel ?? 'BANK_TRANSFER';
  const status = raw.status === 'OVERRIDDEN' || raw.status === 'REJECTED' ? raw.status : 'PENDING';
  return {
    id,
    organizationId: raw.organizationId || defaults.organizationId,
    branchId: raw.branchId || defaults.branchId,
    loggedByUserId: raw.loggedByUserId || 'api',
    loggedByName: raw.loggedByName || raw.officerName || 'API Submission',
    customerName: String(raw.customerName || raw.paidByName || 'Unknown Client').trim(),
    customerAccountMasked: raw.customerAccountMasked,
    paidByName: raw.paidByName,
    paymentChannel: channel,
    direction: dir,
    bankAccountKey: raw.bankAccountKey || defaults.bankAccountKey,
    officerName: raw.officerName,
    category: raw.category,
    expectedAmount: Number.isFinite(expectedAmount) ? Math.abs(expectedAmount) : 0,
    transactionDate: String(raw.transactionDate || '').slice(0, 10),
    nipSessionId: raw.nipSessionId,
    referenceCode: raw.referenceCode,
    receiptImageUrl: raw.receiptImageUrl,
    aiExtracted: raw.aiExtracted,
    status,
    matchedStatementLineId: status === 'OVERRIDDEN' ? raw.matchedStatementLineId ?? null : null,
    reversalDebitLineId: null,
    matchStage: status === 'OVERRIDDEN' ? raw.matchStage ?? 'MANUAL' : null,
    aiConfidence: status === 'OVERRIDDEN' ? raw.aiConfidence ?? 100 : null,
    aiExplanation: status === 'OVERRIDDEN' ? raw.aiExplanation ?? null : null,
    auditNote: raw.auditNote ?? null,
    resolvedByName: raw.resolvedByName ?? null,
    resolvedAt: raw.resolvedAt ?? null,
    createdAt: raw.createdAt || new Date().toISOString(),
  };
}

function normalizeStatementLine(
  raw: Partial<StatementLine>,
  idx: number,
  defaults: {
    organizationId: string;
    statementUploadId: string;
    detectedBank: Exclude<BankFormat, 'AUTO'>;
    bankAccountKey?: string;
  }
): StatementLine {
  const narration = String(raw.narration ?? '').trim();
  const debit = Math.max(0, Number(raw.debit ?? 0) || 0);
  const credit = Math.max(0, Number(raw.credit ?? 0) || 0);
  const isReversal = Boolean(raw.isReversal) || hasReversalKeyword(narration);
  const isBankCharge =
    debit > 0 && !isReversal && (typeof raw.isBankCharge === 'boolean' ? raw.isBankCharge : isBankChargeNarration(narration));
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `sl_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`;
  return {
    id,
    organizationId: raw.organizationId || defaults.organizationId,
    statementUploadId: raw.statementUploadId || defaults.statementUploadId,
    bankName: (raw.bankName && raw.bankName !== ('AUTO' as unknown)
      ? raw.bankName
      : defaults.detectedBank) as Exclude<BankFormat, 'AUTO'>,
    paymentChannel: raw.paymentChannel,
    txDate: String(raw.txDate || '').slice(0, 10),
    txTime: raw.txTime,
    valueDate: String(raw.valueDate || raw.txDate || '').slice(0, 10),
    narration,
    normalizedNarration: (raw.normalizedNarration || narration).toLowerCase(),
    debit,
    credit,
    runningBalance: Number.isFinite(Number(raw.runningBalance)) ? Number(raw.runningBalance) : 0,
    extractedSessionId: raw.extractedSessionId,
    extractedReference: raw.extractedReference,
    bankAccountKey: raw.bankAccountKey || defaults.bankAccountKey,
    isBankCharge,
    isReversal,
    reversalOfLineId: raw.reversalOfLineId ?? null,
    claimStatus: isReversal
      ? 'REVERSED'
      : isBankCharge
      ? 'BANK_CHARGE'
      : raw.claimStatus || 'UNCLAIMED',
    claimedByReceiptId: raw.claimedByReceiptId ?? null,
  };
}

export function createReconcileWorker(options?: ReconcileWorkerOptions) {
  const dataDir = resolveDataDir(options?.dataDir);
  const jobsDir = path.join(dataDir, 'jobs');
  const maxConcurrent = Math.max(
    1,
    options?.maxConcurrent ?? (Number(process.env.MAX_CONCURRENT_JOBS) || 1)
  );
  const llmGenerate = options?.llmGenerate ?? defaultGenerateStructuredJson;

  interface QueueEntry {
    jobId: string;
    companyId: string;
    companyName: string;
    input: ReconciliationInput;
    resolve: (report: ReconciliationReport) => void;
    reject: (err: Error) => void;
  }

  const queue: QueueEntry[] = [];
  let inFlight = 0;

  const jobFilePath = (jobId: string) => path.join(jobsDir, `${jobId}.json`);

  const saveJob = (record: ReconciliationJobRecord) => {
    atomicWriteJson(jobFilePath(record.jobId), record);
  };

  const readJob = (jobId: string): ReconciliationJobRecord | null => {
    if (!VALID_JOB_ID.test(jobId)) return null;
    const fp = jobFilePath(jobId);
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as ReconciliationJobRecord;
    } catch {
      return null;
    }
  };

  const runStage2Batches = async (
    batches: Stage2PayloadItem[],
    onBatchComplete?: (completed: number, total: number) => void
  ): Promise<{ verdicts: Stage2Verdict[]; batchesRun: number; aiWarning: string | null }> => {
    const allVerdicts: Stage2Verdict[] = [];
    let batchesRun = 0;
    let aiWarning: string | null = null;

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      if (batch.unmatchedReceipts.length === 0) continue;
      try {
        const parsed = await llmGenerate<{ verdicts?: Stage2Verdict[] }>({
          systemInstruction: STAGE2_SYSTEM_INSTRUCTION,
          userPrompt: `Reconcile these unmatched records against candidate bank statement credits and debits:\n${JSON.stringify(batch)}`,
          jsonSchema: STAGE2_JSON_SCHEMA,
          useVision: false,
        });
        if (Array.isArray(parsed?.verdicts)) {
          allVerdicts.push(...parsed.verdicts);
        }
        batchesRun += 1;
        onBatchComplete?.(i + 1, batches.length);
      } catch (err: unknown) {
        const reason = extractReadableError(err, 'Local AI endpoint is unreachable.');
        aiWarning = `Local AI paused at batch ${i + 1}/${batches.length} (${reason}). Stage 1 deterministic results are preserved.`;
        break;
      }
    }

    return { verdicts: allVerdicts, batchesRun, aiWarning };
  };

  const runReconciliationPayload = async (
    input: ReconciliationInput,
    companyId: string,
    onProgress?: (progress: JobProgress) => void
  ): Promise<ReconciliationReport> => {
    const orgId = input.organizationId?.trim() || companyId;
    const branchId = input.branchId?.trim() || 'ALL';
    const uploadId =
      input.statementUploadId?.trim() || `upl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const bankAccountKey = input.bankAccountKey?.trim() || undefined;

    onProgress?.({
      phase: 'PARSING',
      completedBatches: 0,
      totalBatches: 0,
      stage1Cleared: 0,
      unmatchedCount: 0,
    });

    // 1. Parse or normalize bank statement lines
    let detectedBank: Exclude<BankFormat, 'AUTO'> =
      input.bankFormat && input.bankFormat !== 'AUTO' ? input.bankFormat : 'GENERIC';
    let statementLines: StatementLine[];
    let mathCheck: StatementMathCheck;

    if (Array.isArray(input.statementLines) && input.statementLines.length > 0) {
      statementLines = input.statementLines.map((l, idx) =>
        normalizeStatementLine(l, idx, {
          organizationId: orgId,
          statementUploadId: uploadId,
          detectedBank,
          bankAccountKey,
        })
      );
      if (detectedBank === 'GENERIC' && statementLines[0]?.bankName) {
        detectedBank = statementLines[0].bankName;
      }
      mathCheck = verifyStatementRunningBalance(statementLines, input.openingBalance);
    } else if (typeof input.statementCsv === 'string' && input.statementCsv.trim()) {
      const parsed = parseCsvStatement(input.statementCsv, {
        organizationId: orgId,
        statementUploadId: uploadId,
        bankFormat: input.bankFormat ?? 'AUTO',
      });
      detectedBank = parsed.detectedBank;
      statementLines = parsed.lines.map((l) => ({
        ...l,
        bankAccountKey: l.bankAccountKey || bankAccountKey,
      }));
      mathCheck =
        parsed.mathCheck && typeof input.openingBalance !== 'number'
          ? parsed.mathCheck
          : verifyStatementRunningBalance(statementLines, input.openingBalance);
    } else if (Array.isArray(input.statementRows) && input.statementRows.length > 0) {
      const parsed = normalizeTabularRows(input.statementRows, {
        organizationId: orgId,
        statementUploadId: uploadId,
        bankFormat: input.bankFormat ?? 'AUTO',
      });
      detectedBank = parsed.detectedBank;
      statementLines = parsed.lines.map((l) => ({
        ...l,
        bankAccountKey: l.bankAccountKey || bankAccountKey,
      }));
      mathCheck =
        parsed.mathCheck && typeof input.openingBalance !== 'number'
          ? parsed.mathCheck
          : verifyStatementRunningBalance(statementLines, input.openingBalance);
    } else {
      statementLines = [];
      mathCheck = verifyStatementRunningBalance([], input.openingBalance);
    }

    // 2. Collect receipts from unified list, deposits/withdrawals, and teller declarations
    const receiptsById = new Map<string, DailyReceipt>();
    let seq = 0;
    const addReceipt = (raw: Partial<DailyReceipt>, direction?: TransactionDirection) => {
      const r = normalizeReceipt(raw, seq++, {
        organizationId: orgId,
        branchId,
        direction,
        bankAccountKey,
      });
      if (!receiptsById.has(r.id)) {
        receiptsById.set(r.id, r);
      }
    };

    for (const r of input.receipts ?? []) addReceipt(r);
    for (const d of input.dailyDeposits ?? []) addReceipt(d, 'DEPOSIT');
    for (const w of input.dailyWithdrawals ?? []) addReceipt(w, 'WITHDRAWAL');

    const normalizedDeclarations: DailyTellerDeclaration[] = (input.tellerDeclarations ?? []).map(
      (decl) => {
        const items = (decl.items ?? []).map((item) => {
          const r = normalizeReceipt(
            { ...item, officerName: item.officerName || decl.officerName },
            seq++,
            {
              organizationId: orgId,
              branchId: decl.branchId || branchId,
              direction: 'DEPOSIT',
              bankAccountKey: decl.bankAccountKey || bankAccountKey,
            }
          );
          if (!receiptsById.has(r.id)) {
            receiptsById.set(r.id, r);
          }
          return r;
        });
        return {
          officerName: decl.officerName,
          branchId: decl.branchId || branchId,
          bankAccountKey: decl.bankAccountKey || bankAccountKey,
          date: decl.date,
          declaredAppDepositTotal: Number(decl.declaredAppDepositTotal ?? 0) || 0,
          items,
        };
      }
    );

    const tellerTieOuts = computeTellerTieOuts(normalizedDeclarations);
    const receipts = Array.from(receiptsById.values());

    // 3. Stage 1 Deterministic Two-Way Matching
    onProgress?.({
      phase: 'STAGE_1',
      completedBatches: 0,
      totalBatches: 0,
      stage1Cleared: 0,
      unmatchedCount: 0,
    });
    const stage1: Stage1Result = runStage1Reconciliation(receipts, statementLines);

    // 4. Stage 2 Local AI Chunked Matching (sequential for 8GB VRAM)
    const shouldUseAi = input.useAi !== false && stage1.unmatchedReceiptIds.length > 0;
    let verdicts: Stage2Verdict[] = [];
    let stage2BatchesRun = 0;
    let aiWarning: string | null = null;

    if (shouldUseAi) {
      const batches = buildChunkedStage2Payloads(stage1, {
        batchSize: input.batchSize ?? 25,
        dayWindow: input.dayWindow ?? 3,
      });
      onProgress?.({
        phase: 'STAGE_2_AI',
        completedBatches: 0,
        totalBatches: batches.length,
        stage1Cleared: stage1.stage1ClearedIds.length,
        unmatchedCount: stage1.unmatchedReceiptIds.length,
      });

      const stage2Out = await runStage2Batches(batches, (completed, total) => {
        onProgress?.({
          phase: 'STAGE_2_AI',
          completedBatches: completed,
          totalBatches: total,
          stage1Cleared: stage1.stage1ClearedIds.length,
          unmatchedCount: stage1.unmatchedReceiptIds.length,
        });
      });
      verdicts = stage2Out.verdicts;
      stage2BatchesRun = stage2Out.batchesRun;
      aiWarning = stage2Out.aiWarning;
    }

    // 5. Merge verdicts with strict 1:1 locking and confidence gating
    onProgress?.({
      phase: 'FINALIZING',
      completedBatches: stage2BatchesRun,
      totalBatches: stage2BatchesRun,
      stage1Cleared: stage1.stage1ClearedIds.length,
      unmatchedCount: stage1.unmatchedReceiptIds.length,
    });

    const minAutoVerifyConfidence =
      typeof input.minAutoVerifyConfidence === 'number' &&
      Number.isFinite(input.minAutoVerifyConfidence)
        ? Math.max(0, Math.min(100, Math.round(input.minAutoVerifyConfidence)))
        : 85;

    const merged =
      verdicts.length > 0
        ? applyStage2Verdicts(stage1, verdicts, { minAutoVerifyConfidence })
        : { receipts: stage1.receipts, lines: stage1.lines };

    const stats = computeAuditStats(merged.receipts, merged.lines);
    const dailySummary = computeDailyVarianceSummary(merged.receipts, merged.lines);

    const allDates = [
      ...merged.lines.map((l) => l.txDate),
      ...merged.receipts.map((r) => r.transactionDate),
    ]
      .filter(Boolean)
      .sort();

    return {
      detectedBank,
      ...(bankAccountKey ? { bankAccountKey } : {}),
      periodStart: allDates[0] || '',
      periodEnd: allDates[allDates.length - 1] || '',
      mathCheck,
      stats,
      dailySummary,
      tellerTieOuts,
      receipts: merged.receipts,
      statementLines: merged.lines,
      stage1ClearedCount: stage1.stage1ClearedIds.length,
      stage2ProcessedCount: stage1.unmatchedReceiptIds.length,
      stage2BatchesRun,
      aiUsed: shouldUseAi && stage2BatchesRun > 0,
      aiWarning,
      verdicts,
      completedAt: new Date().toISOString(),
    };
  };

  const pumpQueue = () => {
    while (inFlight < maxConcurrent && queue.length > 0) {
      const entry = queue.shift()!;
      inFlight += 1;

      const existing = readJob(entry.jobId);
      const record: ReconciliationJobRecord = existing ?? {
        jobId: entry.jobId,
        companyId: entry.companyId,
        companyName: entry.companyName,
        status: 'processing',
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        completedAt: null,
        progress: {
          phase: 'PARSING',
          completedBatches: 0,
          totalBatches: 0,
          stage1Cleared: 0,
          unmatchedCount: 0,
        },
        result: null,
      };
      record.status = 'processing';
      record.startedAt = new Date().toISOString();
      saveJob(record);

      runReconciliationPayload(entry.input, entry.companyId, (progress) => {
        record.progress = progress;
        saveJob(record);
      })
        .then((report) => {
          record.status = 'completed';
          record.completedAt = report.completedAt;
          record.aiWarning = report.aiWarning ?? null;
          record.progress = {
            ...record.progress,
            phase: 'COMPLETED',
          };
          record.result = report;
          saveJob(record);
          entry.resolve(report);
        })
        .catch((err: unknown) => {
          const message = extractReadableError(err, 'Reconciliation job failed.');
          record.status = 'failed';
          record.completedAt = new Date().toISOString();
          record.error = message;
          record.progress = { ...record.progress, phase: 'FAILED' };
          saveJob(record);
          entry.reject(new Error(message));
        })
        .finally(() => {
          inFlight -= 1;
          pumpQueue();
        });
    }
  };

  const enqueueReconciliationJob = (
    input: ReconciliationInput,
    companyId: string,
    companyName: string
  ): {
    jobId: string;
    status: 'queued';
    queuePosition: number;
    completion: Promise<ReconciliationReport>;
  } => {
    const jobId = `job_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const queuePosition = queue.length + (inFlight >= maxConcurrent ? 1 : 0);

    const record: ReconciliationJobRecord = {
      jobId,
      companyId,
      companyName,
      status: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
      progress: {
        phase: 'QUEUED',
        completedBatches: 0,
        totalBatches: 0,
        stage1Cleared: 0,
        unmatchedCount: 0,
      },
      aiWarning: null,
      error: null,
      result: null,
    };
    saveJob(record);

    const completion = new Promise<ReconciliationReport>((resolve, reject) => {
      queue.push({ jobId, companyId, companyName, input, resolve, reject });
      pumpQueue();
    });
    // Prevent unhandled rejection when caller polls GET /jobs/:jobId asynchronously
    completion.catch(() => undefined);

    return { jobId, status: 'queued', queuePosition, completion };
  };

  const getQueueStatus = () => ({
    inFlight,
    queued: queue.length,
    maxConcurrent,
  });

  const runStage2Chunked = async (payload: {
    unmatchedReceipts: Stage2PayloadItem['unmatchedReceipts'];
    candidateCredits: Stage2PayloadItem['candidateCredits'];
    candidateDebits?: Stage2PayloadItem['candidateDebits'];
    batchSize?: number;
  }) => {
    const batchSize = Math.max(1, Math.min(50, payload.batchSize ?? 25));
    const debits = Array.isArray(payload.candidateDebits) ? payload.candidateDebits : [];
    const batches: Stage2PayloadItem[] = [];

    for (let i = 0; i < payload.unmatchedReceipts.length; i += batchSize) {
      const slice = payload.unmatchedReceipts.slice(i, i + batchSize);
      const hasDeposit = slice.some((r) => (r.direction || 'DEPOSIT') === 'DEPOSIT');
      const hasWithdrawal = slice.some((r) => r.direction === 'WITHDRAWAL');
      batches.push({
        unmatchedReceipts: slice,
        candidateCredits: hasDeposit ? payload.candidateCredits.slice(0, 100) : [],
        candidateDebits: hasWithdrawal || hasDeposit ? debits.slice(0, 100) : [],
      });
    }

    return runStage2Batches(batches);
  };

  return {
    enqueueReconciliationJob,
    getJob: readJob,
    getQueueStatus,
    runReconciliationPayload,
    runStage2Chunked,
  };
}
