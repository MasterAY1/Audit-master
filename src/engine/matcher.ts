import type {
  AuditBucketStats,
  DailyReceipt,
  DailyTellerDeclaration,
  DailyVarianceSummary,
  Stage2Verdict,
  StatementLine,
  TellerTieOutResult,
  TransactionDirection,
} from '../types/recon';
import { hasReversalKeyword, isBankChargeNarration, tokenizeForAI } from './parser';

/**
 * Convert Naira amount to integer kobo to avoid IEEE-754 floating-point drift.
 */
export function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

export function fromKobo(kobo: number): number {
  return Math.round(kobo) / 100;
}

/**
 * Days difference between two YYYY-MM-DD dates (b - a).
 */
export function daysBetween(dateA: string, dateB: string): number {
  const tA = Date.parse(`${dateA}T00:00:00Z`);
  const tB = Date.parse(`${dateB}T00:00:00Z`);
  if (Number.isNaN(tA) || Number.isNaN(tB)) return 999;
  return Math.round((tB - tA) / (1000 * 60 * 60 * 24));
}

function tokenizeName(str: string): string[] {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * Fast local fuzzy name similarity (Dice + token prefix overlap, ideal for Nigerian truncated narrations like "ADENUGA A.").
 */
export function computeNameSimilarity(nameA: string, narrationOrNameB: string): number {
  const tokensA = tokenizeName(nameA);
  const tokensB = tokenizeName(narrationOrNameB);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  let matchedWeight = 0;
  for (const ta of tokensA) {
    let best = 0;
    for (const tb of tokensB) {
      if (ta === tb) {
        best = 1;
        break;
      }
      if (ta.length >= 3 && tb.length >= 3 && (tb.startsWith(ta) || ta.startsWith(tb))) {
        best = Math.max(best, 0.85);
      } else if (ta.length === 1 && tb.startsWith(ta)) {
        best = Math.max(best, 0.6);
      } else if (tb.length === 1 && ta.startsWith(tb)) {
        best = Math.max(best, 0.6);
      }
    }
    matchedWeight += best;
  }

  return Math.min(1, matchedWeight / tokensA.length);
}

/**
 * Scans the Debit column for silent reversals (e.g., RVSL/ or AUTO-REV) and links them back to earlier Credits.
 */
export function linkSilentReversals(lines: StatementLine[]): StatementLine[] {
  const cloned = lines.map((l) => ({ ...l }));
  const credits = cloned.filter((l) => l.credit > 0);
  const debits = cloned.filter((l) => l.debit > 0);
  const linkedCreditIds = new Set<string>();

  for (const debit of debits) {
    const debitKobo = toKobo(debit.debit);
    const looksLikeReversal = debit.isReversal || hasReversalKeyword(debit.narration);

    // 1. Exact NIP Session ID match between a Debit and an earlier/same-day Credit
    if (debit.extractedSessionId) {
      const exactCredit = credits.find(
        (c) =>
          !linkedCreditIds.has(c.id) &&
          c.extractedSessionId === debit.extractedSessionId &&
          toKobo(c.credit) === debitKobo
      );
      if (exactCredit) {
        debit.isReversal = true;
        debit.reversalOfLineId = exactCredit.id;
        debit.claimStatus = 'REVERSED';
        exactCredit.claimStatus = 'REVERSED';
        linkedCreditIds.add(exactCredit.id);
        continue;
      }
    }

    // 2. Reversal keyword + Exact Amount + Date window (0 to +3 days) + narration overlap
    if (looksLikeReversal) {
      let bestCredit: StatementLine | null = null;
      let bestScore = -1;

      for (const credit of credits) {
        if (linkedCreditIds.has(credit.id)) continue;
        if (toKobo(credit.credit) !== debitKobo) continue;
        const delta = daysBetween(credit.txDate, debit.txDate);
        if (delta < 0 || delta > 3) continue;

        const overlap = computeNameSimilarity(credit.normalizedNarration, debit.normalizedNarration);
        const score = overlap * 10 - delta * 0.5;
        if (score > bestScore) {
          bestScore = score;
          bestCredit = credit;
        }
      }

      if (bestCredit) {
        debit.isReversal = true;
        debit.reversalOfLineId = bestCredit.id;
        debit.claimStatus = 'REVERSED';
        bestCredit.claimStatus = 'REVERSED';
        linkedCreditIds.add(bestCredit.id);
      }
    }
  }

  return cloned;
}

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  existingReceiptId?: string;
  existingCustomerName?: string;
  reason?: string;
}

/**
 * Duplicate Claim Blocker: prevents two officers from reusing the same 30-digit NIP Session ID
 * or claiming an already-locked bank credit line for a second customer.
 */
