import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export interface StoredApiKeyRecord {
  id: string;
  companyId: string;
  companyName: string;
  keyPrefix: string;
  keyHash: string;
  active: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  requestCount: number;
}

export interface PublicApiKeyRecord {
  id: string;
  companyId: string;
  companyName: string;
  keyPrefix: string;
  active: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  requestCount: number;
}

export interface AuthenticatedClient {
  keyId: string;
  companyId: string;
  companyName: string;
  isLocalDev?: boolean;
}

export interface ApiKeyStore {
  createApiKey(companyName: string, companyId?: string): {
    apiKey: string;
    record: PublicApiKeyRecord;
  };
  listApiKeys(): PublicApiKeyRecord[];
  revokeApiKey(id: string): PublicApiKeyRecord | null;
  hasAnyKey(): boolean;
  isAuthRequired(): boolean;
  requireApiKey: RequestHandler;
  requireAdminKey: RequestHandler;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      apiClient?: AuthenticatedClient;
    }
  }
}

export function resolveDataDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) return path.resolve(explicitDir);
  if (process.env.DATA_DIR && process.env.DATA_DIR.trim()) {
    return path.resolve(process.env.DATA_DIR);
  }
  return path.resolve(process.cwd(), 'data');
}

function hashKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractPresentedKey(req: Request): string | null {
  const headerKey = req.header('x-api-key')?.trim();
  if (headerKey) return headerKey;
  const auth = req.header('authorization')?.trim();
  if (auth && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, '').trim();
    if (token) return token;
  }
  return null;
}

function toPublicRecord(r: StoredApiKeyRecord): PublicApiKeyRecord {
  return {
    id: r.id,
    companyId: r.companyId,
    companyName: r.companyName,
    keyPrefix: r.keyPrefix,
    active: r.active,
    createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
    requestCount: r.requestCount,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function slugifyCompanyId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${slug || 'company'}_${suffix}`;
}

export function createApiKeyStore(dataDir?: string): ApiKeyStore {
  const resolvedDir = resolveDataDir(dataDir);
  const keysFilePath = path.join(resolvedDir, 'api-keys.json');

  const loadRecords = (): StoredApiKeyRecord[] => {
    try {
      if (!fs.existsSync(keysFilePath)) return [];
      const raw = fs.readFileSync(keysFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as StoredApiKeyRecord[]) : [];
    } catch {
      return [];
    }
  };

  const saveRecords = (records: StoredApiKeyRecord[]): void => {
    atomicWriteJson(keysFilePath, records);
  };

  const createApiKey = (companyName: string, companyId?: string) => {
    const cleanName = companyName.trim();
    if (!cleanName) {
      throw new Error('companyName is required.');
    }
    const rawKey = `kc_live_${crypto.randomBytes(24).toString('hex')}`;
    const record: StoredApiKeyRecord = {
      id: `key_${crypto.randomBytes(8).toString('hex')}`,
      companyId: companyId?.trim() || slugifyCompanyId(cleanName),
      companyName: cleanName,
      keyPrefix: rawKey.slice(0, 14),
      keyHash: hashKey(rawKey),
      active: true,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      requestCount: 0,
    };

    const records = loadRecords();
    records.push(record);
    saveRecords(records);

    return { apiKey: rawKey, record: toPublicRecord(record) };
  };

  const listApiKeys = (): PublicApiKeyRecord[] => {
    return loadRecords().map(toPublicRecord);
  };

  const revokeApiKey = (id: string): PublicApiKeyRecord | null => {
    const records = loadRecords();
    const target = records.find((r) => r.id === id);
    if (!target) return null;
    target.active = false;
    saveRecords(records);
    return toPublicRecord(target);
  };

  const hasAnyKey = (): boolean => loadRecords().length > 0;

  const isAuthRequired = (): boolean => {
    if (process.env.REQUIRE_API_KEY === 'true') return true;
    if (process.env.REQUIRE_API_KEY === 'false') return false;
    if (process.env.NODE_ENV === 'production') return true;
    if (process.env.AUDIT_API_KEY?.trim()) return true;
    return hasAnyKey();
  };

  const requireApiKey: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const presented = extractPresentedKey(req);

    // Check bootstrap env key first when presented
    const envKey = process.env.AUDIT_API_KEY?.trim();
    if (presented && envKey && safeEqualStrings(hashKey(presented), hashKey(envKey))) {
      req.apiClient = {
        keyId: 'env_default',
        companyId: 'env_default',
        companyName: process.env.AUDIT_API_COMPANY_NAME?.trim() || 'Default API Workspace',
      };
      next();
      return;
    }

    // Check stored company keys when presented
    if (presented) {
      const presentedHash = hashKey(presented);
      const records = loadRecords();
      const matched = records.find(
        (r) => r.active && safeEqualStrings(r.keyHash, presentedHash)
      );
      if (matched) {
        matched.lastUsedAt = new Date().toISOString();
        matched.requestCount = (matched.requestCount || 0) + 1;
        try {
          saveRecords(records);
        } catch {
          // Do not fail valid authenticated request on telemetry write glitch
        }
        req.apiClient = {
          keyId: matched.id,
          companyId: matched.companyId,
          companyName: matched.companyName,
        };
        next();
        return;
      }
      res.status(401).json({ error: 'Invalid or revoked API key.' });
      return;
    }

    if (!isAuthRequired()) {
      req.apiClient = {
        keyId: 'local_dev',
        companyId: 'local_dev',
        companyName: 'Local Dev Workspace',
        isLocalDev: true,
      };
      next();
      return;
    }

    res.status(401).json({
      error: 'Missing API key. Supply X-API-Key header or Authorization: Bearer <key>.',
    });
  };

  const requireAdminKey: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const adminKey = process.env.AUDIT_ADMIN_KEY?.trim();
    if (!adminKey) {
      res.status(503).json({
        error: 'Admin key management is disabled because AUDIT_ADMIN_KEY is not configured.',
      });
      return;
    }
    const presented = req.header('x-admin-key')?.trim();
    if (!presented || !safeEqualStrings(hashKey(presented), hashKey(adminKey))) {
      res.status(401).json({ error: 'Invalid or missing X-Admin-Key header.' });
      return;
    }
    next();
  };

  return {
    createApiKey,
    listApiKeys,
    revokeApiKey,
    hasAnyKey,
    isAuthRequired,
    requireApiKey,
    requireAdminKey,
  };
}

export function createRateLimiter(options?: {
  windowMs?: number;
  maxRequests?: number;
}): RequestHandler {
  const windowMs = options?.windowMs ?? 60_000;
  const maxRequests = options?.maxRequests ?? 60;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    // Periodically prune expired buckets to avoid unbounded memory growth
    if (buckets.size > 500) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }

    const identity =
      req.apiClient?.keyId ||
      req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      req.ip ||
      'unknown';

    let bucket = buckets.get(identity);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(identity, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, maxRequests - bucket.count);
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (bucket.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded (${maxRequests} requests per ${Math.round(windowMs / 1000)}s). Retry in ${retryAfterSec}s.`,
      });
      return;
    }

    next();
  };
}

// Default module-level store pointing at DATA_DIR / ./data
const defaultStore = createApiKeyStore();
export const createApiKey = defaultStore.createApiKey;
export const listApiKeys = defaultStore.listApiKeys;
export const revokeApiKey = defaultStore.revokeApiKey;
export const requireApiKey = defaultStore.requireApiKey;
export const requireAdminKey = defaultStore.requireAdminKey;
