import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPaymentChannel,
  extractChannelReference,
  extractNipSessionId,
  normalizeDate,
  parseCsvStatement,
  parseNairaAmount,
  parsePdfPositionedRows,
  parsePlainTextStatement,
  parseTellerClientRows,
  tokenizeForAI,
  verifyStatementRunningBalance,
  isBankChargeNarration,
} from './parser';
import {
  applyStage2Verdicts,
  buildChunkedStage2Payloads,
  checkDuplicateClaim,
  computeAuditStats,
  computeDailyVarianceSummary,
  computeTellerTieOuts,
  runStage1Reconciliation,
} from './matcher';
import { sanitizeSpreadsheetCell } from '../utils/exportAudit';
import type { DailyReceipt, StatementLine } from '../types/recon';

test('parses Nigerian Naira formats and date formats cleanly', () => {
  assert.equal(parseNairaAmount('₦15,500.00'), 15500);
  assert.equal(parseNairaAmount('NGN 4,950.50'), 4950.5);
  assert.equal(parseNairaAmount(''), 0);

  assert.equal(normalizeDate('14-Dec-2026 08:14 AM').date, '2026-12-14');
  assert.equal(normalizeDate('14-Dec-2026 08:14 AM').time, '08:14 AM');
  assert.equal(normalizeDate('13/12/2026').date, '2026-12-13');
});

test('extracts 30-digit NIP Session IDs and strips PII for CBN/NDPC AI compliance', () => {
  const narration =
    'NIP/CR/ADENUGA AYOMIDE ACCT 0123456789 PHONE 08031234567 SESS 000013261214094218000491827364';
  assert.equal(extractNipSessionId(narration), '000013261214094218000491827364');

  const safe = tokenizeForAI(narration);
  assert.equal(safe.includes('0123456789'), false);
  assert.equal(safe.includes('08031234567'), false);
  assert.equal(safe.includes('[REDACTED_ACCT]'), true);
  assert.equal(safe.includes('[REDACTED_PHONE]'), true);
  assert.equal(safe.includes('[NIP_REF_827364]'), true);
});

test('Stage 1 matches exact NIP Session IDs across POS third-party transfers and flags silent Tuesday reversals', () => {
  const csv = [
    'GUARANTY TRUST BANK PLC — STATEMENT OF ACCOUNT',
    'Trans Date,Value Date,Narration,Debit,Credit,Balance',
    '14-Dec-2026 09:42 AM,14-Dec-2026,"NIP/CR/CHUKWUEMEKA OKAFOR POS/000013261214094218000491827364",0,"15,500.00","1,250,000.00"',
    '13-Dec-2026 11:20 AM,13-Dec-2026,"NIP/CR/ADENUGA AYOMIDE/000014261213112000112233445566",0,"5,000.00","1,234,500.00"',
    '14-Dec-2026 08:14 AM,14-Dec-2026,"RVSL/NIP/ADENUGA AYOMIDE/000014261213112000112233445566","5,000.00",0,"1,229,500.00"',
    '14-Dec-2026 10:05 AM,14-Dec-2026,"NIP/CR/UNCLAIMED DEPOSIT FROM BOLA",0,"12,000.00","1,241,500.00"',
  ].join('\n');

  const parsed = parseCsvStatement(csv, {
    organizationId: 'org_apex',
    statementUploadId: 'upl_01',
  });

  assert.equal(parsed.detectedBank, 'GTBANK');
  assert.equal(parsed.lines.length, 4);

  const receipts: DailyReceipt[] = [
    {
      id: 'rec_pos',
      organizationId: 'org_apex',
      branchId: 'br_vi',
      loggedByUserId: 'usr_1',
      loggedByName: 'Tunde Bakare',
      customerName: 'Adenuga Ayomide',
      paidByName: 'Chukwuemeka Okafor POS',
      expectedAmount: 15500,
      transactionDate: '2026-12-14',
      nipSessionId: '000013261214094218000491827364',
      status: 'PENDING',
      createdAt: '2026-12-14T09:50:00Z',
    },
    {
      id: 'rec_rev',
      organizationId: 'org_apex',
      branchId: 'br_vi',
      loggedByUserId: 'usr_1',
      loggedByName: 'Tunde Bakare',
      customerName: 'Adenuga Ayomide',
      expectedAmount: 5000,
      transactionDate: '2026-12-13',
      status: 'PENDING',
      createdAt: '2026-12-13T11:30:00Z',
    },
    {
      id: 'rec_missing',
      organizationId: 'org_apex',
      branchId: 'br_vi',
      loggedByUserId: 'usr_2',
      loggedByName: 'Kemi Adeyemi',
      customerName: 'Ibrahim Musa',
      expectedAmount: 8000,
      transactionDate: '2026-12-14',
      status: 'PENDING',
      createdAt: '2026-12-14T12:00:00Z',
    },
  ];

  const stage1 = runStage1Reconciliation(receipts, parsed.lines);
  const posResult = stage1.receipts.find((r) => r.id === 'rec_pos')!;
  const revResult = stage1.receipts.find((r) => r.id === 'rec_rev')!;
  const missResult = stage1.receipts.find((r) => r.id === 'rec_missing')!;

  assert.equal(posResult.status, 'VERIFIED');
  assert.equal(posResult.aiConfidence, 100);
  assert.equal(revResult.status, 'REVERSED');
  assert.ok(revResult.reversalDebitLineId, 'Expected silent reversal debit line to be linked');
  assert.equal(missResult.status, 'UNVERIFIED');

  const stats = computeAuditStats(stage1.receipts, stage1.lines);
  assert.equal(stats.verifiedCount, 1);
  assert.equal(stats.verifiedValue, 15500);
  assert.equal(stats.reversedCount, 1);
  assert.equal(stats.reversedValue, 5000);
  assert.equal(stats.unverifiedCount, 1);
  assert.equal(stats.unclaimedCount, 1);
  assert.equal(stats.unclaimedValue, 12000);
});