export function checkDuplicateClaim(
  candidate: Pick<DailyReceipt, 'nipSessionId' | 'referenceCode' | 'matchedStatementLineId'>,
  existingReceipts: DailyReceipt[],
  ignoreReceiptId?: string
): DuplicateCheckResult {
  const cleanSession = candidate.nipSessionId?.trim();
  const cleanRef = candidate.referenceCode?.trim().toUpperCase();
  for (const r of existingReceipts) {
    if (r.id === ignoreReceiptId || r.status === 'REJECTED') continue;
    if (cleanSession && r.nipSessionId && r.nipSessionId.trim() === cleanSession) {
      return {
        isDuplicate: true,
        existingReceiptId: r.id,
        existingCustomerName: r.customerName,
        reason: `NIP Session ID ${cleanSession} is already claimed by ${r.customerName} (${r.id}).`,
      };
    }
    if (
      cleanRef &&
      cleanRef.length >= 6 &&
      r.referenceCode &&
      r.referenceCode.trim().toUpperCase() === cleanRef
    ) {
      return {
        isDuplicate: true,
        existingReceiptId: r.id,
        existingCustomerName: r.customerName,
        reason: `Reference / Slip ID ${cleanRef} is already claimed by ${r.customerName} (${r.id}).`,
      };
    }
    if (
      candidate.matchedStatementLineId &&
      r.matchedStatementLineId &&
      r.matchedStatementLineId === candidate.matchedStatementLineId
    ) {
      return {
        isDuplicate: true,
        existingReceiptId: r.id,
        existingCustomerName: r.customerName,
        reason: `Bank credit line ${candidate.matchedStatementLineId} is already locked to ${r.customerName} (${r.id}).`,
      };
    }
  }
  return { isDuplicate: false };
}

export interface Stage1Result {
  receipts: DailyReceipt[];
  lines: StatementLine[];
  stage1ClearedIds: string[];
  unmatchedReceiptIds: string[];
  unclaimedCreditLineIds: string[];
  unexplainedDebitLineIds?: string[];
}

export interface Stage2PayloadItem {
  unmatchedReceipts: Array<{
    receiptId: string;
    direction: TransactionDirection;
    customerName: string;
    paidByName: string;
    officerName?: string;
    paymentChannel: string;
    category?: string;
    expectedAmount: number;
    transactionDate: string;
    nipRefToken: string | null;
    referenceCode: string | null;
  }>;
  candidateCredits: Array<{
    lineId: string;
    txDate: string;
    credit: number;
    bankName: string;
    paymentChannel: string;
    tokenizedNarration: string;
    isAlreadyFlaggedReversed: boolean;
  }>;
  candidateDebits: Array<{
    lineId: string;
    txDate: string;
    debit: number;
    bankName: string;
    tokenizedNarration: string;
    isReversal: boolean;
    isBankCharge: boolean;
  }>;
}

function getReceiptDirection(r: Pick<DailyReceipt, 'direction'>): TransactionDirection {
  return r.direction === 'WITHDRAWAL' ? 'WITHDRAWAL' : 'DEPOSIT';
}

function isLineBankCharge(line: StatementLine): boolean {
  if (line.debit <= 0 || line.isReversal) return false;
  if (typeof line.isBankCharge === 'boolean') return line.isBankCharge;
  return isBankChargeNarration(line.narration);
}

/**
 * Stage 1 Deterministic Engine (Fast & Free, Two-Way):
 * - Links silent debit reversals first.
 * - Matches Deposit receipts against Bank Credits (exact NIP/Ref/Cash Slip, then amount + date window + fuzzy name/officer).
 * - Matches Withdrawal/Disbursement receipts against non-charge, non-reversal Bank Debits.
 * - Enforces strict 1:1 locks (Duplicate Claim Blocking) separately for Credits and Debits.
 * - Marks leftover non-reversal, non-charge debits as UNEXPLAINED_DEBIT.
 */
