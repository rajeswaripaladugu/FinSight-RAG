"""Table-aware and prose-aware financial document chunking with boilerplate filtering."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Iterable

from ingestion.config import (
    MIN_CHUNK_CHARS,
    PROSE_CHUNK_OVERLAP,
    PROSE_CHUNK_SIZE,
    TABLE_MAX_CHARS,
)
from ingestion.extractor import ExtractedDocument, ExtractedPage
from ingestion.metadata import (
    detect_period,
    detect_statement_type,
    extract_company_from_text_or_filename,
    extract_company_with_llm,
    format_statement_label,
)

# Boilerplate / empty page phrases to drop before embedding
BOILERPLATE_PATTERNS = [
    re.compile(r"^\[?this page (?:is )?intentionally left blank\]?$", re.IGNORECASE),
    re.compile(r"^notes$", re.IGNORECASE),
    re.compile(r"^\d{1,4}$"),  # bare page numbers
]

# Detect numeric values typical of financial tables (e.g. 1,234.56, (1,234), 45.2%, ₹10,493)
NUMERIC_CELL_RE = re.compile(r"(?:[₹$€£]?\s*\(?\d[\d,]*(?:\.\d+)?\)?%?)")
MARKDOWN_ROW_RE = re.compile(r"^\s*\|.+\|\s*$")
MULTI_COL_SPACE_RE = re.compile(r"\S+\s{2,}\S+")


@dataclass
class Chunk:
    """A single retrieval unit with full provenance and metadata."""

    id: str
    text: str
    source_document: str
    page_number: int
    source_type: str  # "text" | "ocr"
    ocr_engine: str
    chunk_index: int
    company_name: str
    statement_type: str
    period: str
    is_table: bool = False


def _is_boilerplate_or_noise(text: str) -> bool:
    """Return True if a chunk is too short, empty, or boilerplate noise."""
    stripped = text.strip()
    if len(stripped) < MIN_CHUNK_CHARS:
        return True
    for pat in BOILERPLATE_PATTERNS:
        if pat.match(stripped):
            return True
    # Require meaningful alphabetic content (avoid pure symbol/OCR-dot noise)
    alpha_count = sum(c.isalpha() for c in stripped)
    if alpha_count < 25:
        return True
    return False


def _is_table_line(line: str) -> bool:
    """Heuristic to detect whether a line belongs to a financial table."""
    s = line.strip()
    if not s:
        return False
    if MARKDOWN_ROW_RE.match(s):
        return True
    # Multiple numeric tokens on one line, or multi-column whitespace with numbers
    nums = NUMERIC_CELL_RE.findall(s)
    digit_nums = [n for n in nums if any(c.isdigit() for c in n)]
    if len(digit_nums) >= 2 and len(s) < 220:
        return True
    if MULTI_COL_SPACE_RE.search(s) and len(digit_nums) >= 1 and len(s) < 180:
        return True
    return False


def _split_into_blocks(text: str) -> list[tuple[bool, str]]:
    """Segment a page's text into alternating (is_table, block_text) blocks."""
    lines = text.splitlines()
    blocks: list[tuple[bool, list[str]]] = []

    i = 0
    while i < len(lines):
        if _is_table_line(lines[i]):
            tbl_lines: list[str] = []
            # Include up to 2 preceding non-empty header/title lines if short
            if blocks and not blocks[-1][0]:
                prev_lines = blocks[-1][1]
                carried: list[str] = []
                while prev_lines and len(carried) < 2 and len(prev_lines[-1].strip()) < 100:
                    candidate = prev_lines[-1].strip()
                    if candidate and not candidate.endswith("."):
                        carried.insert(0, prev_lines.pop())
                    else:
                        break
                tbl_lines.extend(carried)
                if not prev_lines:
                    blocks.pop()

            while i < len(lines):
                cur = lines[i]
                if _is_table_line(cur):
                    tbl_lines.append(cur)
                    i += 1
                elif not cur.strip() and i + 1 < len(lines) and _is_table_line(lines[i + 1]):
                    tbl_lines.append(cur)
                    i += 1
                else:
                    break

            if len([l for l in tbl_lines if l.strip()]) >= 3:
                blocks.append((True, tbl_lines))
            else:
                # Too small to treat as a standalone table -> merge as prose
                if blocks and not blocks[-1][0]:
                    blocks[-1][1].extend(tbl_lines)
                else:
                    blocks.append((False, tbl_lines))
        else:
            if blocks and not blocks[-1][0]:
                blocks[-1][1].append(lines[i])
            else:
                blocks.append((False, [lines[i]]))
            i += 1

    return [(is_tbl, "\n".join(bl).strip()) for is_tbl, bl in blocks if "\n".join(bl).strip()]