test('Duplicate Claim Blocker stops reuse of locked NIP Session IDs and credit lines', () => {
  const existing: DailyReceipt[] = [
    {
      id: 'rec_1',
      organizationId: 'org_apex',
      branchId: 'br_vi',
      loggedByUserId: 'usr_1',
      loggedByName: 'Tunde Bakare',
      customerName: 'Folake Balogun',
      expectedAmount: 5000,
      transactionDate: '2026-12-14',
      nipSessionId: '000013261214094218000491827364',
      matchedStatementLineId: 'upl_01_ln_0001',
      status: 'VERIFIED',
      createdAt: '2026-12-14T09:50:00Z',
    },
  ];

  const dupBySession = checkDuplicateClaim(
    { nipSessionId: '000013261214094218000491827364' },
    existing
  );
  assert.equal(dupBySession.isDuplicate, true);
  assert.equal(dupBySession.existingCustomerName, 'Folake Balogun');

  const dupByLine = checkDuplicateClaim(
    { matchedStatementLineId: 'upl_01_ln_0001' },
    existing
  );
  assert.equal(dupByLine.isDuplicate, true);

  // Stage 2 merger also rejects AI double-claiming an already-locked credit line
  const merged = applyStage2Verdicts(
    {
      receipts: [
        ...existing,
        {
          id: 'rec_2',
          organizationId: 'org_apex',
          branchId: 'br_vi',
          loggedByUserId: 'usr_2',
          loggedByName: 'Kemi Adeyemi',
          customerName: 'Second Customer',
          expectedAmount: 5000,
          transactionDate: '2026-12-14',
          status: 'UNVERIFIED',
          createdAt: '2026-12-14T10:15:00Z',
        },
      ],
      lines: [
        {
          id: 'upl_01_ln_0001',
          organizationId: 'org_apex',
          statementUploadId: 'upl_01',
          bankName: 'GTBANK',
          txDate: '2026-12-14',
          valueDate: '2026-12-14',
          narration: 'NIP/CR/FOLAKE BALOGUN',
          normalizedNarration: 'folake balogun',
          debit: 0,
          credit: 5000,
          runningBalance: 100000,
          isReversal: false,
          claimStatus: 'CLAIMED',
          claimedByReceiptId: 'rec_1',
        },
      ],
      stage1ClearedIds: ['rec_1'],
      unmatchedReceiptIds: ['rec_2'],
      unclaimedCreditLineIds: [],
    },
    [
      {
        receiptId: 'rec_2',
        verdict: 'VERIFIED',
        matchedCreditLineId: 'upl_01_ln_0001',
        reversalDebitLineId: null,
        confidence: 88,
        explanation: 'Attempted duplicate claim',
      },
    ]
  );

  const rec2 = merged.receipts.find((r) => r.id === 'rec_2')!;
  assert.equal(rec2.status, 'UNVERIFIED');
  assert.ok(rec2.aiExplanation?.includes('Blocked potential duplicate claim'));
});