export function runStage1Reconciliation(
  inputReceipts: DailyReceipt[],
  inputLines: StatementLine[]
): Stage1Result {
  const lines = linkSilentReversals(inputLines).map((l) => ({
    ...l,
    isBankCharge: isLineBankCharge(l),
  }));
  // Ensure bank charge lines keep BANK_CHARGE status when not flagged reversed
  for (const l of lines) {
    if (l.isBankCharge && !l.isReversal && l.claimStatus !== 'CLAIMED_DEBIT') {
      l.claimStatus = 'BANK_CHARGE';
    }
  }

  const receipts = inputReceipts.map((r) => ({
    ...r,
    direction: getReceiptDirection(r),
  }));

  const reversalDebitByCreditId = new Map<string, StatementLine>();
  for (const line of lines) {
    if (line.isReversal && line.reversalOfLineId) {
      reversalDebitByCreditId.set(line.reversalOfLineId, line);
    }
  }

  const lockedCreditIds = new Set<string>();
  const lockedDebitIds = new Set<string>();
  const stage1ClearedIds: string[] = [];
  const unmatchedReceiptIds: string[] = [];

  // Preserve manually locked overrides or already rejected receipts
  for (const r of receipts) {
    if ((r.status === 'OVERRIDDEN' || r.status === 'REJECTED') && r.matchedStatementLineId) {
      if (getReceiptDirection(r) === 'WITHDRAWAL') {
        lockedDebitIds.add(r.matchedStatementLineId);
      } else {
        lockedCreditIds.add(r.matchedStatementLineId);
      }
    }
  }

  // Pass 1A: Exact 30-digit NIP Session ID OR Exact POS RRN/TID / Cash Deposit Slip Reference match
  for (const receipt of receipts) {
    if (receipt.status === 'OVERRIDDEN' || receipt.status === 'REJECTED') continue;
    const session = receipt.nipSessionId?.trim();
    const refCode = receipt.referenceCode?.trim().toUpperCase();
    const hasSession = Boolean(session && session.length >= 18);
    const hasRef = Boolean(refCode && refCode.length >= 6);
    if (!hasSession && !hasRef) continue;

    const isWithdrawal = getReceiptDirection(receipt) === 'WITHDRAWAL';
    const expectedKobo = toKobo(receipt.expectedAmount);
    let match: StatementLine | undefined;
    let matchedByLabel = '';

    if (isWithdrawal) {
      if (hasSession && session) {
        match = lines.find(
          (l) =>
            l.debit > 0 &&
            !l.isReversal &&
            !l.isBankCharge &&
            !lockedDebitIds.has(l.id) &&
            l.extractedSessionId === session &&
            toKobo(l.debit) === expectedKobo
        );
        if (match) matchedByLabel = `exact 30-digit NIP Session ID (${session})`;
      }
      if (!match && hasRef && refCode) {
        match = lines.find(
          (l) =>
            l.debit > 0 &&
            !l.isReversal &&
            !l.isBankCharge &&
            !lockedDebitIds.has(l.id) &&
            toKobo(l.debit) === expectedKobo &&
            (l.extractedReference?.toUpperCase() === refCode ||
              l.narration.toUpperCase().includes(refCode))
        );
        if (match) matchedByLabel = `exact withdrawal reference (${refCode})`;
      }
      if (match) {
        lockedDebitIds.add(match.id);
        match.claimedByReceiptId = receipt.id;
        match.claimStatus = 'CLAIMED_DEBIT';
        receipt.status = 'VERIFIED';
        receipt.matchedStatementLineId = match.id;
        receipt.reversalDebitLineId = null;
        receipt.matchStage = 'STAGE_1_EXACT';
        receipt.aiConfidence = 100;
        receipt.aiExplanation = `Verified withdrawal/disbursement debit via ${matchedByLabel} and exact Naira amount.`;
        stage1ClearedIds.push(receipt.id);
      }
    } else {
      if (hasSession && session) {
        match = lines.find(
          (l) =>
            l.credit > 0 &&
            !lockedCreditIds.has(l.id) &&
            l.extractedSessionId === session &&
            toKobo(l.credit) === expectedKobo
        );
        if (match) matchedByLabel = `exact 30-digit NIP Session ID (${session})`;
      }

      if (!match && hasRef && refCode) {
        match = lines.find(
          (l) =>
            l.credit > 0 &&
            !lockedCreditIds.has(l.id) &&
            toKobo(l.credit) === expectedKobo &&
            (l.extractedReference?.toUpperCase() === refCode ||
              l.narration.toUpperCase().includes(refCode))
        );
        if (match) matchedByLabel = `exact channel reference (${refCode})`;
      }

      if (match) {
        lockedCreditIds.add(match.id);
        const revDebit = reversalDebitByCreditId.get(match.id);
        match.claimedByReceiptId = receipt.id;

        if (revDebit) {
          match.claimStatus = 'REVERSED';
          receipt.status = 'REVERSED';
          receipt.matchedStatementLineId = match.id;
          receipt.reversalDebitLineId = revDebit.id;
          receipt.matchStage = 'STAGE_1_EXACT';
          receipt.aiConfidence = 100;
          receipt.aiExplanation = `Matched via ${matchedByLabel} to ₦${match.credit.toLocaleString('en-NG', { minimumFractionDigits: 2 })} credit on ${match.txDate}, but a silent debit reversal (${revDebit.narration}) posted on ${revDebit.txDate}.`;
        } else {
          match.claimStatus = 'CLAIMED';
          receipt.status = 'VERIFIED';
          receipt.matchedStatementLineId = match.id;
          receipt.reversalDebitLineId = null;
          receipt.matchStage = 'STAGE_1_EXACT';
          receipt.aiConfidence = 100;
          receipt.aiExplanation = `Verified via ${matchedByLabel} and exact Naira amount.`;
        }
        stage1ClearedIds.push(receipt.id);
      }
    }
  }

  // Pass 1B: Exact Amount + Date Window + Fast Fuzzy Name / Officer / Channel Alignment
  for (const receipt of receipts) {
    if (receipt.status === 'OVERRIDDEN' || receipt.status === 'REJECTED') continue;
    if (stage1ClearedIds.includes(receipt.id)) continue;

    const isWithdrawal = getReceiptDirection(receipt) === 'WITHDRAWAL';
    const expectedKobo = toKobo(receipt.expectedAmount);

    if (isWithdrawal) {
      const maxDayDrift = 1;
      let bestLine: StatementLine | null = null;
      let bestSimilarity = 0;

      for (const line of lines) {
        if (line.debit <= 0 || line.isReversal || line.isBankCharge || lockedDebitIds.has(line.id)) {
          continue;
        }
        if (toKobo(line.debit) !== expectedKobo) continue;
        const dayDelta = daysBetween(receipt.transactionDate, line.txDate);
        if (dayDelta < 0 || dayDelta > maxDayDrift) continue;

        const simCustomer = computeNameSimilarity(receipt.customerName, line.normalizedNarration);
        const simPaidBy = receipt.paidByName
          ? computeNameSimilarity(receipt.paidByName, line.normalizedNarration)
          : 0;
        const sim = Math.max(simCustomer, simPaidBy);

        if (sim >= 0.7 && sim > bestSimilarity) {
          bestSimilarity = sim;
          bestLine = line;
        }
      }

      if (bestLine) {
        lockedDebitIds.add(bestLine.id);
        bestLine.claimedByReceiptId = receipt.id;
        bestLine.claimStatus = 'CLAIMED_DEBIT';
        const pct = Math.round(bestSimilarity * 100);
        const dayDelta = daysBetween(receipt.transactionDate, bestLine.txDate);
        receipt.status = 'VERIFIED';
        receipt.matchedStatementLineId = bestLine.id;
        receipt.reversalDebitLineId = null;
        receipt.matchStage = 'STAGE_1_FUZZY';
        receipt.aiConfidence = Math.min(99, Math.max(85, pct));
        receipt.aiExplanation = `Stage 1 deterministic withdrawal match on exact amount, ${dayDelta === 0 ? 'exact date' : `T+${dayDelta} posting date`}, and ${pct}% beneficiary narration alignment.`;
        stage1ClearedIds.push(receipt.id);
      } else {
        receipt.status = 'UNVERIFIED';
        receipt.matchedStatementLineId = null;
        receipt.reversalDebitLineId = null;
        receipt.matchStage = null;
        unmatchedReceiptIds.push(receipt.id);
      }
      continue;
    }

    // Deposit fuzzy match (T+0 standard, T+0..+1 Cash Deposit, T+0..+2 POS Terminal)
    const maxDayDrift =
      receipt.paymentChannel === 'POS_TERMINAL'
        ? 2
        : receipt.paymentChannel === 'CASH_DEPOSIT'
        ? 1
        : 0;
    let bestLine: StatementLine | null = null;
    let bestSimilarity = 0;

    for (const line of lines) {
      if (line.credit <= 0 || lockedCreditIds.has(line.id)) continue;
      if (toKobo(line.credit) !== expectedKobo) continue;
      const dayDelta = daysBetween(receipt.transactionDate, line.txDate);
      if (dayDelta < 0 || dayDelta > maxDayDrift) continue;

      const simCustomer = computeNameSimilarity(receipt.customerName, line.normalizedNarration);
      const simPaidBy = receipt.paidByName
        ? computeNameSimilarity(receipt.paidByName, line.normalizedNarration)
        : 0;
      const simOfficer =
        receipt.paymentChannel === 'CASH_DEPOSIT' && receipt.officerName
          ? computeNameSimilarity(receipt.officerName, line.normalizedNarration)
          : 0;
      const baseSim = Math.max(simCustomer, simPaidBy, simOfficer);

      // Slight channel alignment boost when bank narration confirms the same payment channel
      const sameChannel =
        receipt.paymentChannel && line.paymentChannel === receipt.paymentChannel;
      const effectiveSim = sameChannel ? Math.min(1, baseSim + 0.05) : baseSim;

      if (effectiveSim >= 0.72 && effectiveSim > bestSimilarity) {
        bestSimilarity = effectiveSim;
        bestLine = line;
      }
    }

    if (bestLine) {
      lockedCreditIds.add(bestLine.id);
      bestLine.claimedByReceiptId = receipt.id;
      const revDebit = reversalDebitByCreditId.get(bestLine.id);
      const pct = Math.round(bestSimilarity * 100);
      const dayDelta = daysBetween(receipt.transactionDate, bestLine.txDate);
      const settlementNote =
        dayDelta > 0
          ? receipt.paymentChannel === 'POS_TERMINAL'
            ? ` (T+${dayDelta} POS settlement)`
            : ` (T+${dayDelta} cash deposit posting)`
          : '';

      if (revDebit) {
        bestLine.claimStatus = 'REVERSED';
        receipt.status = 'REVERSED';
        receipt.matchedStatementLineId = bestLine.id;
        receipt.reversalDebitLineId = revDebit.id;
        receipt.matchStage = 'STAGE_1_FUZZY';
        receipt.aiConfidence = Math.min(99, Math.max(88, pct));
        receipt.aiExplanation = `Matched credit on ${bestLine.txDate}${settlementNote} (${pct}% name match), but detected subsequent debit reversal (${revDebit.narration}) on ${revDebit.txDate}.`;
      } else {
        bestLine.claimStatus = 'CLAIMED';
        receipt.status = 'VERIFIED';
        receipt.matchedStatementLineId = bestLine.id;
        receipt.reversalDebitLineId = null;
        receipt.matchStage = 'STAGE_1_FUZZY';
        receipt.aiConfidence = Math.min(99, Math.max(85, pct));
        receipt.aiExplanation = `Stage 1 deterministic match on exact amount, ${dayDelta === 0 ? 'exact date' : `T+${dayDelta} settlement date`}, and ${pct}% narration name alignment.`;
      }
      stage1ClearedIds.push(receipt.id);
    } else {
      receipt.status = 'UNVERIFIED';
      receipt.matchedStatementLineId = null;
      receipt.reversalDebitLineId = null;
      receipt.matchStage = null;
      unmatchedReceiptIds.push(receipt.id);
    }
  }

  // Flag unexplained bank debits (non-reversal, non-bank-charge debits unmatched by any withdrawal record)
  const unexplainedDebitLineIds: string[] = [];
  for (const l of lines) {
    if (l.debit > 0 && !l.isReversal && !l.isBankCharge && !lockedDebitIds.has(l.id)) {
      l.claimStatus = 'UNEXPLAINED_DEBIT';
      unexplainedDebitLineIds.push(l.id);
    }
  }

  const unclaimedCreditLineIds = lines
    .filter((l) => l.credit > 0 && !lockedCreditIds.has(l.id) && l.claimStatus === 'UNCLAIMED')
    .map((l) => l.id);

  return {
    receipts,
    lines,
    stage1ClearedIds,
    unmatchedReceiptIds,
    unclaimedCreditLineIds,
    unexplainedDebitLineIds,
  };
}

