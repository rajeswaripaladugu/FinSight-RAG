# FinSight RAG — Multi-Modal Financial Document Chatbot

A production-ready, multi-modal Retrieval-Augmented Generation (RAG) system for querying corporate financial filings (annual reports, quarterly results, balance sheets, income statements, cash flow statements, and scanned tables/images) with page-level citations and `TEXT` vs. `OCR` provenance badges.

**Live Demo URL:** `https://your-app-name.vercel.app` *(replace after deploying `web/` to Vercel)*

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Offline["1. Offline Ingestion (Python)"]
        A["./data/ PDFs & Images"] --> B["PyMuPDF Text + Garbled-OCR Check"]
        B -- "Clean Text" --> D["Table-Aware Chunker + Summary Chunks"]
        B -- "Low Text or Noisy Scan" --> C["OpenCV Preprocess -> Tesseract PSM 6/4 -> Gemini Vision OCR"]
        C --> D
        D --> E["Gemini Embeddings (256-dim, RETRIEVAL_DOCUMENT, Checkpointed)"]
        E --> F["Compact Store: web/data/ (index.json + chunks.json.gz + embeddings.int8.bin)"]
    end

    subgraph Online["2. Vercel Serverless Chatbot (Next.js App Router)"]
        U["User Query + History"] --> R1["Query Rewriter (Last 6 Turns)"]
        R1 --> R2["Multi-Entity/Period Sub-Queries"]
        R2 --> R3["Hybrid Search: Int8 Cosine + BM25 + Metadata Boost"]
        F --> R3
        R3 --> G["Grounded Generator (Gemini / Groq Swap)"]
        G --> UI["Markdown Chat UI + Collapsible Citations"]
    end
