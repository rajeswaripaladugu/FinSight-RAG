"""Compact vector index storage (gzipped JSON + int8 quantized embeddings) and debug text dumps."""

from __future__ import annotations

import gzip
import json
import logging
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from ingestion.chunker import Chunk
from ingestion.config import (
    EMBEDDING_DIM,
    EXTRACTED_TEXT_DIR,
    GEMINI_EMBEDDING_MODEL,
    VERCEL_HOBBY_LIMIT_MB,
)
from ingestion.extractor import ExtractedDocument

logger = logging.getLogger(__name__)


def write_extracted_text_dump(doc: ExtractedDocument, dump_dir: Path = EXTRACTED_TEXT_DIR) -> Path:
    """Write human-readable extracted text per document for OCR & extraction debugging."""
    dump_dir.mkdir(parents=True, exist_ok=True)
    out_file = dump_dir / f"{Path(doc.source_document).stem}.txt"
    lines: list[str] = [
        f"# Extracted Text Dump: {doc.source_document}",
        f"# Total Pages: {doc.total_pages} | Text Pages: {doc.text_pages_count} | OCR Pages: {doc.ocr_pages_count}",
        "",
    ]
    for page in doc.pages:
        lines.append(f"=== Page {page.page_number} [source_type={page.source_type} | ocr_engine={page.ocr_engine}] ===")
        lines.append(page.text)
        lines.append("")
    out_file.write_text("\n".join(lines), encoding="utf-8")
    return out_file


def quantize_int8_per_vector(vectors: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Quantize L2-normalized float32 vectors to int8 with per-vector float32 scales."""
    if vectors.ndim != 2:
        raise ValueError(f"Expected 2D vector matrix, got shape {vectors.shape}")
    max_abs = np.max(np.abs(vectors), axis=1)
    scales = np.where(max_abs > 1e-12, max_abs / 127.0, 1.0).astype(np.float32)
    quantized = np.clip(np.rint(vectors / scales[:, None]), -127, 127).astype(np.int8)
    return quantized, scales


def save_compact_index(
    output_manifest_path: Path,
    chunks: list[Chunk],
    vectors: np.ndarray,
    docs_metadata: list[dict],
) -> dict[str, float]:
    """Save compact index files alongside output_manifest_path and return file sizes in MB."""
    out_dir = output_manifest_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)

    chunks_filename = "chunks.json.gz"
    emb_filename = "embeddings.int8.bin"
    scales_filename = "scales.f32.bin"

    chunks_path = out_dir / chunks_filename
    emb_path = out_dir / emb_filename
    scales_path = out_dir / scales_filename

    # 1. Gzipped JSON of chunk texts & metadata
    serialized_chunks = [asdict(c) for c in chunks]
    with gzip.open(chunks_path, "wt", encoding="utf-8", compresslevel=9) as gz:
        json.dump(serialized_chunks, gz, ensure_ascii=False, separators=(",", ":"))

    # 2. Int8 quantized embeddings + float32 per-vector scales (little-endian)
    quantized, scales = quantize_int8_per_vector(vectors)
    emb_path.write_bytes(quantized.tobytes(order="C"))
    scales_path.write_bytes(scales.astype("<f4").tobytes(order="C"))

    # 3. Manifest at output_manifest_path (e.g. web/data/index.json)
    manifest = {
        "version": 2,
        "format": "compact-int8-gz",
        "embedding_model": GEMINI_EMBEDDING_MODEL,
        "dimensions": EMBEDDING_DIM,
        "normalized": True,
        "num_chunks": len(chunks),
        "documents": docs_metadata,
        "files": {
            "chunks": chunks_filename,
            "embeddings": emb_filename,
            "scales": scales_filename,
        },
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    output_manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    sizes_mb = {
        output_manifest_path.name: output_manifest_path.stat().st_size / (1024 * 1024),
        chunks_filename: chunks_path.stat().st_size / (1024 * 1024),
        emb_filename: emb_path.stat().st_size / (1024 * 1024),
        scales_filename: scales_path.stat().st_size / (1024 * 1024),
    }
    total_mb = sum(sizes_mb.values())
    sizes_mb["total_mb"] = total_mb

    if total_mb > VERCEL_HOBBY_LIMIT_MB:
        logger.warning(
            "Total index size (%.2f MB) exceeds Vercel Hobby %.1f MB limit!",
            total_mb,
            VERCEL_HOBBY_LIMIT_MB,
        )
    return sizes_mb