test('parsePdfPositionedRows extracts multi-line narrations, NIP Session IDs, and reversals from PDF coordinates', () => {
  const pdfRows = [
    {
      page: 1,
      y: 780,
      items: [{ text: 'ZENITH BANK PLC — ACCOUNT STATEMENT', x: 40, width: 220 }],
    },
    {
      page: 1,
      y: 740,
      items: [
        { text: 'Date', x: 40, width: 35 },
        { text: 'Description', x: 115, width: 80 },
        { text: 'Debit', x: 375, width: 40 },
        { text: 'Credit', x: 445, width: 40 },
        { text: 'Balance', x: 515, width: 50 },
      ],
    },
    {
      page: 1,
      y: 715,
      items: [
        { text: '14-Dec-2026', x: 40, width: 65 },
        { text: 'NIP/CR/ADENUGA AYOMIDE', x: 115, width: 160 },
        { text: '15,500.00', x: 442, width: 50 },
        { text: '1,215,500.00', x: 512, width: 65 },
      ],
    },
    {
      // Wrapped continuation line carrying the 30-digit NIP Session ID
      page: 1,
      y: 702,
      items: [{ text: 'SESS 000013261214094218000491827364', x: 115, width: 190 }],
    },
    {
      page: 1,
      y: 682,
      items: [
        { text: '15-Dec-2026', x: 40, width: 65 },
        { text: 'RVSL/NIP/ADENUGA AYOMIDE', x: 115, width: 170 },
        { text: '15,500.00', x: 372, width: 50 },
        { text: '1,200,000.00', x: 512, width: 65 },
      ],
    },
    {
      page: 1,
      y: 40,
      items: [{ text: 'Page 1 of 1', x: 260, width: 60 }],
    },
  ];

  const parsed = parsePdfPositionedRows(pdfRows, {
    organizationId: 'org_test',
    statementUploadId: 'upl_pdf_01',
  });

  assert.equal(parsed.detectedBank, 'ZENITH');
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.lines[0].credit, 15500);
  assert.equal(parsed.lines[0].debit, 0);
  assert.equal(parsed.lines[0].extractedSessionId, '000013261214094218000491827364');
  assert.equal(parsed.lines[0].runningBalance, 1215500);
  assert.equal(parsed.lines[1].debit, 15500);
  assert.equal(parsed.lines[1].credit, 0);
  assert.equal(parsed.lines[1].isReversal, true);
});

test('handles OPay/Moniepoint MMM DD YYYY dates, S/N leading columns, and plain-text fallback statements', () => {
  assert.equal(normalizeDate('Dec 14, 2026 09:42:18').date, '2026-12-14');
  assert.equal(normalizeDate('14.12.2026').date, '2026-12-14');

  // S/N leading column + MMM DD, YYYY + glued narration/amount
  const moniepointRows = [
    {
      page: 1,
      y: 780,
      items: [{ text: 'MONIEPOINT MFB ACCOUNT STATEMENT', x: 40, width: 220 }],
    },
    {
      page: 1,
      y: 740,
      items: [
        { text: 'S/N', x: 30, width: 20 },
        { text: 'Date', x: 60, width: 60 },
        { text: 'Narration', x: 140, width: 160 },
        { text: 'Amount', x: 360, width: 60 },
        { text: 'Balance', x: 450, width: 60 },
      ],
    },
    {
      page: 1,
      y: 715,
      items: [
        { text: '1', x: 30, width: 10 },
        { text: 'Dec 14, 2026 09:42:18', x: 60, width: 85 },
        { text: 'NIP/CR/FOLAKE BALOGUN +20,000.00', x: 140, width: 240 },
        { text: '120,000.00', x: 450, width: 55 },
      ],
    },
    {
      page: 1,
      y: 690,
      items: [
        { text: '2', x: 30, width: 10 },
        { text: 'Dec 15, 2026 08:10:00', x: 60, width: 85 },
        { text: 'RVSL/FOLAKE BALOGUN -20,000.00', x: 140, width: 240 },
        { text: '100,000.00', x: 450, width: 55 },
      ],
    },
  ];

  const parsedPos = parsePdfPositionedRows(moniepointRows, {
    organizationId: 'org_mp',
    statementUploadId: 'upl_mp_01',
  });
  assert.equal(parsedPos.detectedBank, 'MONIEPOINT');
  assert.equal(parsedPos.lines.length, 2);
  assert.equal(parsedPos.lines[0].credit, 20000);
  assert.equal(parsedPos.lines[1].debit, 20000);
  assert.equal(parsedPos.lines[1].isReversal, true);

  // Secondary plain-text fallback for mid-line dates
  const messyText = [
    'OPAY DIGITAL SERVICES STATEMENT',
    'Opening Balance 50,000.00',
    'TXN-88412 | Transfer from Adenuga Ayomide | Dec 14, 2026 | +15,000.00 | 65,000.00',
    'TXN-88499 | AUTO-REV Transfer Adenuga Ayomide | Dec 15, 2026 | -15,000.00 | 50,000.00',
  ].join('\n');

  const parsedPlain = parsePlainTextStatement(messyText, {
    organizationId: 'org_opay',
    statementUploadId: 'upl_opay_01',
  });
  assert.equal(parsedPlain.detectedBank, 'OPAY');
  assert.equal(parsedPlain.lines.length, 2);
  assert.equal(parsedPlain.lines[0].credit, 15000);
  assert.equal(parsedPlain.lines[1].debit, 15000);
  assert.equal(parsedPlain.lines[1].isReversal, true);
});

