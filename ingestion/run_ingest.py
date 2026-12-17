"""CLI entry point for the multi-modal financial document ingestion pipeline.

Usage:
    python ingestion/run_ingest.py --input ./data --output ./web/data/index.json
"""

from __future__ import annotations

import argparse
import logging
import sys
from collections import Counter
from pathlib import Path

# Allow running directly as `python ingestion/run_ingest.py` from repo root
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ingestion.chunker import Chunk, chunk_document
from ingestion.config import EXTRACTED_TEXT_DIR, LOG_FILE_PATH, IngestConfig
from ingestion.embedder import embed_chunks
from ingestion.extractor import discover_files, extract_document
from ingestion.metadata import detect_period, extract_company_from_text_or_filename
from ingestion.ocr import OCRProcessor
from ingestion.storage import save_compact_index, write_extracted_text_dump


def setup_logging(log_file: Path) -> None:
    """Configure dual console + file logging."""
    log_file.parent.mkdir(parents=True, exist_ok=True)
    fmt = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
    handlers: list[logging.Handler] = [
        logging.StreamHandler(sys.stdout),
        logging.FileHandler(log_file, encoding="utf-8"),
    ]
    logging.basicConfig(level=logging.INFO, format=fmt, handlers=handlers, force=True)


def run_pipeline(cfg: IngestConfig, extract_only: bool = False) -> int:
    """Execute discovery, extraction/OCR, chunking, embedding, and compact index export."""
    logger = logging.getLogger("run_ingest")

    if not cfg.input_dir.exists():
        logger.error("Input directory does not exist: %s", cfg.input_dir)
        return 1

    files = discover_files(cfg.input_dir)
    if cfg.max_files is not None:
        files = files[: cfg.max_files]

    if not files:
        logger.error("No supported files (.pdf, .png, .jpg, .jpeg) found in %s", cfg.input_dir)
        return 1

    logger.info("Discovered %d supported files in %s", len(files), cfg.input_dir)
    ocr_processor = OCRProcessor(use_vision_fallback=cfg.use_vision_fallback)

    all_chunks: list[Chunk] = []
    docs_metadata: list[dict] = []
    ocr_engines: Counter[str] = Counter()
    total_text_pages = 0
    total_ocr_pages = 0
    total_blank_pages = 0
    failures: list[str] = []

    for idx, file_path in enumerate(files, start=1):
        logger.info("[%d/%d] Processing %s...", idx, len(files), file_path.name)
        try:
            extracted_doc = extract_document(file_path, ocr_processor)
            write_extracted_text_dump(extracted_doc, EXTRACTED_TEXT_DIR)
            ocr_processor.save_cache()

            total_text_pages += extracted_doc.text_pages_count
            total_ocr_pages += extracted_doc.ocr_pages_count
            total_blank_pages += extracted_doc.skipped_blank_pages
            failures.extend(extracted_doc.errors)

            for page in extracted_doc.pages:
                if page.source_type == "ocr":
                    ocr_engines[page.ocr_engine] += 1

            doc_chunks = chunk_document(extracted_doc, use_llm_metadata=cfg.use_llm_metadata)
            all_chunks.extend(doc_chunks)

            first_text = "\n".join(p.text for p in extracted_doc.pages[:3])
            company_name = doc_chunks[0].company_name if doc_chunks else extract_company_from_text_or_filename(file_path.name, first_text)
            period = doc_chunks[0].period if doc_chunks else detect_period(file_path.name, first_text)

            docs_metadata.append(
                {
                    "filename": extracted_doc.source_document,
                    "company_name": company_name,
                    "period": period,
                    "total_pages": extracted_doc.total_pages,
                    "text_pages": extracted_doc.text_pages_count,
                    "ocr_pages": extracted_doc.ocr_pages_count,
                    "chunks": len(doc_chunks),
                    "size_bytes": file_path.stat().st_size,
                }
            )
            logger.info(
                "  -> %s | company=%s | period=%s | text=%d, ocr=%d, blank=%d, chunks=%d",
                extracted_doc.source_document,
                company_name,
                period,
                extracted_doc.text_pages_count,
                extracted_doc.ocr_pages_count,
                extracted_doc.skipped_blank_pages,
                len(doc_chunks),
            )
        except Exception as exc:
            err_msg = f"{file_path.name}: {exc}"
            logger.exception("Failed processing file %s", file_path.name)
            failures.append(err_msg)

    table_chunks = sum(1 for c in all_chunks if c.is_table)
    summary_chunks = sum(1 for c in all_chunks if c.statement_type == "document_summary")
    prose_chunks = len(all_chunks) - table_chunks - summary_chunks

    logger.info("============================================================")
    logger.info("EXTRACTION & CHUNKING SUMMARY")
    logger.info("  Files processed      : %d", len(docs_metadata))
    logger.info("  Text pages           : %d", total_text_pages)
    logger.info("  OCR pages            : %d (engines: %s)", total_ocr_pages, dict(ocr_engines))
    logger.info("  Skipped blank pages  : %d", total_blank_pages)
    logger.info("  Total chunks         : %d (table=%d, prose=%d, summaries=%d)", len(all_chunks), table_chunks, prose_chunks, summary_chunks)
    logger.info("  Errors / Failures    : %d", len(failures))
    logger.info("  Extracted text dumps : %s", EXTRACTED_TEXT_DIR)
    logger.info("============================================================")

    if extract_only:
        logger.info("--extract-only set; skipping embedding and index generation.")
        return 0

    if not all_chunks:
        logger.error("Zero chunks produced; aborting index write.")
        return 1

    vectors = embed_chunks(all_chunks, resume=cfg.resume)
    sizes_mb = save_compact_index(cfg.output_path, all_chunks, vectors, docs_metadata)

    logger.info("============================================================")
    logger.info("FINAL INDEX REPORT (Vercel Hobby limit: 50.00 MB)")
    for fname, mb in sizes_mb.items():
        if fname != "total_mb":
            logger.info("  %-24s : %.3f MB", fname, mb)
    logger.info("  TOTAL INDEX SIZE         : %.3f MB", sizes_mb["total_mb"])
    logger.info("============================================================")

    if failures:
        logger.warning("Completed with %d non-fatal errors (see %s).", len(failures), LOG_FILE_PATH)
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Ingest financial documents into compact RAG index.")
    parser.add_argument("--input", type=Path, default=Path("./data"), help="Input directory of financial files.")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("./web/data/index.json"),
        help="Output manifest path (sidecar compact files written to the same folder).",
    )
    parser.add_argument("--no-vision-fallback", action="store_true", help="Disable Gemini Vision OCR fallback.")
    parser.add_argument("--llm-metadata", action="store_true", help="Allow LLM fallback for unknown company names.")
    parser.add_argument("--no-resume", action="store_true", help="Ignore embedding checkpoint and re-embed all chunks.")
    parser.add_argument("--extract-only", action="store_true", help="Run extraction, OCR, and chunking only (no embeddings).")
    parser.add_argument("--max-files", type=int, default=None, help="Limit number of files (for quick testing).")
    return parser.parse_args()


if __name__ == "__main__":
    setup_logging(LOG_FILE_PATH)
    args = parse_args()
    config = IngestConfig(
        input_dir=args.input,
        output_path=args.output,
        use_vision_fallback=not args.no_vision_fallback,
        use_llm_metadata=args.llm_metadata,
        resume=not args.no_resume,
        max_files=args.max_files,
    )
    raise SystemExit(run_pipeline(config, extract_only=args.extract_only))