def _coalesce_small_blocks(
    blocks: list[tuple[bool, str]],
    target_size: int = PROSE_CHUNK_SIZE,
) -> list[tuple[bool, str]]:
    """Merge consecutive small blocks on the same page so we don't emit tiny fragmented chunks."""
    if not blocks:
        return []
    merged: list[tuple[bool, str]] = [blocks[0]]
    for is_tbl, text in blocks[1:]:
        prev_tbl, prev_text = merged[-1]
        # Merge if combined length stays modest and either both are prose or one is a tiny fragment
        if (len(prev_text) + 2 + len(text) <= target_size) and (
            (not prev_tbl and not is_tbl) or min(len(prev_text), len(text)) < 320
        ):
            merged[-1] = (prev_tbl or is_tbl, f"{prev_text}\n\n{text}")
        else:
            merged.append((is_tbl, text))
    return merged


def _chunk_table_block(table_text: str, max_chars: int = TABLE_MAX_CHARS) -> list[str]:
    """Keep a table intact or split by row groups while repeating header rows."""
    if len(table_text) <= max_chars:
        return [table_text]

    lines = [ln for ln in table_text.splitlines() if ln.strip()]
    if len(lines) <= 4:
        return [table_text]

    # Identify header rows (first 1-3 lines, including markdown separator |---|)
    header_end = 1
    for idx in range(min(3, len(lines))):
        if "---" in lines[idx] or not any(ch.isdigit() for ch in lines[idx]):
            header_end = idx + 1
        else:
            break
    header_lines = lines[:header_end]
    body_lines = lines[header_end:]
    header_block = "\n".join(header_lines)

    chunks: list[str] = []
    current_rows: list[str] = []
    current_len = len(header_block)

    for row in body_lines:
        row_len = len(row) + 1
        if current_rows and (current_len + row_len > max_chars):
            chunks.append(header_block + "\n" + "\n".join(current_rows))
            current_rows = [row]
            current_len = len(header_block) + row_len
        else:
            current_rows.append(row)
            current_len += row_len

    if current_rows:
        chunks.append(header_block + "\n" + "\n".join(current_rows))

    return chunks


def _recursive_split_prose(
    text: str,
    chunk_size: int = PROSE_CHUNK_SIZE,
    overlap: int = PROSE_CHUNK_OVERLAP,
) -> list[str]:
    """Split prose recursively on paragraphs, lines, sentences, or spaces without breaking numbers."""
    text = text.strip()
    if len(text) <= chunk_size:
        return [text] if text else []

    separators = ["\n\n", "\n", ". ", " "]
    chosen_sep = " "
    for sep in separators:
        if sep in text:
            chosen_sep = sep
            break

    parts = text.split(chosen_sep)
    chunks: list[str] = []
    current = ""

    for part in parts:
        piece = (part + (". " if chosen_sep == ". " and not part.endswith(".") else "")) if chosen_sep == ". " else part
        joiner = "" if not current else (chosen_sep if chosen_sep != ". " else "")
        candidate = f"{current}{joiner}{piece}".strip()

        if len(candidate) <= chunk_size:
            current = candidate
        else:
            if current:
                chunks.append(current)
                # Build overlap tail from word/line boundary
                if overlap > 0 and len(current) > overlap:
                    tail = current[-overlap:]
                    first_space = tail.find(" ")
                    tail = tail[first_space + 1 :] if first_space != -1 else tail
                    current = f"{tail}{joiner}{piece}".strip()
                else:
                    current = piece.strip()
            else:
                # Single overly long part -> hard slice at space boundary
                start = 0
                while start < len(piece):
                    end = min(len(piece), start + chunk_size)
                    if end < len(piece):
                        sp = piece.rfind(" ", start, end)
                        if sp > start + chunk_size // 2:
                            end = sp
                    chunks.append(piece[start:end].strip())
                    start = max(end - overlap, end) if end < len(piece) else end
                current = ""

    if current:
        chunks.append(current)

    return [c for c in chunks if c]