test('detects all 4 Nigerian payment channels, extracts POS RRN / Cash Slip refs, and reconciles Teller bulk imports', () => {
  assert.equal(
    detectPaymentChannel('NIP/CR/GTB/CHIDI OKAFOR 000013261214094218000491827364', 'GTBANK'),
    'BANK_TRANSFER'
  );
  assert.equal(
    detectPaymentChannel('OPAY/TRF/FROM AMINA BELLO TO MFB COLLECTION', 'GTBANK'),
    'FINTECH_TRANSFER'
  );
  assert.equal(
    detectPaymentChannel('CASH DEP BY BALOGUN MUSA TELLER SLIP 99812044 IKEJA', 'ZENITH'),
    'CASH_DEPOSIT'
  );
  assert.equal(
    detectPaymentChannel('POS TERMINAL SETTLEMENT TID 20581192 RRN 435109882711 MERCHANT', 'ACCESS'),
    'POS_TERMINAL'
  );

  assert.equal(
    extractChannelReference('POS TERMINAL SETTLEMENT RRN 435109882711'),
    '435109882711'
  );
  assert.equal(
    extractChannelReference('CASH DEP TELLER SLIP 99812044 BY MUSA'),
    '99812044'
  );

  // Monthly statement CSV containing all 4 payment channels
  const monthlyCsv = [
    'ZENITH BANK PLC — MONTHLY STATEMENT OF ACCOUNT',
    'Trans Date,Value Date,Narration,Debit,Credit,Balance',
    '02-Dec-2026,02-Dec-2026,"NIP/CR/GTB/ADEBAYO FEMI 000013261202094218000491827111",0,"25,000.00","525,000.00"',
    '05-Dec-2026,05-Dec-2026,"OPAY/TRF/CHINEDU OKEKE 000017261205141100000112233445",0,"18,500.00","543,500.00"',
    '10-Dec-2026,10-Dec-2026,"CASH DEP BY GRACE DANJUMA TELLER SLIP 99812044",0,"40,000.00","583,500.00"',
    '15-Dec-2026,15-Dec-2026,"MONIEPOINT POS SETTLEMENT TID 20581192 RRN 435109882711 SULEIMAN",0,"32,000.00","615,500.00"',
  ].join('\n');

  const parsed = parseCsvStatement(monthlyCsv, {
    organizationId: 'org_multi',
    statementUploadId: 'upl_dec',
  });

  assert.equal(parsed.lines.length, 4);
  assert.equal(parsed.lines[0].paymentChannel, 'BANK_TRANSFER');
  assert.equal(parsed.lines[1].paymentChannel, 'FINTECH_TRANSFER');
  assert.equal(parsed.lines[2].paymentChannel, 'CASH_DEPOSIT');
  assert.equal(parsed.lines[2].extractedReference, '99812044');
  assert.equal(parsed.lines[3].paymentChannel, 'POS_TERMINAL');
  assert.equal(parsed.lines[3].extractedReference, '435109882711');

  // Bulk Teller client sheet rows across all 4 channels (including T+1 POS settlement date)
  const tellerRows = parseTellerClientRows([
    ['Date', 'Client Name', 'Paid By', 'Channel', 'Amount', 'NIP Session ID', 'Reference Code'],
    ['2026-12-02', 'Adebayo Femi', '', 'Bank Transfer', '25000', '000013261202094218000491827111', ''],
    ['2026-12-05', 'Chinedu Okeke', 'OPay Wallet', 'Fintech', '18500', '000017261205141100000112233445', ''],
    ['2026-12-10', 'Grace Danjuma', 'Grace Danjuma', 'Cash Deposit', '40000', '', '99812044'],
    ['2026-12-14', 'Suleiman Musa', 'Shop POS', 'POS Terminal', '32000', '', '435109882711'],
  ]);

  assert.equal(tellerRows.length, 4);
  assert.equal(tellerRows[2].paymentChannel, 'CASH_DEPOSIT');
  assert.equal(tellerRows[3].paymentChannel, 'POS_TERMINAL');

  const receipts: DailyReceipt[] = tellerRows.map((row, idx) => ({
    id: `rec_m_${idx}`,
    organizationId: 'org_multi',
    branchId: 'br_hq',
    loggedByUserId: 'usr_teller',
    loggedByName: 'Teller Desk',
    customerName: row.customerName,
    paidByName: row.paidByName,
    paymentChannel: row.paymentChannel,
    expectedAmount: row.expectedAmount,
    transactionDate: row.transactionDate,
    nipSessionId: row.nipSessionId,
    referenceCode: row.referenceCode,
    status: 'PENDING',
    createdAt: '2026-12-16T09:00:00Z',
  }));

  const stage1 = runStage1Reconciliation(receipts, parsed.lines);
  assert.equal(
    stage1.receipts.every((r) => r.status === 'VERIFIED'),
    true,
    'All 4 channels (Bank Transfer, Fintech, Cash Deposit slip ref, POS Terminal RRN with T+1 settlement) should verify in Stage 1'
  );

  // Duplicate blocker also stops reusing a POS RRN or Cash Deposit Slip Ref
  const dupRef = checkDuplicateClaim({ referenceCode: '99812044' }, stage1.receipts);
  assert.equal(dupRef.isDuplicate, true);
  assert.equal(dupRef.existingCustomerName, 'Grace Danjuma');
});