/**
 * Verifies each Credit Officer's daily teller breakdown against the lump-sum bank deposit total
 * entered in the core banking app: Transfers + Cash Deposit Slip(s) === Declared App Deposit Total.
 */
export function computeTellerTieOuts(
  declarations: DailyTellerDeclaration[]
): TellerTieOutResult[] {
  return (declarations ?? []).map((decl) => {
    let transfersKobo = 0;
    let cashSlipsKobo = 0;
    const items = Array.isArray(decl.items) ? decl.items : [];

    for (const item of items) {
      const k = toKobo(item.expectedAmount);
      const isCashSlip =
        item.category?.toUpperCase() === 'CASH_DEPOSIT_SLIP' ||
        item.paymentChannel === 'CASH_DEPOSIT';
      if (isCashSlip) {
        cashSlipsKobo += k;
      } else {
        transfersKobo += k;
      }
    }

    const declaredKobo = toKobo(decl.declaredAppDepositTotal);
    const itemizedKobo = transfersKobo + cashSlipsKobo;
    const varianceKobo = itemizedKobo - declaredKobo;

    return {
      officerName: decl.officerName,
      ...(decl.branchId ? { branchId: decl.branchId } : {}),
      ...(decl.bankAccountKey ? { bankAccountKey: decl.bankAccountKey } : {}),
      date: decl.date,
      declaredAppDepositTotal: fromKobo(declaredKobo),
      transfersTotal: fromKobo(transfersKobo),
      cashSlipsTotal: fromKobo(cashSlipsKobo),
      itemizedTotal: fromKobo(itemizedKobo),
      variance: fromKobo(varianceKobo),
      isBalanced: Math.abs(varianceKobo) <= 2,
      itemCount: items.length,
    };
  });
}

