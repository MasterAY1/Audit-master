import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 28 * 1024 * 1024; // ~20MB decoded binary
const MAX_EXTRACTED_TEXT_LENGTH = 350_000;

const PRIMARY_MODEL = 'gemini-4-hydrogen';
const FALLBACK_MODEL = 'gemini-3.5-flash-lite';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please configure it in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function extractReadableError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('{') && trimmed.includes('"message"')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: string };
        message?: string;
      };
      const inner = parsed.error?.message || parsed.message;
      if (inner) return inner;
    } catch {
      // Fall through to raw message
    }
  }
  return trimmed;
}

function isTransientAiError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  return (
    text.includes('503') ||
    text.includes('429') ||
    text.includes('unavailable') ||
    text.includes('high demand') ||
    text.includes('overloaded') ||
    text.includes('resource_exhausted') ||
    text.includes('deadline')
  );
}

function withServerTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function splitTextIntoChunks(text: string, maxChunkChars = 14_000, maxChunks = 4): string[] {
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

async function generateWithFallback(
  ai: GoogleGenAI,
  request: {
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
    config?: Parameters<GoogleGenAI['models']['generateContent']>[0]['config'];
    preferFastLite?: boolean;
    timeoutMs?: number;
  }
) {
  const timeoutMs = request.timeoutMs ?? 38_000;
  const firstModel = request.preferFastLite ? FALLBACK_MODEL : PRIMARY_MODEL;
  const secondModel = request.preferFastLite ? PRIMARY_MODEL : FALLBACK_MODEL;

  const buildConfig = (model: string) => {
    const cfg = request.config ? { ...request.config } : {};
    if (model === PRIMARY_MODEL) {
      cfg.thinkingConfig = {
        thinkingLevel: request.preferFastLite ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
      };
    } else {
      delete cfg.thinkingConfig;
    }
    return cfg;
  };

  try {
    return await withServerTimeout(
      ai.models.generateContent({
        model: firstModel,
        contents: request.contents,
        config: buildConfig(firstModel),
      }),
      timeoutMs,
      'AI generation'
    );
  } catch (firstErr: unknown) {
    if (!isTransientAiError(firstErr)) {
      throw firstErr;
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    return await withServerTimeout(
      ai.models.generateContent({
        model: secondModel,
        contents: request.contents,
        config: buildConfig(secondModel),
      }),
      timeoutMs,
      'AI fallback generation'
    );
  }
}

async function startServer() {
  const app = express();
  app.use('/api', express.json({ limit: '32mb' }));

  // Health check endpoint
  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'koboclear-recon-api',
      aiConfigured: Boolean(process.env.GEMINI_API_KEY),
      timestamp: new Date().toISOString(),
    });
  });

  // POST /api/v1/receipts/ocr — Extract Amount, Sender Name, Date, and 30-digit NIP Session ID from Nigerian transfer screenshot
  app.post('/api/v1/receipts/ocr', async (req, res) => {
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

      const ai = getGeminiClient();
      const response = await generateWithFallback(ai, {
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: safeMime,
                data: imageBase64.replace(/^data:image\/\w+;base64,/, ''),
              },
            },
            {
              text:
                'Extract Nigerian customer payment proof details from this image — it may be a commercial bank app transfer screenshot (GTBank, Zenith, Access, UBA, FirstBank, Wema, Fidelity), a fintech transfer screenshot (OPay, PalmPay, Moniepoint, Kuda, Paga), a bank counter cash deposit slip, or a POS terminal receipt printout. ' +
                'Classify paymentChannel strictly as one of: BANK_TRANSFER, FINTECH_TRANSFER, CASH_DEPOSIT, or POS_TERMINAL. ' +
                'Pay extreme attention to reading every single digit of any 30-digit NIP Session ID without inventing digits. ' +
                'For POS receipts or cash deposit slips, also extract referenceCode (RRN, STAN, Terminal ID, or Teller/Deposit Slip Number). ' +
                'Return transactionDate in YYYY-MM-DD format, amount as a plain number (no currency symbols or commas), senderName (depositor/cardholder/sender), ' +
                'customerHint from the narration/remark/depositor details if a client name appears, and bankName.',
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              amount: {
                type: Type.NUMBER,
                description: 'Payment amount in NGN as a number.',
              },
              senderName: {
                type: Type.STRING,
                description: 'Sender, depositor, or POS agent/cardholder name on the receipt.',
              },
              customerHint: {
                type: Type.STRING,
                description: 'Client/customer name mentioned in narration/remark/account title if present, else empty string.',
              },
              transactionDate: {
                type: Type.STRING,
                description: 'Transaction date formatted as YYYY-MM-DD.',
              },
              paymentChannel: {
                type: Type.STRING,
                description: 'Must be one of BANK_TRANSFER, FINTECH_TRANSFER, CASH_DEPOSIT, POS_TERMINAL.',
              },
              nipSessionId: {
                type: Type.STRING,
                description: 'Exact 30-digit NIP Session ID if present, else empty string.',
              },
              referenceCode: {
                type: Type.STRING,
                description: 'POS RRN/STAN/Terminal ID or Cash Deposit Slip/Teller Ref if present, else empty string.',
              },
              bankName: {
                type: Type.STRING,
                description: 'Originating bank, fintech app, or POS provider name (e.g., OPay, GTBank, Moniepoint POS, Zenith Cash Deposit).',
              },
              confidence: {
                type: Type.INTEGER,
                description: 'Extraction confidence score from 0 to 100.',
              },
              rawSummary: {
                type: Type.STRING,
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
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json(parsed);
    } catch (error: unknown) {
      console.error('OCR extraction failed:', error);
      const message = extractReadableError(
        error,
        'Failed to extract receipt details via AI OCR.'
      );
      res.status(502).json({ error: message });
    }
  });

  // POST /api/v1/statements/parse-pdf — Extract structured bank statement table from compact PDF text or scanned PDF binary
  app.post('/api/v1/statements/parse-pdf', async (req, res) => {
    try {
      const { pdfBase64, extractedText, bankFormat } = req.body ?? {};
      const hasText = typeof extractedText === 'string' && extractedText.trim().length > 0;
      const hasPdf = typeof pdfBase64 === 'string' && pdfBase64.trim().length > 0;

      if (!hasText && !hasPdf) {
        res.status(400).json({ error: 'Missing PDF content payload (extractedText or pdfBase64).' });
        return;
      }
      if (hasText && extractedText.length > MAX_EXTRACTED_TEXT_LENGTH) {
        res.status(413).json({
          error: 'Extracted PDF text is too large for a single AI pass. Please upload a CSV/Excel export or split the statement by week.',
        });
        return;
      }
      if (hasPdf && pdfBase64.length > MAX_BASE64_LENGTH) {
        res.status(413).json({
          error: 'Scanned PDF statement exceeds the 20MB upload limit. Export as CSV/Excel or upload a smaller date range.',
        });
        return;
      }

      const ai = getGeminiClient();
      const instructions =
        `Extract every transaction row from this Nigerian bank statement (hint format: ${String(bankFormat || 'AUTO')}). ` +
        'Ignore bank headers, footers, page numbers, and opening/closing summary rows. ' +
        'Preserve full narrations including any 30-digit NIP Session IDs and reversal markers (RVSL/, AUTO-REV). ' +
        'Normalize dates to YYYY-MM-DD and debit/credit/runningBalance to numeric values (0 when empty).';

      const pdfSchema = {
        type: Type.OBJECT,
        properties: {
          detectedBank: {
            type: Type.STRING,
            description: 'One of GTBANK, ZENITH, ACCESS, OPAY, MONIEPOINT, UBA, GENERIC.',
          },
          rows: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                txDate: { type: Type.STRING },
                valueDate: { type: Type.STRING },
                narration: { type: Type.STRING },
                debit: { type: Type.NUMBER },
                credit: { type: Type.NUMBER },
                runningBalance: { type: Type.NUMBER },
              },
              required: ['txDate', 'narration', 'debit', 'credit'],
            },
          },
        },
        required: ['detectedBank', 'rows'],
      };

      if (hasText) {
        const chunks = splitTextIntoChunks(extractedText as string, 14_000, 4);
        const chunkResults = await Promise.all(
          chunks.map(async (chunk) => {
            const response = await generateWithFallback(ai, {
              preferFastLite: true,
              timeoutMs: 36_000,
              contents: `${instructions}\n\nStatement text extracted from PDF:\n${chunk}`,
              config: {
                responseMimeType: 'application/json',
                responseSchema: pdfSchema,
              },
            });
            return JSON.parse((response.text ?? '{"detectedBank":"GENERIC","rows":[]}').trim()) as {
              detectedBank?: string;
              rows?: unknown[];
            };
          })
        );

        const detectedBank =
          chunkResults.find((r) => r.detectedBank && r.detectedBank !== 'GENERIC')?.detectedBank ||
          'GENERIC';
        const rows = chunkResults.flatMap((r) => (Array.isArray(r.rows) ? r.rows : []));
        res.json({ detectedBank, rows });
        return;
      }

      const response = await generateWithFallback(ai, {
        preferFastLite: true,
        timeoutMs: 42_000,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: 'application/pdf',
                data: (pdfBase64 as string).replace(/^data:application\/pdf;base64,/, ''),
              },
            },
            { text: instructions },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: pdfSchema,
        },
      });

      const parsed = JSON.parse((response.text ?? '{"detectedBank":"GENERIC","rows":[]}').trim());
      res.json(parsed);
    } catch (error: unknown) {
      console.error('PDF statement parsing failed:', error);
      const message = extractReadableError(
        error,
        'Failed to parse PDF bank statement.'
      );
      res.status(502).json({ error: message });
    }
  });

  // POST /api/v1/reconcile/stage2 — Stage 2 AI fuzzy narration & silent reversal matching (PII-tokenized inputs only)
  app.post('/api/v1/reconcile/stage2', async (req, res) => {
    try {
      const { unmatchedReceipts, candidateCredits, candidateDebits } = req.body ?? {};
      if (!Array.isArray(unmatchedReceipts) || !Array.isArray(candidateCredits)) {
        res.status(400).json({ error: 'Invalid Stage 2 reconciliation payload.' });
        return;
      }

      if (unmatchedReceipts.length === 0) {
        res.json({ verdicts: [] });
        return;
      }

      // Guard payload size
      if (unmatchedReceipts.length > 100 || candidateCredits.length > 300) {
        res.status(413).json({
          error: 'Stage 2 batch exceeds safe AI processing limit (max 100 unmatched receipts per batch).',
        });
        return;
      }

      const ai = getGeminiClient();
      const systemInstruction =
        'You are a senior Nigerian Microfinance Bank (MFB) & corporate bank reconciliation auditor. ' +
        'You receive ONLY PII-tokenized unmatched Teller client payment records, unclaimed monthly bank statement credit lines, and debit lines across 4 payment channels: BANK_TRANSFER (other bank apps/NIP), FINTECH_TRANSFER (OPay, PalmPay, Moniepoint, Kuda), CASH_DEPOSIT (branch counter teller cash lodgements), and POS_TERMINAL (POS terminal settlements/RRN/TID). ' +
        'Your job is to evaluate each unmatched Teller client record against the candidate monthly bank statement lines with high precision:\n' +
        '1. Match abbreviated or reordered Nigerian names across bank/fintech narrations (e.g., "ADENUGA A." -> "Adenuga Ayomide"), third-party POS/relative paidByName, cash deposit branch narrations ("CASH DEP BY ..."), and POS Terminal references (RRN/STAN/TID).\n' +
        '2. Account for T+1 to T+2 settlement drift (e.g., weekend/evening bank transfers or POS terminal settlements settling next business day).\n' +
        '3. Account for minor fee/MDR/stamp-duty drift (e.g., ₦50 EMTL stamp duty or POS merchant fee where ₦5,000 settles as ₦4,950 or ₦4,975) ONLY when name/reference & date strongly align, citing the exact drift in the explanation.\n' +
        '4. CRITICALLY scan candidateDebits for any matching silent reversal (RVSL/, AUTO-REV, NIP REV, POS dispense error/chargeback, or matching amount/name within 0-3 days after the credit). If a credit was later reversed, verdict MUST be "REVERSED" with reversalDebitLineId set.\n' +
        '5. NEVER assign the same matchedCreditLineId to two different client records (strict 1:1 lock).\n' +
        '6. If no credible bank credit exists on the statement, return verdict "UNVERIFIED" with matchedCreditLineId null and explain clearly.';

      const promptPayload = JSON.stringify({
        unmatchedReceipts,
        candidateCredits,
        candidateDebits: Array.isArray(candidateDebits) ? candidateDebits.slice(0, 150) : [],
      });

      const response = await generateWithFallback(ai, {
        contents: `Reconcile these unmatched receipts against candidate bank statement credits and debits:\n${promptPayload}`,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              verdicts: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    receiptId: { type: Type.STRING },
                    verdict: {
                      type: Type.STRING,
                      description: 'Must be VERIFIED, REVERSED, or UNVERIFIED.',
                    },
                    matchedCreditLineId: {
                      type: Type.STRING,
                      nullable: true,
                      description: 'Exact lineId of matched credit line, or null if UNVERIFIED.',
                    },
                    reversalDebitLineId: {
                      type: Type.STRING,
                      nullable: true,
                      description: 'Exact lineId of paired debit reversal if REVERSED, else null.',
                    },
                    confidence: {
                      type: Type.INTEGER,
                      description: 'Confidence score 0-100.',
                    },
                    explanation: {
                      type: Type.STRING,
                      description: 'Plain-English auditor explanation citing bank narration, date/fee drift, or reversal trace.',
                    },
                  },
                  required: ['receiptId', 'verdict', 'confidence', 'explanation'],
                },
              },
            },
            required: ['verdicts'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{"verdicts":[]}').trim());
      res.json(parsed);
    } catch (error: unknown) {
      console.error('Stage 2 AI reconciliation failed:', error);
      const message = extractReadableError(
        error,
        'Stage 2 AI reconciliation request failed.'
      );
      res.status(502).json({ error: message });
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
          error: 'Upload payload is too large for server processing. Please upload a smaller PDF or a CSV/Excel export.',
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

  const PORT = 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KoboClear Recon server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
