"use client";

import React, { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ChevronLeft, ChevronRight, FileText, ScanText } from "lucide-react";
import type { DocumentMeta } from "@/lib/types";

interface PageChunkItem {
  id: string;
  source_type: "text" | "ocr";
  ocr_engine: string;
  statement_type: string;
  text: string;
}

function ViewerContent() {
  const params = useSearchParams();
  const router = useRouter();
  const doc = params.get("doc") || "";
  const page = Math.max(1, Number(params.get("page") || "1") || 1);

  const [meta, setMeta] = useState<DocumentMeta | null>(null);
  const [chunks, setChunks] = useState<PageChunkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!doc) {
      setError("No document specified.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    fetch(`/api/page-text?doc=${encodeURIComponent(doc)}&page=${page}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) {
          setError(data.error);
        } else {
          setMeta(data.document);
          setChunks(data.chunks || []);
        }
      })
      .catch(() => setError("Failed to load extracted page content."))
      .finally(() => setLoading(false));
  }, [doc, page]);

  function goToPage(nextPage: number) {
    router.push(`/viewer?doc=${encodeURIComponent(doc)}&page=${Math.max(1, nextPage)}`);
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-10 border-b border-slate-800 bg-slate-900/90 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Chat
            </Link>
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold">
                <FileText className="h-4 w-4 text-blue-400" />
                <span>{doc || "Document Viewer"}</span>
              </div>
              {meta && (
                <p className="text-[11px] text-slate-400">
                  {meta.company_name} • {meta.period} • {meta.total_pages} pages
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => goToPage(page - 1)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs hover:bg-slate-800 disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Prev
            </button>
            <span className="text-xs font-medium text-slate-300">
              Page {page}
              {meta ? ` / ${meta.total_pages}` : ""}
            </span>
            <button
              type="button"
              disabled={meta ? page >= meta.total_pages : false}
              onClick={() => goToPage(page + 1)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs hover:bg-slate-800 disabled:opacity-40"
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-6">
        <p className="mb-4 rounded-xl border border-blue-500/30 bg-blue-500/10 px-3.5 py-2 text-xs text-blue-200">
          Showing indexed extracted text for this page (raw PDF binary is not bundled in this deployment).
        </p>

        {loading ? (
          <p className="text-xs text-slate-400">Loading page content...</p>
        ) : error ? (
          <p className="text-xs text-red-400">{error}</p>
        ) : chunks.length === 0 ? (
          <p className="text-xs text-slate-400">
            No indexed text found on page {page} (blank or filtered cover page).
          </p>
        ) : (
          <div className="space-y-4">
            {chunks.map((c) => (
              <div
                key={c.id}
                className="rounded-2xl border border-slate-800 bg-slate-900 p-4 text-xs leading-relaxed"
              >
                <div className="mb-2 flex items-center justify-between text-[11px] text-slate-400">
                  <span className="uppercase tracking-wide">{c.statement_type}</span>
                  {c.source_type === "ocr" ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
                      <ScanText className="h-3 w-3" />
                      OCR · {c.ocr_engine}
                    </span>
                  ) : (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                      TEXT
                    </span>
                  )}
                </div>
                <pre className="whitespace-pre-wrap font-sans text-slate-200">{c.text}</pre>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}

export default function ViewerPage() {
  return (
    <Suspense fallback={<div className="p-6 text-xs text-slate-400">Loading viewer...</div>}>
      <ViewerContent />
    </Suspense>
  );
}
