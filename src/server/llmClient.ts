import { GoogleGenAI, Type } from '@google/genai';

export type AiProvider = 'ollama' | 'openai_compatible' | 'gemini';

export interface LlmConfig {
  provider: AiProvider;
  baseUrl: string;
  textModel: string;
  visionModel: string;
  numCtx: number;
  timeoutMs: number;
  openaiApiKey?: string;
  geminiApiKey?: string;
}

export interface StructuredJsonRequest {
  systemInstruction?: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  imageBase64?: string;
  imageMimeType?: string;
  useVision?: boolean;
  timeoutMs?: number;
}

export interface LlmHealthStatus {
  provider: AiProvider;
  baseUrl: string;
  reachable: boolean;
  textModel: string;
  visionModel: string;
  textModelReady: boolean;
  visionModelReady: boolean;
  installedModels: string[];
  error?: string;
}

export function getLlmConfig(): LlmConfig {
  const rawProvider = (process.env.AI_PROVIDER || 'ollama').trim().toLowerCase();
  const provider: AiProvider =
    rawProvider === 'openai_compatible' || rawProvider === 'gemini' ? rawProvider : 'ollama';

  const ollamaBase = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434')
    .trim()
    .replace(/\/+$/, '');
  const openaiBase = (process.env.OPENAI_BASE_URL || 'http://127.0.0.1:8000/v1')
    .trim()
    .replace(/\/+$/, '');

  const baseUrl =
    provider === 'openai_compatible'
      ? openaiBase
      : provider === 'gemini'
      ? 'https://generativelanguage.googleapis.com'
      : ollamaBase;

  const textModel =
    provider === 'openai_compatible'
      ? (process.env.OPENAI_MODEL || process.env.OLLAMA_TEXT_MODEL || 'qwen2.5:7b').trim()
      : provider === 'gemini'
      ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim()
      : (process.env.OLLAMA_TEXT_MODEL || 'qwen2.5:7b').trim();

  const visionModel =
    provider === 'openai_compatible'
      ? (process.env.OPENAI_VISION_MODEL || process.env.OLLAMA_VISION_MODEL || textModel).trim()
      : provider === 'gemini'
      ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim()
      : (process.env.OLLAMA_VISION_MODEL || 'qwen2.5vl:7b').trim();

  const parsedCtx = Number(process.env.OLLAMA_NUM_CTX);
  const numCtx = Number.isFinite(parsedCtx) && parsedCtx >= 1024 ? Math.round(parsedCtx) : 8192;

  const parsedTimeout = Number(process.env.OLLAMA_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout >= 1000 ? Math.round(parsedTimeout) : 90_000;

  return {
    provider,
    baseUrl,
    textModel,
    visionModel,
    numCtx,
    timeoutMs,
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || undefined,
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || undefined,
  };
}

export function extractReadableError(error: unknown, fallback: string): string {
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

function stripMarkdownJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  return trimmed;
}

function parseJsonResponse<T>(rawText: string): T {
  const cleaned = stripMarkdownJsonFences(rawText);
  if (!cleaned) {
    throw new Error('Local AI returned an empty response.');
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Attempt to extract outer JSON object if model emitted brief prose around JSON
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Local AI returned invalid JSON output.');
  }
}

function stripDataUrlPrefix(base64: string): string {
  return base64.replace(/^data:[^;]+;base64,/, '').trim();
}

function normalizeModelName(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower.includes(':') ? lower : `${lower}:latest`;
}

function isModelInstalled(installedModels: string[], targetModel: string): boolean {
  const targetLower = targetModel.trim().toLowerCase();
  const targetNorm = normalizeModelName(targetModel);
  return installedModels.some((m) => {
    const ml = m.trim().toLowerCase();
    return ml === targetLower || normalizeModelName(m) === targetNorm;
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`AI request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function convertJsonSchemaToGemini(schema: Record<string, unknown>): Record<string, unknown> {
  const rawType = schema.type;
  const types = Array.isArray(rawType) ? rawType.map(String) : [String(rawType ?? 'object')];
  const nullable = types.includes('null') || schema.nullable === true;
  const primaryType = types.find((t) => t !== 'null') ?? 'object';

  const typeMap: Record<string, Type> = {
    object: Type.OBJECT,
    array: Type.ARRAY,
    string: Type.STRING,
    number: Type.NUMBER,
    integer: Type.INTEGER,
    boolean: Type.BOOLEAN,
  };

  const out: Record<string, unknown> = {
    type: typeMap[primaryType] ?? Type.STRING,
  };
  if (nullable) out.nullable = true;
  if (typeof schema.description === 'string') out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (Array.isArray(schema.required)) out.required = schema.required;
  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(schema.properties as Record<string, unknown>)) {
      if (val && typeof val === 'object') {
        props[key] = convertJsonSchemaToGemini(val as Record<string, unknown>);
      }
    }
    out.properties = props;
  }
  if (schema.items && typeof schema.items === 'object') {
    out.items = convertJsonSchemaToGemini(schema.items as Record<string, unknown>);
  }
  return out;
}

export async function generateStructuredJson<T>(request: StructuredJsonRequest): Promise<T> {
  const config = getLlmConfig();
  const timeoutMs = request.timeoutMs ?? config.timeoutMs;
  const model = request.useVision ? config.visionModel : config.textModel;

  if (config.provider === 'gemini') {
    if (!config.geminiApiKey) {
      throw new Error('AI_PROVIDER is set to gemini, but GEMINI_API_KEY is not configured.');
    }
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const parts: Array<Record<string, unknown>> = [];
    if (request.imageBase64) {
      parts.push({
        inlineData: {
          mimeType: request.imageMimeType || 'image/jpeg',
          data: stripDataUrlPrefix(request.imageBase64),
        },
      });
    }
    parts.push({ text: request.userPrompt });

    const geminiPromise = ai.models.generateContent({
      model,
      contents: { parts: parts as never },
      config: {
        systemInstruction: request.systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: convertJsonSchemaToGemini(request.jsonSchema) as never,
      },
    });

    const response = await new Promise<Awaited<typeof geminiPromise>>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`)),
        timeoutMs
      );
      geminiPromise.then(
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

    return parseJsonResponse<T>(response.text ?? '{}');
  }

  if (config.provider === 'openai_compatible') {
    const messages: Array<Record<string, unknown>> = [];
    if (request.systemInstruction) {
      messages.push({ role: 'system', content: request.systemInstruction });
    }
    if (request.imageBase64) {
      const mime = request.imageMimeType || 'image/jpeg';
      const dataUrl = `data:${mime};base64,${stripDataUrlPrefix(request.imageBase64)}`;
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: request.userPrompt },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      });
    } else {
      messages.push({ role: 'user', content: request.userPrompt });
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.openaiApiKey) {
      headers.Authorization = `Bearer ${config.openaiApiKey}`;
    }

    const resp = await fetchWithTimeout(
      `${config.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          temperature: 0,
          messages,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'structured_audit_response',
              strict: false,
              schema: request.jsonSchema,
            },
          },
        }),
      },
      timeoutMs
    );

    const bodyText = await resp.text();
    if (!resp.ok) {
      throw new Error(`OpenAI-compatible AI error (HTTP ${resp.status}): ${bodyText.slice(0, 300)}`);
    }
    const payload = JSON.parse(bodyText) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = payload.choices?.[0]?.message?.content ?? '';
    return parseJsonResponse<T>(content);
  }

  // Default: Local Ollama (/api/chat)
  const messages: Array<{ role: string; content: string; images?: string[] }> = [];
  if (request.systemInstruction) {
    messages.push({ role: 'system', content: request.systemInstruction });
  }
  const userMessage: { role: string; content: string; images?: string[] } = {
    role: 'user',
    content: request.userPrompt,
  };
  if (request.imageBase64) {
    userMessage.images = [stripDataUrlPrefix(request.imageBase64)];
  }
  messages.push(userMessage);

  const resp = await fetchWithTimeout(
    `${config.baseUrl}/api/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        format: request.jsonSchema,
        messages,
        options: {
          temperature: 0,
          num_ctx: config.numCtx,
        },
      }),
    },
    timeoutMs
  );

  const bodyText = await resp.text();
  if (!resp.ok) {
    throw new Error(`Ollama API error (HTTP ${resp.status}): ${bodyText.slice(0, 300)}`);
  }

  const payload = JSON.parse(bodyText) as {
    message?: { content?: string };
    response?: string;
    error?: string;
  };
  if (payload.error) {
    throw new Error(`Ollama error: ${payload.error}`);
  }
  const content = payload.message?.content ?? payload.response ?? '';
  return parseJsonResponse<T>(content);
}