test('verifyStatementRunningBalance validates ASC, DESC, and tampered statement rows in integer kobo', () => {
  const mkLine = (
    id: string,
    txDate: string,
    debit: number,
    credit: number,
    runningBalance: number,
    narration = 'TX'
  ): StatementLine => ({
    id,
    organizationId: 'org_math',
    statementUploadId: 'upl_m',
    bankName: 'GTBANK',
    txDate,
    valueDate: txDate,
    narration,
    normalizedNarration: narration.toLowerCase(),
    debit,
    credit,
    runningBalance,
    isReversal: false,
    claimStatus: 'UNCLAIMED',
  });

  // Balanced ASC: 100k -> +25k = 125k -> -50 = 124950 -> -10k = 114950
  const ascCheck = verifyStatementRunningBalance([
    mkLine('l1', '2026-12-01', 0, 25000, 125000),
    mkLine('l2', '2026-12-01', 50, 0, 124950),
    mkLine('l3', '2026-12-02', 10000, 0, 114950),
  ]);
  assert.equal(ascCheck.order, 'ASC');
  assert.equal(ascCheck.isBalanced, true);
  assert.equal(ascCheck.brokenRowsCount, 0);
  assert.equal(ascCheck.openingBalance, 100000);
  assert.equal(ascCheck.closingBalance, 114950);

  // Balanced DESC (newest first)
  const descCheck = verifyStatementRunningBalance([
    mkLine('l3', '2026-12-02', 10000, 0, 114950),
    mkLine('l2', '2026-12-01', 50, 0, 124950),
    mkLine('l1', '2026-12-01', 0, 25000, 125000),
  ]);
  assert.equal(descCheck.order, 'DESC');
  assert.equal(descCheck.isBalanced, true);
  assert.equal(descCheck.brokenRowsCount, 0);

  // Broken middle row (actual balance tampered by 5000 NGN)
  const tamperedCheck = verifyStatementRunningBalance([
    mkLine('l1', '2026-12-01', 0, 25000, 125000),
    mkLine('l2', '2026-12-01', 50, 0, 119950, 'TAMPERED ROW'),
    mkLine('l3', '2026-12-02', 10000, 0, 109950),
  ]);
  assert.equal(tamperedCheck.isBalanced, false);
  assert.equal(tamperedCheck.brokenRowsCount, 1);
  assert.equal(tamperedCheck.anomalies[0].lineId, 'l2');
  assert.equal(tamperedCheck.anomalies[0].variance, -5000);
});

