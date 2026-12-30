export type PlanTier = 'INTERNAL' | 'STARTER' | 'ENTERPRISE';

export type UserRole = 'OFFICER' | 'AUDITOR' | 'BRANCH_MANAGER' | 'SUPER_ADMIN';

export type TransactionDirection = 'DEPOSIT' | 'WITHDRAWAL';

export type ReceiptStatus =
  | 'PENDING'
  | 'VERIFIED'
  | 'NEEDS_REVIEW'
  | 'REVERSED'
  | 'UNVERIFIED'
  | 'OVERRIDDEN'
  | 'REJECTED';

export type ClaimStatus =
  | 'UNCLAIMED'
  | 'CLAIMED'
  | 'CLAIMED_DEBIT'
  | 'BANK_CHARGE'
  | 'UNEXPLAINED_DEBIT'
  | 'REVERSED'
  | 'IGNORED';

export type RunStatus = 'PROCESSING' | 'COMPLETED' | 'SIGNED_OFF';

export type AuditAction =
  | 'AI_MATCHED'
  | 'FLAGGED_REVERSAL'
  | 'MANUAL_OVERRIDE'
  | 'CONFIRM_REVERSAL'
  | 'REJECT_CLAIM'
  | 'DUPLICATE_BLOCKED'
  | 'MANAGER_SIGNOFF'
  | 'RECEIPT_LOGGED';

export type BankFormat =
  | 'AUTO'
  | 'GTBANK'
  | 'ZENITH'
  | 'ACCESS'
  | 'OPAY'
  | 'MONIEPOINT'
  | 'UBA'
  | 'GENERIC';

export type PaymentChannel =
  | 'BANK_TRANSFER'
  | 'FINTECH_TRANSFER'
  | 'CASH_DEPOSIT'
  | 'POS_TERMINAL';

export const PAYMENT_CHANNEL_LABELS: Record<PaymentChannel, string> = {
  BANK_TRANSFER: 'Bank App Transfer',
  FINTECH_TRANSFER: 'Fintech Transfer',
  CASH_DEPOSIT: 'Cash Deposit',
  POS_TERMINAL: 'POS Terminal',
};

export interface Branch {
  id: string;
  organizationId: string;
  name: string;
  code: string;
}

export interface Organization {
  id: string;
  name: string;
  rcNumber: string;
  planTier: PlanTier;
  modeLabel: 'Internal Module' | 'SaaS Portal';
  branches: Branch[];
}

export interface DailyReceipt {
  id: string;
  organizationId: string;
  branchId: string;
  loggedByUserId: string;
  loggedByName: string;
  customerName: string;
  customerAccountMasked?: string;
  paidByName?: string;
  paymentChannel?: PaymentChannel;
  direction?: TransactionDirection;
  bankAccountKey?: string;
  officerName?: string;
  category?: string;
  expectedAmount: number;
  transactionDate: string; // YYYY-MM-DD
  nipSessionId?: string;
  referenceCode?: string; // POS RRN/STAN/Terminal ID or Cash Deposit Slip Ref
  receiptImageUrl?: string;
  aiExtracted?: boolean;
  status: ReceiptStatus;
  matchedStatementLineId?: string | null;
  reversalDebitLineId?: string | null;
  matchStage?: 'STAGE_1_EXACT' | 'STAGE_1_FUZZY' | 'STAGE_2_AI' | 'MANUAL' | null;
  aiConfidence?: number | null;
  aiExplanation?: string | null;
  auditNote?: string | null;
  resolvedByName?: string | null;
  resolvedAt?: string | null;
  createdAt: string;
}

export interface StatementUpload {
  id: string;
  organizationId: string;
  branchId: string;
  uploadedByUserId: string;
  uploadedByName: string;
  bankName: Exclude<BankFormat, 'AUTO'>;
  accountNumberMasked: string;
  periodStart: string;
  periodEnd: string;
  fileName: string;
  fileHash: string;
  rowCount: number;
  uploadedAt: string;
}

export interface StatementLine {
  id: string;
  organizationId: string;
  statementUploadId: string;
  bankName: Exclude<BankFormat, 'AUTO'>;
  paymentChannel?: PaymentChannel;
  txDate: string; // YYYY-MM-DD
  txTime?: string; // e.g. "08:14 AM"
  valueDate: string;
  narration: string;
  normalizedNarration: string;
  debit: number;
  credit: number;
  runningBalance: number;
  extractedSessionId?: string;
  extractedReference?: string; // POS RRN/TID or Cash Teller Slip reference
  bankAccountKey?: string;
  isBankCharge?: boolean;
  isReversal: boolean;
  reversalOfLineId?: string | null;
  claimStatus: ClaimStatus;
  claimedByReceiptId?: string | null;
}

