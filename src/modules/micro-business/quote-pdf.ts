import { createElement } from "react";
import { chromium } from "playwright";
import { QuoteDocument } from "./quote-document";
import type { QuoteDocumentData } from "./quotes";

/**
 * Server-side PDF rendering of the quote document.
 *
 * The exact component and CSS used by the live preview are rendered to a standalone
 * HTML string and printed by Chromium. Nothing is fetched: the logo is a data URL and
 * there is no external stylesheet, so `setContent` needs no network or session cookie.
 *
 * The footer is Chromium's page footer template, which is the only reliable way to
 * print `n / N` on every page; the screen-only footers inside the document are hidden
 * in print. A browser is launched per request: PDFs are occasional, and a long-lived
 * browser adds lifecycle and memory problems to a personal deployment.
 *
 * ponytail: one Chromium process per PDF. Keep a pooled browser if PDF generation
 * becomes a hot path or a batch export lands.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function footerTemplate(legalLine: string): string {
  return `<div style="width:100%;padding:0 12mm;box-sizing:border-box;font-family:Arial,'Liberation Sans',Helvetica,sans-serif;font-size:7.5pt;color:#444;display:flex;justify-content:space-between;gap:6mm;">
    <span>${escapeHtml(legalLine)}</span>
    <span><span class="pageNumber"></span> / <span class="totalPages"></span></span>
  </div>`;
}

export async function renderQuotePdf(data: QuoteDocumentData): Promise<Uint8Array> {
  // The App Router refuses a static `react-dom/server` import in a server graph; the
  // dynamic one runs in the Node route at request time, outside that compile check.
  const { renderToStaticMarkup } = await import("react-dom/server");
  const markup = renderToStaticMarkup(createElement(QuoteDocument, { data }));
  const html = `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <title>Devis ${escapeHtml(data.number)}</title>
  <style>html, body { margin: 0; padding: 0; background: #fff; }</style>
</head>
<body>${markup}</body>
</html>`;

  const browser = await chromium.launch({
    executablePath: process.env.PDF_CHROMIUM_EXECUTABLE_PATH || undefined,
    // The container runs as a non-root user; the page contains only generated markup
    // with data-URL images and no scripts.
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load" });
    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: footerTemplate(data.legalLine),
      margin: { top: "0mm", right: "0mm", bottom: "16mm", left: "0mm" },
    });

    return pdf;
  } finally {
    await browser.close();
  }
}
