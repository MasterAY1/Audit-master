import type {
  BankFormat,
  PaymentChannel,
  StatementLine,
  StatementMathAnomaly,
  StatementMathCheck,
  TransactionDirection,
} from '../types/recon';

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

const BANK_NOISE_PATTERNS = [
  /\b(nip|nibss|trf|transfer|cr|dr|from|to|mbanking|ussd|gtworld|zenith|access|opay|moniepoint|palmpay|pos|web|atm|instant|payment|via|fbn|uba)\b/gi,
  /[/*\-_|]+/g,
];

const REVERSAL_KEYWORDS = [
  /\brvsl\b/i,
  /\bauto[-_\s]?rev/i,
  /\breversal\b/i,
  /\brev\//i,
  /\bdispense\s+error/i,
  /\bnip[-_\s]?rev/i,
  /\bchargeback\b/i,
];

const BANK_CHARGE_KEYWORDS = [
  /\bemtl\b/i,
  /\belectronic\s+money\s+transfer\s+levy\b/i,
  /\bstamp\s+duty\b/i,
  /\bsms\s+(?:alert|charge|fee|levy)\b/i,
  /\baccount\s+maintenance\b/i,
  /\bamf\b/i,
  /\bcard\s+maintenance\b/i,
  /\bmaintenance\s+fee\b/i,
  /\bnip\s+(?:fee|charge|commission|comm)\b/i,
  /\btransfer\s+(?:fee|charge|commission|comm)\b/i,
  /\bcommission\s+on\s+turnover\b/i,
  /\bcot\b/i,
  /\bvat\s+on\b/i,
  /\bbank\s+charge(?:s)?\b/i,
  /\bcharges?\s+on\b/i,
  /\bcomm(?:ission)?\s+chg\b/i,
  /\b(?:e-?token|hardware\s+token|cheque\s+book)\s+(?:fee|charge)\b/i,
  /\bfgn\s+stamp\s+duty\b/i,
];

/**
 * Parses Nigerian Naira numeric strings (e.g. "₦15,500.00", "NGN 5,000", "(2,500.00)") into clean numbers.
 */
export function parseNairaAmount(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(Math.abs(raw) * 100) / 100;
  }
  if (typeof raw !== 'string') return 0;
  const cleaned = raw
    .replace(/₦|NGN|N\b|,/gi, '')
    .replace(/[()]/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned || cleaned === '-' || cleaned === '--') return 0;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(Math.abs(parsed) * 100) / 100;
}

/**
 * Normalizes Nigerian bank statement dates (14-Dec-2026, 14/12/2026, 2026-12-14, 12/14/2026) to YYYY-MM-DD.
 */
export function normalizeDate(raw: unknown): { date: string; time?: string } {
  const str = String(raw ?? '').trim();
  if (!str) return { date: '' };

  const timeMatch = str.match(/(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)/i);
  const time = timeMatch ? timeMatch[1].toUpperCase() : undefined;

  // ISO YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD (also handles 2026-12-14T09:42:18)
  const isoMatch = str.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    const mi = Number(m);
    const di = Number(d);
    if (mi >= 1 && mi <= 12 && di >= 1 && di <= 31) {
      return { date: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`, time };
    }
  }

  // DD-MMM-YYYY, DD MMM YYYY, or DD MMM, YYYY (GTBank / Zenith / Access / UBA)
  const dmyNamed = str.match(/(\d{1,2})[-\s/]+([A-Za-z]{3,9})[-\s/,]+(\d{2,4})/);
  if (dmyNamed) {
    const day = dmyNamed[1].padStart(2, '0');
    const mon = MONTH_MAP[dmyNamed[2].slice(0, 3).toLowerCase()];
    const yearRaw = dmyNamed[3];
    const year = yearRaw.length === 2 ? `20${yearRaw}` : yearRaw;
    if (mon && Number(day) >= 1 && Number(day) <= 31) {
      return { date: `${year}-${mon}-${day}`, time };
    }
  }

  // MMM DD, YYYY or MMM DD YYYY (OPay / Moniepoint / Kuda / PalmPay)
  const mdyNamed = str.match(/([A-Za-z]{3,9})[-\s/]+(\d{1,2})(?:st|nd|rd|th)?,?[-\s/]+(\d{2,4})/);
  if (mdyNamed) {
    const mon = MONTH_MAP[mdyNamed[1].slice(0, 3).toLowerCase()];
    const day = mdyNamed[2].padStart(2, '0');
    const yearRaw = mdyNamed[3];
    const year = yearRaw.length === 2 ? `20${yearRaw}` : yearRaw;
    if (mon && Number(day) >= 1 && Number(day) <= 31) {
      return { date: `${year}-${mon}-${day}`, time };
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (Nigerian standard)
  const dmyMatch = str.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (dmyMatch) {
    const p1 = Number(dmyMatch[1]);
    const p2 = Number(dmyMatch[2]);
    const yearRaw = dmyMatch[3];
    const year = yearRaw.length === 2 ? `20${yearRaw}` : yearRaw;
    // Handle US MM/DD/YYYY gracefully if second part > 12
    const day = (p2 > 12 && p1 <= 12 ? p2 : p1).toString().padStart(2, '0');
    const month = (p2 > 12 && p1 <= 12 ? p1 : p2).toString().padStart(2, '0');
    if (Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= 31) {
      return { date: `${year}-${month}-${day}`, time };
    }
  }

  return { date: '' };
}

/**
 * Extracts a 30-digit NIP Session ID (or 24-30 digit bank session reference) from narration or receipt text.
 */
export function extractNipSessionId(text: string): string | undefined {
  if (!text) return undefined;
  const exact30 = text.match(/\b(\d{30})\b/);
  if (exact30) return exact30[1];

  const prefixed = text.match(/(?:SESS(?:ION)?[_\s:#/-]*|NIP[_\s:#/-]*)(\d{24,32})\b/i);
  if (prefixed) return prefixed[1];

  const fallbackLong = text.match(/\b(0000\d{20,28})\b/);
  if (fallbackLong) return fallbackLong[1];

  return undefined;
}

/**
 * Extracts POS Terminal ID / RRN / STAN or Cash Deposit Teller Slip reference from bank narrations.
 */
export function extractChannelReference(text: string): string | undefined {
  if (!text) return undefined;

  // 1. Prioritize transaction-unique POS RRN / STAN or Cash Deposit Slip / Ref codes (must contain digits)
  const primaryMatch = text.match(
    /\b(?:RRN|STAN|SLIP(?:\s+NO)?|TELLER\s+(?:SLIP|NO|ID|REF)|DEP(?:OSIT)?\s+(?:SLIP|REF)|REF(?:\s+NO)?)[:\s#/-]*([A-Z0-9-]{6,20})\b/i
  );
  if (primaryMatch && /\d{4,}/.test(primaryMatch[1])) {
    return primaryMatch[1].toUpperCase();
  }

  // 2. Fallback to explicit POS Terminal ID (TID / TERM ID) with digits
  const explicitTid = text.match(/\b(?:TID|TERM(?:INAL)?\s+ID)[:\s#/-]*([A-Z0-9]{6,16})\b/i);
  if (explicitTid && /\d{4,}/.test(explicitTid[1])) {
    return explicitTid[1].toUpperCase();
  }

  // 3. Bare Nigerian POS Terminal IDs commonly start with 2033 / 2044 / 2057 / 2ISW / 2011 (8 chars with >=4 digits)
  const tidMatch = text.match(/\b(2[0-9A-Z]{7})\b/);
  if (
    tidMatch &&
    /\d{4,}/.test(tidMatch[1]) &&
    /\b(pos|term|tid|isw|nibss|merchant|settlement|card)\b/i.test(text)
  ) {
    return tidMatch[1].toUpperCase();
  }
  return undefined;
}

/**
 * Classifies a Nigerian bank statement line into one of the 4 customer inflow channels:
 * - POS_TERMINAL (POS settlements, TID/RRN, merchant/card terminal credits)
 * - CASH_DEPOSIT (over-the-counter branch cash deposits / teller lodgements)
 * - FINTECH_TRANSFER (OPay, PalmPay, Moniepoint, Kuda, Paga, FairMoney, Carbon, VFD, Paycom)
 * - BANK_TRANSFER (interbank NIP/NEFT/RTGS mobile & USSD transfers from commercial banks)
 */
export function detectPaymentChannel(
  narration: string,
  bankName?: string
): PaymentChannel {
  const upper = `${narration ?? ''}`.toUpperCase();
  const bankUpper = `${bankName ?? ''}`.toUpperCase();

  // 1. Cash deposit / branch teller lodgement
  if (
    /\b(CASH\s+DEP(?:OSIT)?|CSH\s+DEP|CASH\s+LODG(?:E)?MENT|CASH\s+CR|OTC\s+DEP|COUNTER\s+DEP|TELLER\s+DEP|DEP(?:OSIT)?\s+BY\s+|CASH\s+IN\s+BRANCH|BRANCH\s+CASH)\b/.test(
      upper
    )
  ) {
    return 'CASH_DEPOSIT';
  }

  // 2. POS Terminal payment / settlement (check before fintech so "Moniepoint POS" / "OPay POS" classifies as POS)
  if (
    /\b(POS\b|P\.O\.S|TERMINAL|TID[:\s/-]|RRN[:\s/-]|STAN[:\s/-]|MERCHANT\s+SETTLE|CARD\s+SETTLE|ISW\/POS|NIBSS\s+POS|POS\s+SETTLEMENT|POS\s+PURCHASE|POS\s+TRN)\b/.test(
      upper
    )
  ) {
    return 'POS_TERMINAL';
  }

  // 3. Fintech app transfer (OPay, PalmPay, Moniepoint, Kuda, Paga, FairMoney, Carbon, VFD, Paycom, etc.)
  if (
    /\b(OPAY|PAYCOM|PALMPAY|MONIEPOINT|KUDA|PAGA|FAIRMONEY|CARBON|VFD|RUBIES|EYOWO|SPARKLE|MINTYN|SMARTCASH|MOMO\s+PSB|9PSB|HOPE\s+PSB)\b/.test(
      upper
    ) ||
    bankUpper === 'OPAY' ||
    bankUpper === 'MONIEPOINT'
  ) {
    return 'FINTECH_TRANSFER';
  }

  // 4. Default: commercial bank app / NIP / USSD transfer
  return 'BANK_TRANSFER';
}

/**
 * Normalizes messy bank narrations by stripping bank prefixes, session digits, and punctuation.
 */
export function normalizeNarration(narration: string): string {
  let clean = narration.toLowerCase();
  clean = clean.replace(/\b\d{10,32}\b/g, ' ');
  for (const rx of BANK_NOISE_PATTERNS) {
    clean = clean.replace(rx, ' ');
  }
  return clean.replace(/\s+/g, ' ').trim();
}

/**
 * Checks whether a bank debit line represents a reversal based on Nigerian banking prefixes.
 */
export function hasReversalKeyword(narration: string): boolean {
  return REVERSAL_KEYWORDS.some((rx) => rx.test(narration));
}

/**
 * Checks whether a bank debit narration represents a routine Nigerian bank fee, levy, or charge
 * (EMTL, stamp duty, SMS alert, transfer fee, AMF, VAT on charge, COT).
 */
export function isBankChargeNarration(narration: string): boolean {
  if (!narration || hasReversalKeyword(narration)) return false;
  return BANK_CHARGE_KEYWORDS.some((rx) => rx.test(narration));
}

/**
 * CBN / NDPC 2027 AI Privacy Tokenizer:
 * Strips raw 10-digit NUBAN account numbers, 11-digit BVNs/phones, and emails before calling external LLMs.
 * Preserves 30-digit NIP Session IDs as opaque short tokens for reference pairing.
 */
export function tokenizeForAI(text: string): string {
  if (!text) return '';
  let safe = text;
  // Mask email addresses
  safe = safe.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
  // Mask Nigerian phone numbers (+234 or 070/080/081/090/091)
  safe = safe.replace(/(?:\+?234|0)[789][01]\d{8}\b/g, '[REDACTED_PHONE]');
  // Tokenize 30-digit NIP Session IDs into last-6 reference tokens so LLM can link without raw session payload
  safe = safe.replace(/\b\d{24,32}\b/g, (m) => `[NIP_REF_${m.slice(-6)}]`);
  // Mask 10-digit NUBAN account numbers and 11-digit BVNs
  safe = safe.replace(/\b\d{10,11}\b/g, '[REDACTED_ACCT]');
  return safe;
}

/**
 * Detects Nigerian bank format from CSV/statement header lines and sample narrations.
 */
export function detectBankFormat(rawText: string): Exclude<BankFormat, 'AUTO'> {
  const sample = rawText.slice(0, 3000).toUpperCase();
  if (sample.includes('GTBANK') || sample.includes('GUARANTY TRUST') || sample.includes('GTWORLD')) {
    return 'GTBANK';
  }
  if (sample.includes('ZENITH BANK') || sample.includes('ZENITH')) return 'ZENITH';
  if (sample.includes('ACCESS BANK') || sample.includes('ACCESS/')) return 'ACCESS';
  if (sample.includes('OPAY') || sample.includes('OPAY DIGITAL')) return 'OPAY';
  if (sample.includes('MONIEPOINT')) return 'MONIEPOINT';
  if (sample.includes('UNITED BANK FOR AFRICA') || sample.includes('UBA/')) return 'UBA';
  return 'GENERIC';
}

/**
 * Computes a deterministic non-cryptographic FNV-1a 64-bit hex fingerprint for duplicate statement upload blocking.
 */
export function computeFileHash(content: string): string {
  let h1 = 0xdeadbeef ^ content.length;
  let h2 = 0x41c6ce57 ^ content.length;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
  );
}

/**
 * RFC-4180 aware CSV line splitter supporting quoted fields with commas.
 */
export function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export interface ParsedStatementResult {
  detectedBank: Exclude<BankFormat, 'AUTO'>;
  periodStart: string;
  periodEnd: string;
  fileHash: string;
  lines: StatementLine[];
  mathCheck?: StatementMathCheck;
}

function toKoboInt(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100);
}

function fromKoboInt(k: number): number {
  return Math.round(k) / 100;
}

function evaluateContinuity(
  orderedLines: StatementLine[],
  explicitOpeningKobo: number | null
): {
  checkedRows: number;
  anomalies: StatementMathAnomaly[];
  openingKobo: number | null;
  closingKobo: number | null;
} {
  const anomalies: StatementMathAnomaly[] = [];
  if (orderedLines.length === 0) {
    return { checkedRows: 0, anomalies, openingKobo: explicitOpeningKobo, closingKobo: null };
  }

  let prevBalKobo: number | null = explicitOpeningKobo;
  let openingKobo: number | null = explicitOpeningKobo;
  let closingKobo: number | null = null;
  let checkedRows = 0;

  for (const line of orderedLines) {
    const creditKobo = toKoboInt(line.credit);
    const debitKobo = toKoboInt(line.debit);
    const currBalKobo = toKoboInt(line.runningBalance);

    if (prevBalKobo === null) {
      openingKobo = currBalKobo - creditKobo + debitKobo;
    } else {
      const expectedKobo = prevBalKobo + creditKobo - debitKobo;
      const diffKobo = currBalKobo - expectedKobo;
      checkedRows += 1;
      if (Math.abs(diffKobo) > 2) {
        anomalies.push({
          lineId: line.id,
          txDate: line.txDate,
          prevBalance: fromKoboInt(prevBalKobo),
          credit: fromKoboInt(creditKobo),
          debit: fromKoboInt(debitKobo),
          expectedBalance: fromKoboInt(expectedKobo),
          actualBalance: fromKoboInt(currBalKobo),
          variance: fromKoboInt(diffKobo),
          narration: line.narration,
        });
      }
    }

    prevBalKobo = currBalKobo;
    closingKobo = currBalKobo;
  }

  return { checkedRows, anomalies, openingKobo, closingKobo };
}

/**
 * Verifies bank statement running-balance continuity and overall Opening + Credits - Debits = Closing
 * using integer kobo math (tolerance <= 2 kobo). Detects ascending vs descending statement order.
 */
export function verifyStatementRunningBalance(
  lines: StatementLine[],
  explicitOpeningBalance?: number | null
): StatementMathCheck {
  const totalCreditsKobo = lines.reduce((sum, l) => sum + toKoboInt(l.credit), 0);
  const totalDebitsKobo = lines.reduce((sum, l) => sum + toKoboInt(l.debit), 0);

  const linesWithBal = lines.filter(
    (l) => typeof l.runningBalance === 'number' && Number.isFinite(l.runningBalance) && l.runningBalance > 0
  );

  if (linesWithBal.length === 0) {
    return {
      checkedRows: 0,
      brokenRowsCount: 0,
      isBalanced: true,
      order: 'UNKNOWN',
      openingBalance:
        explicitOpeningBalance !== null && explicitOpeningBalance !== undefined && explicitOpeningBalance > 0
          ? fromKoboInt(toKoboInt(explicitOpeningBalance))
          : null,
      closingBalance: null,
      totalCredits: fromKoboInt(totalCreditsKobo),
      totalDebits: fromKoboInt(totalDebitsKobo),
      expectedClosingBalance: null,
      overallVariance: 0,
      anomalies: [],
    };
  }

  const explicitOpeningKobo =
    explicitOpeningBalance !== null && explicitOpeningBalance !== undefined && explicitOpeningBalance > 0
      ? toKoboInt(explicitOpeningBalance)
      : null;

  const firstDate = linesWithBal[0].txDate;
  const lastDate = linesWithBal[linesWithBal.length - 1].txDate;
  const ascEval = evaluateContinuity(linesWithBal, explicitOpeningKobo);
  const descEval = evaluateContinuity([...linesWithBal].reverse(), explicitOpeningKobo);

  let order: 'ASC' | 'DESC';
  let chosen = ascEval;
  if (firstDate && lastDate && firstDate !== lastDate) {
    if (firstDate > lastDate) {
      order = 'DESC';
      chosen = descEval;
    } else {
      order = 'ASC';
      chosen = ascEval;
    }
  } else if (descEval.anomalies.length < ascEval.anomalies.length) {
    order = 'DESC';
    chosen = descEval;
  } else {
    order = 'ASC';
    chosen = ascEval;
  }

  const openingKobo = chosen.openingKobo;
  const closingKobo = chosen.closingKobo;
  const expectedClosingKobo =
    openingKobo !== null ? openingKobo + totalCreditsKobo - totalDebitsKobo : null;
  const overallVarianceKobo =
    expectedClosingKobo !== null && closingKobo !== null
      ? closingKobo - expectedClosingKobo
      : 0;

  return {
    checkedRows: chosen.checkedRows,
    brokenRowsCount: chosen.anomalies.length,
    isBalanced: chosen.anomalies.length === 0 && Math.abs(overallVarianceKobo) <= 2,
    order,
    openingBalance: openingKobo !== null ? fromKoboInt(openingKobo) : null,
    closingBalance: closingKobo !== null ? fromKoboInt(closingKobo) : null,
    totalCredits: fromKoboInt(totalCreditsKobo),
    totalDebits: fromKoboInt(totalDebitsKobo),
    expectedClosingBalance: expectedClosingKobo !== null ? fromKoboInt(expectedClosingKobo) : null,
    overallVariance: fromKoboInt(overallVarianceKobo),
    anomalies: chosen.anomalies,
  };
}

/**
 * Parses tabular rows (from CSV, Excel XLSX sheet, or extracted PDF rows) into standardized StatementLines.
 */
export function normalizeTabularRows(
  rows: string[][],
  options: {
    organizationId: string;
    statementUploadId: string;
    bankFormat?: BankFormat;
    rawFingerprintSource?: string;
  }
): ParsedStatementResult {
  const joinedSample = rows.slice(0, 15).map((r) => r.join(' ')).join('\n');
  const detectedBank: Exclude<BankFormat, 'AUTO'> =
    options.bankFormat && options.bankFormat !== 'AUTO'
      ? options.bankFormat
      : detectBankFormat(joinedSample);

  // Locate header row (handles Nigerian bank statements with 3-8 preamble header lines)
  let headerIdx = -1;
  let colDate = 0;
  let colValueDate = -1;
  let colNarration = 1;
  let colDebit = 2;
  let colCredit = 3;
  let colBalance = 4;
  let colAmount = -1;
  let colType = -1;
  let explicitOpeningBalance: number | null = null;

  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const joinedRow = rows[i].map((c) => String(c ?? '')).join(' ');
    if (explicitOpeningBalance === null && /opening\s+balance/i.test(joinedRow)) {
      for (let c = rows[i].length - 1; c >= 0; c--) {
        const val = parseNairaAmount(rows[i][c]);
        if (val > 0) {
          explicitOpeningBalance = val;
          break;
        }
      }
    }

    const lower = rows[i].map((c) => String(c ?? '').toLowerCase().trim());
    const hasDate = lower.some((c) => c.includes('date'));
    const hasDesc = lower.some(
      (c) =>
        c.includes('narration') ||
        c.includes('remark') ||
        c.includes('description') ||
        c.includes('details') ||
        c.includes('particular')
    );
    const hasMoney = lower.some(
      (c) =>
        c.includes('credit') ||
        c.includes('debit') ||
        c.includes('deposit') ||
        c.includes('withdrawal') ||
        c.includes('amount')
    );

    if (hasDate && (hasDesc || hasMoney)) {
      headerIdx = i;
      colDate = lower.findIndex((c) => c.includes('trans') && c.includes('date'));
      if (colDate === -1) colDate = lower.findIndex((c) => c.includes('date') && !c.includes('value'));
      if (colDate === -1) colDate = lower.findIndex((c) => c.includes('date'));

      colValueDate = lower.findIndex((c) => c.includes('value') && c.includes('date'));
      colNarration = lower.findIndex(
        (c) =>
          c.includes('narration') ||
          c.includes('remark') ||
          c.includes('description') ||
          c.includes('details') ||
          c.includes('particular')
      );
      colDebit = lower.findIndex(
        (c) => c.includes('debit') || c.includes('withdrawal') || c.includes('dr') || c.includes('money out')
      );
      colCredit = lower.findIndex(
        (c) => c.includes('credit') || c.includes('deposit') || c.includes('cr') || c.includes('money in')
      );
      colBalance = lower.findIndex((c) => c.includes('balance') || c.includes('bal'));
      colAmount = lower.findIndex((c) => c === 'amount' || c.includes('amount'));
      colType = lower.findIndex((c) => c.includes('type') || c.includes('dr/cr'));
      break;
    }
  }

  const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
  const lines: StatementLine[] = [];

  for (let i = startRow; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length < 3) continue;

    const joinedRow = row.map((c) => String(c ?? '')).join(' ');
    if (explicitOpeningBalance === null && /opening\s+balance/i.test(joinedRow)) {
      const balVal = colBalance >= 0 ? parseNairaAmount(row[colBalance]) : 0;
      if (balVal > 0) explicitOpeningBalance = balVal;
      continue;
    }

    const rawDate = row[colDate] ?? '';
    const { date: txDate, time: txTime } = normalizeDate(rawDate);
    if (!txDate) continue; // skip footer/total/blank rows

    const rawValDate = colValueDate >= 0 ? row[colValueDate] : rawDate;
    const valueDate = normalizeDate(rawValDate).date || txDate;

    const narration = String(row[colNarration >= 0 ? colNarration : 1] ?? '').trim();
    if (!narration || /^opening\s+balance|^closing\s+balance|^total\b/i.test(narration)) {
      continue;
    }

    let debit = colDebit >= 0 ? parseNairaAmount(row[colDebit]) : 0;
    let credit = colCredit >= 0 ? parseNairaAmount(row[colCredit]) : 0;

    // Handle single-Amount + Dr/Cr column statements (e.g. some OPay/Moniepoint exports)
    if (colDebit === -1 && colCredit === -1 && colAmount >= 0) {
      const amt = parseNairaAmount(row[colAmount]);
      const typeVal = colType >= 0 ? String(row[colType] ?? '').toUpperCase() : '';
      if (typeVal.includes('DR') || typeVal.includes('DEBIT') || String(row[colAmount]).includes('-')) {
        debit = amt;
      } else {
        credit = amt;
      }
    }

    if (debit === 0 && credit === 0) continue;

    const runningBalance = colBalance >= 0 ? parseNairaAmount(row[colBalance]) : 0;
    const extractedSessionId = extractNipSessionId(narration);
    const extractedReference = extractChannelReference(narration);
    const paymentChannel = detectPaymentChannel(narration, detectedBank);
    const isReversal = debit > 0 && hasReversalKeyword(narration);
    const isBankCharge = debit > 0 && !isReversal && isBankChargeNarration(narration);

    lines.push({
      id: `${options.statementUploadId}_ln_${String(lines.length + 1).padStart(4, '0')}`,
      organizationId: options.organizationId,
      statementUploadId: options.statementUploadId,
      bankName: detectedBank,
      paymentChannel,
      txDate,
      txTime,
      valueDate,
      narration,
      normalizedNarration: normalizeNarration(narration),
      debit,
      credit,
      runningBalance,
      extractedSessionId,
      extractedReference,
      isBankCharge,
      isReversal,
      reversalOfLineId: null,
      claimStatus: isReversal ? 'REVERSED' : isBankCharge ? 'BANK_CHARGE' : 'UNCLAIMED',
      claimedByReceiptId: null,
    });
  }

  const dates = lines.map((l) => l.txDate).sort();
  const periodStart = dates[0] ?? new Date().toISOString().slice(0, 10);
  const periodEnd = dates[dates.length - 1] ?? periodStart;

  return {
    detectedBank,
    periodStart,
    periodEnd,
    fileHash: computeFileHash(options.rawFingerprintSource ?? joinedSample + lines.length),
    lines,
    mathCheck: verifyStatementRunningBalance(lines, explicitOpeningBalance),
  };
}

/**
 * Parses CSV string directly into normalized StatementLines.
 */
export function parseCsvStatement(
  csvText: string,
  options: {
    organizationId: string;
    statementUploadId: string;
    bankFormat?: BankFormat;
  }
): ParsedStatementResult {
  const rawLines = csvText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  const rows = rawLines.map(splitCsvLine);
  return normalizeTabularRows(rows, {
    ...options,
    rawFingerprintSource: csvText,
  });
}

export interface PdfPositionedItem {
  text: string;
  x: number;
  width: number;
}

export interface PdfPositionedRow {
  page: number;
  y: number;
  items: PdfPositionedItem[];
}

const MONEY_TOKEN_REGEX =
  /^(?:(?:CR|DR)\s*)?[+-]?(?:₦|NGN|N(?=\s*\d))?\s*(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}[+-]?(?:\s*(?:CR|DR))?$/i;

const EMBEDDED_MONEY_REGEX =
  /(?:(?:CR|DR)\s+)?[+-]?(?:₦|NGN)?\s*(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}[+-]?(?:\s*(?:CR|DR))?/gi;

export function isMoneyToken(text: string): boolean {
  const trimmed = text.trim().replace(/[()]/g, '');
  if (!trimmed) return false;
  return MONEY_TOKEN_REGEX.test(trimmed);
}

const DATE_LEADING_PATTERNS = [
  /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?/i,
  /^\d{1,2}[-\s/]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-\s/,]+\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?/i,
  /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-\s/]+\d{1,2}(?:st|nd|rd|th)?,?[-\s/]+\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?/i,
  /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?/i,
];

function startsWithDate(text: string): boolean {
  const t = text.trim();
  return DATE_LEADING_PATTERNS.some((rx) => rx.test(t));
}

function stripLeadingDate(text: string): string {
  let out = text.trim();
  for (const rx of DATE_LEADING_PATTERNS) {
    if (rx.test(out)) {
      out = out.replace(rx, '').trim();
      break;
    }
  }
  return out;
}

function extractMoneyAndNarrationFromCell(
  cell: PdfPositionedItem
): {
  textRemainder: string;
  moneyTokens: Array<{ x: number; center: number; raw: string; value: number }>;
} {
  const trimmed = cell.text.trim();
  if (isMoneyToken(trimmed)) {
    return {
      textRemainder: '',
      moneyTokens: [
        {
          x: cell.x,
          center: cell.x + cell.width / 2,
          raw: trimmed,
          value: parseNairaAmount(trimmed),
        },
      ],
    };
  }

  // Handle PDF cells where multiple money amounts or narration + trailing money were merged together
  const matches = Array.from(trimmed.matchAll(EMBEDDED_MONEY_REGEX));
  if (matches.length === 0) {
    return { textRemainder: trimmed, moneyTokens: [] };
  }

  // Only split embedded amounts when they sit at the end of the cell or the cell is predominantly amounts
  const moneyTokens: Array<{ x: number; center: number; raw: string; value: number }> = [];
  let remainder = trimmed;
  const totalLen = Math.max(trimmed.length, 1);

  for (const m of matches) {
    const raw = m[0].trim();
    const startIdx = m.index ?? 0;
    // Skip tiny decimal numbers that look like reference codes unless formatted with currency/commas or near end of cell
    const endIdx = startIdx + m[0].length;
    const isNearEnd = endIdx >= trimmed.length - 18 || matches.length >= 2;
    if (!isNearEnd) continue;

    const estX = cell.x + (startIdx / totalLen) * cell.width;
    const estWidth = (raw.length / totalLen) * cell.width;
    moneyTokens.push({
      x: estX,
      center: estX + estWidth / 2,
      raw,
      value: parseNairaAmount(raw),
    });
    remainder = remainder.replace(m[0], ' ');
  }

  return {
    textRemainder: remainder.replace(/\s+/g, ' ').trim(),
    moneyTokens,
  };
}

/**
 * Pure deterministic parser for PDF bank statements extracted via pdfjs-dist.
 * Reconstructs Debit, Credit, Balance, and multi-line wrapped narrations using column X-coordinates
 * and running-balance deltas—clearing digital Nigerian bank statements locally in milliseconds.
 */
export function parsePdfPositionedRows(
  pdfRows: PdfPositionedRow[],
  options: {
    organizationId: string;
    statementUploadId: string;
    bankFormat?: BankFormat;
    rawFingerprintSource?: string;
  }
): ParsedStatementResult {
  const joinedSample = pdfRows
    .slice(0, 40)
    .map((r) => r.items.map((i) => i.text).join(' '))
    .join('\n');

  const detectedBank: Exclude<BankFormat, 'AUTO'> =
    options.bankFormat && options.bankFormat !== 'AUTO'
      ? options.bankFormat
      : detectBankFormat(joinedSample);

  // 1. Detect X-anchors for Debit, Credit, and Balance columns from header row(s)
  let debitX: number | null = null;
  let creditX: number | null = null;
  let balanceX: number | null = null;

  for (let i = 0; i < Math.min(pdfRows.length, 60); i++) {
    const row = pdfRows[i];
    const rowLower = row.items.map((it) => it.text.toLowerCase()).join(' ');
    const looksLikeHeader =
      (rowLower.includes('date') || rowLower.includes('time')) &&
      (rowLower.includes('debit') ||
        rowLower.includes('credit') ||
        rowLower.includes('withdrawal') ||
        rowLower.includes('deposit') ||
        rowLower.includes('money in') ||
        rowLower.includes('money out') ||
        rowLower.includes('outflow') ||
        rowLower.includes('inflow') ||
        rowLower.includes('balance') ||
        rowLower.includes('amount'));

    if (!looksLikeHeader) continue;

    for (const item of row.items) {
      const lbl = item.text.toLowerCase().trim();
      const center = item.x + item.width / 2;
      if (
        lbl.includes('debit') ||
        lbl.includes('withdrawal') ||
        lbl.includes('money out') ||
        lbl.includes('outflow') ||
        lbl === 'dr'
      ) {
        debitX = center;
      } else if (
        lbl.includes('credit') ||
        lbl.includes('deposit') ||
        lbl.includes('money in') ||
        lbl.includes('inflow') ||
        lbl === 'cr'
      ) {
        creditX = center;
      } else if (lbl.includes('balance') || lbl === 'bal') {
        balanceX = center;
      }
    }
    if (debitX !== null || creditX !== null || balanceX !== null) break;
  }

  // 2. Group visual lines into logical transactions (handling wrapped narrations & S/N leading columns)
  interface PendingTx {
    txDate: string;
    txTime?: string;
    valueDate: string;
    narrationParts: string[];
    moneyItems: Array<{ x: number; center: number; raw: string; value: number }>;
  }

  const transactions: PendingTx[] = [];
  let current: PendingTx | null = null;
  let openingBalance: number | null = null;

  for (const row of pdfRows) {
    if (row.items.length === 0) continue;
    const fullText = row.items.map((i) => i.text).join(' ').trim();
    if (!fullText) continue;

    // Skip repeated page headers / footers
    if (
      /^page\s+\d+\s+of\s+\d+/i.test(fullText) ||
      /^trans(?:action)?\s+(?:date|time)\b/i.test(fullText) ||
      /^(?:s\/n\s+)?date\s+(?:value\s+date|narration|description|particulars|remarks|channel)/i.test(fullText) ||
      /^closing\s+balance\b|^total\s+(?:debit|credit|debits|credits|inflow|outflow)/i.test(fullText)
    ) {
      continue;
    }

    // Capture opening balance if present to aid single-column balance delta classification
    if (/opening\s+balance/i.test(fullText)) {
      const nums: number[] = [];
      for (const it of row.items) {
        const res = extractMoneyAndNarrationFromCell(it);
        for (const mt of res.moneyTokens) nums.push(mt.value);
      }
      if (nums.length > 0) {
        openingBalance = nums[nums.length - 1];
      }
      continue;
    }

    // Allow date in column 0 OR column 1 (e.g. when column 0 is serial number "1", "2" or reference)
    let dateItemIdx = -1;
    if (startsWithDate(row.items[0].text)) {
      dateItemIdx = 0;
    } else if (
      row.items.length >= 2 &&
      row.items[0].text.length <= 16 &&
      startsWithDate(row.items[1].text)
    ) {
      dateItemIdx = 1;
    }

    if (dateItemIdx >= 0) {
      const dateItem = row.items[dateItemIdx];
      const { date: txDate, time: txTime } = normalizeDate(dateItem.text);
      if (txDate) {
        if (current) transactions.push(current);

        let valueDate = txDate;
        let descStartIdx = dateItemIdx + 1;

        // Check if next column is Value Date
        if (row.items.length > descStartIdx + 1 && startsWithDate(row.items[descStartIdx].text)) {
          const valNorm = normalizeDate(row.items[descStartIdx].text);
          if (valNorm.date) {
            valueDate = valNorm.date;
            descStartIdx += 1;
          }
        }

        const narrationParts: string[] = [];
        const moneyItems: PendingTx['moneyItems'] = [];

        // Preserve leading reference if date was in col 1 (ignore plain serial numbers like "1", "2")
        if (dateItemIdx === 1 && !/^\d{1,5}$/.test(row.items[0].text.trim())) {
          narrationParts.push(row.items[0].text.trim());
        }

        // If dateItem itself had trailing narration/money after the date
        const strippedFirst = stripLeadingDate(dateItem.text);
        if (strippedFirst) {
          const split = extractMoneyAndNarrationFromCell({
            text: strippedFirst,
            x: dateItem.x,
            width: dateItem.width,
          });
          if (split.textRemainder && split.textRemainder !== '-' && split.textRemainder !== '--') {
            narrationParts.push(split.textRemainder);
          }
          moneyItems.push(...split.moneyTokens);
        }

        for (let idx = descStartIdx; idx < row.items.length; idx++) {
          const cell = row.items[idx];
          const split = extractMoneyAndNarrationFromCell(cell);
          if (split.moneyTokens.length > 0) {
            moneyItems.push(...split.moneyTokens);
          }
          if (split.textRemainder && split.textRemainder !== '-' && split.textRemainder !== '--') {
            narrationParts.push(split.textRemainder);
          }
        }

        current = {
          txDate,
          txTime,
          valueDate,
          narrationParts,
          moneyItems,
        };
        continue;
      }
    }

    // Continuation line for wrapped narration (or money items on a secondary line)
    if (current) {
      if (
        /generated\s+electronically|confidential|licensed\s+by\s+the\s+central\s+bank|statement\s+of\s+account/i.test(
          fullText
        )
      ) {
        continue;
      }
      for (const cell of row.items) {
        const split = extractMoneyAndNarrationFromCell(cell);
        if (split.moneyTokens.length > 0) {
          current.moneyItems.push(...split.moneyTokens);
        }
        if (split.textRemainder && split.textRemainder !== '-' && split.textRemainder !== '--') {
          current.narrationParts.push(split.textRemainder);
        }
      }
    }
  }
  if (current) transactions.push(current);

  // 3. Classify Debit, Credit, and Running Balance for each transaction
  const lines: StatementLine[] = [];
  let prevBalance: number | null = openingBalance;

  for (const tx of transactions) {
    const narration = tx.narrationParts.join(' ').replace(/\s+/g, ' ').trim();
    if (!narration || /^opening\s+balance|^closing\s+balance|^total\b/i.test(narration)) {
      continue;
    }
    if (tx.moneyItems.length === 0) continue;

    let debit = 0;
    let credit = 0;
    let runningBalance = 0;

    if (debitX !== null && creditX !== null) {
      for (const m of tx.moneyItems) {
        const dDebit = Math.abs(m.center - debitX);
        const dCredit = Math.abs(m.center - creditX);
        const dBal = balanceX !== null ? Math.abs(m.center - balanceX) : Number.POSITIVE_INFINITY;

        if (dBal <= dDebit && dBal <= dCredit) {
          runningBalance = m.value;
        } else if (dDebit <= dCredit) {
          debit = m.value;
        } else {
          credit = m.value;
        }
      }
    } else if (tx.moneyItems.length >= 3) {
      debit = tx.moneyItems[0].value;
      credit = tx.moneyItems[1].value;
      runningBalance = tx.moneyItems[tx.moneyItems.length - 1].value;
    } else if (tx.moneyItems.length === 2) {
      const amtToken = tx.moneyItems[0];
      const balToken = tx.moneyItems[1];
      runningBalance = balToken.value;
      const rawUpper = amtToken.raw.toUpperCase();

      if (
        rawUpper.includes('DR') ||
        rawUpper.startsWith('-') ||
        rawUpper.endsWith('-') ||
        rawUpper.startsWith('(')
      ) {
        debit = amtToken.value;
      } else if (rawUpper.includes('CR') || rawUpper.startsWith('+')) {
        credit = amtToken.value;
      } else if (prevBalance !== null) {
        const delta = Math.round((runningBalance - prevBalance) * 100) / 100;
        if (Math.abs(delta - amtToken.value) <= 1) {
          credit = amtToken.value;
        } else if (Math.abs(delta + amtToken.value) <= 1) {
          debit = amtToken.value;
        } else if (delta < 0) {
          debit = amtToken.value;
        } else {
          credit = amtToken.value;
        }
      } else if (
        hasReversalKeyword(narration) ||
        /\b(dr|debit|charge|fee|levy|vat|stamp\s+duty|withdrawal|pos\s+purchase|transfer\s+to)\b/i.test(narration)
      ) {
        debit = amtToken.value;
      } else {
        credit = amtToken.value;
      }
    } else {
      const amtToken = tx.moneyItems[0];
      const rawUpper = amtToken.raw.toUpperCase();
      if (
        rawUpper.includes('DR') ||
        rawUpper.startsWith('-') ||
        rawUpper.endsWith('-') ||
        hasReversalKeyword(narration) ||
        /\b(debit|withdrawal|charge|fee|levy|stamp\s+duty)\b/i.test(narration)
      ) {
        debit = amtToken.value;
      } else {
        credit = amtToken.value;
      }
    }

    if (runningBalance > 0) {
      prevBalance = runningBalance;
    }

    if (debit === 0 && credit === 0) continue;

    const extractedSessionId = extractNipSessionId(narration);
    const extractedReference = extractChannelReference(narration);
    const paymentChannel = detectPaymentChannel(narration, detectedBank);
    const isReversal = debit > 0 && hasReversalKeyword(narration);
    const isBankCharge = debit > 0 && !isReversal && isBankChargeNarration(narration);

    lines.push({
      id: `${options.statementUploadId}_ln_${String(lines.length + 1).padStart(4, '0')}`,
      organizationId: options.organizationId,
      statementUploadId: options.statementUploadId,
      bankName: detectedBank,
      paymentChannel,
      txDate: tx.txDate,
      txTime: tx.txTime,
      valueDate: tx.valueDate,
      narration,
      normalizedNarration: normalizeNarration(narration),
      debit,
      credit,
      runningBalance,
      extractedSessionId,
      extractedReference,
      isBankCharge,
      isReversal,
      reversalOfLineId: null,
      claimStatus: isReversal ? 'REVERSED' : isBankCharge ? 'BANK_CHARGE' : 'UNCLAIMED',
      claimedByReceiptId: null,
    });
  }

  const dates = lines.map((l) => l.txDate).sort();
  const periodStart = dates[0] ?? new Date().toISOString().slice(0, 10);
  const periodEnd = dates[dates.length - 1] ?? periodStart;

  return {
    detectedBank,
    periodStart,
    periodEnd,
    fileHash: computeFileHash(options.rawFingerprintSource ?? joinedSample + lines.length),
    lines,
    mathCheck: verifyStatementRunningBalance(lines, openingBalance),
  };
}

/**
 * Secondary local line-based PDF text parser for unconventional bank statements where dates
 * appear anywhere on the line (e.g., mid-line timestamps or non-tabular statement layouts).
 */
export function parsePlainTextStatement(
  plainText: string,
  options: {
    organizationId: string;
    statementUploadId: string;
    bankFormat?: BankFormat;
    rawFingerprintSource?: string;
  }
): ParsedStatementResult {
  const detectedBank: Exclude<BankFormat, 'AUTO'> =
    options.bankFormat && options.bankFormat !== 'AUTO'
      ? options.bankFormat
      : detectBankFormat(plainText);

  const rawLines = plainText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s*\|\s*/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const lines: StatementLine[] = [];
  let prevBalance: number | null = null;
  let explicitOpeningBalance: number | null = null;

  for (const rowText of rawLines) {
    if (/opening\s+balance/i.test(rowText)) {
      const m = Array.from(rowText.matchAll(EMBEDDED_MONEY_REGEX));
      if (m.length > 0) {
        const val = parseNairaAmount(m[m.length - 1][0]);
        prevBalance = val;
        if (explicitOpeningBalance === null && val > 0) {
          explicitOpeningBalance = val;
        }
      }
      continue;
    }
    if (
      /^page\s+\d+\s+of\s+\d+/i.test(rowText) ||
      /^closing\s+balance\b|^total\s+(?:debit|credit|debits|credits)/i.test(rowText)
    ) {
      continue;
    }

    const { date: txDate, time: txTime } = normalizeDate(rowText);
    if (!txDate) continue;

    const moneyMatches = Array.from(rowText.matchAll(EMBEDDED_MONEY_REGEX));
    if (moneyMatches.length === 0) continue;

    let narration = rowText;
    for (const m of moneyMatches) {
      narration = narration.replace(m[0], ' ');
    }
    narration = narration
      .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?/gi, ' ')
      .replace(/\b\d{1,2}[-\s/]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-\s/,]+\d{2,4}/gi, ' ')
      .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-\s/]+\d{1,2},?[-\s/]+\d{2,4}/gi, ' ')
      .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!narration || /^opening\s+balance|^closing\s+balance|^total\b/i.test(narration)) {
      continue;
    }

    const vals = moneyMatches.map((m) => ({
      raw: m[0].trim(),
      value: parseNairaAmount(m[0]),
    }));

    let debit = 0;
    let credit = 0;
    let runningBalance = 0;

    if (vals.length >= 3) {
      debit = vals[0].value;
      credit = vals[1].value;
      runningBalance = vals[vals.length - 1].value;
    } else if (vals.length === 2) {
      const amt = vals[0];
      runningBalance = vals[1].value;
      const upper = amt.raw.toUpperCase();
      if (upper.includes('DR') || upper.startsWith('-') || upper.endsWith('-')) {
        debit = amt.value;
      } else if (upper.includes('CR') || upper.startsWith('+')) {
        credit = amt.value;
      } else if (prevBalance !== null) {
        const delta = Math.round((runningBalance - prevBalance) * 100) / 100;
        if (Math.abs(delta - amt.value) <= 1) credit = amt.value;
        else if (Math.abs(delta + amt.value) <= 1) debit = amt.value;
        else if (delta < 0) debit = amt.value;
        else credit = amt.value;
      } else if (hasReversalKeyword(narration) || /\b(debit|withdrawal|charge|fee|levy)\b/i.test(narration)) {
        debit = amt.value;
      } else {
        credit = amt.value;
      }
    } else {
      const amt = vals[0];
      const upper = amt.raw.toUpperCase();
      if (upper.includes('DR') || upper.startsWith('-') || upper.endsWith('-') || hasReversalKeyword(narration)) {
        debit = amt.value;
      } else {
        credit = amt.value;
      }
    }

    if (runningBalance > 0) prevBalance = runningBalance;
    if (debit === 0 && credit === 0) continue;

    const extractedSessionId = extractNipSessionId(narration);
    const extractedReference = extractChannelReference(narration);
    const paymentChannel = detectPaymentChannel(narration, detectedBank);
    const isReversal = debit > 0 && hasReversalKeyword(narration);
    const isBankCharge = debit > 0 && !isReversal && isBankChargeNarration(narration);

    lines.push({
      id: `${options.statementUploadId}_ln_${String(lines.length + 1).padStart(4, '0')}`,
      organizationId: options.organizationId,
      statementUploadId: options.statementUploadId,
      bankName: detectedBank,
      paymentChannel,
      txDate,
      txTime,
      valueDate: txDate,
      narration,
      normalizedNarration: normalizeNarration(narration),
      debit,
      credit,
      runningBalance,
      extractedSessionId,
      extractedReference,
      isBankCharge,
      isReversal,
      reversalOfLineId: null,
      claimStatus: isReversal ? 'REVERSED' : isBankCharge ? 'BANK_CHARGE' : 'UNCLAIMED',
      claimedByReceiptId: null,
    });
  }

  const dates = lines.map((l) => l.txDate).sort();
  const periodStart = dates[0] ?? new Date().toISOString().slice(0, 10);
  const periodEnd = dates[dates.length - 1] ?? periodStart;

  return {
    detectedBank,
    periodStart,
    periodEnd,
    fileHash: computeFileHash(options.rawFingerprintSource ?? plainText.slice(0, 2000) + lines.length),
    lines,
    mathCheck: verifyStatementRunningBalance(lines, explicitOpeningBalance),
  };
}

export interface ParsedTellerClientRow {
  customerName: string;
  paidByName: string;
  paymentChannel: PaymentChannel;
  direction: TransactionDirection;
  officerName?: string;
  category?: string;
  expectedAmount: number;
  transactionDate: string;
  nipSessionId: string;
  referenceCode: string;
}

function normalizeDirectionLabel(raw: string): TransactionDirection {
  const upper = raw.trim().toUpperCase();
  if (/\b(WITHDRAW|WITHDRAWAL|DISBURS|OUTFLOW|PAYOUT|DEBIT|DR|EXPENSE|SALARY|TRANSFER\s+OUT)\b/.test(upper)) {
    return 'WITHDRAWAL';
  }
  return 'DEPOSIT';
}

function normalizeChannelLabel(raw: string): PaymentChannel {
  const upper = raw.trim().toUpperCase();
  if (!upper) return 'BANK_TRANSFER';
  if (
    /\b(CASH|TELLER|OTC|SLIP|LODGEMENT)\b/.test(upper) ||
    upper === 'CASH_DEPOSIT'
  ) {
    return 'CASH_DEPOSIT';
  }
  if (
    /\b(POS|P\.O\.S|TERMINAL|CARD)\b/.test(upper) ||
    upper === 'POS_TERMINAL'
  ) {
    return 'POS_TERMINAL';
  }
  if (
    /\b(FINTECH|OPAY|PALMPAY|MONIEPOINT|KUDA|PAGA|FAIRMONEY|CARBON|VFD)\b/.test(upper) ||
    upper === 'FINTECH_TRANSFER'
  ) {
    return 'FINTECH_TRANSFER';
  }
  return 'BANK_TRANSFER';
}

/**
 * Parses a bulk Teller client transaction log (from CSV or Excel sheet) so companies can upload
 * an entire month's Teller client payments & withdrawals across Bank App, Fintech, Cash Deposit, and POS Terminal.
 */
export function parseTellerClientRows(rows: string[][]): ParsedTellerClientRow[] {
  if (!rows || rows.length === 0) return [];

  let headerIdx = -1;
  let colDate = 0;
  let colCustomer = 1;
  let colPaidBy = -1;
  let colChannel = -1;
  let colDirection = -1;
  let colOfficer = -1;
  let colCategory = -1;
  let colAmount = 2;
  let colSession = -1;
  let colRef = -1;

  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const lower = rows[i].map((c) => String(c ?? '').toLowerCase().trim());
    const hasCustomer = lower.some(
      (c) =>
        c.includes('customer') ||
        c.includes('client') ||
        c.includes('name') ||
        c.includes('depositor') ||
        c.includes('beneficiary')
    );
    const hasAmount = lower.some((c) => c.includes('amount') || c.includes('ngn') || c.includes('value'));
    if (hasCustomer && hasAmount) {
      headerIdx = i;
      colDate = lower.findIndex((c) => c.includes('date'));
      colCustomer = lower.findIndex(
        (c) =>
          c.includes('customer') ||
          c.includes('client') ||
          c.includes('beneficiary') ||
          c === 'name'
      );
      if (colCustomer === -1) colCustomer = lower.findIndex((c) => c.includes('name'));
      colPaidBy = lower.findIndex(
        (c) => c.includes('paid') || c.includes('sender') || c.includes('depositor') || c.includes('agent')
      );
      colChannel = lower.findIndex(
        (c) => c.includes('channel') || c.includes('method') || c.includes('mode')
      );
      if (colChannel === -1) {
        colChannel = lower.findIndex((c) => c === 'type');
      }
      colDirection = lower.findIndex(
        (c) => c.includes('direction') || c.includes('flow') || c.includes('dr/cr') || c.includes('in/out')
      );
      colOfficer = lower.findIndex((c) => c.includes('officer') || c.includes('teller') || c.includes('logged'));
      colCategory = lower.findIndex((c) => c.includes('category') || c.includes('purpose'));
      colAmount = lower.findIndex((c) => c.includes('amount') || c.includes('ngn') || c.includes('value'));
      colSession = lower.findIndex((c) => c.includes('session') || c.includes('nip'));
      colRef = lower.findIndex(
        (c) => c.includes('ref') || c.includes('rrn') || c.includes('slip') || c.includes('terminal') || c.includes('tid')
      );
      break;
    }
  }

  const start = headerIdx >= 0 ? headerIdx + 1 : 0;
  const todayIso = new Date().toISOString().slice(0, 10);
  const parsed: ParsedTellerClientRow[] = [];

  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length < 2) continue;

    const customerName = String(row[colCustomer >= 0 ? colCustomer : 1] ?? '').trim();
    const expectedAmount = parseNairaAmount(row[colAmount >= 0 ? colAmount : 2]);
    if (customerName.length < 2 || expectedAmount <= 0) continue;

    const rawDate = colDate >= 0 ? row[colDate] : '';
    const transactionDate = normalizeDate(rawDate).date || todayIso;
    const paidByName = colPaidBy >= 0 ? String(row[colPaidBy] ?? '').trim() : '';
    const rawChannel = colChannel >= 0 ? String(row[colChannel] ?? '').trim() : '';
    const rawDirection = colDirection >= 0 ? String(row[colDirection] ?? '').trim() : '';
    const rawOfficer = colOfficer >= 0 ? String(row[colOfficer] ?? '').trim() : '';
    const rawCategory = colCategory >= 0 ? String(row[colCategory] ?? '').trim() : '';
    const rawSession = colSession >= 0 ? String(row[colSession] ?? '').trim() : '';
    const rawRef = colRef >= 0 ? String(row[colRef] ?? '').trim() : '';

    const paymentChannel = rawChannel
      ? normalizeChannelLabel(rawChannel)
      : detectPaymentChannel(`${paidByName} ${rawRef} ${rawSession}`);
    const direction: TransactionDirection = rawDirection
      ? normalizeDirectionLabel(rawDirection)
      : 'DEPOSIT';

    parsed.push({
      customerName,
      paidByName,
      paymentChannel,
      direction,
      ...(rawOfficer ? { officerName: rawOfficer } : {}),
      ...(rawCategory ? { category: rawCategory.toUpperCase() } : {}),
      expectedAmount,
      transactionDate,
      nipSessionId: rawSession.replace(/\s+/g, ''),
      referenceCode: rawRef.toUpperCase(),
    });
  }

  return parsed;
}

