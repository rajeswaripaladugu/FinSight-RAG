/**
 * Provider-agnostic LLM and Embedding client.
 * Uses Google Gemini by default for both embeddings (RETRIEVAL_QUERY) and chat generation,
 * with a clean environment-variable switch (LLM_PROVIDER=groq) for Groq chat completions.
 */

import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";

let rootEnvLoaded = false;

/** In local dev, allow reading GEMINI_API_KEY / GROQ_API_KEY from repo-root .env server-side. */
function ensureRootEnvLoaded(): void {
  if (rootEnvLoaded) return;
  rootEnvLoaded = true;
  if (process.env.GEMINI_API_KEY) return;

  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), ".env"),
    path.join(process.cwd(), "..", ".env"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !process.env[key]) {
        process.env[key] = val;
      }
    }
    if (process.env.GEMINI_API_KEY) break;
  }
}

export class ApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiConfigError";
  }
}

export class ApiRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiRateLimitError";
  }
}

function getGeminiClient(): GoogleGenAI {
  ensureRootEnvLoaded();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new ApiConfigError(
      "GEMINI_API_KEY is not configured. Add it to .env.local or Vercel Environment Variables."
    );
  }
  return new GoogleGenAI({ apiKey });
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota") ||
    msg.includes("rate limit")
  );
}

function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  const causeMsg =
    err && typeof err === "object" && "cause" in err && err.cause
      ? String(err.cause).toLowerCase()
      : "";
  const combined = `${msg} ${causeMsg}`;
  return (
    combined.includes("fetch failed") ||
    combined.includes("econnreset") ||
    combined.includes("etimedout") ||
    combined.includes("eai_again") ||
    combined.includes("socket") ||
    combined.includes("503") ||
    combined.includes("502")
  );
}

async function withTransientRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isRateLimitError(err)) {
        throw err;
      }
      if (!isTransientNetworkError(err) || attempt === maxRetries) {
        throw err;
      }
      const delayMs = 400 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

export function l2Normalize(values: number[]): Float32Array {
  const arr = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    sumSq += values[i] * values[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    for (let i = 0; i < values.length; i++) {
      arr[i] = values[i] / norm;
    }
  }
  return arr;
}

/**
 * Embed a query using the exact same Gemini embedding model and dimensionality as ingestion,
 * with taskType = RETRIEVAL_QUERY.
 */
export async function embedQuery(
  text: string,
  dimensions: number = Number(process.env.EMBEDDING_DIM || 256)
): Promise<Float32Array> {
  const client = getGeminiClient();
  const model = process.env.GEMINI_EMBEDDING_MODEL?.trim() || "gemini-embedding-001";

  try {
    const res = await withTransientRetry(() =>
      client.models.embedContent({
        model,
        contents: text,
        config: {
          taskType: "RETRIEVAL_QUERY",
          outputDimensionality: dimensions,
        },
      })
    );
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length === 0) {
      throw new Error("Embedding API returned an empty vector.");
    }
    return l2Normalize(values);
  } catch (err) {
    if (isRateLimitError(err)) {
      throw new ApiRateLimitError("Embedding API rate limit reached. Please retry in a few seconds.");
    }
    throw err;
  }
}

export interface ChatCompletionOptions {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
  thinkingBudget?: number;
}

/** Generate a completion via Gemini or Groq based on LLM_PROVIDER env var. */
export async function generateCompletion(
  opts: ChatCompletionOptions
): Promise<{ text: string; provider: string }> {
  ensureRootEnvLoaded();
  const provider = (process.env.LLM_PROVIDER?.trim() || "gemini").toLowerCase();

  if (provider === "groq") {
    return generateWithGroq(opts);
  }
  return generateWithGemini(opts);
}

async function generateWithGemini(
  opts: ChatCompletionOptions
): Promise<{ text: string; provider: string }> {
  const client = getGeminiClient();
  const model = process.env.GEMINI_LLM_MODEL?.trim() || "gemini-3.5-flash";

  try {
    const res = await withTransientRetry(() =>
      client.models.generateContent({
        model,
        contents: opts.userPrompt,
        config: {
          systemInstruction: opts.systemPrompt,
          temperature: opts.temperature ?? 0.1,
          maxOutputTokens: opts.maxOutputTokens ?? 4096,
          thinkingConfig: {
            thinkingBudget: opts.thinkingBudget ?? 512,
          },
        },
      })
    );
    const text = res.text?.trim() || "";
    return { text, provider: `gemini:${model}` };
  } catch (err) {
    if (isRateLimitError(err)) {
      throw new ApiRateLimitError("Gemini API rate limit reached. Please wait a moment and try again.");
    }
    throw err;
  }
}

async function generateWithGroq(
  opts: ChatCompletionOptions
): Promise<{ text: string; provider: string }> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) {
    throw new ApiConfigError("LLM_PROVIDER=groq is set, but GROQ_API_KEY is missing.");
  }
  const model = process.env.GROQ_LLM_MODEL?.trim() || "llama-3.3-70b-versatile";

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: opts.temperature ?? 0.1,
      max_tokens: opts.maxOutputTokens ?? 2048,
      messages: [
        { role: "system", content: opts.systemPrompt },
        { role: "user", content: opts.userPrompt },
      ],
    }),
  });

  if (response.status === 429) {
    throw new ApiRateLimitError("Groq API rate limit reached. Please wait a moment and try again.");
  }
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq API error (${response.status}): ${errText}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content?.trim() || "";
  return { text, provider: `groq:${model}` };
}
