import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import {
  normalizeTabularRows,
  parseCsvStatement,
  parsePlainTextStatement,
} from './src/engine/parser';
import type { BankFormat } from './src/types/recon';
import { createApiKeyStore, createRateLimiter } from './src/server/apiKeyStore';
import {
  checkLlmHealth,
  extractReadableError,
  generateStructuredJson as defaultGenerateStructuredJson,
  getLlmConfig,
  type StructuredJsonRequest,
} from './src/server/llmClient';
import {
  createReconcileWorker,
  type ReconciliationInput,
} from './src/server/reconcileWorker';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 28 * 1024 * 1024; // ~20MB decoded binary
const MAX_EXTRACTED_TEXT_LENGTH = 350_000;
const MAX_PDF_TEXT_CHUNKS = 25;

const RECEIPT_OCR_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    amount: {
      type: 'number',
      description: 'Payment amount in NGN as a plain number.',
    },
    senderName: {
      type: 'string',
      description: 'Sender, depositor, or POS agent/cardholder name on the receipt.',
    },
    customerHint: {
      type: 'string',
      description: 'Client/customer name in narration/remark/account title if present, else empty string.',
    },
    transactionDate: {
      type: 'string',
      description: 'Transaction date formatted as YYYY-MM-DD.',
    },
    direction: {
      type: 'string',
      enum: ['DEPOSIT', 'WITHDRAWAL'],
      description: 'DEPOSIT for incoming payment proof, WITHDRAWAL for payout/disbursement debit.',
    },
    paymentChannel: {
      type: 'string',
      enum: ['BANK_TRANSFER', 'FINTECH_TRANSFER', 'CASH_DEPOSIT', 'POS_TERMINAL'],
    },
    nipSessionId: {
      type: 'string',
      description: 'Exact 30-digit NIP Session ID if present, else empty string.',
    },
    referenceCode: {
      type: 'string',
      description: 'POS RRN/STAN/Terminal ID or Cash Deposit Slip/Teller Ref if present, else empty string.',
    },
    bankName: {
      type: 'string',
      description: 'Originating bank, fintech app, or POS provider name.',
    },
    confidence: {
      type: 'integer',
      description: 'Extraction confidence score from 0 to 100.',
    },
    rawSummary: {
      type: 'string',
      description: 'One-sentence verification note summarizing what was read.',
    },
  },
  required: [
    'amount',
    'senderName',
    'customerHint',
    'transactionDate',
    'paymentChannel',
    'nipSessionId',
    'referenceCode',
    'bankName',
    'confidence',
    'rawSummary',
  ],
};

const PDF_STATEMENT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    detectedBank: {
      type: 'string',
      enum: ['GTBANK', 'ZENITH', 'ACCESS', 'OPAY', 'MONIEPOINT', 'UBA', 'GENERIC'],
    },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          txDate: { type: 'string' },
          valueDate: { type: 'string' },
          narration: { type: 'string' },
          debit: { type: 'number' },
          credit: { type: 'number' },
          runningBalance: { type: 'number' },
        },
        required: ['txDate', 'narration', 'debit', 'credit'],
      },
    },
  },
  required: ['detectedBank', 'rows'],
};

function splitTextIntoChunks(
  text: string,
  maxChunkChars = 14_000,
  maxChunks = MAX_PDF_TEXT_CHUNKS
): string[] {
  if (text.length <= maxChunkChars) return [text];
  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (current.length + line.length + 1 > maxChunkChars && current.length > 0) {
      chunks.push(current);
      if (chunks.length >= maxChunks) break;
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current && chunks.length < maxChunks) {
    chunks.push(current);
  }
  return chunks;
}

function countSubmittedReceipts(body: ReconciliationInput): number {
  const base =
    (Array.isArray(body.receipts) ? body.receipts.length : 0) +
    (Array.isArray(body.dailyDeposits) ? body.dailyDeposits.length : 0) +
    (Array.isArray(body.dailyWithdrawals) ? body.dailyWithdrawals.length : 0);
  const tellerItems = Array.isArray(body.tellerDeclarations)
    ? body.tellerDeclarations.reduce(
        (acc, d) => acc + (Array.isArray(d?.items) ? d.items.length : 0),
        0
      )
    : 0;
  return base + tellerItems;
}

