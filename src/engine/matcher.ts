import type {
  AuditBucketStats,
  DailyReceipt,
  Stage2Verdict,
  StatementLine,
} from '../types/recon';
import { hasReversalKeyword, tokenizeForAI } from './parser';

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
}

/**
 * Stage 1 Deterministic Engine (Fast & Free):
 * - Links silent debit reversals first.
 * - Matches exact 30-digit NIP Session ID (100% foolproof even with POS agents).
 * - Matches exact Amount + Date + Fast Fuzzy Name (customerName or paidByName).
 * - Enforces 1:1 lock (Duplicate Claim Blocking) so no credit line can be claimed twice.
 */
export function runStage1Reconciliation(
  inputReceipts: DailyReceipt[],
  inputLines: StatementLine[]
): Stage1Result {
  const lines = linkSilentReversals(inputLines);
  const receipts = inputReceipts.map((r) => ({ ...r }));

  const reversalDebitByCreditId = new Map<string, StatementLine>();
  for (const line of lines) {
    if (line.isReversal && line.reversalOfLineId) {
      reversalDebitByCreditId.set(line.reversalOfLineId, line);
    }
  }

  const lockedCreditIds = new Set<string>();
  const stage1ClearedIds: string[] = [];
  const unmatchedReceiptIds: string[] = [];

  // Preserve manually locked overrides or already rejected receipts
  for (const r of receipts) {
    if ((r.status === 'OVERRIDDEN' || r.status === 'REJECTED') && r.matchedStatementLineId) {
      lockedCreditIds.add(r.matchedStatementLineId);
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

    let match: StatementLine | undefined;
    let matchedByLabel = '';

    if (hasSession && session) {
      match = lines.find(
        (l) =>
          l.credit > 0 &&
          !lockedCreditIds.has(l.id) &&
          l.extractedSessionId === session &&
          toKobo(l.credit) === toKobo(receipt.expectedAmount)
      );
      if (match) matchedByLabel = `exact 30-digit NIP Session ID (${session})`;
    }

    if (!match && hasRef && refCode) {
      match = lines.find(
        (l) =>
          l.credit > 0 &&
          !lockedCreditIds.has(l.id) &&
          toKobo(l.credit) === toKobo(receipt.expectedAmount) &&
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

  // Pass 1B: Exact Amount + Date Window (T+0 standard, T+0..+2 for POS Terminal) + Fast Fuzzy Name / Channel Alignment
  for (const receipt of receipts) {
    if (receipt.status === 'OVERRIDDEN' || receipt.status === 'REJECTED') continue;
    if (stage1ClearedIds.includes(receipt.id)) continue;

    const expectedKobo = toKobo(receipt.expectedAmount);
    const maxDayDrift = receipt.paymentChannel === 'POS_TERMINAL' ? 2 : 0;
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
      const baseSim = Math.max(simCustomer, simPaidBy);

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
      const settlementNote = dayDelta > 0 ? ` (T+${dayDelta} POS settlement)` : '';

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

  const unclaimedCreditLineIds = lines
    .filter((l) => l.credit > 0 && !lockedCreditIds.has(l.id) && l.claimStatus === 'UNCLAIMED')
    .map((l) => l.id);

  return {
    receipts,
    lines,
    stage1ClearedIds,
    unmatchedReceiptIds,
    unclaimedCreditLineIds,
  };
}

/**
 * Prepares a PII-tokenized payload containing ONLY unmatched receipts and unclaimed statement lines
 * for Stage 2 Gemini AI fuzzy matching & reversal detection (CBN/NDPC compliance).
 */
export function buildTokenizedStage2Payload(
  stage1: Stage1Result
): {
  unmatchedReceipts: Array<{
    receiptId: string;
    customerName: string;
    paidByName: string;
    paymentChannel: string;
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
    tokenizedNarration: string;
    isReversal: boolean;
  }>;
} {
  const unmatchedSet = new Set(stage1.unmatchedReceiptIds);
  const claimedSet = new Set(
    stage1.receipts
      .map((r) => r.matchedStatementLineId)
      .filter((id): id is string => Boolean(id))
  );

  const unmatchedReceipts = stage1.receipts
    .filter((r) => unmatchedSet.has(r.id))
    .map((r) => ({
      receiptId: r.id,
      customerName: tokenizeForAI(r.customerName),
      paidByName: tokenizeForAI(r.paidByName ?? ''),
      paymentChannel: r.paymentChannel ?? 'BANK_TRANSFER',
      expectedAmount: r.expectedAmount,
      transactionDate: r.transactionDate,
      nipRefToken: r.nipSessionId ? `[NIP_REF_${r.nipSessionId.slice(-6)}]` : null,
      referenceCode: r.referenceCode ? r.referenceCode.slice(0, 32) : null,
    }));

  const candidateCredits = stage1.lines
    .filter((l) => l.credit > 0 && !claimedSet.has(l.id))
    .map((l) => ({
      lineId: l.id,
      txDate: l.txDate,
      credit: l.credit,
      bankName: l.bankName,
      paymentChannel: l.paymentChannel ?? 'BANK_TRANSFER',
      tokenizedNarration: tokenizeForAI(l.narration),
      isAlreadyFlaggedReversed: l.claimStatus === 'REVERSED',
    }));

  const candidateDebits = stage1.lines
    .filter((l) => l.debit > 0)
    .map((l) => ({
      lineId: l.id,
      txDate: l.txDate,
      debit: l.debit,
      tokenizedNarration: tokenizeForAI(l.narration),
      isReversal: l.isReversal,
    }));

  return { unmatchedReceipts, candidateCredits, candidateDebits };
}

/**
 * Merges Stage 2 AI JSON verdicts into Stage 1 results while strictly enforcing Duplicate Claim Blocking.
 */
export function applyStage2Verdicts(
  stage1: Stage1Result,
  verdicts: Stage2Verdict[]
): { receipts: DailyReceipt[]; lines: StatementLine[] } {
  const receipts = stage1.receipts.map((r) => ({ ...r }));
  const lines = stage1.lines.map((l) => ({ ...l }));

  const lineById = new Map(lines.map((l) => [l.id, l]));
  const lockedCreditIds = new Set(
    receipts.map((r) => r.matchedStatementLineId).filter((id): id is string => Boolean(id))
  );

  for (const verdict of verdicts) {
    const receipt = receipts.find((r) => r.id === verdict.receiptId);
    if (!receipt) continue;

    if (verdict.verdict === 'UNVERIFIED' || !verdict.matchedCreditLineId) {
      receipt.status = 'UNVERIFIED';
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = verdict.confidence;
      receipt.aiExplanation =
        verdict.explanation || 'No corresponding settled credit located on the bank statement.';
      continue;
    }

    // Duplicate Claim Blocking guard against AI double-assigning a credit line
    if (lockedCreditIds.has(verdict.matchedCreditLineId)) {
      receipt.status = 'UNVERIFIED';
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = 0;
      receipt.aiExplanation = `Blocked potential duplicate claim: bank credit ${verdict.matchedCreditLineId} is already locked to another customer.`;
      continue;
    }

    const creditLine = lineById.get(verdict.matchedCreditLineId);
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
      receipt.status = 'VERIFIED';
      receipt.matchedStatementLineId = creditLine.id;
      receipt.reversalDebitLineId = null;
      receipt.matchStage = 'STAGE_2_AI';
      receipt.aiConfidence = verdict.confidence;
      receipt.aiExplanation = verdict.explanation;
    }
  }

  return { receipts, lines };
}

/**
 * Computes 4-Bucket Audit Dashboard KPI counts and Naira totals using integer kobo math.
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

  for (const r of receipts) {
    const k = toKobo(r.expectedAmount);
    totalLoggedKobo += k;
    if (r.status === 'VERIFIED' || r.status === 'OVERRIDDEN') {
      verifiedCount++;
      verifiedKobo += k;
    } else if (r.status === 'REVERSED') {
      reversedCount++;
      reversedKobo += k;
    } else if (r.status === 'UNVERIFIED' || r.status === 'PENDING') {
      unverifiedCount++;
      unverifiedKobo += k;
    }
  }

  let unclaimedCount = 0;
  let unclaimedKobo = 0;
  for (const l of lines) {
    if (l.credit > 0 && l.claimStatus === 'UNCLAIMED') {
      unclaimedCount++;
      unclaimedKobo += toKobo(l.credit);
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
  };
}