function serializeUnmatchedReceipt(r: DailyReceipt): Stage2PayloadItem['unmatchedReceipts'][number] {
  return {
    receiptId: r.id,
    direction: getReceiptDirection(r),
    customerName: tokenizeForAI(r.customerName),
    paidByName: tokenizeForAI(r.paidByName ?? ''),
    ...(r.officerName ? { officerName: tokenizeForAI(r.officerName) } : {}),
    paymentChannel: r.paymentChannel ?? 'BANK_TRANSFER',
    ...(r.category ? { category: r.category } : {}),
    expectedAmount: r.expectedAmount,
    transactionDate: r.transactionDate,
    nipRefToken: r.nipSessionId ? `[NIP_REF_${r.nipSessionId.slice(-6)}]` : null,
    referenceCode: r.referenceCode ? r.referenceCode.slice(0, 32) : null,
  };
}

function serializeCreditLine(l: StatementLine): Stage2PayloadItem['candidateCredits'][number] {
  return {
    lineId: l.id,
    txDate: l.txDate,
    credit: l.credit,
    bankName: l.bankName,
    paymentChannel: l.paymentChannel ?? 'BANK_TRANSFER',
    tokenizedNarration: tokenizeForAI(l.narration),
    isAlreadyFlaggedReversed: l.claimStatus === 'REVERSED',
  };
}

function serializeDebitLine(l: StatementLine): Stage2PayloadItem['candidateDebits'][number] {
  return {
    lineId: l.id,
    txDate: l.txDate,
    debit: l.debit,
    bankName: l.bankName,
    tokenizedNarration: tokenizeForAI(l.narration),
    isReversal: l.isReversal,
    isBankCharge: isLineBankCharge(l),
  };
}

/**
 * Prepares a PII-tokenized payload containing ONLY unmatched receipts and unclaimed statement lines
 * for Stage 2 AI fuzzy matching & reversal detection (CBN/NDPC compliance).
 */
export function buildTokenizedStage2Payload(stage1: Stage1Result): Stage2PayloadItem {
  const unmatchedSet = new Set(stage1.unmatchedReceiptIds);
  const claimedIds = new Set(
    stage1.receipts
      .map((r) => r.matchedStatementLineId)
      .filter((id): id is string => Boolean(id))
  );

  const unmatchedReceipts = stage1.receipts
    .filter((r) => unmatchedSet.has(r.id))
    .map(serializeUnmatchedReceipt);

  const candidateCredits = stage1.lines
    .filter((l) => l.credit > 0 && !claimedIds.has(l.id))
    .map(serializeCreditLine);

  const candidateDebits = stage1.lines
    .filter((l) => l.debit > 0 && !claimedIds.has(l.id))
    .map(serializeDebitLine);

  return { unmatchedReceipts, candidateCredits, candidateDebits };
}

/**
 * Splits unmatched receipts into small, GPU-friendly Stage 2 batches (default 25 items)
 * with candidate bank credits/debits strictly windowed within ±dayWindow days (default 3).
 * Ideal for local 8GB VRAM models (num_ctx=8192).
 */
