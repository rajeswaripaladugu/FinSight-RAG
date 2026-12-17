"""Configuration constants and environment loading for the ingestion pipeline."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from dotenv import load_dotenv

# Load .env from project root if present
PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")

SUPPORTED_EXTENSIONS = {".pdf", ".png", ".jpg", ".jpeg"}

# Text vs OCR detection thresholds
MIN_TEXT_CHARS = 50
OCR_DPI = 300
SCANNED_IMAGE_COVERAGE_THRESHOLD = 0.80
MIN_TESSERACT_CONFIDENCE = 60.0

# Chunking thresholds
PROSE_CHUNK_SIZE = 900
PROSE_CHUNK_OVERLAP = 150
TABLE_MAX_CHARS = 1600
MIN_CHUNK_CHARS = 80

# Models & Embeddings
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_EMBEDDING_MODEL = os.getenv("GEMINI_EMBEDDING_MODEL", "gemini-embedding-001").strip()
GEMINI_VISION_MODEL = os.getenv("GEMINI_VISION_MODEL", "gemini-3.5-flash").strip()
GEMINI_LLM_MODEL = os.getenv("GEMINI_LLM_MODEL", "gemini-3.5-flash").strip()
EMBEDDING_DIM = int(os.getenv("EMBEDDING_DIM", "256"))
TESSERACT_CMD = os.getenv("TESSERACT_CMD", "").strip()

# Batching & Rate limiting
EMBED_BATCH_SIZE = 100
EMBED_MAX_RETRIES = 6
EMBED_BASE_DELAY_SEC = 1.5
VISION_OCR_DELAY_SEC = 1.0  # polite pacing for free-tier RPM

# Vercel Hobby limit guardrails
VERCEL_HOBBY_LIMIT_MB = 50.0

# Output & checkpoint directories
DEFAULT_OUTPUT_DIR = PROJECT_ROOT / "ingestion" / "output"
EXTRACTED_TEXT_DIR = DEFAULT_OUTPUT_DIR / "extracted_text"
OCR_CACHE_PATH = DEFAULT_OUTPUT_DIR / "ocr_cache.json"
EMBED_CHECKPOINT_PATH = DEFAULT_OUTPUT_DIR / "embedding_checkpoint.jsonl"
LOG_FILE_PATH = DEFAULT_OUTPUT_DIR / "ingest.log"


@dataclass(frozen=True)
class IngestConfig:
    """Runtime configuration for an ingestion run."""

    input_dir: Path
    output_path: Path
    use_vision_fallback: bool = True
    use_llm_metadata: bool = False
    resume: bool = True
    max_files: int | None = None
