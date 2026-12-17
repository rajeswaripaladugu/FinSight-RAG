/**
 * GET /api/page-text?doc=<filename>&page=<number>
 * Fallback endpoint returning indexed page chunks when raw PDFs are not deployed on Vercel.
 */

import { NextRequest, NextResponse } from "next/server";
import { getVectorStore } from "@/lib/vectorStore";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const doc = req.nextUrl.searchParams.get("doc")?.trim() || "";
  const page = Number(req.nextUrl.searchParams.get("page") || "1");

  if (!doc || !Number.isFinite(page) || page < 1) {
    return NextResponse.json({ error: "Invalid doc or page parameter." }, { status: 400 });
  }

  const { chunks, manifest } = getVectorStore();
  const docMeta = manifest.documents.find((d) => d.filename === doc);
  if (!docMeta) {
    return NextResponse.json({ error: "Document not found." }, { status: 404 });
  }

  const pageChunks = chunks
    .filter((c) => c.source_document === doc && c.page_number === page)
    .sort((a, b) => a.chunk_index - b.chunk_index)
    .map((c) => ({
      id: c.id,
      source_type: c.source_type,
      ocr_engine: c.ocr_engine,
      statement_type: c.statement_type,
      text: c.text.replace(/^\[Company:[^\]]+\]\s*/, "").trim(),
    }));

  return NextResponse.json({
    document: docMeta,
    page,
    chunks: pageChunks,
  });
}
