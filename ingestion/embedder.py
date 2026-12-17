"""Resumable Gemini embedding client with L2 normalization, batching, and backoff."""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any

import numpy as np

from ingestion.chunker import Chunk
from ingestion.config import (
    EMBED_BASE_DELAY_SEC,
    EMBED_BATCH_SIZE,
    EMBED_CHECKPOINT_PATH,
    EMBED_MAX_RETRIES,
    EMBEDDING_DIM,
    GEMINI_API_KEY,
    GEMINI_EMBEDDING_MODEL,
)

logger = logging.getLogger(__name__)


def l2_normalize(vec: list[float] | np.ndarray) -> np.ndarray:
    """L2-normalize a vector so dot product equals cosine similarity."""
    arr = np.asarray(vec, dtype=np.float32)
    norm = float(np.linalg.norm(arr))
    if norm > 1e-12:
        arr = arr / norm
    return arr


def _load_checkpoint(checkpoint_path: Path) -> dict[str, np.ndarray]:
    """Load already-embedded chunk vectors from JSONL checkpoint."""
    vectors: dict[str, np.ndarray] = {}
    if not checkpoint_path.exists():
        return vectors
    with checkpoint_path.open("r", encoding="utf-8") as fh:
        for line_no, line in enumerate(fh, start=1):
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
                cid = rec["id"]
                vec = np.asarray(rec["vector"], dtype=np.float32)
                if vec.shape == (EMBEDDING_DIM,):
                    vectors[cid] = vec
            except Exception as exc:
                logger.warning("Skipping corrupt checkpoint line %d: %s", line_no, exc)
    return vectors


def _append_checkpoint(checkpoint_path: Path, items: list[tuple[str, np.ndarray]]) -> None:
    """Append newly embedded vectors to JSONL checkpoint immediately."""
    checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
    with checkpoint_path.open("a", encoding="utf-8") as fh:
        for cid, vec in items:
            fh.write(json.dumps({"id": cid, "vector": [round(float(x), 6) for x in vec]}) + "\n")


def _embed_batch_with_retry(client: Any, texts: list[str]) -> list[np.ndarray]:
    """Call Gemini batch embed_content with exponential backoff for rate limits."""
    from google.genai import types

    last_err: Exception | None = None
    for attempt in range(EMBED_MAX_RETRIES):
        try:
            resp = client.models.embed_content(
                model=GEMINI_EMBEDDING_MODEL,
                contents=texts,
                config=types.EmbedContentConfig(
                    task_type="RETRIEVAL_DOCUMENT",
                    output_dimensionality=EMBEDDING_DIM,
                ),
            )
            embeddings = resp.embeddings or []
            if len(embeddings) != len(texts):
                raise RuntimeError(f"Expected {len(texts)} embeddings, got {len(embeddings)}")
            return [l2_normalize(emb.values) for emb in embeddings]
        except Exception as exc:
            last_err = exc
            err_str = str(exc).lower()
            is_rate_limit = "429" in err_str or "quota" in err_str or "resource_exhausted" in err_str or "rate" in err_str
            delay = min(60.0, EMBED_BASE_DELAY_SEC * (2**attempt))
            if is_rate_limit:
                delay = max(delay, 10.0 * (attempt + 1))
            logger.warning(
                "Embedding batch retry %d/%d after error (%s). Sleeping %.1fs...",
                attempt + 1,
                EMBED_MAX_RETRIES,
                exc,
                delay,
            )
            time.sleep(delay)

    raise RuntimeError(f"Embedding batch failed after {EMBED_MAX_RETRIES} retries: {last_err}")


def embed_chunks(
    chunks: list[Chunk],
    resume: bool = True,
    checkpoint_path: Path = EMBED_CHECKPOINT_PATH,
    batch_size: int = EMBED_BATCH_SIZE,
) -> np.ndarray:
    """Embed all chunks using Gemini with checkpointing, returning shape (N, EMBEDDING_DIM) float32."""
    if not GEMINI_API_KEY:
        raise RuntimeError(
            "GEMINI_API_KEY is missing. Set it in .env (see .env.example) before running embeddings."
        )

    from google import genai

    client = genai.Client(api_key=GEMINI_API_KEY)

    cached: dict[str, np.ndarray] = {}
    if resume:
        cached = _load_checkpoint(checkpoint_path)
        if cached:
            logger.info("Resuming from checkpoint: %d vectors already embedded.", len(cached))
    elif checkpoint_path.exists():
        checkpoint_path.unlink()

    pending = [c for c in chunks if c.id not in cached]
    logger.info("Embedding %d pending chunks (total=%d, cached=%d)...", len(pending), len(chunks), len(chunks) - len(pending))

    total_batches = (len(pending) + batch_size - 1) // batch_size
    for b_idx in range(0, len(pending), batch_size):
        batch = pending[b_idx : b_idx + batch_size]
        texts = [c.text for c in batch]
        vectors = _embed_batch_with_retry(client, texts)
        pairs = [(c.id, vec) for c, vec in zip(batch, vectors)]
        _append_checkpoint(checkpoint_path, pairs)
        for cid, vec in pairs:
            cached[cid] = vec

        batch_num = (b_idx // batch_size) + 1
        if batch_num % 10 == 0 or batch_num == total_batches:
            logger.info("Embedded batch %d/%d (%d/%d chunks complete)", batch_num, total_batches, min(b_idx + batch_size, len(pending)), len(pending))
        # Gentle pacing to respect free-tier RPM limits
        time.sleep(0.35)

    ordered = np.vstack([cached[c.id] for c in chunks]).astype(np.float32)
    return ordered