test('two-way Stage 1 matches deposits and withdrawals, buckets bank charges, and flags unexplained debits', () => {
  assert.equal(isBankChargeNarration('FGN EMTL STAMP DUTY LEVY'), true);
  assert.equal(isBankChargeNarration('SMS ALERT CHARGE DEC 2026'), true);
  assert.equal(isBankChargeNarration('RVSL/NIP CHARGEBACK'), false);

  const csv = [
    'ZENITH BANK PLC',
    'Trans Date,Value Date,Narration,Debit,Credit,Balance',
    '14-Dec-2026,14-Dec-2026,"NIP/CR/ADA OKAFOR 000013261214010000000000000001",0,"25,000.00","125,000.00"',
    '14-Dec-2026,14-Dec-2026,"NIP/DR/BOLA BELLO LOAN DISB 000013261214020000000000000002","40,000.00",0,"85,000.00"',
    '14-Dec-2026,14-Dec-2026,"EMTL STAMP DUTY LEVY","50.00",0,"84,950.00"',
    '14-Dec-2026,14-Dec-2026,"UNAUTHORIZED TRANSFER TO STRANGER","12,000.00",0,"72,950.00"',
  ].join('\n');

  const parsed = parseCsvStatement(csv, {
    organizationId: 'org_2way',
    statementUploadId: 'upl_2way',
  });
  assert.equal(parsed.mathCheck?.isBalanced, true);

  const receipts: DailyReceipt[] = [
    {
      id: 'dep_1',
      organizationId: 'org_2way',
      branchId: 'br_1',
      loggedByUserId: 'u1',
      loggedByName: 'CO Musa',
      customerName: 'Ada Okafor',
      direction: 'DEPOSIT',
      expectedAmount: 25000,
      transactionDate: '2026-12-14',
      nipSessionId: '000013261214010000000000000001',
      status: 'PENDING',
      createdAt: '2026-12-14T09:00:00Z',
    },
    {
      id: 'wdr_1',
      organizationId: 'org_2way',
      branchId: 'br_1',
      loggedByUserId: 'u1',
      loggedByName: 'BM',
      customerName: 'Bola Bello',
      direction: 'WITHDRAWAL',
      expectedAmount: 40000,
      transactionDate: '2026-12-14',
      nipSessionId: '000013261214020000000000000002',
      status: 'PENDING',
      createdAt: '2026-12-14T10:00:00Z',
    },
  ];

  const stage1 = runStage1Reconciliation(receipts, parsed.lines);
  assert.equal(stage1.receipts.find((r) => r.id === 'dep_1')?.status, 'VERIFIED');
  assert.equal(stage1.receipts.find((r) => r.id === 'wdr_1')?.status, 'VERIFIED');
  assert.equal(stage1.lines[1].claimStatus, 'CLAIMED_DEBIT');
  assert.equal(stage1.lines[2].claimStatus, 'BANK_CHARGE');
  assert.equal(stage1.lines[3].claimStatus, 'UNEXPLAINED_DEBIT');

  const stats = computeAuditStats(stage1.receipts, stage1.lines);
  assert.equal(stats.verifiedWithdrawalsCount, 1);
  assert.equal(stats.verifiedWithdrawalsValue, 40000);
  assert.equal(stats.bankChargesCount, 1);
  assert.equal(stats.bankChargesValue, 50);
  assert.equal(stats.unexplainedDebitsCount, 1);
  assert.equal(stats.unexplainedDebitsValue, 12000);

  const summary = computeDailyVarianceSummary(stage1.receipts, stage1.lines);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].bankCharges, 50);
  assert.equal(summary[0].unexplainedDebitsCount, 1);
  assert.equal(summary[0].isDayBalanced, false);
});

test('computeTellerTieOuts verifies itemized client transfers + cash deposit slips against app total', () => {
  const mkRec = (
    id: string,
    amount: number,
    channel: DailyReceipt['paymentChannel'],
    category?: string
  ): DailyReceipt => ({
    id,
    organizationId: 'org_t',
    branchId: 'br_1',
    loggedByUserId: 'co1',
    loggedByName: 'CO Musa',
    customerName: `Client ${id}`,
    paymentChannel: channel,
    category,
    expectedAmount: amount,
    transactionDate: '2026-12-14',
    status: 'PENDING',
    createdAt: '2026-12-14T16:00:00Z',
  });

  const tieOuts = computeTellerTieOuts([
    {
      officerName: 'CO Musa',
      date: '2026-12-14',
      declaredAppDepositTotal: 75000,
      items: [
        mkRec('t1', 15000, 'BANK_TRANSFER'),
        mkRec('t2', 10000, 'FINTECH_TRANSFER'),
        mkRec('c1', 50000, 'CASH_DEPOSIT', 'CASH_DEPOSIT_SLIP'),
      ],
    },
    {
      officerName: 'CO Kemi',
      date: '2026-12-14',
      declaredAppDepositTotal: 60000,
      items: [
        mkRec('t3', 20000, 'BANK_TRANSFER'),
        mkRec('c2', 35000, 'CASH_DEPOSIT', 'CASH_DEPOSIT_SLIP'),
      ],
    },
  ]);

  assert.equal(tieOuts[0].isBalanced, true);
  assert.equal(tieOuts[0].transfersTotal, 25000);
  assert.equal(tieOuts[0].cashSlipsTotal, 50000);
  assert.equal(tieOuts[0].variance, 0);

  assert.equal(tieOuts[1].isBalanced, false);
  assert.equal(tieOuts[1].itemizedTotal, 55000);
  assert.equal(tieOuts[1].variance, -5000);
});