export function buildChunkedStage2Payloads(
  stage1: Stage1Result,
  options?: { batchSize?: number; dayWindow?: number }
): Stage2PayloadItem[] {
  const batchSize = Math.max(1, Math.min(100, options?.batchSize ?? 25));
  const dayWindow = Math.max(1, Math.min(14, options?.dayWindow ?? 3));

  const unmatchedSet = new Set(stage1.unmatchedReceiptIds);
  const claimedIds = new Set(
    stage1.receipts
      .map((r) => r.matchedStatementLineId)
      .filter((id): id is string => Boolean(id))
  );

  const unmatched = stage1.receipts
    .filter((r) => unmatchedSet.has(r.id))
    .sort((a, b) => a.transactionDate.localeCompare(b.transactionDate));

  if (unmatched.length === 0) return [];

  const availableCredits = stage1.lines.filter((l) => l.credit > 0 && !claimedIds.has(l.id));
  const availableDebits = stage1.lines.filter((l) => l.debit > 0 && !claimedIds.has(l.id));

  const rankByProximity = (
    line: StatementLine,
    targets: DailyReceipt[],
    amount: number
  ): number => {
    let best = Number.POSITIVE_INFINITY;
    for (const r of targets) {
      const dateDist = Math.abs(daysBetween(r.transactionDate, line.txDate));
      const amtDist = Math.abs(amount - r.expectedAmount);
      const amtPenalty = amtDist <= 100 ? 0 : Math.min(500, amtDist / 1000);
      const score = dateDist * 10 + amtPenalty;
      if (score < best) best = score;
    }
    return best;
  };

  const batches: Stage2PayloadItem[] = [];
  for (let i = 0; i < unmatched.length; i += batchSize) {
    const batchReceipts = unmatched.slice(i, i + batchSize);
    const depositTargets = batchReceipts.filter((r) => getReceiptDirection(r) === 'DEPOSIT');
    const withdrawalTargets = batchReceipts.filter((r) => getReceiptDirection(r) === 'WITHDRAWAL');

    const candidateCredits = depositTargets.length === 0
      ? []
      : availableCredits
          .filter((l) =>
            depositTargets.some((r) => Math.abs(daysBetween(r.transactionDate, l.txDate)) <= dayWindow)
          )
          .sort(
            (a, b) =>
              rankByProximity(a, depositTargets, a.credit) -
              rankByProximity(b, depositTargets, b.credit)
          )
          .slice(0, 80);

    const withdrawalDebits = withdrawalTargets.length === 0
      ? []
      : availableDebits
          .filter(
            (l) =>
              !l.isReversal &&
              !isLineBankCharge(l) &&
              withdrawalTargets.some(
                (r) => Math.abs(daysBetween(r.transactionDate, l.txDate)) <= dayWindow
              )
          )
          .sort(
            (a, b) =>
              rankByProximity(a, withdrawalTargets, a.debit) -
              rankByProximity(b, withdrawalTargets, b.debit)
          )
          .slice(0, 80);

    const reversalScanDebits = candidateCredits.length === 0
      ? []
      : availableDebits
          .filter(
            (l) =>
              !isLineBankCharge(l) &&
              candidateCredits.some((c) => {
                const delta = daysBetween(c.txDate, l.txDate);
                return delta >= 0 && delta <= 3;
              })
          )
          .slice(0, 60);

    const debitMap = new Map<string, StatementLine>();
    for (const d of withdrawalDebits) debitMap.set(d.id, d);
    for (const d of reversalScanDebits) debitMap.set(d.id, d);

    batches.push({
      unmatchedReceipts: batchReceipts.map(serializeUnmatchedReceipt),
      candidateCredits: candidateCredits.map(serializeCreditLine),
      candidateDebits: Array.from(debitMap.values()).map(serializeDebitLine),
    });
  }

  return batches;
}

/**
 * Merges Stage 2 AI JSON verdicts into Stage 1 results while strictly enforcing:
 * - Duplicate Claim Blocking separately on Credits and Debits (1:1 lock)
 * - Confidence Gating (AI matches below minAutoVerifyConfidence route to NEEDS_REVIEW)
 * - Unexplained Debit marking on remaining non-reversal, non-charge debits
 */
