import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "FinSight RAG — Multi-Modal Financial Document Assistant",
  description:
    "Ask questions across annual reports, quarterly filings, and scanned financial statements with exact page citations.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="antialiased bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        {children}
      </body>
    </html>
  );
}
