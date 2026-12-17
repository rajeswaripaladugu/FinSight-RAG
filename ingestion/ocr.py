"""OCR pipeline with OpenCV preprocessing, dual-PSM Tesseract, and Gemini Vision fallback."""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

import cv2
import numpy as np
from PIL import Image
import pytesseract

from ingestion.config import (
    GEMINI_API_KEY,
    GEMINI_VISION_MODEL,
    MIN_TESSERACT_CONFIDENCE,
    OCR_CACHE_PATH,
    TESSERACT_CMD,
    VISION_OCR_DELAY_SEC,
)

logger = logging.getLogger(__name__)

# Configure Tesseract executable path on Windows if available
if TESSERACT_CMD:
    pytesseract.pytesseract.tesseract_cmd = TESSERACT_CMD
else:
    for candidate in (
        r"C:\Program Files\Tesseract-OCR\tesseract.exe",
        r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
    ):
        if os.path.exists(candidate):
            pytesseract.pytesseract.tesseract_cmd = candidate
            break


def is_text_garbled(text: str) -> bool:
    """Detect poorly OCR'd embedded PDF layers or noisy OCR outputs.

    Checks for OCR artifact patterns observed in scanned PDFs with bad embedded text
    (e.g., '019·2SSS5SSS', 'E;;cluding', 'Charten:d', 'l<hodiyar', '3,st').
    """
    stripped = text.strip()
    if len(stripped) < 20:
        return True

    tokens = stripped.split()
    if not tokens:
        return True

    # Count tokens with suspicious internal punctuation or OCR glyph noise
    suspicious = 0
    alpha_chars = sum(c.isalpha() for c in stripped)
    digit_chars = sum(c.isdigit() for c in stripped)
    total_non_space = sum(not c.isspace() for c in stripped)

    if total_non_space == 0:
        return True

    # Unusual non-standard symbols inside text (e.g. ·, ;;, < inside words, ~, ^)
    weird_punct = sum(stripped.count(ch) for ch in ("·", ";;", "~", "«", "»", "¦", "!?"))
    if weird_punct >= 2:
        return True

    # Common OCR misreads seen in scanned Indian corporate filings
    ocr_typo_re = re.compile(
        r"(?:\bAOAN[If]\b|\bCharten:?d\b|\bfmancia[!l]\b|\binfonnation\b|\bNatfonal\b|"
        r"\b3,st\b|\b[1l]st\s+March\b|\bE;;cluding\b|\bRs\s+O\s+Crore|\b(?:l<|f<)hodiyar\b|"
        r"[A-Za-z][!?;:<>{}|~^][A-Za-z]|[0-9][A-Za-z]{2,}[0-9])"
    )
    for tok in tokens:
        if ocr_typo_re.search(tok):
            suspicious += 1

    # Even 1.2% OCR glyph errors on a full-page scan means the embedded text layer is unreliable
    if len(tokens) >= 15 and (suspicious / len(tokens)) > 0.012:
        return True
    if suspicious >= 3:
        return True

    # Very low alphanumeric ratio suggests symbol garbage
    alnum_ratio = (alpha_chars + digit_chars) / total_non_space
    if alnum_ratio < 0.45 and len(stripped) > 60:
        return True

    return False


def preprocess_image_for_ocr(image_bytes: bytes) -> tuple[np.ndarray, bytes]:
    """Preprocess an image (grayscale, upscale, denoise, adaptive threshold) for OCR.

    Returns:
        Tuple of (thresholded OpenCV image for Tesseract, clean PNG bytes for Vision OCR).
    """
    arr = np.frombuffer(image_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("Unable to decode image bytes for OCR preprocessing")

    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)

    # Upscale small images so small financial table digits are legible
    h, w = gray.shape[:2]
    if w < 1800:
        scale = min(2.5, 1800.0 / max(w, 1))
        gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)

    # Fast edge-preserving denoise + local contrast enhancement
    denoised = cv2.bilateralFilter(gray, d=5, sigmaColor=35, sigmaSpace=35)

    # Adaptive Gaussian thresholding for uneven scan illumination
    thresh = cv2.adaptiveThreshold(
        denoised,
        255,
        cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY,
        31,
        11,
    )

    # Encode enhanced grayscale image (better for Vision LLM than binary) as PNG
    _, png_buf = cv2.imencode(".png", denoised)
    return thresh, png_buf.tobytes()


def _run_tesseract_psm(pil_img: Image.Image, psm: int) -> tuple[str, float]:
    """Run Tesseract with a specific PSM and return (text, mean_confidence)."""
    config = f"--oem 3 --psm {psm}"
    data = pytesseract.image_to_data(pil_img, config=config, output_type=pytesseract.Output.DICT)
    confs = [float(c) for c, txt in zip(data["conf"], data["text"]) if str(c) != "-1" and txt.strip()]
    mean_conf = sum(confs) / len(confs) if confs else 0.0
    text = pytesseract.image_to_string(pil_img, config=config)
    return text.strip(), mean_conf