export function applyStage2Verdicts(
  stage1: Stage1Result,
  verdicts: Stage2Verdict[],
  options?: { minAutoVerifyConfidence?: number }
): { receipts: DailyReceipt[]; lines: StatementLine[] } {
  const minConfidence = options?.minAutoVerifyConfidence ?? 85;
  const receipts = stage1.receipts.map((r) => ({ ...r }));
  const lines = stage1.lines.map((l) => ({
    ...l,
    isBankCharge: isLineBankCharge(l),
  }));

  const lineById = new Map(lines.map((l) => [l.id, l]));
  const lockedCreditIds = new Set<string>();
  const lockedDebitIds = new Set<string>();

  for (const r of receipts) {
    if (!r.matchedStatementLineId) continue;
    if (getReceiptDirection(r) === 'WITHDRAWAL') {
      lockedDebitIds.add(r.matchedStatementLineId);
    } else {
      lockedCreditIds.add(r.matchedStatementLineId);
    }
  }

  for (const verdict of verdicts) {
    const receipt = receipts.find((r) => r.id === verdict.receiptId);
    if (!receipt) continue;

    const isWithdrawal = getReceiptDirection(receipt) === 'WITHDRAWAL';
    const candidateLineId = isWithdrawal
      ? verdict.matchedLineId ?? verdict.matchedCreditLineId
      : verdict.matchedCreditLineId ?? verdict.matchedLineId ?? null;

    if (verdict.verdict === 'UNVERIFIED' || !candidateLineId) {
      receipt.status = 'UNVERIFIED';
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = verdict.confidence;
      receipt.aiExplanation =
        verdict.explanation ||
        (isWithdrawal
          ? 'No corresponding bank debit located on the bank statement.'
          : 'No corresponding settled credit located on the bank statement.');
      continue;
    }

    if (isWithdrawal) {
      if (lockedDebitIds.has(candidateLineId)) {
        receipt.status = 'UNVERIFIED';
        receipt.matchStage = 'STAGE_2_AI';
        receipt.aiConfidence = 0;
        receipt.aiExplanation = `Blocked potential duplicate claim: bank debit ${candidateLineId} is already locked to another withdrawal.`;
        continue;
      }
      const debitLine = lineById.get(candidateLineId);
      if (!debitLine || debitLine.debit <= 0 || debitLine.isReversal || debitLine.isBankCharge) {
        continue;
      }

      lockedDebitIds.add(debitLine.id);
      debitLine.claimedByReceiptId = receipt.id;
      debitLine.claimStatus = 'CLAIMED_DEBIT';
      receipt.matchedStatementLineId = debitLine.id;
      receipt.reversalDebitLineId = null;
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = verdict.confidence;
      receipt.status = verdict.confidence < minConfidence ? 'NEEDS_REVIEW' : 'VERIFIED';
      receipt.aiExplanation =
        verdict.confidence < minConfidence
          ? `Suggested withdrawal match (${verdict.confidence}% confidence — below ${minConfidence}% auto-verify threshold): ${verdict.explanation}`
          : verdict.explanation;
      continue;
    }

    // Deposit branch — Duplicate Claim Blocking guard against AI double-assigning a credit line
    if (lockedCreditIds.has(candidateLineId)) {
      receipt.status = 'UNVERIFIED';
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = 0;
      receipt.aiExplanation = `Blocked potential duplicate claim: bank credit ${candidateLineId} is already locked to another customer.`;
      continue;
    }

    const creditLine = lineById.get(candidateLineId);
    if (!creditLine || creditLine.credit <= 0) continue;

    lockedCreditIds.add(creditLine.id);
    creditLine.claimedByReceiptId = receipt.id;

    const debitLine = verdict.reversalDebitLineId
      ? lineById.get(verdict.reversalDebitLineId)
      : lines.find((l) => l.isReversal && l.reversalOfLineId === creditLine.id);

    if (verdict.verdict === 'REVERSED' || debitLine) {
      creditLine.claimStatus = 'REVERSED';
      if (debitLine) {
        debitLine.isReversal = true;
        debitLine.reversalOfLineId = creditLine.id;
        debitLine.claimStatus = 'REVERSED';
      }
      receipt.status = 'REVERSED';
      receipt.matchedStatementLineId = creditLine.id;
      receipt.reversalDebitLineId = debitLine?.id ?? null;
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = verdict.confidence;
      receipt.aiExplanation = verdict.explanation;
    } else {
      creditLine.claimStatus = 'CLAIMED';
      receipt.matchedStatementLineId = creditLine.id;
      receipt.reversalDebitLineId = null;
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = verdict.confidence;
      receipt.status = verdict.confidence < minConfidence ? 'NEEDS_REVIEW' : 'VERIFIED';
      receipt.aiExplanation =
        verdict.confidence < minConfidence
          ? `Suggested match (${verdict.confidence}% confidence — below ${minConfidence}% auto-verify threshold): ${verdict.explanation}`
          : verdict.explanation;
    }
  }

  // Re-evaluate bank debits after Stage 2 matching so matched withdrawals clear UNEXPLAINED_DEBIT
  for (const l of lines) {
    if (l.debit > 0 && !l.isReversal && !l.isBankCharge) {
      l.claimStatus = lockedDebitIds.has(l.id) ? 'CLAIMED_DEBIT' : 'UNEXPLAINED_DEBIT';
    } else if (l.debit > 0 && !l.isReversal && l.isBankCharge) {
      l.claimStatus = 'BANK_CHARGE';
    }
  }

  return { receipts, lines };
}

/**
 * Computes a day-by-day variance summary across all dates present in receipts or statement lines
 * using integer kobo math so auditors immediately pinpoint the exact unbalanced day(s).
 */
