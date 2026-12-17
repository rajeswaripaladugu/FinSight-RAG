/** Shared TypeScript types for the multi-modal financial RAG chatbot. */

export type SourceType = "text" | "ocr";

export type StatementType =
  | "balance_sheet"
  | "income_statement"
  | "cash_flow"
  | "document_summary"
  | "other";

export interface IndexedChunk {
  id: string;
  text: string;
  source_document: string;
  page_number: number;
  source_type: SourceType;
  ocr_engine: string;
  chunk_index: number;
  company_name: string;
  statement_type: StatementType;
  period: string;
  is_table: boolean;
}

export interface DocumentMeta {
  filename: string;
  company_name: string;
  period: string;
  total_pages: number;
  text_pages: number;
  ocr_pages: number;
  chunks: number;
  size_bytes: number;
}

export interface IndexManifest {
  version: number;
  format: string;
  embedding_model: string;
  dimensions: number;
  normalized: boolean;
  num_chunks: number;
  documents: DocumentMeta[];
  files: {
    chunks: string;
    embeddings: string;
    scales: string;
  };
  created_at: string;
}

export interface RetrievedChunk {
  chunk: IndexedChunk;
  vectorScore: number;
  bm25Score: number;
  metadataBoost: number;
  score: number;
}

export interface ChatHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

export interface SourceCitation {
  document: string;
  page: number;
  source_type: SourceType;
  ocr_engine: string;
  company_name: string;
  statement_type: string;
  period: string;
  snippet: string;
  score: number;
}

export interface ChatResponsePayload {
  answer: string;
  sources: SourceCitation[];
  rewritten_query?: string;
  provider?: string;
}
