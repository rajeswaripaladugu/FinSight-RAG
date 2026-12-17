/**
 * In-memory hybrid vector + BM25 store backed by compact files in web/data/.
 * Loads chunks.json.gz, embeddings.int8.bin, and scales.f32.bin once per warm runtime.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { IndexManifest, IndexedChunk } from "./types";

interface BM25Index {
  docFreq: Map<string, number>;
  termFreqs: Map<string, number>[];
  docLengths: number[];
  avgDocLength: number;
}

interface LoadedStore {
  manifest: IndexManifest;
  chunks: IndexedChunk[];
  embeddingsInt8: Int8Array;
  scalesF32: Float32Array;
  bm25: BM25Index;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "been", "have", "has", "had", "not", "but", "what", "which", "who", "how",
  "when", "where", "why", "into", "over", "under", "about", "than", "then",
  "its", "their", "our", "your", "can", "will", "would", "could", "should",
  "per", "all", "any", "each", "more", "most", "other", "such", "only",
]);

const globalCache = globalThis as typeof globalThis & {
  __financialRagStore?: LoadedStore;
};

/** Tokenize text for BM25, preserving numbers, periods (FY24, Q4-FY25), and filenames. */
export function tokenizeForBm25(text: string): string[] {
  const lower = text.toLowerCase();
  const rawTokens = lower.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g) ?? [];
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length <= 1 || STOPWORDS.has(tok)) continue;
    out.push(tok);
    // Also split hyphen/underscore tokens like agel_fy24.pdf or q4-fy25 into parts
    if (tok.includes("_") || tok.includes("-") || tok.includes(".")) {
      for (const sub of tok.split(/[._-]+/)) {
        if (sub.length > 1 && !STOPWORDS.has(sub)) {
          out.push(sub);
        }
      }
    }
  }
  return out;
}

function buildBm25Index(chunks: IndexedChunk[]): BM25Index {
  const docFreq = new Map<string, number>();
  const termFreqs: Map<string, number>[] = new Array(chunks.length);
  const docLengths: number[] = new Array(chunks.length);
  let totalLen = 0;

  for (let i = 0; i < chunks.length; i++) {
    const tokens = tokenizeForBm25(chunks[i].text);
    docLengths[i] = tokens.length;
    totalLen += tokens.length;

    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    termFreqs[i] = tf;

    for (const term of tf.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }

  return {
    docFreq,
    termFreqs,
    docLengths,
    avgDocLength: chunks.length > 0 ? totalLen / chunks.length : 1,
  };
}

function resolveDataDir(): string {
  const candidates = [
    process.env.INDEX_DIR,
    path.join(process.cwd(), "data"),
    path.join(process.cwd(), "web", "data"),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.json"))) {
      return dir;
    }
  }
  throw new Error(
    "Vector index not found. Run `python ingestion/run_ingest.py --input ./data --output ./web/data/index.json` first."
  );
}

/** Load and cache the vector store from disk. */
export function getVectorStore(): LoadedStore {
  if (globalCache.__financialRagStore) {
    return globalCache.__financialRagStore;
  }

  const dataDir = resolveDataDir();
  const manifestPath = path.join(dataDir, "index.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as IndexManifest;

  const chunksGz = fs.readFileSync(path.join(dataDir, manifest.files.chunks));
  const chunksJson = zlib.gunzipSync(chunksGz).toString("utf-8");
  const chunks = JSON.parse(chunksJson) as IndexedChunk[];

  const embBuf = fs.readFileSync(path.join(dataDir, manifest.files.embeddings));
  const embeddingsInt8 = new Int8Array(embBuf.buffer, embBuf.byteOffset, embBuf.byteLength);

  const scalesBuf = fs.readFileSync(path.join(dataDir, manifest.files.scales));
  // Ensure aligned Float32Array view
  const scalesF32 = new Float32Array(
    scalesBuf.buffer.slice(scalesBuf.byteOffset, scalesBuf.byteOffset + scalesBuf.byteLength)
  );

  const bm25 = buildBm25Index(chunks);

  const store: LoadedStore = {
    manifest,
    chunks,
    embeddingsInt8,
    scalesF32,
    bm25,
  };
  globalCache.__financialRagStore = store;
  return store;
}

/** Compute cosine similarity between an L2-normalized query vector and all stored int8 chunks. */
export function scoreVectorCosine(queryVec: Float32Array): Float32Array {
  const { chunks, embeddingsInt8, scalesF32, manifest } = getVectorStore();
  const dims = manifest.dimensions;
  const n = chunks.length;
  const scores = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const offset = i * dims;
    let dot = 0;
    for (let d = 0; d < dims; d++) {
      dot += embeddingsInt8[offset + d] * queryVec[d];
    }
    scores[i] = dot * scalesF32[i];
  }
  return scores;
}

/** Compute BM25 lexical relevance scores across all chunks for a query string. */
export function scoreBm25(query: string): Float32Array {
  const { chunks, bm25 } = getVectorStore();
  const n = chunks.length;
  const scores = new Float32Array(n);
  const queryTerms = Array.from(new Set(tokenizeForBm25(query)));
  if (queryTerms.length === 0 || n === 0) return scores;

  const k1 = 1.5;
  const b = 0.75;

  for (const term of queryTerms) {
    const df = bm25.docFreq.get(term) ?? 0;
    if (df === 0) continue;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));

    for (let i = 0; i < n; i++) {
      const tf = bm25.termFreqs[i].get(term) ?? 0;
      if (tf === 0) continue;
      const dl = bm25.docLengths[i];
      const denom = tf + k1 * (1 - b + (b * dl) / bm25.avgDocLength);
      scores[i] += idf * ((tf * (k1 + 1)) / denom);
    }
  }
  return scores;
}
