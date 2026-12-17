/**
 * Hybrid retrieval engine combining:
 * - Conversation-history query rewriting (last ~6 turns)
 * - Multi-entity & multi-period sub-query decomposition for comparisons
 * - Vector cosine similarity + BM25 lexical scoring + metadata-aware boosting
 */

import { embedQuery, generateCompletion } from "./llm";
import type { ChatHistoryTurn, IndexedChunk, RetrievedChunk } from "./types";
import { getVectorStore, scoreBm25, scoreVectorCosine } from "./vectorStore";

interface QuerySignals {
  filenames: string[];
  companies: string[];
  periods: string[];
  statementHints: string[];
  prefersStandalone: boolean;
}

const COMPANY_ALIASES: Array<{ key: string; patterns: RegExp[]; canonical: string }> = [
  {
    key: "agel",
    patterns: [/\badani\b/i, /\bagel\b/i],
    canonical: "Adani Green Energy Limited (AGEL)",
  },
  {
    key: "renew",
    patterns: [/\brenew\b/i],
    canonical: "ReNew Energy Global PLC (ReNew)",
  },
  {
    key: "waaree",
    patterns: [/\bwaaree\b/i, /\bwaree\b/i],
    canonical: "Waaree Energies Limited (Waaree)",
  },
];

/** Rewrite follow-up questions using up to the last 6 conversation turns. */
export async function rewriteQueryWithHistory(
  message: string,
  history: ChatHistoryTurn[]
): Promise<string> {
  const recent = history.slice(-12); // up to 6 user+assistant turns
  if (recent.length === 0) {
    return message;
  }

  const transcript = recent
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content.slice(0, 400)}`)
    .join("\n");

  try {
    const { text } = await generateCompletion({
      systemPrompt:
        "You rewrite follow-up financial questions into standalone search queries. " +
        "Preserve exact company names, filenames, years/quarters (e.g. FY24, Q4-FY25), and financial metrics from the conversation. " +
        "If the latest user question is already standalone, return it unchanged. Output ONLY the rewritten query.",
      userPrompt: `Conversation:\n${transcript}\n\nLatest question: ${message}\n\nStandalone query:`,
      temperature: 0.0,
      maxOutputTokens: 150,
      thinkingBudget: 0,
    });
    return text || message;
  } catch {
    return message;
  }
}

function extractQuerySignals(query: string): QuerySignals {
  const { manifest } = getVectorStore();
  const qLower = query.toLowerCase();

  // 1. Filenames explicitly mentioned
  const filenames: string[] = [];
  for (const doc of manifest.documents) {
    const fnLower = doc.filename.toLowerCase();
    const stem = fnLower.replace(/\.pdf$/i, "");
    if (qLower.includes(fnLower) || qLower.includes(stem)) {
      filenames.push(doc.filename);
    }
  }

  // 2. Companies mentioned
  const companies: string[] = [];
  for (const entry of COMPANY_ALIASES) {
    if (entry.patterns.some((p) => p.test(query))) {
      companies.push(entry.canonical);
    }
  }

  // 3. Periods mentioned (FY24, Q4-FY25, 2023-24, 2024, etc.)
  const periodSet = new Set<string>();
  const fyMatches = query.match(/\b(?:Q[1-4][-_ ]?)?FY\s*\d{2,4}\b/gi) ?? [];
  for (const m of fyMatches) {
    periodSet.add(m.toUpperCase().replace(/\s+/g, "").replace("_", "-"));
  }
  const spanMatches = query.match(/\b20(\d{2})[-–](\d{2})\b/g) ?? [];
  for (const m of spanMatches) {
    const tail = m.slice(-2);
    periodSet.add(`FY${tail}`);
  }
  const yearMatches = query.match(/\b20(1[89]|2[0-6])\b/g) ?? [];
  for (const y of yearMatches) {
    periodSet.add(`FY${y.slice(-2)}`);
  }

  // 4. Statement type hints
  const statementHints: string[] = [];
  if (/\b(balance sheet|assets|liabilities|equity|borrowings|debt|net worth)\b/i.test(query)) {
    statementHints.push("balance_sheet");
  }
  if (/\b(income statement|profit|loss|revenue|ebitda|pat|net income|earnings|eps)\b/i.test(query)) {
    statementHints.push("income_statement");
  }
  if (/\b(cash flow|operating activities|investing activities|financing activities|capex)\b/i.test(query)) {
    statementHints.push("cash_flow");
  }
  if (/\b(what company|what is .* about|which company|overview|summary of)\b/i.test(query) || filenames.length > 0) {
    statementHints.push("document_summary");
  }

  return {
    filenames,
    companies,
    periods: Array.from(periodSet),
    statementHints,
    prefersStandalone: /\bstandalone\b/i.test(query),
  };
}

function computeMetadataBoost(chunk: IndexedChunk, signals: QuerySignals): number {
  let boost = 0;

  if (signals.filenames.includes(chunk.source_document)) {
    boost += 0.35;
  }
  if (signals.companies.includes(chunk.company_name)) {
    boost += 0.18;
  }
  if (signals.periods.length > 0) {
    const chunkPeriod = chunk.period.toUpperCase();
    if (signals.periods.some((p) => chunkPeriod.includes(p) || p.includes(chunkPeriod))) {
      boost += 0.15;
    }
  }
  if (signals.statementHints.includes(chunk.statement_type)) {
    boost += 0.12;
  }
  // Slightly prefer structured financial tables when asking for numeric figures
  if (chunk.is_table && signals.statementHints.some((s) => s !== "document_summary")) {
    boost += 0.04;
  }
  // Prefer Consolidated statements by default unless Standalone is explicitly asked
  if (!signals.prefersStandalone && /\bconsolidated\b/i.test(chunk.text)) {
    boost += 0.04;
  }
  return boost;
}

async function runSingleHybridSearch(
  queryText: string,
  signals: QuerySignals,
  topK: number
): Promise<RetrievedChunk[]> {
  const { chunks, manifest } = getVectorStore();
  const queryVec = await embedQuery(queryText, manifest.dimensions);

  const vecScores = scoreVectorCosine(queryVec);
  const bm25Scores = scoreBm25(queryText);

  // Normalize BM25 smoothly into [0, 1) so it blends cleanly with cosine similarity
  let maxBm25 = 0;
  for (let i = 0; i < bm25Scores.length; i++) {
    if (bm25Scores[i] > maxBm25) maxBm25 = bm25Scores[i];
  }
  const bm25NormDiv = Math.max(maxBm25, 1.0);

  const scored: RetrievedChunk[] = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i++) {
    const vScore = vecScores[i];
    const bScore = bm25Scores[i] / bm25NormDiv;
    const mBoost = computeMetadataBoost(chunks[i], signals);
    const total = 0.62 * vScore + 0.28 * bScore + mBoost;
    scored[i] = {
      chunk: chunks[i],
      vectorScore: vScore,
      bm25Score: bm25Scores[i],
      metadataBoost: mBoost,
      score: total,
    };
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

/**
 * Retrieve top-k relevant chunks with hybrid vector+BM25 scoring and multi-entity/period coverage.
 */
export async function retrieveChunks(
  standaloneQuery: string,
  topK = 8
): Promise<RetrievedChunk[]> {
  const signals = extractQuerySignals(standaloneQuery);

  // Build sub-queries if multiple companies, filenames, or periods are compared
  const subQueries: Array<{ text: string; sig: QuerySignals }> = [
    { text: standaloneQuery, sig: signals },
  ];

  const isMultiCompare =
    signals.companies.length > 1 ||
    signals.periods.length > 1 ||
    signals.filenames.length > 1;

  if (isMultiCompare) {
    const targetCompanies = signals.companies.length > 0 ? signals.companies : [undefined];
    const targetPeriods = signals.periods.length > 0 ? signals.periods : [undefined];

    for (const comp of targetCompanies) {
      for (const per of targetPeriods) {
        const subParts = [standaloneQuery, comp, per].filter(Boolean);
        subQueries.push({
          text: subParts.join(" "),
          sig: {
            filenames: signals.filenames,
            companies: comp ? [comp] : signals.companies,
            periods: per ? [per] : signals.periods,
            statementHints: signals.statementHints,
            prefersStandalone: signals.prefersStandalone,
          },
        });
      }
    }
    // Cap sub-queries to keep latency & embedding calls tight
    subQueries.splice(6);
  }

  const targetK = isMultiCompare ? Math.max(topK, 12) : topK;
  const perQueryK = isMultiCompare ? 6 : targetK;

  // Execute sub-queries in small batches of 2 to avoid transient connection resets
  const lists: RetrievedChunk[][] = [];
  for (let i = 0; i < subQueries.length; i += 2) {
    const batch = subQueries.slice(i, i + 2);
    const batchRes = await Promise.all(
      batch.map((sq) => runSingleHybridSearch(sq.text, sq.sig, perQueryK))
    );
    lists.push(...batchRes);
  }

  // Round-robin merge while deduplicating by chunk ID
  const seen = new Set<string>();
  const merged: RetrievedChunk[] = [];
  let rank = 0;
  while (merged.length < targetK) {
    let addedAny = false;
    for (const list of lists) {
      if (rank < list.length) {
        const item = list[rank];
        if (!seen.has(item.chunk.id)) {
          seen.add(item.chunk.id);
          merged.push(item);
          if (merged.length >= targetK) break;
        }
        addedAny = true;
      }
    }
    if (!addedAny) break;
    rank++;
  }

  return merged;
}
