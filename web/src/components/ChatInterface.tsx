"use client";

import React, { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  FileText,
  FolderOpen,
  Menu,
  MessageSquare,
  Moon,
  Plus,
  RotateCcw,
  ScanText,
  Search,
  Sparkles,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type { ChatResponsePayload, DocumentMeta, SourceCitation } from "@/lib/types";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: SourceCitation[];
  rewrittenQuery?: string;
  provider?: string;
  error?: string;
}

interface ChatSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
}

const STORAGE_KEY = "finsight_rag_sessions_v1";

const SAMPLE_QUESTIONS = [
  {
    tag: "Text PDF",
    question:
      "What was the Revenue from Operations and Net Profit (PAT) for Adani Green Energy Limited (AGEL) in FY24?",
  },
  {
    tag: "OCR / Scanned",
    question:
      "List the Total Assets and Total Equity and Liabilities from the scanned consolidated balance sheet in agel_Q4-FY25.pdf.",
  },
  {
    tag: "Multi-Doc",
    question:
      "Compare the Cash Flow from Operating Activities for AGEL in FY23 and FY24.",
  },
  {
    tag: "Metadata",
    question: "What company and reporting period is the document waree_FY24.pdf about?",
  },
];

function createEmptySession(): ChatSession {
  return {
    id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: "New Chat",
    updatedAt: Date.now(),
    messages: [],
  };
}

