"""Document discovery and per-page text / OCR extraction for PDFs and images."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import fitz  # PyMuPDF

from ingestion.config import (
    MIN_TEXT_CHARS,
    OCR_DPI,
    SCANNED_IMAGE_COVERAGE_THRESHOLD,
    SUPPORTED_EXTENSIONS,
)
from ingestion.ocr import OCRProcessor, is_text_garbled

logger = logging.getLogger(__name__)

# Common Indian annual report font glyph issue where '₹' extracts as backtick '`'
RUPEE_BACKTICK_RE = re.compile(r"`(\s*(?:in\s+)?(?:crore|crores|lakhs?|million|billion|\d))", re.IGNORECASE)


@dataclass
class ExtractedPage:
    """Extracted text and provenance for a single page or standalone image."""

    source_document: str
    page_number: int
    text: str
    source_type: str  # "text" | "ocr"
    ocr_engine: str   # "none" | "tesseract-psm6" | "tesseract-psm4" | "gemini-vision" | ...


@dataclass
class ExtractedDocument:
    """All extracted pages and summary stats for a single input file."""

    source_document: str
    file_path: Path
    total_pages: int
    pages: list[ExtractedPage] = field(default_factory=list)
    text_pages_count: int = 0
    ocr_pages_count: int = 0
    skipped_blank_pages: int = 0
    errors: list[str] = field(default_factory=list)


def normalize_extracted_text(text: str) -> str:
    """Clean minor PDF extraction artifacts without altering numbers."""
    text = RUPEE_BACKTICK_RE.sub(r"₹\1", text)
    # Collapse excessive blank lines while keeping paragraph/table breaks
    text = re.sub(r"\n{4,}", "\n\n\n", text)
    return text.strip()


def discover_files(input_dir: Path) -> list[Path]:
    """Walk input_dir recursively, returning supported files and logging unsupported ones."""
    supported: list[Path] = []
    for path in sorted(input_dir.rglob("*")):
        if not path.is_file():
            continue
        ext = path.suffix.lower()
        if ext in SUPPORTED_EXTENSIONS:
            supported.append(path)
        else:
            logger.warning("Skipping unsupported file type '%s': %s", ext or "<none>", path)
    return supported


def _render_page_png(page: fitz.Page, dpi: int = OCR_DPI) -> bytes:
    """Rasterize a PyMuPDF page at the requested DPI into PNG bytes."""
    scale = dpi / 72.0
    mat = fitz.Matrix(scale, scale)
    pix = page.get_pixmap(matrix=mat, alpha=False)
    return pix.tobytes("png")


def _extract_pdf_page(
    page: fitz.Page,
    filename: str,
    page_num: int,
    ocr_processor: OCRProcessor,
) -> Optional[ExtractedPage]:
    """Extract a single PDF page via direct text or OCR fallback."""
    raw_text = page.get_text("text", sort=True) or ""
    cleaned = normalize_extracted_text(raw_text)

    has_enough_text = len(cleaned) > MIN_TEXT_CHARS
    if has_enough_text and not is_text_garbled(cleaned):
        return ExtractedPage(
            source_document=filename,
            page_number=page_num,
            text=cleaned,
            source_type="text",
            ocr_engine="none",
        )

    # Check image coverage only when text is missing or looks garbled
    infos = page.get_image_info()
    page_area = max(page.rect.get_area(), 1.0)
    img_coverage = sum(fitz.Rect(im["bbox"]).get_area() for im in infos) / page_area

    if has_enough_text and img_coverage < SCANNED_IMAGE_COVERAGE_THRESHOLD:
        # Text came from vector font rather than a scanned page image
        return ExtractedPage(
            source_document=filename,
            page_number=page_num,
            text=cleaned,
            source_type="text",
            ocr_engine="none",
        )

    # Low-text page with zero images is blank / decorative notes divider -> skip OCR
    if not has_enough_text and len(infos) == 0:
        return None

    # Rasterize and run OCR
    png_bytes = _render_page_png(page, dpi=OCR_DPI)
    cache_key = f"{filename}::p{page_num}"
    hint = f"File: {filename}, Page {page_num}"
    ocr_text, engine = ocr_processor.extract_text(png_bytes, cache_key=cache_key, context_hint=hint)
    ocr_cleaned = normalize_extracted_text(ocr_text)

    if not ocr_cleaned:
        return None

    return ExtractedPage(
        source_document=filename,
        page_number=page_num,
        text=ocr_cleaned,
        source_type="ocr",
        ocr_engine=engine,
    )


def extract_document(file_path: Path, ocr_processor: OCRProcessor) -> ExtractedDocument:
    """Extract all pages from a PDF or standalone image file with per-page fault tolerance."""
    filename = file_path.name
    ext = file_path.suffix.lower()

    if ext in {".png", ".jpg", ".jpeg"}:
        doc_result = ExtractedDocument(source_document=filename, file_path=file_path, total_pages=1)
        try:
            img_bytes = file_path.read_bytes()
            cache_key = f"{filename}::p1"
            ocr_text, engine = ocr_processor.extract_text(
                img_bytes, cache_key=cache_key, context_hint=f"Image file: {filename}"
            )
            cleaned = normalize_extracted_text(ocr_text)
            if cleaned:
                doc_result.pages.append(
                    ExtractedPage(
                        source_document=filename,
                        page_number=1,
                        text=cleaned,
                        source_type="ocr",
                        ocr_engine=engine,
                    )
                )
                doc_result.ocr_pages_count = 1
            else:
                doc_result.skipped_blank_pages = 1
        except Exception as exc:
            msg = f"{filename} (image): {exc}"
            logger.error("Failed extracting image %s", msg)
            doc_result.errors.append(msg)
        return doc_result

    # PDF path
    pdf_doc = fitz.open(str(file_path))
    doc_result = ExtractedDocument(
        source_document=filename,
        file_path=file_path,
        total_pages=len(pdf_doc),
    )

    try:
        for idx, page in enumerate(pdf_doc):
            page_num = idx + 1
            try:
                extracted = _extract_pdf_page(page, filename, page_num, ocr_processor)
                if extracted is None:
                    doc_result.skipped_blank_pages += 1
                    continue
                doc_result.pages.append(extracted)
                if extracted.source_type == "text":
                    doc_result.text_pages_count += 1
                else:
                    doc_result.ocr_pages_count += 1
            except Exception as exc:
                msg = f"{filename} page {page_num}: {exc}"
                logger.warning("Page extraction error (%s)", msg)
                doc_result.errors.append(msg)
    finally:
        pdf_doc.close()

    return doc_result
