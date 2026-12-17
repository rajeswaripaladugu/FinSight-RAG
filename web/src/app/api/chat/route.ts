/**
 * POST /api/chat
 * Validates input, optionally rewrites follow-up queries using conversation history,
 * runs hybrid retrieval (vector + BM25 + metadata boost), and returns a grounded answer with sources.
 */

import { NextRequest, NextResponse } from "next/server";
import { buildSourceCitations, generateGroundedAnswer } from "@/lib/generator";
import { ApiConfigError, ApiRateLimitError } from "@/lib/llm";
import { retrieveChunks, rewriteQueryWithHistory } from "@/lib/retriever";
import type { ChatHistoryTurn } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

interface ChatRequestBody {
  message?: unknown;
  history?: unknown;
}

function sanitizeHistory(raw: unknown): ChatHistoryTurn[] {
  if (!Array.isArray(raw)) return [];
  const valid: ChatHistoryTurn[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      ("role" in item && (item.role === "user" || item.role === "assistant")) &&
      ("content" in item && typeof item.content === "string")
    ) {
      const content = item.content.trim();
      if (content) {
        valid.push({ role: item.role, content: content.slice(0, 2000) });
      }
    }
  }
  return valid.slice(-12);
}

export async function POST(req: NextRequest) {
  let body: ChatRequestBody;
  try {
    body = (await req.json()) as ChatRequestBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  if (typeof body.message !== "string" || body.message.trim().length === 0) {
    return NextResponse.json(
      { error: "Please enter a non-empty question." },
      { status: 400 }
    );
  }

  const message = body.message.trim();
  if (message.length > 2000) {
    return NextResponse.json(
      { error: "Question is too long (maximum 2000 characters)." },
      { status: 400 }
    );
  }

  const history = sanitizeHistory(body.history);

  try {
    const standaloneQuery = await rewriteQueryWithHistory(message, history);
    const retrieved = await retrieveChunks(standaloneQuery, 8);
    const { answer, provider } = await generateGroundedAnswer(message, retrieved, history);
    const sources = buildSourceCitations(retrieved);

    return NextResponse.json({
      answer,
      sources,
      rewritten_query: standaloneQuery !== message ? standaloneQuery : undefined,
      provider,
    });
  } catch (err) {
    if (err instanceof ApiRateLimitError) {
      return NextResponse.json(
        { error: err.message },
        { status: 429 }
      );
    }
    if (err instanceof ApiConfigError) {
      return NextResponse.json(
        { error: err.message },
        { status: 500 }
      );
    }
    console.error("[/api/chat] Error:", err);
    const detail = err instanceof Error ? err.message : "Unexpected server error.";
    return NextResponse.json(
      { error: `Failed to process your question: ${detail}` },
      { status: 500 }
    );
  }
}
