# AI Usage Declaration

This project was designed and implemented with assistance from **Google Antigravity** (AI coding agent).

## Summary of Methodology & Prompts

1. **Dataset Discovery First**
   - Before designing the pipeline, Antigravity inspected every file in `./data/` using PyMuPDF, identifying 14 real-world Indian renewable energy corporate filings (4,718 pages total across Adani Green Energy Limited, ReNew Energy Global PLC, and Waaree Energies Limited), including native digital PDFs and scanned financial-statement pages containing noisy embedded OCR layers (`agel_Q4-FY25.pdf`).

2. **Architecture & Vercel Hobby Optimization**
   - Separated into `ingestion/` (Python 3.10+ offline pipeline) and `web/` (Next.js App Router + TypeScript + Tailwind CSS).
   - Used 256-dimensional L2-normalized Gemini embeddings (`gemini-embedding-001` with `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY` task types) quantized to `int8` binary vectors (`embeddings.int8.bin` + `scales.f32.bin`) alongside gzipped chunk metadata (`chunks.json.gz`) to keep the full ~4,700-page index well under Vercel Hobby's 50 MB deployment bundle limit.

3. **Multi-Modal OCR & Table-Aware Chunking**
   - Built per-page text vs. OCR routing with garbled-text detection, OpenCV preprocessing (grayscale, upscale, bilateral denoise, adaptive thresholding), dual-PSM Tesseract (`--psm 6` / `--psm 4`), and Gemini Vision OCR fallback with disk caching.
   - Implemented table-aware chunking (keeping tables intact or splitting by row groups while repeating header rows), recursive prose splitting, boilerplate filtering, contextual chunk headers, and per-document summary chunks.

4. **Hybrid Retrieval & Verification**
   - Built a hybrid retrieval engine combining vector cosine similarity, in-memory BM25 lexical scoring, metadata-aware boosting (filename, company, period, statement type), conversation-history query rewriting, and multi-period sub-query merging.
   - Grounded generation prompt enforces exact unit/currency quotation, inline citations, OCR uncertainty flagging, and strict refusal when facts are absent.

## Original Prompt Summary
The initial prompt requested a production-quality, multi-modal financial RAG chatbot ready for Vercel Hobby deployment, with modular `ingestion/` (Python) and `web/` (Next.js TypeScript) layers, Gemini LLM + embeddings (easily swappable to Groq), OCR with preprocessing and Vision fallback, table-aware chunking, conversation memory, sample evaluation (`evaluation/run_samples.py`), and complete documentation.