def _make_chunk_id(source_document: str, page_number: int, chunk_index: int) -> str:
    raw = f"{source_document}::p{page_number}::c{chunk_index}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def _build_context_header(
    company: str,
    doc: str,
    page: int,
    stmt_label: str,
    period: str,
) -> str:
    return f"[Company: {company} | Doc: {doc} | Page {page} | {stmt_label} | {period}]"


def chunk_document(doc: ExtractedDocument, use_llm_metadata: bool = False) -> list[Chunk]:
    """Convert an ExtractedDocument into metadata-enriched chunks plus one document summary chunk."""
    first_pages_text = "\n".join(p.text for p in doc.pages[:3])
    company_name = extract_company_from_text_or_filename(doc.source_document, first_pages_text)
    if company_name == "Unknown Company" and use_llm_metadata:
        llm_name = extract_company_with_llm(doc.source_document, first_pages_text)
        if llm_name:
            company_name = llm_name

    doc_period = detect_period(doc.source_document, first_pages_text)
    chunks: list[Chunk] = []
    chunk_counter = 0

    stmt_pages: dict[str, list[int]] = {
        "balance_sheet": [],
        "income_statement": [],
        "cash_flow": [],
    }

    for page in doc.pages:
        page_stmt = detect_statement_type(page.text)
        if page_stmt in stmt_pages:
            stmt_pages[page_stmt].append(page.page_number)

        page_period = detect_period(doc.source_document, page.text)
        if page_period == "Unspecified":
            page_period = doc_period

        blocks = _coalesce_small_blocks(_split_into_blocks(page.text))
        for is_table, block_text in blocks:
            sub_texts = _chunk_table_block(block_text) if is_table else _recursive_split_prose(block_text)
            for sub in sub_texts:
                if _is_boilerplate_or_noise(sub):
                    continue
                # Refine statement type at chunk level when possible
                chunk_stmt = detect_statement_type(sub)
                if chunk_stmt == "other":
                    chunk_stmt = page_stmt

                header = _build_context_header(
                    company=company_name,
                    doc=doc.source_document,
                    page=page.page_number,
                    stmt_label=format_statement_label(chunk_stmt),
                    period=page_period,
                )
                full_text = f"{header}\n{sub}"
                chunks.append(
                    Chunk(
                        id=_make_chunk_id(doc.source_document, page.page_number, chunk_counter),
                        text=full_text,
                        source_document=doc.source_document,
                        page_number=page.page_number,
                        source_type=page.source_type,
                        ocr_engine=page.ocr_engine,
                        chunk_index=chunk_counter,
                        company_name=company_name,
                        statement_type=chunk_stmt,
                        period=page_period,
                        is_table=is_table,
                    )
                )
                chunk_counter += 1

    # Create one document summary chunk per document for document-level / metadata queries
    summary_lines = [
        _build_context_header(
            company=company_name,
            doc=doc.source_document,
            page=1,
            stmt_label="Document Summary",
            period=doc_period,
        ),
        f"Document Filename: {doc.source_document}",
        f"Company Name: {company_name}",
        f"Reporting Period: {doc_period}",
        f"Total Pages: {doc.total_pages} (Text pages: {doc.text_pages_count}, OCR pages: {doc.ocr_pages_count})",
    ]
    for stmt_key, label in [
        ("balance_sheet", "Balance Sheet pages"),
        ("income_statement", "Income Statement / P&L pages"),
        ("cash_flow", "Cash Flow Statement pages"),
    ]:
        pg_list = stmt_pages[stmt_key]
        if pg_list:
            sample_pgs = ", ".join(str(p) for p in pg_list[:12])
            suffix = "..." if len(pg_list) > 12 else ""
            summary_lines.append(f"{label}: {sample_pgs}{suffix}")

    if first_pages_text.strip():
        excerpt = " ".join(first_pages_text.split())[:500]
        summary_lines.append(f"Opening Excerpt: {excerpt}")

    summary_chunk = Chunk(
        id=_make_chunk_id(doc.source_document, 0, chunk_counter),
        text="\n".join(summary_lines),
        source_document=doc.source_document,
        page_number=1,
        source_type="text" if doc.text_pages_count >= doc.ocr_pages_count else "ocr",
        ocr_engine="none",
        chunk_index=chunk_counter,
        company_name=company_name,
        statement_type="document_summary",
        period=doc_period,
        is_table=False,
    )
    chunks.insert(0, summary_chunk)
    return chunks