```

### Repository Structure

```text
financial-rag/
├── data/                         # Input financial PDFs (14 filings, 4,718 pages)
├── ingestion/                    # Offline Python ingestion pipeline
│   ├── config.py                 # Paths, chunk sizes, model & threshold settings
│   ├── metadata.py               # Company, period, and statement-type detection
│   ├── ocr.py                    # OpenCV preprocessing, Tesseract, Gemini Vision fallback & cache
│   ├── extractor.py              # Per-page text vs. OCR routing and PDF/image extraction
│   ├── chunker.py                # Table-aware + prose chunking, boilerplate filter, summaries
│   ├── embedder.py               # Resumable Gemini batch embeddings with L2 normalization
│   ├── storage.py                # Compact int8 + gzipped index export & text debug dumps
│   └── run_ingest.py             # CLI entry point
├── web/                          # Next.js (App Router, TypeScript, Tailwind CSS) app
│   ├── data/                     # Compact bundled vector index (10.13 MB total)
│   ├── next.config.ts            # outputFileTracingIncludes for Vercel serverless bundling
│   └── src/
│       ├── app/
│       │   ├── api/chat/route.ts       # POST /api/chat (validation, RAG, error codes)
│       │   ├── api/documents/route.ts  # GET /api/documents (sidebar metadata)
│       │   └── page.tsx                # Responsive chat UI
│       ├── components/ChatInterface.tsx
│       └── lib/
│           ├── types.ts          # Shared TypeScript interfaces
│           ├── vectorStore.ts    # In-memory int8 cosine + BM25 index
│           ├── llm.ts            # Provider abstraction (Gemini default, Groq via LLM_PROVIDER=groq)
│           ├── retriever.ts      # History rewrite, sub-queries, hybrid ranking
│           └── generator.ts      # Grounded financial prompt & citation builder
├── evaluation/
│   ├── run_samples.py            # Automated evaluation script for the 4 sample questions
│   └── results.md                # Captured answers & citations from live /api/chat
├── AI_USAGE.md                   # AI usage declaration & methodology
├── .env.example                  # Required/optional environment variables
├── requirements.txt              # Python dependencies
└── README.md
```

---

## Dataset Summary (`./data/`)

Inspection of `./data/` revealed **14 PDF reports (4,718 pages total)** spanning 3 Indian renewable energy companies:
- **Adani Green Energy Limited (AGEL):** `agel_FY18.pdf` (168p), `agel_FY19.pdf` (248p), `agel_FY20.pdf` (141p), `agel_FY21.pdf` (411p), `agel_FY22.pdf` (540p), `agel_FY23.pdf` (607p), `agel_FY24.pdf` (602p), `agel_FY25.pdf` (584p), `agel_Q4-FY25.pdf` (50p — contains 25 scanned financial-statement pages with noisy embedded OCR).
- **ReNew Energy Global PLC (ReNew):** `renew_FY22.pdf` (238p), `renew_FY23.pdf` (245p), `renew_FY24.pdf` (244p).
- **Waaree Energies Limited (Waaree):** `waree_FY23.pdf` (292p), `waree_FY24.pdf` (348p).

---

## Approach & Engineering Decisions

### 1. Multi-Modal OCR & Garbled-Layer Detection
- **Per-page routing:** Each PDF page is checked with PyMuPDF (`get_text("text", sort=True)`). Pages with `<= 50` characters (if containing images) are rasterized at **300 DPI** and sent to OCR.
- **Noisy embedded OCR detection:** During dataset inspection, `agel_Q4-FY25.pdf` (pages 11–45) was found to carry full-page scanned images overlaid with garbled Acrobat OCR text (e.g., `019·2SSS5SSS`, `Charten:d`, `E;;cluding`, `AOANI`). `is_text_garbled()` + image-coverage checks automatically flag those pages as `source_type="ocr"` and re-OCR them cleanly.
- **Two-stage OCR with trade-offs:**
  1. **Local Tesseract (`--psm 6` vs `--psm 4`)** after OpenCV preprocessing (grayscale, bicubic upscale `<1800px`, bilateral denoising, Gaussian adaptive thresholding), selecting the higher-confidence output. *Pros:* zero API cost, fast offline execution. *Cons:* struggles on dense multi-column financial tables and requires system binary installation.
  2. **Gemini Vision OCR fallback (`gemini-3.5-flash`)** triggered automatically if Tesseract is unavailable, confidence `< 60`, or output looks garbled, emitting clean Markdown tables (`| Col | ... |`) with disk caching (`ocr_cache.json`). *Pros:* near-human accuracy on complex balance sheets and parentheses negatives. *Cons:* API latency and free-tier rate limits.

### 2. Table-Aware Chunking & Metadata Enrichment
- **Table preservation:** `_split_into_blocks()` detects Markdown tables and multi-column numeric financial rows. Tables `<= 1,600` chars stay intact as a single chunk; larger statements split by row groups while **repeating the header rows** in every chunk so column years and units are never lost.
- **Prose & coalescing:** Adjacent small blocks on the same page are coalesced, and prose uses a recursive splitter (`~900` chars, `150` overlap) respecting paragraph/sentence boundaries. Boilerplate/blank/tiny chunks (`< 80` chars) are dropped.
- **Contextual headers & document summaries:** Every chunk is prefixed with `[Company: ... | Doc: ... | Page N | Statement | Period]` and one `document_summary` chunk is generated per file so metadata questions (e.g., *"What company is waree_FY24.pdf about?"*) resolve reliably.

### 3. Embeddings, Compact Index & Chroma Cloud Alternative
- **Embeddings:** `gemini-embedding-001` with `output_dimensionality=256`, L2-normalized, using `RETRIEVAL_DOCUMENT` during ingestion and `RETRIEVAL_QUERY` at query time. Batching (`100` chunks/call), exponential backoff, and JSONL checkpointing (`embedding_checkpoint.jsonl`) allow uninterrupted recovery from rate limits.
- **Vercel Hobby compact storage (`10.128 MB` total):** Storing 23,116 chunks with raw 768-dim float32 JSON would exceed 140 MB and breach Vercel Hobby's **50 MB** serverless bundle limit. Instead, `storage.py` exports:
  - `web/data/index.json` (`0.004 MB` manifest)
  - `web/data/chunks.json.gz` (`4.393 MB` gzipped chunk text + metadata)
  - `web/data/embeddings.int8.bin` (`5.644 MB` per-vector `int8` quantized vectors)
  - `web/data/scales.f32.bin` (`0.088 MB` per-vector float32 scales)
- **Hybrid retrieval:** Combines `int8` cosine similarity (`0.62`), in-memory BM25 lexical matching (`0.28`), and metadata boosts (filename, company, period, statement type, consolidated preference), plus conversation-history query rewriting (last 6 turns) and sub-query merging for multi-period comparisons.
- **Chroma Cloud / ChromaDB alternative:** For larger multi-gigabyte corpora that cannot fit in serverless memory, the same `Chunk` records and embeddings can be pushed to **Chroma Cloud** (using `chromadb.CloudClient(tenant=..., database=..., api_key=...)`) and queried via HTTP in `/api/chat` instead of loading `web/data/`. ChromaDB can also be used locally during ingestion experimentation.

### 4. Challenges & Solutions
1. **4,718-page scale vs. Vercel 50 MB limit:** Solved via 256-dim `int8` quantization + gzipped chunk storage (**10.13 MB** total).
2. **Garbled embedded OCR in `agel_Q4-FY25.pdf`:** Solved via `is_text_garbled()` + page image coverage checks routing scanned pages to Gemini Vision OCR.
3. **Regex underscore boundary bug on `agel_FY24.pdf`:** `\bagel\b` failed against `agel_FY24.pdf` because `_` is a word character; fixed with `(?:^|[^a-z0-9])agel(?:[^a-z0-9]|$)`.
4. **Thinking-token output truncation:** Gemini's thinking budget consumed `maxOutputTokens` on long multi-period comparisons; fixed by setting `maxOutputTokens: 4096` and `thinkingBudget: 512` (`0` for query rewriting).

---

## Local Setup & Run Instructions

### Prerequisites
- **Python 3.10+** (3.11 recommended) and **Node.js 20+**
- **Gemini API Key** from Google AI Studio (`https://aistudio.google.com/`)
- **Optional (for local Tesseract OCR):**
  - **Windows:** `winget install UB-Mannheim.TesseractOCR` (and set `TESSERACT_CMD` if not in `PATH`); Poppler is **not** required because PyMuPDF renders PDF pages directly.
  - **macOS:** `brew install tesseract`
  - **Linux (Ubuntu/Debian):** `sudo apt-get update && sudo apt-get install -y tesseract-ocr`