export interface ReconciliationRun {
  id: string;
  organizationId: string;
  statementUploadId: string;
  branchId: string;
  runByUserId: string;
  runByName: string;
  periodStart: string;
  periodEnd: string;
  totalReceipts: number;
  verifiedCount: number;
  reversedCount: number;
  unverifiedCount: number;
  unclaimedCreditsCount: number;
  stage1ClearedCount: number;
  stage2ProcessedCount: number;
  aiConfidenceAvg: number;
  status: RunStatus;
  signedOffByName?: string | null;
  signedOffAt?: string | null;
  createdAt: string;
}

export interface AuditLogEntry {
  id: string;
  organizationId: string;
  actorUserId: string;
  actorName: string;
  actorRole: UserRole | 'ENGINE';
  entityType: 'RECEIPT' | 'STATEMENT_LINE' | 'RUN';
  entityId: string;
  action: AuditAction;
  reasonNote: string;
  createdAt: string;
}

export interface Stage2Verdict {
  receiptId: string;
  direction?: TransactionDirection;
  verdict: 'VERIFIED' | 'REVERSED' | 'UNVERIFIED';
  matchedCreditLineId: string | null;
  matchedLineId?: string | null;
  reversalDebitLineId: string | null;
  confidence: number;
  explanation: string;
}

export interface OcrExtractionResult {
  amount: number | null;
  senderName: string;
  customerHint: string;
  transactionDate: string;
  nipSessionId: string;
  referenceCode?: string;
  paymentChannel?: PaymentChannel;
  bankName: string;
  confidence: number;
  rawSummary: string;
}

export interface AuditBucketStats {
  totalLoggedCount: number;
  totalLoggedValue: number;
  verifiedCount: number;
  verifiedValue: number;
  reversedCount: number;
  reversedValue: number;
  unverifiedCount: number;
  unverifiedValue: number;
  unclaimedCount: number;
  unclaimedValue: number;
  verifiedWithdrawalsCount?: number;
  verifiedWithdrawalsValue?: number;
  unverifiedWithdrawalsCount?: number;
  unverifiedWithdrawalsValue?: number;
  needsReviewCount?: number;
  needsReviewValue?: number;
  bankChargesCount?: number;
  bankChargesValue?: number;
  unexplainedDebitsCount?: number;
  unexplainedDebitsValue?: number;
}

export interface StatementMathAnomaly {
  lineId: string;
  txDate: string;
  prevBalance: number;
  credit: number;
  debit: number;
  expectedBalance: number;
  actualBalance: number;
  variance: number;
  narration: string;
}

export interface StatementMathCheck {
  checkedRows: number;
  brokenRowsCount: number;
  isBalanced: boolean;
  order: 'ASC' | 'DESC' | 'UNKNOWN';
  openingBalance: number | null;
  closingBalance: number | null;
  totalCredits: number;
  totalDebits: number;
  expectedClosingBalance: number | null;
  overallVariance: number;
  anomalies: StatementMathAnomaly[];
}

export interface DailyTellerDeclaration {
  officerName: string;
  branchId?: string;
  bankAccountKey?: string;
  date: string;
  declaredAppDepositTotal: number;
  items: DailyReceipt[];
}

export interface TellerTieOutResult {
  officerName: string;
  branchId?: string;
  bankAccountKey?: string;
  date: string;
  declaredAppDepositTotal: number;
  transfersTotal: number;
  cashSlipsTotal: number;
  itemizedTotal: number;
  variance: number;
  isBalanced: boolean;
  itemCount: number;
}

export interface DailyVarianceSummary {
  date: string;
  bookDeposits: number;
  bankCredits: number;
  depositVariance: number;
  bookWithdrawals: number;
  bankDebits: number;
  bankCharges: number;
  withdrawalVariance: number;
  reversedCount: number;
  unverifiedCount: number;
  needsReviewCount: number;
  unexplainedDebitsCount: number;
  unclaimedCreditsCount: number;
  isDayBalanced: boolean;
}
