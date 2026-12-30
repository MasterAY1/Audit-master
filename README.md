# KoboClear Recon — Local Open-Source AI Bank Auditor & API

Two-way Nigerian microfinance bank statement reconciliation engine powered by local **Ollama** models (**8 GB NVIDIA GPU + 32 GB RAM** friendly), with a REST API you can securely share with external companies or integrate into ICARE.

## What It Audits
- **Deposits (inflows):** Individual client bank/fintech transfers + Credit Officer cash deposit slips vs. bank credits (with exact 30-digit NIP Session ID, POS RRN/TID, cash slip reference, and fuzzy Nigerian name matching).
- **Withdrawals & Disbursements (outflows):** Loan payouts and branch withdrawals vs. bank debits.
- **Statement Math Proof:** Checks `Opening + Credits - Debits = Closing` row-by-row (in integer kobo) for both ascending and descending statements and flags tampered/broken rows.
- **Bank Charges vs. Fraud Alerts:** Automatically separates routine Nigerian bank charges (EMTL, stamp duty, SMS alerts, transfer fees, AMF, VAT) from **Unexplained Debits**.
- **CO Teller Tie-Out:** Verifies each Credit Officer's itemized daily transfers + cash deposit slip(s) add up to the lump-sum deposit total entered in your core banking app.
- **Silent Reversal Catcher:** Pairs debit reversals (`RVSL/`, `AUTO-REV`, chargebacks) back to earlier credits so reversed transfers are never marked verified.
- **Daily Variance Summary:** Day-by-day totals showing exactly which date(s) do not balance.

---

## Hardware Setup (8 GB NVIDIA GPU + 32 GB RAM)

### 1. Install Ollama & Pull Models
Install Ollama from [ollama.com](https://ollama.com), then run:

```bash
ollama pull qwen2.5:7b       # Primary text reconciliation model (~4.7 GB VRAM)
ollama pull qwen2.5vl:7b     # Optional vision model for receipt/slip OCR (~5.5 GB VRAM)
```

Recommended Ollama environment variables so models stay inside 8 GB VRAM without thrashing:

```bash
# Linux / macOS (export in shell or systemd service)
export OLLAMA_MAX_LOADED_MODELS=1
export OLLAMA_NUM_PARALLEL=1
export OLLAMA_KEEP_ALIVE=10m
```

On Windows (PowerShell, run once as Administrator or set in System Environment Variables):

```powershell
setx OLLAMA_MAX_LOADED_MODELS "1"
setx OLLAMA_NUM_PARALLEL "1"
setx OLLAMA_KEEP_ALIVE "10m"
```

Restart Ollama after setting these variables.

### 2. Install Dependencies & Configure `.env`

```bash
cp .env.example .env
npm install --legacy-peer-deps
```

Key settings in `.env`:
```env
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_TEXT_MODEL=qwen2.5:7b
OLLAMA_VISION_MODEL=qwen2.5vl:7b
OLLAMA_NUM_CTX=8192
MAX_CONCURRENT_JOBS=1
PORT=3000

# Set a strong secret to issue per-company API keys
AUDIT_ADMIN_KEY=change-me-to-a-long-random-secret
REQUIRE_API_KEY=false
```

> Auth automatically turns **on** as soon as `REQUIRE_API_KEY=true`, `NODE_ENV=production`, `AUDIT_API_KEY` is set, or at least one company key is created via `/api/v1/admin/keys`.

### 3. Start the Server

```bash
# Development (API + Web UI)
npm run dev

# Production
npm run build
NODE_ENV=production npm start
```

---

## Sharing Your API Over HTTPS (Cloudflare Tunnel)

Expose your local PC safely without opening router ports:

```bash
cloudflared tunnel --url http://localhost:3000
```

Cloudflare prints a live `https://<random>.trycloudflare.com` URL (or attach your own domain with a named tunnel). Share that HTTPS URL plus each company's unique `X-API-Key`.

---

## API Usage Examples

### 1. Check Server & Local AI Health
```bash
curl http://localhost:3000/api/v1/health
```

### 2. Issue a Per-Company API Key (Admin)
Only the SHA-256 hash is stored in `./data/api-keys.json` — save the returned `apiKey` immediately:

```bash
curl -X POST http://localhost:3000/api/v1/admin/keys \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: change-me-to-a-long-random-secret" \
  -d '{"companyName": "ICARE Microfinance"}'
```

Revoke a key later:
```bash
curl -X DELETE http://localhost:3000/api/v1/admin/keys/<KEY_ID> \
  -H "X-Admin-Key: change-me-to-a-long-random-secret"
```

### 3. Parse a Bank Statement CSV (with Running-Balance Math Check)
```bash
curl -X POST http://localhost:3000/api/v1/parse-statement \
  -H "Content-Type: application/json" \
  -H "X-API-Key: kc_live_YOUR_KEY" \
  -d '{
    "bankFormat": "GTBANK",
    "statementCsv": "Trans Date,Narration,Debit,Credit,Balance\n2026-12-14,NIP FROM ADA OKAFOR,,25000,125000\n2026-12-14,EMTL STAMP DUTY,50,,124950"
  }'
```

### 4. Submit a Two-Way Reconciliation Job (Queued, 1-at-a-Time on GPU)
Accepts `statementCsv` / `statementRows` / `statementLines`, plus `receipts` (or `dailyDeposits` + `dailyWithdrawals`) and optional `tellerDeclarations`:

```bash
curl -X POST http://localhost:3000/api/v1/audit/reconcile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: kc_live_YOUR_KEY" \
  -d '{
    "bankFormat": "GTBANK",
    "statementCsv": "Trans Date,Narration,Debit,Credit,Balance\n2026-12-14,NIP FROM ADA OKAFOR,,25000,125000\n2026-12-14,CASH DEP BY CO MUSA,,50000,175000\n2026-12-14,NIP TO BOLA BELLO LOAN DISB,40000,,135000\n2026-12-14,EMTL STAMP DUTY,50,,134950",
    "tellerDeclarations": [
      {
        "officerName": "CO Musa",
        "date": "2026-12-14",
        "declaredAppDepositTotal": 75000,
        "items": [
          { "customerName": "Ada Okafor", "expectedAmount": 25000, "transactionDate": "2026-12-14", "paymentChannel": "BANK_TRANSFER" },
          { "customerName": "Field Cash Deposit", "expectedAmount": 50000, "transactionDate": "2026-12-14", "paymentChannel": "CASH_DEPOSIT", "category": "CASH_DEPOSIT_SLIP" }
        ]
      }
    ],
    "dailyWithdrawals": [
      { "customerName": "Bola Bello", "expectedAmount": 40000, "transactionDate": "2026-12-14", "category": "LOAN_DISBURSEMENT" }
    ]
  }'
```

Returns HTTP `202` with `{"jobId": "...", "status": "queued", "pollUrl": "/api/v1/audit/jobs/..."}`.
*(Pass `"sync": true` for small batches ≤ 50 records to wait for the HTTP `200` report in a single call.)*

### 5. Poll Job Result
```bash
curl http://localhost:3000/api/v1/audit/jobs/<JOB_ID> \
  -H "X-API-Key: kc_live_YOUR_KEY"
```

Jobs are strictly isolated per company key (`403` if another company attempts to read your `jobId`). If Ollama is offline, reconciliation still completes with Stage 1 deterministic matches preserved and an `aiWarning` notice.

## Running Tests

```bash
npm run lint
npx tsx --test src/engine/engine.test.ts src/server/server.test.ts
npm run build
```