### 1. Configure Environment Variables
```bash
cp .env.example .env
# Edit .env and set GEMINI_API_KEY=your_key_here
# Optional: set LLM_PROVIDER=groq and GROQ_API_KEY=... to swap chat LLM to Groq
```

### 2. Run the Offline Ingestion Pipeline
```bash
pip install -r requirements.txt
python ingestion/run_ingest.py --input ./data --output ./web/data/index.json
```
- Extracted text debug dumps are saved to `ingestion/output/extracted_text/`.
- Logs are written to `ingestion/output/ingest.log`.

**Observed Ingestion Stats (this dataset):**
- Files processed: **14** | Text pages: **4,635** | OCR pages: **61** (`gemini-vision`) | Skipped blank pages: **22**
- Total chunks: **23,116** (`table=7,950`, `prose=15,152`, `summaries=14`) | Errors: **0**
- Total index size in `web/data/`: **10.128 MB**

### 3. Run the Chatbot Locally
```bash
cd web
npm install
npm run dev
```
Open `http://localhost:3000`.

### 4. Run the Sample Evaluation Script
With the Next.js server running on port 3000:
```bash
python evaluation/run_samples.py --url http://localhost:3000/api/chat --output evaluation/results.md
```

---

## Vercel Deployment Steps

1. Ensure `web/data/` (`index.json`, `chunks.json.gz`, `embeddings.int8.bin`, `scales.f32.bin`) is committed (total `10.13 MB`).
2. `web/next.config.ts` already configures:
   ```ts
   outputFileTracingIncludes: {
     "/api/chat": ["./data/**/*"],
     "/api/documents": ["./data/index.json"],
   }
   ```
   so Vercel bundles the index into the `/api/chat` and `/api/documents` serverless functions.