test('computeDailyVarianceSummary distinguishes a balanced day from a day with missing deposits', () => {
  const mkLine = (id: string, txDate: string, credit: number): StatementLine => ({
    id,
    organizationId: 'org_dv',
    statementUploadId: 'upl_dv',
    bankName: 'GTBANK',
    txDate,
    valueDate: txDate,
    narration: 'DEP',
    normalizedNarration: 'dep',
    debit: 0,
    credit,
    runningBalance: credit,
    isReversal: false,
    claimStatus: 'CLAIMED',
  });
  const mkRec = (id: string, date: string, amt: number, status: DailyReceipt['status']): DailyReceipt => ({
    id,
    organizationId: 'org_dv',
    branchId: 'br_1',
    loggedByUserId: 'u1',
    loggedByName: 'CO',
    customerName: 'Test',
    expectedAmount: amt,
    transactionDate: date,
    status,
    createdAt: `${date}T10:00:00Z`,
  });

  const summary = computeDailyVarianceSummary(
    [mkRec('r1', '2026-12-10', 20000, 'VERIFIED'), mkRec('r2', '2026-12-11', 15000, 'UNVERIFIED')],
    [mkLine('l1', '2026-12-10', 20000)]
  );

  assert.equal(summary[0].date, '2026-12-10');
  assert.equal(summary[0].isDayBalanced, true);
  assert.equal(summary[1].date, '2026-12-11');
  assert.equal(summary[1].isDayBalanced, false);
  assert.equal(summary[1].depositVariance, -15000);
  assert.equal(summary[1].unverifiedCount, 1);
});

test('buildChunkedStage2Payloads splits >25 unmatched receipts with +-3-day windowing and PII redaction', () => {
  const unmatchedReceipts: DailyReceipt[] = Array.from({ length: 30 }, (_, idx) => ({
    id: `rec_u_${idx}`,
    organizationId: 'org_c',
    branchId: 'br_1',
    loggedByUserId: 'u1',
    loggedByName: 'CO',
    customerName: `Client ${idx}`,
    expectedAmount: 10000 + idx,
    transactionDate: idx < 15 ? '2026-12-01' : '2026-12-20',
    nipSessionId: `00001326120109421800049182${String(idx).padStart(4, '0')}`,
    status: 'UNVERIFIED',
    createdAt: '2026-12-01T10:00:00Z',
  }));

  const lines: StatementLine[] = [
    {
      id: 'ln_near_early',
      organizationId: 'org_c',
      statementUploadId: 'upl_c',
      bankName: 'GTBANK',
      txDate: '2026-12-02',
      valueDate: '2026-12-02',
      narration: 'NIP FROM 08031234567 ACCT 0123456789',
      normalizedNarration: 'nip from',
      debit: 0,
      credit: 10000,
      runningBalance: 10000,
      isReversal: false,
      claimStatus: 'UNCLAIMED',
    },
    {
      id: 'ln_near_late',
      organizationId: 'org_c',
      statementUploadId: 'upl_c',
      bankName: 'GTBANK',
      txDate: '2026-12-21',
      valueDate: '2026-12-21',
      narration: 'NIP LATE DEPOSIT',
      normalizedNarration: 'nip late deposit',
      debit: 0,
      credit: 10025,
      runningBalance: 20025,
      isReversal: false,
      claimStatus: 'UNCLAIMED',
    },
  ];

  const batches = buildChunkedStage2Payloads(
    {
      receipts: unmatchedReceipts,
      lines,
      stage1ClearedIds: [],
      unmatchedReceiptIds: unmatchedReceipts.map((r) => r.id),
      unclaimedCreditLineIds: lines.map((l) => l.id),
    },
    { batchSize: 15, dayWindow: 3 }
  );

  assert.equal(batches.length, 2);
  assert.equal(batches[0].candidateCredits.length, 1);
  assert.equal(batches[0].candidateCredits[0].lineId, 'ln_near_early');
  assert.equal(
    batches[0].candidateCredits[0].tokenizedNarration.includes('08031234567'),
    false
  );
  assert.equal(batches[1].candidateCredits.length, 1);
  assert.equal(batches[1].candidateCredits[0].lineId, 'ln_near_late');
});