export async function checkLlmHealth(): Promise<LlmHealthStatus> {
  const config = getLlmConfig();

  if (config.provider === 'gemini') {
    const ready = Boolean(config.geminiApiKey);
    return {
      provider: 'gemini',
      baseUrl: config.baseUrl,
      reachable: ready,
      textModel: config.textModel,
      visionModel: config.visionModel,
      textModelReady: ready,
      visionModelReady: ready,
      installedModels: ready ? [config.textModel] : [],
      ...(ready ? {} : { error: 'GEMINI_API_KEY is not set.' }),
    };
  }

  if (config.provider === 'openai_compatible') {
    try {
      const headers: Record<string, string> = {};
      if (config.openaiApiKey) headers.Authorization = `Bearer ${config.openaiApiKey}`;
      const resp = await fetchWithTimeout(`${config.baseUrl}/models`, { headers }, 3000);
      if (!resp.ok) {
        return {
          provider: 'openai_compatible',
          baseUrl: config.baseUrl,
          reachable: false,
          textModel: config.textModel,
          visionModel: config.visionModel,
          textModelReady: false,
          visionModelReady: false,
          installedModels: [],
          error: `HTTP ${resp.status}`,
        };
      }
      const data = (await resp.json()) as { data?: Array<{ id?: string }> };
      const installed = (data.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean);
      return {
        provider: 'openai_compatible',
        baseUrl: config.baseUrl,
        reachable: true,
        textModel: config.textModel,
        visionModel: config.visionModel,
        textModelReady: isModelInstalled(installed, config.textModel),
        visionModelReady: isModelInstalled(installed, config.visionModel),
        installedModels: installed,
      };
    } catch (err: unknown) {
      return {
        provider: 'openai_compatible',
        baseUrl: config.baseUrl,
        reachable: false,
        textModel: config.textModel,
        visionModel: config.visionModel,
        textModelReady: false,
        visionModelReady: false,
        installedModels: [],
        error: extractReadableError(err, 'OpenAI-compatible endpoint unreachable.'),
      };
    }
  }

  // Default: Ollama
  try {
    const resp = await fetchWithTimeout(`${config.baseUrl}/api/tags`, {}, 3000);
    if (!resp.ok) {
      return {
        provider: 'ollama',
        baseUrl: config.baseUrl,
        reachable: false,
        textModel: config.textModel,
        visionModel: config.visionModel,
        textModelReady: false,
        visionModelReady: false,
        installedModels: [],
        error: `Ollama returned HTTP ${resp.status}`,
      };
    }
    const data = (await resp.json()) as { models?: Array<{ name?: string; model?: string }> };
    const installed = (data.models ?? [])
      .map((m) => String(m.name || m.model || ''))
      .filter(Boolean);
    return {
      provider: 'ollama',
      baseUrl: config.baseUrl,
      reachable: true,
      textModel: config.textModel,
      visionModel: config.visionModel,
      textModelReady: isModelInstalled(installed, config.textModel),
      visionModelReady: isModelInstalled(installed, config.visionModel),
      installedModels: installed,
    };
  } catch (err: unknown) {
    return {
      provider: 'ollama',
      baseUrl: config.baseUrl,
      reachable: false,
      textModel: config.textModel,
      visionModel: config.visionModel,
      textModelReady: false,
      visionModelReady: false,
      installedModels: [],
      error: extractReadableError(err, 'Ollama server is unreachable.'),
    };
  }
}
