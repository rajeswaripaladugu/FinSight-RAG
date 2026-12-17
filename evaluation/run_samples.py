"""Run the 4 sample evaluation questions against the live /api/chat endpoint and save results.md.

Usage:
    python evaluation/run_samples.py --url http://localhost:3000/api/chat
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from pathlib import Path
import sys
import requests

SAMPLE_QUERIES = [
    {
        "category": "1. Text PDF Extraction",
        "question": (
            "What was the Revenue from Operations and Net Profit (PAT) for "
            "Adani Green Energy Limited (AGEL) in FY24?"
        ),
    },
    {
        "category": "2. OCR / Scanned Document Pipeline",
        "question": (
            "List the Total Assets and Total Equity and Liabilities from the "
            "scanned consolidated balance sheet in agel_Q4-FY25.pdf."
        ),
    },
    {
        "category": "3. Multi-Document / Multi-Period Comparison",
        "question": (
            "Compare the Cash Flow from Operating Activities for "
            "Adani Green Energy Limited (AGEL) in FY23 and FY24."
        ),
    },
    {
        "category": "4. Metadata / Document Summary Retrieval",
        "question": "What company and reporting period is the document waree_FY24.pdf about?",
    },
]


def main() -> int:
    parser = argparse.ArgumentParser(description="Evaluate /api/chat on 4 sample financial questions.")
    parser.add_argument("--url", default="http://localhost:3000/api/chat", help="Chat API endpoint URL.")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("evaluation/results.md"),
        help="Path to write Markdown evaluation report.",
    )
    args = parser.parse_args()

    lines: list[str] = [
        "# Sample Evaluation Results",
        "",
        f"Generated: {datetime.now(timezone.utc).isoformat()}",
        f"Endpoint: `{args.url}`",
        "",
    ]

    for item in SAMPLE_QUERIES:
        print(f"Running [{item['category']}]: {item['question']}")
        try:
            resp = requests.post(
                args.url,
                json={"message": item["question"], "history": []},
                timeout=90,
            )
            if not resp.ok:
                print(f"  ERROR {resp.status_code}: {resp.text}", file=sys.stderr)
                lines.extend(
                    [
                        f"## {item['category']}",
                        f"**Question:** {item['question']}",
                        "",
                        f"**Error ({resp.status_code}):** `{resp.text}`",
                        "",
                    ]
                )
                continue

            data = resp.json()
            answer = data.get("answer", "").strip()
            sources = data.get("sources", [])

            lines.extend(
                [
                    f"## {item['category']}",
                    f"**Question:** {item['question']}",
                    "",
                    "**Answer:**",
                    "",
                    answer,
                    "",
                    "**Cited Sources:**",
                    "",
                    "| # | Document | Page | Type | Period | Score |",
                    "|---|----------|------|------|--------|-------|",
                ]
            )
            for idx, src in enumerate(sources, start=1):
                src_type = src.get("source_type", "text").upper()
                if src_type == "OCR" and src.get("ocr_engine"):
                    src_type = f"OCR ({src['ocr_engine']})"
                lines.append(
                    f"| {idx} | `{src.get('document')}` | {src.get('page')} | {src_type} | "
                    f"{src.get('period', '-')} | {src.get('score', 0):.3f} |"
                )
            lines.append("")
        except Exception as exc:
            print(f"  EXCEPTION: {exc}", file=sys.stderr)
            lines.extend(
                [
                    f"## {item['category']}",
                    f"**Question:** {item['question']}",
                    "",
                    f"**Exception:** `{exc}`",
                    "",
                ]
            )

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text("\n".join(lines), encoding="utf-8")
    print(f"Saved evaluation results to {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