test('applyStage2Verdicts gates low confidence to NEEDS_REVIEW and blocks duplicate claims on both deposits and withdrawals', () => {
  const stage1 = {
    receipts: [
      {
        id: 'dep_hi',
        organizationId: 'org_g',
        branchId: 'br_1',
        loggedByUserId: 'u1',
        loggedByName: 'CO',
        customerName: 'A',
        direction: 'DEPOSIT' as const,
        expectedAmount: 5000,
        transactionDate: '2026-12-14',
        status: 'UNVERIFIED' as const,
        createdAt: '2026-12-14T09:00:00Z',
      },
      {
        id: 'dep_dup',
        organizationId: 'org_g',
        branchId: 'br_1',
        loggedByUserId: 'u1',
        loggedByName: 'CO',
        customerName: 'B',
        direction: 'DEPOSIT' as const,
        expectedAmount: 5000,
        transactionDate: '2026-12-14',
        status: 'UNVERIFIED' as const,
        createdAt: '2026-12-14T09:00:00Z',
      },
      {
        id: 'wdr_low',
        organizationId: 'org_g',
        branchId: 'br_1',
        loggedByUserId: 'u1',
        loggedByName: 'BM',
        customerName: 'C',
        direction: 'WITHDRAWAL' as const,
        expectedAmount: 8000,
        transactionDate: '2026-12-14',
        status: 'UNVERIFIED' as const,
        createdAt: '2026-12-14T09:00:00Z',
      },
      {
        id: 'wdr_dup',
        organizationId: 'org_g',
        branchId: 'br_1',
        loggedByUserId: 'u1',
        loggedByName: 'BM',
        customerName: 'D',
        direction: 'WITHDRAWAL' as const,
        expectedAmount: 8000,
        transactionDate: '2026-12-14',
        status: 'UNVERIFIED' as const,
        createdAt: '2026-12-14T09:00:00Z',
      },
    ],
    lines: [
      {
        id: 'cr_1',
        organizationId: 'org_g',
        statementUploadId: 'upl_g',
        bankName: 'GTBANK' as const,
        txDate: '2026-12-14',
        valueDate: '2026-12-14',
        narration: 'CR 1',
        normalizedNarration: 'cr 1',
        debit: 0,
        credit: 5000,
        runningBalance: 5000,
        isReversal: false,
        claimStatus: 'UNCLAIMED' as const,
      },
      {
        id: 'dr_1',
        organizationId: 'org_g',
        statementUploadId: 'upl_g',
        bankName: 'GTBANK' as const,
        txDate: '2026-12-14',
        valueDate: '2026-12-14',
        narration: 'DR DISB',
        normalizedNarration: 'dr disb',
        debit: 8000,
        credit: 0,
        runningBalance: 2000,
        isReversal: false,
        claimStatus: 'UNEXPLAINED_DEBIT' as const,
      },
    ],
    stage1ClearedIds: [],
    unmatchedReceiptIds: ['dep_hi', 'dep_dup', 'wdr_low', 'wdr_dup'],
    unclaimedCreditLineIds: ['cr_1'],
  };

  const merged = applyStage2Verdicts(
    stage1,
    [
      {
        receiptId: 'dep_hi',
        direction: 'DEPOSIT',
        verdict: 'VERIFIED',
        matchedCreditLineId: 'cr_1',
        reversalDebitLineId: null,
        confidence: 90,
        explanation: 'High confidence deposit',
      },
      {
        receiptId: 'dep_dup',
        direction: 'DEPOSIT',
        verdict: 'VERIFIED',
        matchedCreditLineId: 'cr_1',
        reversalDebitLineId: null,
        confidence: 95,
        explanation: 'Duplicate credit attempt',
      },
      {
        receiptId: 'wdr_low',
        direction: 'WITHDRAWAL',
        verdict: 'VERIFIED',
        matchedCreditLineId: null,
        matchedLineId: 'dr_1',
        reversalDebitLineId: null,
        confidence: 72,
        explanation: 'Tentative withdrawal match',
      },
      {
        receiptId: 'wdr_dup',
        direction: 'WITHDRAWAL',
        verdict: 'VERIFIED',
        matchedCreditLineId: null,
        matchedLineId: 'dr_1',
        reversalDebitLineId: null,
        confidence: 96,
        explanation: 'Duplicate debit attempt',
      },
    ],
    { minAutoVerifyConfidence: 85 }
  );

  assert.equal(merged.receipts.find((r) => r.id === 'dep_hi')?.status, 'VERIFIED');
  assert.equal(merged.receipts.find((r) => r.id === 'dep_dup')?.status, 'UNVERIFIED');
  assert.ok(merged.receipts.find((r) => r.id === 'dep_dup')?.aiExplanation?.includes('Blocked potential duplicate claim'));
  assert.equal(merged.receipts.find((r) => r.id === 'wdr_low')?.status, 'NEEDS_REVIEW');
  assert.equal(merged.receipts.find((r) => r.id === 'wdr_dup')?.status, 'UNVERIFIED');
  assert.equal(merged.lines.find((l) => l.id === 'dr_1')?.claimStatus, 'CLAIMED_DEBIT');
});

test('sanitizeSpreadsheetCell escapes dangerous Excel formula prefixes while leaving normal text intact', () => {
  assert.equal(sanitizeSpreadsheetCell('=SUM(A1:A10)'), "'=SUM(A1:A10)");
  assert.equal(sanitizeSpreadsheetCell('+12345'), "'+12345");
  assert.equal(sanitizeSpreadsheetCell('-12345'), "'-12345");
  assert.equal(sanitizeSpreadsheetCell('@cmd|calc'), "'@cmd|calc");
  assert.equal(sanitizeSpreadsheetCell('\tsecret'), "'\tsecret");
  assert.equal(sanitizeSpreadsheetCell('Ada Okafor'), 'Ada Okafor');
  assert.equal(sanitizeSpreadsheetCell(25000), 25000);
});