export interface CreateAppOptions {
  dataDir?: string;
  maxConcurrent?: number;
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  llmGenerate?: <T>(req: StructuredJsonRequest) => Promise<T>;
  llmHealthCheck?: typeof checkLlmHealth;
  mountVite?: boolean;
}

export async function createApp(options?: CreateAppOptions) {
  const app = express();
  const keyStore = createApiKeyStore(options?.dataDir);
  const llmGenerate = options?.llmGenerate ?? defaultGenerateStructuredJson;
  const llmHealthCheck = options?.llmHealthCheck ?? checkLlmHealth;
  const worker = createReconcileWorker({
    dataDir: options?.dataDir,
    maxConcurrent: options?.maxConcurrent,
    llmGenerate,
  });

  const rateLimiter = createRateLimiter({
    windowMs: options?.rateLimitWindowMs ?? 60_000,
    maxRequests:
      options?.rateLimitMaxRequests ?? (Number(process.env.API_RATE_LIMIT_PER_MIN) || 60),
  });

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use('/api', express.json({ limit: '32mb' }));

  // Public Health Endpoint (live local LLM check + queue depth + auth mode)
  app.get('/api/v1/health', async (_req, res) => {
    const llm = await llmHealthCheck();
    const queue = worker.getQueueStatus();
    res.json({
      status: 'ok',
      service: 'koboclear-recon-api',
      authMode: keyStore.isAuthRequired() ? 'api_key_required' : 'open_local_dev',
      aiConfigured: llm.reachable,
      ai: llm,
      queue,
      timestamp: new Date().toISOString(),
    });
  });

  // Admin API Key Management (protected by X-Admin-Key)
  app.post('/api/v1/admin/keys', keyStore.requireAdminKey, (req, res) => {
    try {
      const { companyName, companyId } = req.body ?? {};
      if (typeof companyName !== 'string' || !companyName.trim()) {
        res.status(400).json({ error: 'companyName is required.' });
        return;
      }
      const created = keyStore.createApiKey(
        companyName,
        typeof companyId === 'string' && companyId.trim() ? companyId.trim() : undefined
      );
      res.status(201).json(created);
    } catch (error: unknown) {
      res.status(400).json({
        error: extractReadableError(error, 'Failed to create API key.'),
      });
    }
  });

  app.get('/api/v1/admin/keys', keyStore.requireAdminKey, (_req, res) => {
    res.json({ keys: keyStore.listApiKeys() });
  });

  app.delete('/api/v1/admin/keys/:id', keyStore.requireAdminKey, (req, res) => {
    const revoked = keyStore.revokeApiKey(String(req.params.id || ''));
    if (!revoked) {
      res.status(404).json({ error: 'API key not found.' });
      return;
    }
    res.json({ revoked });
  });

  // Shared protected client API guard
  const clientGuards = [keyStore.requireApiKey, rateLimiter];

  // Deterministic Statement Parser (CSV, tabular rows, or PDF plain text — no 4-chunk cap)
  app.post('/api/v1/parse-statement', ...clientGuards, (req, res) => {
    try {
      const {
        csvText,
        statementCsv,
        rows,
        statementRows,
        extractedText,
        plainText,
        bankFormat,
        organizationId,
        statementUploadId,
      } = req.body ?? {};

      const orgId =
        typeof organizationId === 'string' && organizationId.trim()
          ? organizationId.trim()
          : req.apiClient?.companyId || 'default_org';
      const uploadId =
        typeof statementUploadId === 'string' && statementUploadId.trim()
          ? statementUploadId.trim()
          : `upl_${Date.now()}`;
      const formatHint = (typeof bankFormat === 'string' ? bankFormat : 'AUTO') as BankFormat;

      const csv = typeof csvText === 'string' ? csvText : typeof statementCsv === 'string' ? statementCsv : '';
      const tabRows = Array.isArray(rows) ? rows : Array.isArray(statementRows) ? statementRows : null;
      const text =
        typeof extractedText === 'string'
          ? extractedText
          : typeof plainText === 'string'
          ? plainText
          : '';

      let parsed;
      if (csv.trim()) {
        parsed = parseCsvStatement(csv, {
          organizationId: orgId,
          statementUploadId: uploadId,
          bankFormat: formatHint,
        });
      } else if (tabRows && tabRows.length > 0) {
        parsed = normalizeTabularRows(tabRows as string[][], {
          organizationId: orgId,
          statementUploadId: uploadId,
          bankFormat: formatHint,
        });
      } else if (text.trim()) {
        if (text.length > MAX_EXTRACTED_TEXT_LENGTH) {
          res.status(413).json({
            error: 'Extracted statement text exceeds maximum supported size (350,000 chars).',
          });
          return;
        }
        parsed = parsePlainTextStatement(text, {
          organizationId: orgId,
          statementUploadId: uploadId,
          bankFormat: formatHint,
        });
      } else {
        res.status(400).json({
          error: 'Provide statementCsv/csvText, statementRows/rows, or extractedText/plainText.',
        });
        return;
      }

      res.json({
        detectedBank: parsed.detectedBank,
        periodStart: parsed.periodStart,
        periodEnd: parsed.periodEnd,
        fileHash: parsed.fileHash,
        mathCheck: parsed.mathCheck,
        lines: parsed.lines,
      });
    } catch (error: unknown) {
      res.status(400).json({
        error: extractReadableError(error, 'Failed to parse bank statement.'),
      });
    }
  });

  // Receipt / Teller OCR (shared handler for /parse-receipt and /receipts/ocr)
  const handleReceiptOcr: express.RequestHandler = async (req, res) => {
    try {
      const { imageBase64, mimeType } = req.body ?? {};
      if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
        res.status(400).json({ error: 'Missing imageBase64 payload.' });
        return;
      }
      if (imageBase64.length > MAX_BASE64_LENGTH) {
        res.status(413).json({ error: 'Receipt image exceeds 20MB upload limit.' });
        return;
      }
      const safeMime =
        typeof mimeType === 'string' && ALLOWED_IMAGE_MIMES.has(mimeType)
          ? mimeType
          : 'image/jpeg';

      const parsed = await llmGenerate<Record<string, unknown>>({
        useVision: true,
        imageBase64,
        imageMimeType: safeMime,
        jsonSchema: RECEIPT_OCR_SCHEMA,
        userPrompt:
          'Extract Nigerian customer payment proof details from this image — it may be a commercial bank app transfer screenshot (GTBank, Zenith, Access, UBA, FirstBank, Wema, Fidelity), a fintech transfer screenshot (OPay, PalmPay, Moniepoint, Kuda, Paga), a bank counter cash deposit slip, a disbursement payout slip, or a POS terminal receipt printout. ' +
          'Classify direction as DEPOSIT (incoming payment) or WITHDRAWAL (payout/disbursement debit). ' +
          'Classify paymentChannel strictly as one of: BANK_TRANSFER, FINTECH_TRANSFER, CASH_DEPOSIT, or POS_TERMINAL. ' +
          'Pay extreme attention to reading every single digit of any 30-digit NIP Session ID without inventing digits. ' +
          'For POS receipts or cash deposit slips, also extract referenceCode (RRN, STAN, Terminal ID, or Teller/Deposit Slip Number). ' +
          'Return transactionDate in YYYY-MM-DD format, amount as a plain number (no currency symbols or commas), senderName (depositor/cardholder/sender), ' +
          'customerHint from the narration/remark/depositor details if a client name appears, and bankName.',
      });

      res.json(parsed);
    } catch (error: unknown) {
      console.error('OCR extraction failed:', error);
      res.status(502).json({
        error: extractReadableError(
          error,
          'Failed to extract receipt details via local AI OCR.'
        ),
      });
    }
  };

  app.post('/api/v1/receipts/ocr', ...clientGuards, handleReceiptOcr);
  app.post('/api/v1/parse-receipt', ...clientGuards, handleReceiptOcr);

  // PDF Statement AI Fallback Parser (chunks up to 25 chunks / 350k chars instead of 4)
  app.post('/api/v1/statements/parse-pdf', ...clientGuards, async (req, res) => {
    try {
      const { pdfBase64, extractedText, imageBase64, imagesBase64, mimeType, bankFormat } =
        req.body ?? {};
      const hasText = typeof extractedText === 'string' && extractedText.trim().length > 0;
      const hasPdf = typeof pdfBase64 === 'string' && pdfBase64.trim().length > 0;
      const pageImages: string[] = Array.isArray(imagesBase64)
        ? imagesBase64.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
        : typeof imageBase64 === 'string' && imageBase64.trim()
        ? [imageBase64]
        : [];

      if (!hasText && !hasPdf && pageImages.length === 0) {
        res.status(400).json({
          error: 'Missing PDF content payload (extractedText, imagesBase64, or pdfBase64).',
        });
        return;
      }
      if (hasText && extractedText.length > MAX_EXTRACTED_TEXT_LENGTH) {
        res.status(413).json({
          error:
            'Extracted PDF text exceeds 350,000 characters. Please upload a CSV/Excel export or split the statement by week.',
        });
        return;
      }
      if (hasPdf && pdfBase64.length > MAX_BASE64_LENGTH) {
        res.status(413).json({
          error:
            'Scanned PDF statement exceeds the 20MB upload limit. Export as CSV/Excel or upload a smaller date range.',
        });
        return;
      }

      const instructions =
        `Extract every transaction row from this Nigerian bank statement (hint format: ${String(bankFormat || 'AUTO')}). ` +
        'Ignore bank headers, footers, page numbers, and opening/closing summary rows. ' +
        'Preserve full narrations including any 30-digit NIP Session IDs and reversal markers (RVSL/, AUTO-REV). ' +
        'Normalize dates to YYYY-MM-DD and debit/credit/runningBalance to numeric values (0 when empty).';

      if (hasText) {
        const chunks = splitTextIntoChunks(extractedText as string, 14_000, MAX_PDF_TEXT_CHUNKS);
        let detectedBank = 'GENERIC';
        const rows: unknown[] = [];

        // Run sequentially so local 8GB VRAM Ollama handles large monthly statements smoothly
        for (const chunk of chunks) {
          const parsed = await llmGenerate<{ detectedBank?: string; rows?: unknown[] }>({
            useVision: false,
            jsonSchema: PDF_STATEMENT_SCHEMA,
            userPrompt: `${instructions}\n\nStatement text extracted from PDF:\n${chunk}`,
          });
          if (detectedBank === 'GENERIC' && parsed?.detectedBank && parsed.detectedBank !== 'GENERIC') {
            detectedBank = parsed.detectedBank;
          }
          if (Array.isArray(parsed?.rows)) {
            rows.push(...parsed.rows);
          }
        }

        res.json({ detectedBank, rows, chunksProcessed: chunks.length });
        return;
      }

      if (pageImages.length > 0) {
        const safeMime =
          typeof mimeType === 'string' && ALLOWED_IMAGE_MIMES.has(mimeType)
            ? mimeType
            : 'image/png';
        let detectedBank = 'GENERIC';
        const rows: unknown[] = [];
        for (const img of pageImages.slice(0, MAX_PDF_TEXT_CHUNKS)) {
          const parsed = await llmGenerate<{ detectedBank?: string; rows?: unknown[] }>({
            useVision: true,
            imageBase64: img,
            imageMimeType: safeMime,
            jsonSchema: PDF_STATEMENT_SCHEMA,
            userPrompt: instructions,
          });
          if (detectedBank === 'GENERIC' && parsed?.detectedBank && parsed.detectedBank !== 'GENERIC') {
            detectedBank = parsed.detectedBank;
          }
          if (Array.isArray(parsed?.rows)) {
            rows.push(...parsed.rows);
          }
        }
        res.json({ detectedBank, rows, pagesProcessed: Math.min(pageImages.length, MAX_PDF_TEXT_CHUNKS) });
        return;
      }

      const llmConfig = getLlmConfig();
      if (llmConfig.provider === 'gemini') {
        const parsed = await llmGenerate<{ detectedBank?: string; rows?: unknown[] }>({
          useVision: true,
          imageBase64: pdfBase64 as string,
          imageMimeType: 'application/pdf',
          jsonSchema: PDF_STATEMENT_SCHEMA,
          userPrompt: instructions,
        });
        res.json(parsed);
        return;
      }

      res.status(400).json({
        error:
          'Local Ollama vision models require page images (imagesBase64) or extractedText rather than raw PDF bytes. Upload a text-based PDF, CSV/Excel export, or render scanned pages to PNG/JPEG.',
      });
    } catch (error: unknown) {
      console.error('PDF statement parsing failed:', error);
      res.status(502).json({
        error: extractReadableError(error, 'Failed to parse PDF bank statement.'),
      });
    }
  });

  // Main Two-Way Reconciliation Job Submission Endpoint
  app.post('/api/v1/audit/reconcile', ...clientGuards, async (req, res) => {
    try {
      const body = (req.body ?? {}) as ReconciliationInput;
      const hasStatement =
        (Array.isArray(body.statementLines) && body.statementLines.length > 0) ||
        (typeof body.statementCsv === 'string' && body.statementCsv.trim().length > 0) ||
        (Array.isArray(body.statementRows) && body.statementRows.length > 0);

      if (!hasStatement) {
        res.status(400).json({
          error: 'Provide statementLines, statementCsv, or statementRows to run reconciliation.',
        });
        return;
      }

      const companyId = req.apiClient?.companyId || 'local_dev';
      const companyName = req.apiClient?.companyName || 'Local Dev Workspace';
      const queued = worker.enqueueReconciliationJob(body, companyId, companyName);

      const totalReceipts = countSubmittedReceipts(body);
      if (body.sync === true && totalReceipts <= 50) {
        const report = await queued.completion;
        res.json({
          jobId: queued.jobId,
          status: 'completed',
          ...report,
        });
        return;
      }

      res.status(202).json({
        jobId: queued.jobId,
        status: queued.status,
        queuePosition: queued.queuePosition,
        pollUrl: `/api/v1/audit/jobs/${queued.jobId}`,
      });
    } catch (error: unknown) {
      res.status(500).json({
        error: extractReadableError(error, 'Failed to queue reconciliation job.'),
      });
    }
  });

  // Poll Reconciliation Job (strict companyId isolation)
  app.get('/api/v1/audit/jobs/:jobId', ...clientGuards, (req, res) => {
    const job = worker.getJob(String(req.params.jobId || ''));
    if (!job) {
      res.status(404).json({ error: 'Reconciliation job not found.' });
      return;
    }
    const requesterCompanyId = req.apiClient?.companyId || 'local_dev';
    if (job.companyId !== requesterCompanyId) {
      res.status(403).json({ error: 'Forbidden: job belongs to another company workspace.' });
      return;
    }
    res.json(job);
  });

  // Stage 2 AI fuzzy narration & silent reversal matching (internally chunked to 25 items per GPU call)
  app.post('/api/v1/reconcile/stage2', ...clientGuards, async (req, res) => {
    try {
      const { unmatchedReceipts, candidateCredits, candidateDebits, batchSize } = req.body ?? {};
      if (!Array.isArray(unmatchedReceipts) || !Array.isArray(candidateCredits)) {
        res.status(400).json({ error: 'Invalid Stage 2 reconciliation payload.' });
        return;
      }

      if (unmatchedReceipts.length === 0) {
        res.json({ verdicts: [], batchesRun: 0, aiWarning: null });
        return;
      }

      const out = await worker.runStage2Chunked({
        unmatchedReceipts,
        candidateCredits,
        candidateDebits: Array.isArray(candidateDebits) ? candidateDebits : [],
        batchSize: typeof batchSize === 'number' ? batchSize : 25,
      });

      res.json({
        verdicts: out.verdicts,
        batchesRun: out.batchesRun,
        aiWarning: out.aiWarning,
      });
    } catch (error: unknown) {
      console.error('Stage 2 AI reconciliation failed:', error);
      res.status(502).json({
        error: extractReadableError(error, 'Stage 2 AI reconciliation request failed.'),
      });
    }
  });

  // Always return JSON for unknown /api routes (never fall through to HTML SPA)
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Always return JSON for /api errors (including 413 Payload Too Large and 400 malformed JSON)
  app.use(
    '/api',
    (
      err: { status?: number; statusCode?: number; type?: string; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
        res.status(413).json({
          error:
            'Upload payload is too large for server processing. Please upload a smaller PDF or a CSV/Excel export.',
        });
        return;
      }
      if (err?.type === 'entity.parse.failed' || err?.status === 400 || err?.statusCode === 400) {
        res.status(400).json({ error: 'Malformed JSON request body.' });
        return;
      }
      console.error('Unhandled /api error:', err);
      res.status(err?.status || err?.statusCode || 500).json({
        error: err?.message || 'Internal API error.',
      });
    }
  );

  // Mount Vite middleware in development or serve built dist in production
  const shouldMountFrontend = options?.mountVite !== false;
  if (shouldMountFrontend) {
    if (process.env.NODE_ENV !== 'production') {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(__dirname, 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  return app;
}

async function startServer() {
  const app = await createApp();
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    const llm = getLlmConfig();
    console.log(
      `KoboClear Recon server running on http://0.0.0.0:${PORT} (AI: ${llm.provider} -> ${llm.baseUrl}, text=${llm.textModel}, vision=${llm.visionModel})`
    );
  });
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