function formatRelativeTime(ts: number): string {
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function buildPdfHref(documentName: string, page: number): string {
  return `/api/pdf/${encodeURIComponent(documentName)}?page=${page}#page=${page}`;
}

/** Turn inline citations like [1], [2, 3], or [4], [6], [8] into deduplicated [filename, p.N] links. */
function linkifyCitations(markdown: string, sources?: SourceCitation[]): string {
  if (!sources || sources.length === 0) return markdown;
  return markdown.replace(
    /(^|[^\[!])(\[\d{1,2}(?:\s*,\s*\d{1,2})*\](?:\s*,\s*\[\d{1,2}(?:\s*,\s*\d{1,2})*\])*)(?!\()/g,
    (match, prefix: string, cluster: string) => {
      const numMatches = cluster.match(/\d{1,2}/g) ?? [];
      const nums = numMatches
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= sources.length);

      if (nums.length === 0) return match;

      const seenDocPages = new Set<string>();
      const links: string[] = [];
      for (const n of nums) {
        const src = sources[n - 1];
        if (!src) continue;
        const key = `${src.document}::${src.page}`;
        if (seenDocPages.has(key)) continue;
        seenDocPages.add(key);
        const href = buildPdfHref(src.document, src.page);
        links.push(`[[${src.document}, p.${src.page}]](${href})`);
      }
      return links.length > 0 ? `${prefix}${links.join(" ")}` : match;
    }
  );
}

function SourcesPanel({ sources }: { sources: SourceCitation[] }) {
  const [open, setOpen] = useState(false);
  if (!sources || sources.length === 0) return null;

  return (
    <div className="mt-3.5 border-t border-slate-200/70 pt-2.5 dark:border-slate-700/60">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-blue-600 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-blue-400"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <BookOpen className="h-3.5 w-3.5" />
        <span>Sources ({sources.length})</span>
      </button>

      {open && (
        <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
          {sources.map((src, idx) => (
            <a
              key={`${src.document}-${src.page}-${idx}`}
              href={buildPdfHref(src.document, src.page)}
              target="_blank"
              rel="noopener noreferrer"
              title={`Open ${src.document} at page ${src.page}`}
              className="group block rounded-xl border border-slate-200/90 bg-slate-50/90 p-3 text-xs transition-all hover:border-blue-500/60 hover:bg-blue-50/40 dark:border-slate-700/70 dark:bg-slate-950/60 dark:hover:border-blue-500/60 dark:hover:bg-slate-900"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-800 group-hover:text-blue-600 dark:text-slate-100 dark:group-hover:text-blue-400">
                  <span className="rounded-md bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                    [{idx + 1}]
                  </span>
                  <FileText className="h-3.5 w-3.5 text-blue-500" />
                  <span className="max-w-[130px] truncate">{src.document}</span>
                  <span className="text-slate-400">•</span>
                  <span>p.{src.page}</span>
                  <ExternalLink className="h-3 w-3 opacity-60 transition-opacity group-hover:opacity-100" />
                </div>

                <div className="flex items-center gap-1.5">
                  {src.source_type === "ocr" ? (
                    <span
                      title={`Extracted via OCR (${src.ocr_engine})`}
                      className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400"
                    >
                      <ScanText className="h-3 w-3" />
                      OCR
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                      TEXT
                    </span>
                  )}
                </div>
              </div>

              <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
                {src.snippet}
              </p>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ChatInterface() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [hydrated, setHydrated] = useState(false);

  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [darkMode, setDarkMode] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"chats" | "filings">("chats");

  const [documents, setDocuments] = useState<DocumentMeta[]>([]);
  const [totalChunks, setTotalChunks] = useState<number>(0);
  const [docSearch, setDocSearch] = useState("");
  const [selectedCompany, setSelectedCompany] = useState<string>("ALL");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Load persisted chat sessions from localStorage on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as ChatSession[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          setSessions(parsed);
          setActiveSessionId(parsed[0].id);
          setHydrated(true);
          return;
        }
      }
    } catch {
      // Ignore corrupt localStorage
    }
    const fresh = createEmptySession();
    setSessions([fresh]);
    setActiveSessionId(fresh.id);
    setHydrated(true);
  }, []);

  // Persist sessions whenever they change
  useEffect(() => {
    if (!hydrated || sessions.length === 0) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions.slice(0, 30)));
    } catch {
      // Ignore quota errors
    }
  }, [sessions, hydrated]);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add("dark");
    else root.classList.remove("dark");
  }, [darkMode]);

  useEffect(() => {
    fetch("/api/documents")
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data.documents)) setDocuments(data.documents);
        if (typeof data.num_chunks === "number") setTotalChunks(data.num_chunks);
      })
      .catch(() => {});
  }, []);

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null;
  const messages = activeSession?.messages ?? [];

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, loading]);

  // Smooth Google/Gemini-style textarea auto-resize without ugly scrollbar arrows
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, 160);
    el.style.height = `${Math.max(nextHeight, 24)}px`;
    el.style.overflowY = el.scrollHeight > 160 ? "auto" : "hidden";
  }, [input]);

  const companies = Array.from(new Set(documents.map((d) => d.company_name))).sort();

  const filteredDocs = documents.filter((d) => {
    const matchesCompany = selectedCompany === "ALL" || d.company_name === selectedCompany;
    const matchesSearch =
      !docSearch.trim() ||
      d.filename.toLowerCase().includes(docSearch.toLowerCase()) ||
      d.company_name.toLowerCase().includes(docSearch.toLowerCase()) ||
      d.period.toLowerCase().includes(docSearch.toLowerCase());
    return matchesCompany && matchesSearch;
  });

  function updateSessionMessages(
    targetId: string,
    updater: (prev: ChatMessage[]) => ChatMessage[],
    maybeTitle?: string
  ) {
    setSessions((prev) => {
      const updated = prev.map((s) => {
        if (s.id !== targetId) return s;
        const nextMessages = updater(s.messages);
        const nextTitle =
          s.title === "New Chat" && maybeTitle
            ? maybeTitle.slice(0, 46) + (maybeTitle.length > 46 ? "..." : "")
            : s.title;
        return {
          ...s,
          title: nextTitle,
          updatedAt: Date.now(),
          messages: nextMessages,
        };
      });
      // Keep most recently updated session near top
      return [...updated].sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }

  function handleNewChat() {
    if (loading) return;
    // Reuse current session if it is already empty
    if (activeSession && activeSession.messages.length === 0) {
      textareaRef.current?.focus();
      setSidebarOpen(false);
      return;
    }
    const fresh = createEmptySession();
    setSessions((prev) => [fresh, ...prev]);
    setActiveSessionId(fresh.id);
    setInput("");
    setSidebarOpen(false);
    setTimeout(() => textareaRef.current?.focus(), 50);
  }

  function handleSelectSession(id: string) {
    if (loading) return;
    setActiveSessionId(id);
    setSidebarOpen(false);
  }

  function handleDeleteSession(e: React.MouseEvent, id: string) {
    e.stopPropagation();
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (remaining.length === 0) {
        const fresh = createEmptySession();
        setActiveSessionId(fresh.id);
        return [fresh];
      }
      if (id === activeSessionId) {
        setActiveSessionId(remaining[0].id);
      }
      return remaining;
    });
  }

  function handleCopy(id: string, text: string) {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    });
  }

  async function sendMessage(textOverride?: string) {
    const question = (textOverride ?? input).trim();
    if (!question || loading || !activeSession) return;

    const targetSessionId = activeSession.id;
    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: question,
    };

    const historyForApi = activeSession.messages
      .filter((m) => !m.error)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.content }));

    updateSessionMessages(targetSessionId, (prev) => [...prev, userMsg], question);
    if (!textOverride) setInput("");
    setLoading(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: question, history: historyForApi }),
      });

      const data = (await res.json()) as ChatResponsePayload & { error?: string };

      if (!res.ok) {
        updateSessionMessages(targetSessionId, (prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: "assistant",
            content: "",
            error: data.error || `Request failed with status ${res.status}`,
          },
        ]);
        return;
      }

      updateSessionMessages(targetSessionId, (prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: data.answer,
          sources: data.sources,
          rewrittenQuery: data.rewritten_query,
          provider: data.provider,
        },
      ]);
    } catch {
      updateSessionMessages(targetSessionId, (prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: "assistant",
          content: "",
          error: "Network error reaching /api/chat. Please check your connection and try again.",
        },
      ]);
    } finally {
      setLoading(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  }

  return (
    <div className="flex h-screen w-full overflow-hidden bg-slate-50 text-slate-900 dark:bg-[#0b1120] dark:text-slate-100">
      {/* Mobile Sidebar Backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Left Sidebar: Past Chats + Indexed Filings */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-80 flex-col border-r border-slate-200 bg-white transition-transform duration-200 dark:border-slate-800/80 dark:bg-[#0f172a] lg:static lg:translate-x-0 ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        {/* Brand + New Chat */}
        <div className="border-b border-slate-200 p-4 dark:border-slate-800/80">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-md shadow-blue-500/20">
                <Sparkles className="h-4 w-4" />
              </div>
              <div>
                <h1 className="text-sm font-semibold tracking-tight">FinSight RAG</h1>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Financial Intelligence
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 lg:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleNewChat}
            className="mt-3.5 flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-3 py-2 text-xs font-semibold text-white shadow-sm shadow-blue-600/20 transition-all hover:bg-blue-500 active:scale-[0.99]"
          >
            <Plus className="h-4 w-4" />
            <span>New Chat</span>
          </button>

          {/* Segmented Sidebar Tabs */}
          <div className="mt-3 grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-900/90">
            <button
              type="button"
              onClick={() => setSidebarTab("chats")}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-all ${
                sidebarTab === "chats"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>Past Chats</span>
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab("filings")}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-all ${
                sidebarTab === "filings"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>Filings ({documents.length})</span>
            </button>
          </div>
        </div>

        {/* Tab 1: Past Chats */}
        {sidebarTab === "chats" ? (
          <div className="flex-1 overflow-y-auto px-3 py-3">
            <p className="mb-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Recent Conversations
            </p>
            <div className="space-y-1">
              {sessions.map((s) => {
                const isActive = s.id === activeSession?.id;
                return (
                  <div
                    key={s.id}
                    onClick={() => handleSelectSession(s.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") handleSelectSession(s.id);
                    }}
                    className={`group flex cursor-pointer items-center justify-between rounded-xl px-3 py-2.5 text-xs transition-all ${
                      isActive
                        ? "bg-blue-600/12 text-blue-600 ring-1 ring-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300"
                        : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/70"
                    }`}
                  >
                    <div className="min-w-0 flex-1 pr-2">
                      <p className="truncate font-medium">{s.title}</p>
                      <p className="mt-0.5 text-[10px] text-slate-400">
                        {s.messages.length} msgs • {formatRelativeTime(s.updatedAt)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteSession(e, s.id)}
                      className="rounded-md p-1 text-slate-400 opacity-0 transition-opacity hover:bg-red-500/15 hover:text-red-500 group-hover:opacity-100"
                      aria-label="Delete chat"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          /* Tab 2: Knowledge Base Filings */
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="border-b border-slate-200 px-4 py-3 dark:border-slate-800/80">
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => setSelectedCompany("ALL")}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
                    selectedCompany === "ALL"
                      ? "bg-blue-600 text-white"
                      : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                  }`}
                >
                  <span>All Repositories</span>
                  <span className="text-[11px] opacity-80">{documents.length}</span>
                </button>
                {companies.map((comp) => {
                  const count = documents.filter((d) => d.company_name === comp).length;
                  return (
                    <button
                      key={comp}
                      type="button"
                      onClick={() => setSelectedCompany(comp)}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                        selectedCompany === comp
                          ? "bg-blue-600 text-white"
                          : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                      }`}
                    >
                      <span className="truncate pr-2">{comp}</span>
                      <span className="shrink-0 text-[11px] opacity-80">{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-1 flex-col overflow-hidden px-4 py-3">
              <div className="relative mb-2.5">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={docSearch}
                  onChange={(e) => setDocSearch(e.target.value)}
                  placeholder="Filter filings..."
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-900"
                />
              </div>

              <div className="flex-1 space-y-1.5 overflow-y-auto pr-1">
                {filteredDocs.map((doc) => (
                  <a
                    key={doc.filename}
                    href={buildPdfHref(doc.filename, 1)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`Open ${doc.filename}`}
                    className="group block rounded-xl border border-slate-200/80 bg-slate-50/70 p-2.5 text-xs transition-all hover:border-blue-500/50 hover:bg-blue-50/40 dark:border-slate-800 dark:bg-slate-900/50 dark:hover:border-blue-500/50 dark:hover:bg-slate-900"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 truncate font-medium text-slate-800 group-hover:text-blue-600 dark:text-slate-200 dark:group-hover:text-blue-400">
                        <span className="truncate">{doc.filename}</span>
                        <ExternalLink className="h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
                      </span>
                      <span className="shrink-0 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                        {doc.period}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                      <span>
                        {doc.total_pages}p ({doc.text_pages} text
                        {doc.ocr_pages > 0 ? `, ${doc.ocr_pages} OCR` : ""})
                      </span>
                      <span>{doc.chunks.toLocaleString()} chunks</span>
                    </div>
                  </a>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Footer Index Stats */}
        <div className="border-t border-slate-200 px-4 py-3 text-[11px] text-slate-500 dark:border-slate-800/80 dark:text-slate-400">
          <div className="flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-300">
            <Database className="h-3.5 w-3.5 text-blue-500" />
            <span>
              {documents.length} filings • {totalChunks.toLocaleString()} chunks
            </span>
          </div>
          <p className="mt-0.5 text-[10px] opacity-80">
            Hybrid Vector (256d int8) + BM25 Index
          </p>
        </div>
      </aside>

      {/* Main Chat Area */}
      <main className="flex flex-1 flex-col overflow-hidden">
        {/* Top Header */}
        <header className="flex items-center justify-between border-b border-slate-200/80 bg-white/80 px-4 py-3 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0f172a]/80 sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="rounded-xl border border-slate-200 p-2 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 lg:hidden"
              aria-label="Open sidebar"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="truncate max-w-[210px] text-sm font-semibold sm:max-w-md">
                  {activeSession && activeSession.title !== "New Chat"
                    ? activeSession.title
                    : "Financial Document Assistant"}
                </h2>
                <span className="hidden items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400 sm:inline-flex">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  RAG Active
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                AGEL, ReNew &amp; Waaree filings • Verified page citations
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleNewChat}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Plus className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">New Chat</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              className="rounded-xl border border-slate-200 p-2 text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              aria-label="Toggle theme"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>

        {/* Scrollable Conversation Area */}
        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-3xl space-y-6">
            {messages.length === 0 ? (
              <div className="pt-6 sm:pt-10">
                <div className="text-center">
                  <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-lg shadow-blue-500/25">
                    <Sparkles className="h-6 w-6" />
                  </div>
                  <h3 className="text-xl font-semibold tracking-tight sm:text-2xl">
                    Analyze Corporate Financial Filings
                  </h3>
                  <p className="mx-auto mt-2 max-w-xl text-xs leading-relaxed text-slate-500 dark:text-slate-400 sm:text-sm">
                    Search across {documents.length || 14} annual &amp; quarterly reports (4,718
                    pages) with table-aware retrieval, Gemini Vision OCR, and exact source
                    citations.
                  </p>
                </div>

                <div className="mt-8 grid gap-3 sm:grid-cols-2">
                  {SAMPLE_QUESTIONS.map((item) => (
                    <button
                      key={item.tag}
                      type="button"
                      onClick={() => void sendMessage(item.question)}
                      className="group rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm transition-all hover:-translate-y-0.5 hover:border-blue-500/50 hover:shadow-md dark:border-slate-800 dark:bg-slate-900/70 dark:hover:border-blue-500/50 dark:hover:bg-slate-900"
                    >
                      <div className="flex items-center justify-between">
                        <span className="inline-block rounded-md bg-blue-500/12 px-2 py-0.5 text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                          {item.tag}
                        </span>
                        <ArrowUp className="h-3.5 w-3.5 rotate-45 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100" />
                      </div>
                      <p className="mt-2 text-xs font-medium leading-relaxed text-slate-800 group-hover:text-blue-600 dark:text-slate-200 dark:group-hover:text-blue-300">
                        {item.question}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg, idx) => (
                <div
                  key={msg.id}
                  className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  {msg.role === "user" ? (
                    <div className="max-w-[82%] rounded-2xl rounded-br-sm bg-gradient-to-br from-blue-600 to-indigo-600 px-4 py-2.5 text-sm text-white shadow-sm">
                      <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                    </div>
                  ) : msg.error ? (
                    <div className="w-full max-w-[92%] rounded-2xl border border-red-300 bg-red-50 p-4 text-xs text-red-800 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200">
                      <div className="flex items-start gap-2.5">
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
                        <div className="flex-1">
                          <p className="font-semibold">Unable to generate response</p>
                          <p className="mt-1 opacity-90">{msg.error}</p>
                          {idx > 0 && messages[idx - 1]?.role === "user" && (
                            <button
                              type="button"
                              onClick={() => void sendMessage(messages[idx - 1].content)}
                              className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-red-700"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Retry
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="w-full rounded-2xl border border-slate-200/90 bg-white px-5 py-4 shadow-sm dark:border-slate-800 dark:bg-slate-900/90">
                      <div className="mb-2.5 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-blue-500/15 text-blue-600 dark:text-blue-400">
                            <Sparkles className="h-3.5 w-3.5" />
                          </div>
                          <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                            FinSight Analyst
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCopy(msg.id, msg.content)}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                        >
                          {copiedId === msg.id ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-500" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>

                      {msg.rewrittenQuery && (
                        <p className="mb-2.5 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] italic text-slate-500 dark:bg-slate-800/70 dark:text-slate-400">
                          Searched as: &ldquo;{msg.rewrittenQuery}&rdquo;
                        </p>
                      )}

                      <div className="prose prose-sm max-w-none dark:prose-invert prose-p:leading-relaxed prose-td:tabular-nums prose-a:text-blue-500 prose-a:no-underline hover:prose-a:underline">
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          components={{
                            a: ({ href, children, ...props }) => (
                              <a
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="mr-1 inline-block rounded bg-blue-500/12 px-1.5 py-0.5 text-[11px] font-medium text-blue-600 no-underline transition-colors hover:bg-blue-500/20 hover:underline dark:text-blue-400"
                                {...props}
                              >
                                {children}
                              </a>
                            ),
                          }}
                        >
                          {linkifyCitations(msg.content, msg.sources)}
                        </ReactMarkdown>
                      </div>
                      {msg.sources && <SourcesPanel sources={msg.sources} />}
                    </div>
                  )}
                </div>
              ))
            )}

            {loading && (
              <div className="flex justify-start">
                <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
                  <span className="flex gap-1">
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-blue-500 [animation-delay:-0.3s]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-blue-500 [animation-delay:-0.15s]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-blue-500" />
                  </span>
                  <span>Searching financial filings &amp; verifying citations...</span>
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </div>

        {/* Sleek Google / Gemini-style Search Bar Composer */}
        <div className="bg-gradient-to-t from-slate-50 via-slate-50/95 to-transparent px-4 pb-4 pt-2 dark:from-[#0b1120] dark:via-[#0b1120]/95 sm:px-6">
          <div className="mx-auto max-w-3xl">
            <div className="flex items-end gap-2.5 rounded-3xl border border-slate-300/90 bg-white px-4 py-2.5 shadow-lg shadow-slate-900/5 transition-all focus-within:border-blue-500/80 focus-within:ring-2 focus-within:ring-blue-500/20 dark:border-slate-700/80 dark:bg-slate-900 dark:shadow-black/30">
              <Search className="mb-1.5 hidden h-4 w-4 shrink-0 text-slate-400 sm:block" />
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Ask anything about balance sheets, revenue, cash flows, or filings..."
                className="no-scrollbar max-h-40 flex-1 resize-none bg-transparent py-1 text-sm leading-6 outline-none placeholder:text-slate-400"
              />
              <button
                type="button"
                disabled={loading || !input.trim()}
                onClick={() => void sendMessage()}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white shadow-sm transition-all hover:bg-blue-500 active:scale-95 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500 dark:disabled:bg-slate-800 dark:disabled:text-slate-600"
                aria-label="Send message"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 text-center text-[10px] text-slate-400">
              Press <kbd className="rounded bg-slate-200/70 px-1 py-0.5 text-[9px] dark:bg-slate-800">Enter</kbd> to send • <kbd className="rounded bg-slate-200/70 px-1 py-0.5 text-[9px] dark:bg-slate-800">Shift + Enter</kbd> for new line • Answers grounded in indexed filings
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
