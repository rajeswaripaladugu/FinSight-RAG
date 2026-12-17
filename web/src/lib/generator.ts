/**
 * Grounded prompt construction and answer generation for financial RAG.
 */

import { generateCompletion } from "./llm";
import type { ChatHistoryTurn, RetrievedChunk, SourceCitation } from "./types";

const SYSTEM_PROMPT = `You are a meticulous senior financial analyst AI assistant.
Answer the user's question ONLY using the provided Context Excerpts from corporate financial reports.

Strict Rules:
1. Grounding: Never invent numbers, dates, or facts. If the provided context does not contain enough information to answer, say: "I couldn't find this in the provided documents."
2. Precision: Quote exact figures along with their units and currency (e.g., ₹10,493 crore, $450 million, 11.2%). Preserve negative signs or accounting parentheses.
3. Comparisons & Calculations: When comparing periods or companies, present a clear Markdown table or structured bullet list and briefly show any arithmetic differences or percentage changes in plain text (e.g., (22,860 / 88,538) * 100 = +25.82%). Do NOT use LaTeX math syntax ($...$, $$...$$, or \frac).
4. OCR Caution: Some excerpts come from OCR ([OCR]). If an OCR-sourced number looks inconsistent, truncated, or ambiguous, explicitly note that it came from OCR and flag the potential uncertainty.
5. Citations: Cite your sources inline using bracketed numbers like [1], [2] corresponding to the numbered context blocks (and mention document/page when helpful).`;

export function formatContextPrompt(retrieved: RetrievedChunk[]): string {
  return retrieved
    .map((item, idx) => {
      const c = item.chunk;
      const modeLabel = c.source_type === "ocr" ? `OCR (${c.ocr_engine})` : "TEXT";
      return (
        `[${idx + 1}] [Source: ${c.source_document} | Page ${c.page_number} | ${modeLabel} | ` +
        `${c.company_name} | ${c.statement_type} | ${c.period}]\n${c.text}`
      );
    })
    .join("\n\n---\n\n");
}

export function buildSourceCitations(retrieved: RetrievedChunk[]): SourceCitation[] {
  return retrieved.map((item) => {
    const c = item.chunk;
    // Strip the prepended [Company: ...] header from snippet preview for cleaner UI display
    const body = c.text.replace(/^\[Company:[^\]]+\]\s*/, "").trim();
    const snippet = body.length > 260 ? `${body.slice(0, 260)}...` : body;
    return {
      document: c.source_document,
      page: c.page_number,
      source_type: c.source_type,
      ocr_engine: c.ocr_engine,
      company_name: c.company_name,
      statement_type: c.statement_type,
      period: c.period,
      snippet,
      score: Number(item.score.toFixed(4)),
    };
  });
}

export async function generateGroundedAnswer(
  question: string,
  retrieved: RetrievedChunk[],
  history: ChatHistoryTurn[]
): Promise<{ answer: string; provider: string }> {
  if (retrieved.length === 0) {
    return {
      answer: "I couldn't find this in the provided documents.",
      provider: "none",
    };
  }

  const contextBlock = formatContextPrompt(retrieved);
  const recentHistory = history
    .slice(-6)
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content.slice(0, 300)}`)
    .join("\n");

  const userPrompt = [
    recentHistory ? `Recent Conversation:\n${recentHistory}\n` : "",
    `Context Excerpts:\n${contextBlock}\n`,
    `Question: ${question}\n`,
    "Provide a clear, accurate, well-cited answer:",
  ]
    .filter(Boolean)
    .join("\n");

  const { text, provider } = await generateCompletion({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    temperature: 0.1,
    maxOutputTokens: 4096,
    thinkingBudget: 512,
  });

  return {
    answer: text || "I couldn't find this in the provided documents.",
    provider,
  };
}
