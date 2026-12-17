"""Document-level and page-level metadata extraction for financial reports."""

from __future__ import annotations

import logging
import re
from typing import Optional

from ingestion.config import GEMINI_API_KEY, GEMINI_LLM_MODEL

logger = logging.getLogger(__name__)

# Known canonical company patterns (regex -> canonical display name)
COMPANY_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"adani\s+green(?:\s+energy)?|(?:^|[^a-z0-9])agel(?:[^a-z0-9]|$)", re.IGNORECASE),
        "Adani Green Energy Limited (AGEL)",
    ),
    (
        re.compile(r"renew\s+energy\s+global|renew\s+power|(?:^|[^a-z0-9])renew(?:[^a-z0-9]|$)", re.IGNORECASE),
        "ReNew Energy Global PLC (ReNew)",
    ),
    (
        re.compile(r"waaree\s+energies|(?:^|[^a-z0-9])waaree(?:[^a-z0-9]|$)|(?:^|[^a-z0-9])waree(?:[^a-z0-9]|$)", re.IGNORECASE),
        "Waaree Energies Limited (Waaree)",
    ),
]

STATEMENT_RULES: list[tuple[str, list[re.Pattern[str]]]] = [
    (
        "balance_sheet",
        [
            re.compile(r"\b(consolidated|standalone)?\s*balance\s+sheet\b", re.IGNORECASE),
            re.compile(r"\bstatements?\s+of\s+financial\s+position\b", re.IGNORECASE),
            re.compile(r"\bequity\s+and\s+liabilities\b", re.IGNORECASE),
        ],
    ),
    (
        "income_statement",
        [
            re.compile(r"\bstatement\s+of\s+profit\s+and\s+loss\b", re.IGNORECASE),
            re.compile(r"\bstatements?\s+of\s+operations\b", re.IGNORECASE),
            re.compile(r"\bincome\s+statement\b", re.IGNORECASE),
            re.compile(r"\bfinancial\s+results\s+for\s+the\s+(quarter|year)\b", re.IGNORECASE),
        ],
    ),
    (
        "cash_flow",
        [
            re.compile(r"\b(consolidated|standalone)?\s*cash\s+flow\s+statement\b", re.IGNORECASE),
            re.compile(r"\bstatements?\s+of\s+cash\s+flows?\b", re.IGNORECASE),
            re.compile(r"\bcash\s+flow\s+from\s+operating\s+activities\b", re.IGNORECASE),
        ],
    ),
]

PERIOD_FILENAME_RE = re.compile(r"(Q[1-4][-_ ]?FY\d{2,4}|FY\d{2,4})", re.IGNORECASE)
PERIOD_TEXT_RE = re.compile(
    r"\b(Q[1-4]\s*FY\s*\d{2,4}|FY\s*\d{2,4}(?:-\d{2,4})?|20\d{2}-\d{2}|"
    r"(?:year|quarter|period)\s+ended\s+(?:March\s+31|31st\s+March|December\s+31),?\s*20\d{2})\b",
    re.IGNORECASE,
)


def extract_company_from_text_or_filename(filename: str, first_pages_text: str) -> str:
    """Identify the company name from first-page text or filename, with optional LLM fallback."""
    combined = f"{filename}\n{first_pages_text[:4000]}"
    for pattern, canonical in COMPANY_PATTERNS:
        if pattern.search(combined):
            return canonical

    # Generic pattern: "XYZ Limited" / "XYZ Inc." / "XYZ PLC" in first-page text
    match = re.search(
        r"\b([A-Z][A-Za-z0-9&.,' -]{2,50}\s+(?:Limited|Ltd\.?|Inc\.?|Corp\.?|PLC|LLC))\b",
        first_pages_text[:2500],
    )
    if match:
        candidate = " ".join(match.group(1).split())
        if len(candidate) > 5:
            return candidate

    return "Unknown Company"


def extract_company_with_llm(filename: str, first_pages_text: str) -> Optional[str]:
    """Lightweight Gemini fallback to extract company name if regex fails."""
    if not GEMINI_API_KEY or not first_pages_text.strip():
        return None
    try:
        from google import genai

        client = genai.Client(api_key=GEMINI_API_KEY)
        prompt = (
            "Extract ONLY the official company name from this financial document excerpt. "
            "Return just the company name, nothing else.\n\n"
            f"Filename: {filename}\nExcerpt:\n{first_pages_text[:1500]}"
        )
        resp = client.models.generate_content(model=GEMINI_LLM_MODEL, contents=prompt)
        text = (resp.text or "").strip().splitlines()[0].strip()
        return text if text and len(text) < 100 else None
    except Exception as exc:
        logger.warning("LLM company extraction failed for %s: %s", filename, exc)
        return None


def detect_period(filename: str, text: str = "") -> str:
    """Detect reporting period such as FY24, Q4-FY25, FY2023-24 from filename or page text."""
    fn_match = PERIOD_FILENAME_RE.search(filename)
    if fn_match:
        return fn_match.group(1).upper().replace("_", "-").replace(" ", "-")

    if text:
        txt_match = PERIOD_TEXT_RE.search(text[:2500])
        if txt_match:
            return " ".join(txt_match.group(1).split())

    return "Unspecified"


def detect_statement_type(text: str) -> str:
    """Classify a page or block into balance_sheet, income_statement, cash_flow, or other."""
    header_window = text[:1500]
    for stmt_type, patterns in STATEMENT_RULES:
        for pat in patterns:
            if pat.search(header_window):
                return stmt_type

    # Secondary check across full chunk text if header missed it
    for stmt_type, patterns in STATEMENT_RULES:
        for pat in patterns:
            if pat.search(text):
                return stmt_type

    return "other"


def format_statement_label(statement_type: str) -> str:
    """Convert internal statement_type slug into human-readable title."""
    mapping = {
        "balance_sheet": "Balance Sheet",
        "income_statement": "Income Statement",
        "cash_flow": "Cash Flow Statement",
        "document_summary": "Document Summary",
        "other": "General / Notes",
    }
    return mapping.get(statement_type, "General / Notes")