3. Deploy from the `web/` directory (or set **Root Directory = `web`** in the Vercel Dashboard):
   ```bash
   cd web
   npx vercel --prod
   ```
4. In **Vercel Project Settings -> Environment Variables**, add:
   - `GEMINI_API_KEY` *(required)*
   - `GEMINI_LLM_MODEL` (`gemini-3.5-flash`)
   - `GEMINI_EMBEDDING_MODEL` (`gemini-embedding-001`)
   - `EMBEDDING_DIM` (`256`)
   - *(Optional Groq swap)* `LLM_PROVIDER=groq`, `GROQ_API_KEY=...`, `GROQ_LLM_MODEL=llama-3.3-70b-versatile`
5. Redeploy so the production environment variables take effect.

---

## Sample Evaluation Answers (Verified via `evaluation/run_samples.py`)

Full outputs and source tables are saved in [`evaluation/results.md`](evaluation/results.md).

### 1. Text PDF Extraction
**Q:** *What was the Revenue from Operations and Net Profit (PAT) for Adani Green Energy Limited (AGEL) in FY24?*
- **Consolidated Revenue from Operations (FY24):** **₹9,220 crore** (vs. ₹7,776 crore in FY23)
- **Consolidated Profit for the year / PAT (FY24):** **₹1,260 crore** (vs. ₹973 crore in FY23; ₹1,100 crore attributable to equity holders of the parent)
- **Standalone Revenue from Operations (FY24):** **₹12,001 crore** (vs. ₹7,629 crore in FY23)
- **Sources:** `agel_FY24.pdf` (pp. 417, 293, `TEXT`)

### 2. OCR / Scanned Document Pipeline
**Q:** *List the Total Assets and Total Equity and Liabilities from the scanned consolidated balance sheet in `agel_Q4-FY25.pdf`.*
- **Total Assets:** **₹1,11,398 crore** (as at March 31, 2025) vs. **₹88,538 crore** (as at March 31, 2024) — **+₹22,860 crore (+25.82%)**
- **Total Equity and Liabilities:** **₹1,11,398 crore** (as at March 31, 2025) vs. **₹88,538 crore** (as at March 31, 2024) — **+₹22,860 crore (+25.82%)**
- **Sources:** `agel_Q4-FY25.pdf` (p. 22, `OCR (gemini-vision)`)

### 3. Multi-Document / Multi-Period Comparison
**Q:** *Compare the Cash Flow from Operating Activities for Adani Green Energy Limited (AGEL) in FY23 and FY24.*
- **Standalone Net Cash generated from / (used in) operating activities:** **₹5,003 crore** in FY23 vs. **₹(2,482) crore** in FY24 (**-₹7,485 crore** / **-149.61%**, driven primarily by working capital outflows in FY24).
- **Consolidated Operating Cash Flow (FY23):** **₹7,265 crore** (up from ₹3,127 crore in FY22).
- **Sources:** `agel_FY23.pdf` (pp. 410, 273, `TEXT`), `agel_FY24.pdf` (pp. 295, 420, `TEXT`)

### 4. Metadata / Document Summary Retrieval
**Q:** *What company and reporting period is the document `waree_FY24.pdf` about?*
- **Company:** Waaree Energies Limited (Waaree)
- **Reporting Period:** Financial Year 2023–24 (`FY24` / April 1, 2023 to March 31, 2024)
- **Sources:** `waree_FY24.pdf` (pp. 1, 2, 3, `TEXT`)

---

## Limitations & Future Work
- **Multi-page cash flow / table continuations:** Very long statements split across chunks (e.g., AGEL FY24 Consolidated Cash Flow bottom line at the end of p. 420) may require increasing `topK` or linking adjacent page-continuation chunks at retrieval time.
- **In-memory cold start:** Loading `10.13 MB` + building the BM25 index takes ~100–200ms on Vercel cold start; for >100k chunks, migrating to Chroma Cloud or pgvector is recommended.
- **Charts & infographics:** Pages containing embedded charts without text tables rely on Gemini Vision OCR transcriptions; adding structured chart-to-JSON extraction would further improve visual KPI accuracy.
#   F i n S i g h t - R A G  
 