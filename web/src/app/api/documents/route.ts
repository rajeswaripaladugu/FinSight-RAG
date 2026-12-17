/**
 * GET /api/documents
 * Returns indexed document metadata from web/data/index.json for the sidebar knowledge base.
 */

import { NextResponse } from "next/server";
import { getVectorStore } from "@/lib/vectorStore";

export const runtime = "nodejs";

export async function GET() {
  try {
    const { manifest } = getVectorStore();
    return NextResponse.json({
      num_chunks: manifest.num_chunks,
      dimensions: manifest.dimensions,
      embedding_model: manifest.embedding_model,
      created_at: manifest.created_at,
      documents: manifest.documents,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unable to load document index.";
    return NextResponse.json({ error: msg, documents: [], num_chunks: 0 }, { status: 500 });
  }
}
