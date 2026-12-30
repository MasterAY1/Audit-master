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
} from './parser';
import {
  applyStage2Verdicts,
  checkDuplicateClaim,
  computeAuditStats,
  runStage1Reconciliation,
} from './matcher';
import type { DailyReceipt } from '../types/recon';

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

