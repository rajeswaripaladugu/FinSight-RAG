/**
 * GET /api/pdf/[filename]
 * Streams the original PDF inline when available locally (allowing #page=N deep links),
 * or redirects to /viewer?doc=...&page=... when raw PDFs are not bundled (e.g. Vercel Hobby).
 */

import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getVectorStore } from "@/lib/vectorStore";

export const runtime = "nodejs";

function findPdfOnDisk(safeName: string): string | null {
  const candidates = [
    process.env.PDF_DIR ? path.join(process.env.PDF_DIR, safeName) : null,
    path.join(process.cwd(), "public", "pdfs", safeName),
    path.join(process.cwd(), "data", "pdfs", safeName),
    path.join(process.cwd(), "..", "data", safeName),
    path.join(process.cwd(), "data", safeName),
  ].filter((p): p is string => Boolean(p));

  for (const fullPath of candidates) {
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return fullPath;
    }
  }
  return null;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ filename: string }> }
) {
  const { filename } = await context.params;
  const safeName = path.basename(decodeURIComponent(filename));
  const pageParam = req.nextUrl.searchParams.get("page") || "1";

  // Verify the requested filename belongs to our indexed documents
  try {
    const { manifest } = getVectorStore();
    const isKnown = manifest.documents.some((d) => d.filename === safeName);
    if (!isKnown) {
      return NextResponse.json({ error: "Document not found in index." }, { status: 404 });
    }
  } catch {
    return NextResponse.json({ error: "Document index unavailable." }, { status: 500 });
  }

  const pdfPath = findPdfOnDisk(safeName);
  if (!pdfPath) {
    const viewerUrl = new URL("/viewer", req.url);
    viewerUrl.searchParams.set("doc", safeName);
    viewerUrl.searchParams.set("page", pageParam);
    return NextResponse.redirect(viewerUrl);
  }

  const fileBuffer = fs.readFileSync(pdfPath);
  return new NextResponse(fileBuffer, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${safeName}"`,
      "Cache-Control": "public, max-age=3600",
    },
  });
}