export function computeDailyVarianceSummary(
  receipts: DailyReceipt[],
  lines: StatementLine[]
): DailyVarianceSummary[] {
  const dateSet = new Set<string>();
  for (const r of receipts) {
    if (r.transactionDate) dateSet.add(r.transactionDate);
  }
  for (const l of lines) {
    if (l.txDate) dateSet.add(l.txDate);
  }

  const dates = Array.from(dateSet).sort();
  return dates.map((d) => {
    const dayReceipts = receipts.filter((r) => r.transactionDate === d);
    const dayLines = lines.filter((l) => l.txDate === d);

    let bookDepositsKobo = 0;
    let bookWithdrawalsKobo = 0;
    let reversedCount = 0;
    let unverifiedCount = 0;
    let needsReviewCount = 0;

    for (const r of dayReceipts) {
      const k = toKobo(r.expectedAmount);
      if (getReceiptDirection(r) === 'WITHDRAWAL') {
        bookWithdrawalsKobo += k;
      } else {
        bookDepositsKobo += k;
      }
      if (r.status === 'REVERSED') reversedCount += 1;
      else if (r.status === 'NEEDS_REVIEW') needsReviewCount += 1;
      else if (r.status === 'UNVERIFIED' || r.status === 'PENDING') unverifiedCount += 1;
    }

    let bankCreditsKobo = 0;
    let bankDebitsKobo = 0;
    let bankChargesKobo = 0;
    let unexplainedDebitsCount = 0;
    let unclaimedCreditsCount = 0;

    for (const l of dayLines) {
      if (l.credit > 0) {
        bankCreditsKobo += toKobo(l.credit);
        if (l.claimStatus === 'UNCLAIMED') unclaimedCreditsCount += 1;
      }
      if (l.debit > 0) {
        const dk = toKobo(l.debit);
        if (isLineBankCharge(l) || l.claimStatus === 'BANK_CHARGE') {
          bankChargesKobo += dk;
        } else if (!l.isReversal) {
          bankDebitsKobo += dk;
          if (l.claimStatus === 'UNEXPLAINED_DEBIT') {
            unexplainedDebitsCount += 1;
          }
        }
      }
    }

    const depositVarianceKobo = bankCreditsKobo - bookDepositsKobo;
    const withdrawalVarianceKobo = bankDebitsKobo - bookWithdrawalsKobo;
    const isDayBalanced =
      Math.abs(depositVarianceKobo) <= 2 &&
      Math.abs(withdrawalVarianceKobo) <= 2 &&
      reversedCount === 0 &&
      unverifiedCount === 0 &&
      needsReviewCount === 0 &&
      unexplainedDebitsCount === 0 &&
      unclaimedCreditsCount === 0;

    return {
      date: d,
      bookDeposits: fromKobo(bookDepositsKobo),
      bankCredits: fromKobo(bankCreditsKobo),
      depositVariance: fromKobo(depositVarianceKobo),
      bookWithdrawals: fromKobo(bookWithdrawalsKobo),
      bankDebits: fromKobo(bankDebitsKobo),
      bankCharges: fromKobo(bankChargesKobo),
      withdrawalVariance: fromKobo(withdrawalVarianceKobo),
      reversedCount,
      unverifiedCount,
      needsReviewCount,
      unexplainedDebitsCount,
      unclaimedCreditsCount,
      isDayBalanced,
    };
  });
}

/**
 * Computes Audit Dashboard KPI counts and Naira totals using integer kobo math
 * (covering both Deposit and Withdrawal sides plus Bank Charges and Needs Review).
 */
export function computeAuditStats(
  receipts: DailyReceipt[],
  lines: StatementLine[]
): AuditBucketStats {
  let totalLoggedKobo = 0;
  let verifiedCount = 0;
  let verifiedKobo = 0;
  let reversedCount = 0;
  let reversedKobo = 0;
  let unverifiedCount = 0;
  let unverifiedKobo = 0;
  let needsReviewCount = 0;
  let needsReviewKobo = 0;
  let verifiedWithdrawalsCount = 0;
  let verifiedWithdrawalsKobo = 0;
  let unverifiedWithdrawalsCount = 0;
  let unverifiedWithdrawalsKobo = 0;

  for (const r of receipts) {
    const k = toKobo(r.expectedAmount);
    const isWithdrawal = getReceiptDirection(r) === 'WITHDRAWAL';
    totalLoggedKobo += k;
    if (r.status === 'VERIFIED' || r.status === 'OVERRIDDEN') {
      verifiedCount++;
      verifiedKobo += k;
      if (isWithdrawal) {
        verifiedWithdrawalsCount++;
        verifiedWithdrawalsKobo += k;
      }
    } else if (r.status === 'NEEDS_REVIEW') {
      needsReviewCount++;
      needsReviewKobo += k;
    } else if (r.status === 'REVERSED') {
      reversedCount++;
      reversedKobo += k;
    } else if (r.status === 'UNVERIFIED' || r.status === 'PENDING') {
      unverifiedCount++;
      unverifiedKobo += k;
      if (isWithdrawal) {
        unverifiedWithdrawalsCount++;
        unverifiedWithdrawalsKobo += k;
      }
    }
  }

  let unclaimedCount = 0;
  let unclaimedKobo = 0;
  let bankChargesCount = 0;
  let bankChargesKobo = 0;
  let unexplainedDebitsCount = 0;
  let unexplainedDebitsKobo = 0;

  for (const l of lines) {
    if (l.credit > 0 && l.claimStatus === 'UNCLAIMED') {
      unclaimedCount++;
      unclaimedKobo += toKobo(l.credit);
    }
    if (l.debit > 0) {
      if (l.claimStatus === 'BANK_CHARGE' || isLineBankCharge(l)) {
        bankChargesCount++;
        bankChargesKobo += toKobo(l.debit);
      } else if (l.claimStatus === 'UNEXPLAINED_DEBIT') {
        unexplainedDebitsCount++;
        unexplainedDebitsKobo += toKobo(l.debit);
      }
    }
  }

  return {
    totalLoggedCount: receipts.length,
    totalLoggedValue: fromKobo(totalLoggedKobo),
    verifiedCount,
    verifiedValue: fromKobo(verifiedKobo),
    reversedCount,
    reversedValue: fromKobo(reversedKobo),
    unverifiedCount,
    unverifiedValue: fromKobo(unverifiedKobo),
    unclaimedCount,
    unclaimedValue: fromKobo(unclaimedKobo),
    verifiedWithdrawalsCount,
    verifiedWithdrawalsValue: fromKobo(verifiedWithdrawalsKobo),
    unverifiedWithdrawalsCount,
    unverifiedWithdrawalsValue: fromKobo(unverifiedWithdrawalsKobo),
    needsReviewCount,
    needsReviewValue: fromKobo(needsReviewKobo),
    bankChargesCount,
    bankChargesValue: fromKobo(bankChargesKobo),
    unexplainedDebitsCount,
    unexplainedDebitsValue: fromKobo(unexplainedDebitsKobo),
  };
}