class OCRProcessor:
    """Multi-stage OCR engine: Tesseract (psm 6 vs psm 4) with Gemini Vision fallback and disk cache."""

    def __init__(self, use_vision_fallback: bool = True, cache_path: Path = OCR_CACHE_PATH) -> None:
        self.use_vision_fallback = use_vision_fallback
        self.cache_path = cache_path
        self._cache: dict[str, dict[str, Any]] = self._load_cache()
        self._tesseract_available: Optional[bool] = None
        self._vision_client: Any = None

    def _load_cache(self) -> dict[str, dict[str, Any]]:
        if self.cache_path.exists():
            try:
                return json.loads(self.cache_path.read_text(encoding="utf-8"))
            except Exception:
                return {}
        return {}

    def save_cache(self) -> None:
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(json.dumps(self._cache, ensure_ascii=False, indent=2), encoding="utf-8")

    def _check_tesseract(self) -> bool:
        if self._tesseract_available is None:
            try:
                pytesseract.get_tesseract_version()
                self._tesseract_available = True
            except Exception:
                self._tesseract_available = False
                logger.info("Tesseract binary not found on system; Gemini Vision OCR fallback will handle scanned pages.")
        return self._tesseract_available

    def _get_vision_client(self) -> Any:
        if self._vision_client is None and GEMINI_API_KEY:
            from google import genai

            self._vision_client = genai.Client(api_key=GEMINI_API_KEY)
        return self._vision_client

    def _run_gemini_vision_ocr(self, png_bytes: bytes, context_hint: str = "") -> str:
        """Use Gemini Vision to transcribe scanned financial pages/tables cleanly."""
        client = self._get_vision_client()
        if client is None:
            raise RuntimeError("GEMINI_API_KEY is not set; cannot run Gemini Vision OCR fallback.")

        from google.genai import types

        prompt = (
            "You are a precise financial document OCR engine. "
            "Transcribe ALL visible text, headings, footnotes, and tables from this page image verbatim.\n"
            "Rules:\n"
            "1. Format financial tables as clean Markdown tables (| Col1 | Col2 | ... |), preserving every row, column alignment, negative parentheses like (1,234), currency symbols (₹, $, €), and units (crore, lakhs, million).\n"
            "2. Do NOT summarize, skip rows, or invent numbers. If a digit is unreadable, write [illegible].\n"
            "3. If the page is purely a decorative cover photo or blank with no substantive text, output only the visible title/text or '[NO_TEXT]'.\n"
        )
        if context_hint:
            prompt += f"Document context: {context_hint}\n"

        last_err: Optional[Exception] = None
        for attempt in range(5):
            try:
                time.sleep(VISION_OCR_DELAY_SEC)
                resp = client.models.generate_content(
                    model=GEMINI_VISION_MODEL,
                    contents=[
                        types.Part.from_bytes(data=png_bytes, mime_type="image/png"),
                        prompt,
                    ],
                )
                text = (resp.text or "").strip()
                if text == "[NO_TEXT]":
                    return ""
                return text
            except Exception as exc:
                last_err = exc
                wait = min(30.0, 2.0 ** (attempt + 1))
                logger.warning("Gemini Vision OCR retry %d/5 after error: %s (sleeping %.1fs)", attempt + 1, exc, wait)
                time.sleep(wait)
        raise RuntimeError(f"Gemini Vision OCR failed after retries: {last_err}")

    def extract_text(self, image_bytes: bytes, cache_key: str, context_hint: str = "") -> tuple[str, str]:
        """Run OCR on image bytes, returning (extracted_text, ocr_engine_used)."""
        if cache_key in self._cache:
            cached = self._cache[cache_key]
            return cached["text"], cached["engine"]

        has_tesseract = self._check_tesseract()
        if not has_tesseract and not (self.use_vision_fallback and GEMINI_API_KEY):
            return "", "ocr-unavailable"

        thresh_img, clean_png = preprocess_image_for_ocr(image_bytes)
        pil_thresh = Image.fromarray(thresh_img)

        best_text = ""
        best_conf = 0.0
        best_engine = "none"

        if has_tesseract:
            try:
                text6, conf6 = _run_tesseract_psm(pil_thresh, 6)
                text4, conf4 = _run_tesseract_psm(pil_thresh, 4)

                # Prefer higher confidence, breaking ties in favor of psm 6 (better for tables)
                score6 = conf6 + (2.0 if len(text6) > 50 else 0.0)
                score4 = conf4 + (2.0 if len(text4) > 50 else 0.0)
                if score6 >= score4:
                    best_text, best_conf, best_engine = text6, conf6, "tesseract-psm6"
                else:
                    best_text, best_conf, best_engine = text4, conf4, "tesseract-psm4"
            except Exception as exc:
                logger.warning("Tesseract failed for %s: %s", cache_key, exc)

        needs_fallback = (
            not best_text
            or best_conf < MIN_TESSERACT_CONFIDENCE
            or is_text_garbled(best_text)
        )

        if needs_fallback and self.use_vision_fallback and GEMINI_API_KEY:
            try:
                vision_text = self._run_gemini_vision_ocr(clean_png, context_hint=context_hint)
                best_text = vision_text
                best_engine = "gemini-vision"
            except Exception as exc:
                logger.error("Gemini Vision fallback failed for %s: %s", cache_key, exc)
                if not best_engine or best_engine == "none":
                    best_engine = "ocr-failed"

        if best_text.strip() and best_engine not in {"none", "ocr-failed"}:
            self._cache[cache_key] = {"text": best_text, "engine": best_engine}
            self.save_cache()
        return best_text, best_engine
