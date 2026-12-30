import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server';

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function listenServer(server: http.Server): Promise<{ url: string; port: number }> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
    server.on('error', reject);
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function pollJobUntilDone(baseUrl: string, jobId: string, apiKey: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const resp = await fetch(`${baseUrl}/api/v1/audit/jobs/${jobId}`, {
      headers: { 'X-API-Key': apiKey },
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      status: string;
      aiWarning?: string | null;
      result?: {
        mathCheck: { isBalanced: boolean; brokenRowsCount: number };
        tellerTieOuts: Array<{ isBalanced: boolean; variance: number }>;
        dailySummary: Array<{ date: string; isDayBalanced: boolean }>;
        stats: {
          verifiedCount: number;
          needsReviewCount?: number;
          bankChargesCount?: number;
          unexplainedDebitsCount?: number;
          verifiedWithdrawalsCount?: number;
        };
        receipts: Array<{ id: string; status: string; aiConfidence?: number | null }>;
        aiWarning?: string | null;
      } | null;
    };
    if (body.status === 'completed' || body.status === 'failed') {
      return body;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Job ${jobId} did not complete in time`);
}

test('End-to-end API: health, hashed API key auth, admin CRUD, 202->poll, 403 isolation, 1-at-a-time queue, and offline Ollama fallback', async (t) => {
  const savedEnv = {
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
    OLLAMA_TEXT_MODEL: process.env.OLLAMA_TEXT_MODEL,
    REQUIRE_API_KEY: process.env.REQUIRE_API_KEY,
    AUDIT_ADMIN_KEY: process.env.AUDIT_ADMIN_KEY,
    AUDIT_API_KEY: process.env.AUDIT_API_KEY,
    AI_PROVIDER: process.env.AI_PROVIDER,
    MAX_CONCURRENT_JOBS: process.env.MAX_CONCURRENT_JOBS,
  };

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'koboclear-test-'));

  let currentInFlight = 0;
  let maxInFlight = 0;
  let mockDelayMs = 80;

  const mockOllama = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [{ name: 'qwen2.5:7b' }],
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/api/chat') {
      currentInFlight += 1;
      maxInFlight = Math.max(maxInFlight, currentInFlight);
      try {
        const raw = await readRequestBody(req);
        const parsed = JSON.parse(raw) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = parsed.messages?.find((m) => m.role === 'user')?.content || '';
        await new Promise((r) => setTimeout(r, mockDelayMs));

        const verdicts: Array<Record<string, unknown>> = [];
        if (userMsg.includes('dep_ai_high')) {
          verdicts.push({
            receiptId: 'dep_ai_high',
            direction: 'DEPOSIT',
            verdict: 'VERIFIED',
            matchedCreditLineId: userMsg.match(/"lineId":"([^"]+)"[^}]*ADEBAYO/)?.[1] ?? null,
            matchedLineId: null,
            reversalDebitLineId: null,
            confidence: 92,
            explanation: 'Mock AI verified abbreviated Nigerian name.',
          });
        }
        if (userMsg.includes('dep_ai_low')) {
          verdicts.push({
            receiptId: 'dep_ai_low',
            direction: 'DEPOSIT',
            verdict: 'VERIFIED',
            matchedCreditLineId: userMsg.match(/"lineId":"([^"]+)"[^}]*TUNDE/)?.[1] ?? null,
            matchedLineId: null,
            reversalDebitLineId: null,
            confidence: 68,
            explanation: 'Mock AI tentative match below threshold.',
          });
        }

        // Dynamic fallback lookup by parsing JSON payload embedded in prompt
        const jsonStart = userMsg.indexOf('{');
        if (jsonStart >= 0 && verdicts.length > 0) {
          try {
            const payload = JSON.parse(userMsg.slice(jsonStart)) as {
              candidateCredits?: Array<{ lineId: string; tokenizedNarration: string }>;
            };
            const credits = payload.candidateCredits ?? [];
            for (const v of verdicts) {
              if (v.receiptId === 'dep_ai_high' && !v.matchedCreditLineId) {
                v.matchedCreditLineId =
                  credits.find((c) => c.tokenizedNarration.toUpperCase().includes('ADEB'))?.lineId ??
                  null;
              }
              if (v.receiptId === 'dep_ai_low' && !v.matchedCreditLineId) {
                v.matchedCreditLineId =
                  credits.find((c) => c.tokenizedNarration.toUpperCase().includes('TUND'))?.lineId ??
                  null;
              }
            }
          } catch {
            // ignore
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({ verdicts }),
            },
          })
        );
      } finally {
        currentInFlight -= 1;
      }
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const ollamaListen = await listenServer(mockOllama);

  process.env.AI_PROVIDER = 'ollama';
  process.env.OLLAMA_BASE_URL = ollamaListen.url;
  process.env.OLLAMA_TEXT_MODEL = 'qwen2.5:7b';
  process.env.REQUIRE_API_KEY = 'true';
  process.env.AUDIT_ADMIN_KEY = 'test-admin-secret-xyz';
  delete process.env.AUDIT_API_KEY;
  process.env.MAX_CONCURRENT_JOBS = '1';

  const app = await createApp({
    dataDir: tempDataDir,
    maxConcurrent: 1,
    mountVite: false,
  });
  const apiServer = http.createServer(app);
  const apiListen = await listenServer(apiServer);

  t.after(async () => {
    await closeServer(apiServer);
    await closeServer(mockOllama);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // 1. Health endpoint reflects live mock Ollama status
  const healthResp = await fetch(`${apiListen.url}/api/v1/health`);
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as {
    status: string;
    authMode: string;
    ai: { provider: string; reachable: boolean; textModelReady: boolean };
    queue: { inFlight: number; queued: number; maxConcurrent: number };
  };
  assert.equal(health.status, 'ok');
  assert.equal(health.authMode, 'api_key_required');
  assert.equal(health.ai.provider, 'ollama');
  assert.equal(health.ai.reachable, true);
  assert.equal(health.ai.textModelReady, true);
  assert.equal(health.queue.maxConcurrent, 1);

  // 2. Unauthenticated request blocked with 401
  const unauthResp = await fetch(`${apiListen.url}/api/v1/audit/reconcile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ statementCsv: 'Date,Narration,Debit,Credit,Balance\n' }),
  });
  assert.equal(unauthResp.status, 401);

  // 3. Admin creates keys for Company A, Company B, and a temporary key to revoke
  const createKey = async (companyName: string) => {
    const resp = await fetch(`${apiListen.url}/api/v1/admin/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': 'test-admin-secret-xyz',
      },
      body: JSON.stringify({ companyName }),
    });
    assert.equal(resp.status, 201);
    return (await resp.json()) as { apiKey: string; record: { id: string; companyId: string } };
  };

  const companyA = await createKey('Company A MFB');
  const companyB = await createKey('Company B MFB');
  const tempCompany = await createKey('Temp Revoked MFB');

  assert.ok(companyA.apiKey.startsWith('kc_live_'));

  // GET /admin/keys exposes metadata only — never raw apiKey or keyHash
  const listResp = await fetch(`${apiListen.url}/api/v1/admin/keys`, {
    headers: { 'X-Admin-Key': 'test-admin-secret-xyz' },
  });
  assert.equal(listResp.status, 200);
  const listBody = (await listResp.json()) as { keys: Array<Record<string, unknown>> };
  assert.equal(listBody.keys.length, 3);
  for (const k of listBody.keys) {
    assert.equal('apiKey' in k, false);
    assert.equal('keyHash' in k, false);
  }

  // Revoke temp key and confirm 401
  const revokeResp = await fetch(`${apiListen.url}/api/v1/admin/keys/${tempCompany.record.id}`, {
    method: 'DELETE',
    headers: { 'X-Admin-Key': 'test-admin-secret-xyz' },
  });
  assert.equal(revokeResp.status, 200);

  const revokedTry = await fetch(`${apiListen.url}/api/v1/audit/reconcile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': tempCompany.apiKey,
    },
    body: JSON.stringify({ statementCsv: 'Date,Narration,Debit,Credit,Balance' }),
  });
  assert.equal(revokedTry.status, 401);

  // 4. Company A submits two-way reconciliation job (202 -> poll -> completed)
  const csv = [
    'GUARANTY TRUST BANK PLC',
    'Trans Date,Value Date,Narration,Debit,Credit,Balance',
    '14-Dec-2026,14-Dec-2026,"NIP/CR/CASH DEP BY CO MUSA TELLER SLIP 77112233",0,"50,000.00","150,000.00"',
    '14-Dec-2026,14-Dec-2026,"NIP/CR/ADEB. F. PAYMENT",0,"12,000.00","162,000.00"',
    '14-Dec-2026,14-Dec-2026,"POS/TUND. UNKNOWN REF",0,"8,500.00","170,500.00"',
    '14-Dec-2026,14-Dec-2026,"NIP/DR/BOLA BELLO LOAN DISB 000013261214010101010101010101","30,000.00",0,"140,500.00"',
    '14-Dec-2026,14-Dec-2026,"EMTL STAMP DUTY CHARGE","50.00",0,"140,450.00"',
    '14-Dec-2026,14-Dec-2026,"MYSTERY TRANSFER OUT TO X","15,000.00",0,"125,450.00"',
  ].join('\n');

  const submitA = await fetch(`${apiListen.url}/api/v1/audit/reconcile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': companyA.apiKey,
    },
    body: JSON.stringify({
      bankFormat: 'GTBANK',
      statementCsv: csv,
      tellerDeclarations: [
        {
          officerName: 'CO Musa',
          date: '2026-12-14',
          declaredAppDepositTotal: 70500,
          items: [
            {
              id: 'dep_cash',
              customerName: 'Field Cash',
              paymentChannel: 'CASH_DEPOSIT',
              category: 'CASH_DEPOSIT_SLIP',
              expectedAmount: 50000,
              transactionDate: '2026-12-14',
              referenceCode: '77112233',
            },
            {
              id: 'dep_ai_high',
              customerName: 'Zainab Lawal',
              paymentChannel: 'BANK_TRANSFER',
              expectedAmount: 12000,
              transactionDate: '2026-12-14',
            },
            {
              id: 'dep_ai_low',
              customerName: 'Chidi Obi',
              paymentChannel: 'POS_TERMINAL',
              expectedAmount: 8500,
              transactionDate: '2026-12-14',
            },
          ],
        },
      ],
      dailyWithdrawals: [
        {
          id: 'wdr_1',
          customerName: 'Bola Bello',
          expectedAmount: 30000,
          transactionDate: '2026-12-14',
          nipSessionId: '000013261214010101010101010101',
        },
      ],
    }),
  });
  assert.equal(submitA.status, 202);
  const queuedA = (await submitA.json()) as { jobId: string; status: string };
  assert.equal(queuedA.status, 'queued');

  const doneA = await pollJobUntilDone(apiListen.url, queuedA.jobId, companyA.apiKey);
  assert.equal(doneA.status, 'completed');
  assert.ok(doneA.result);
  assert.equal(doneA.result.mathCheck.isBalanced, true);
  assert.equal(doneA.result.tellerTieOuts[0].isBalanced, true);
  assert.equal(doneA.result.stats.bankChargesCount, 1);
  assert.equal(doneA.result.stats.unexplainedDebitsCount, 1);
  assert.equal(doneA.result.stats.verifiedWithdrawalsCount, 1);
  assert.equal(doneA.result.dailySummary.length, 1);

  const highRec = doneA.result.receipts.find((r) => r.id === 'dep_ai_high')!;
  const lowRec = doneA.result.receipts.find((r) => r.id === 'dep_ai_low')!;
  assert.equal(highRec.status, 'VERIFIED');
  assert.equal(highRec.aiConfidence, 92);
  assert.equal(lowRec.status, 'NEEDS_REVIEW');
  assert.equal(lowRec.aiConfidence, 68);

  // 5. Company B cannot read Company A's job (403)
  const crossRead = await fetch(`${apiListen.url}/api/v1/audit/jobs/${queuedA.jobId}`, {
    headers: { 'X-API-Key': companyB.apiKey },
  });
  assert.equal(crossRead.status, 403);

  // 6. Three concurrent jobs run strictly 1-at-a-time on the GPU queue (maxInFlight === 1)
  maxInFlight = 0;
  mockDelayMs = 80;
  const submitQueueJob = async (idx: number) => {
    const r = await fetch(`${apiListen.url}/api/v1/audit/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': companyA.apiKey,
      },
      body: JSON.stringify({
        statementCsv: csv,
        receipts: [
          {
            id: `dep_ai_high`,
            customerName: `Unmatched ${idx}`,
            expectedAmount: 12000,
            transactionDate: '2026-12-14',
          },
        ],
      }),
    });
    assert.equal(r.status, 202);
    return ((await r.json()) as { jobId: string }).jobId;
  };

  const jobIds = await Promise.all([submitQueueJob(1), submitQueueJob(2), submitQueueJob(3)]);
  const completedJobs = await Promise.all(
    jobIds.map((id) => pollJobUntilDone(apiListen.url, id, companyA.apiKey))
  );
  assert.equal(completedJobs.every((j) => j.status === 'completed'), true);
  assert.equal(maxInFlight, 1, 'Expected GPU queue to strictly serialize Stage 2 LLM calls');

  // 7. Unreachable Ollama still completes with Stage 1 results preserved and aiWarning populated
  const closedPortServer = http.createServer();
  const closedListen = await listenServer(closedPortServer);
  await closeServer(closedPortServer);
  process.env.OLLAMA_BASE_URL = closedListen.url;

  const offlineSubmit = await fetch(`${apiListen.url}/api/v1/audit/reconcile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': companyA.apiKey,
    },
    body: JSON.stringify({
      statementCsv: csv,
      receipts: [
        {
          id: 'dep_cash_stage1',
          customerName: 'Field Cash',
          paymentChannel: 'CASH_DEPOSIT',
          expectedAmount: 50000,
          transactionDate: '2026-12-14',
          referenceCode: '77112233',
        },
        {
          id: 'dep_unmatched_offline',
          customerName: 'Nobody Matches',
          expectedAmount: 9999,
          transactionDate: '2026-12-14',
        },
      ],
    }),
  });
  assert.equal(offlineSubmit.status, 202);
  const offlineJob = await pollJobUntilDone(
    apiListen.url,
    ((await offlineSubmit.json()) as { jobId: string }).jobId,
    companyA.apiKey
  );
  assert.equal(offlineJob.status, 'completed');
  assert.ok(offlineJob.aiWarning && offlineJob.aiWarning.length > 0);
  const stage1Cash = offlineJob.result!.receipts.find((r) => r.id === 'dep_cash_stage1')!;
  assert.equal(stage1Cash.status, 'VERIFIED');
});
