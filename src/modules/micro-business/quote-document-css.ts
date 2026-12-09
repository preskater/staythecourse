/**
 * The quote document styles.
 *
 * Kept as one plain string, injected by the component itself: the live preview and the
 * detached HTML handed to Chromium must share exactly these rules. Tailwind's compiled
 * stylesheet is not available to a `page.setContent` document, and relying on it would
 * make the preview and the PDF drift. No app font is loaded either: Arial / Liberation
 * Sans exist on both the workstation and the container.
 */
export const QUOTE_DOCUMENT_CSS = `
.qd-root {
  --qd-ink: #1a1a1a;
  --qd-muted: #6f6f6f;
  --qd-line: #d9d9d9;
  --qd-panel: #ececec;
  --qd-box: #f1f1f1;
  color: var(--qd-ink);
  font-family: Arial, "Liberation Sans", Helvetica, sans-serif;
  font-size: 10pt;
  line-height: 1.35;
}
.qd-root *,
.qd-root *::before,
.qd-root *::after { box-sizing: border-box; }
.qd-root p { margin: 0; }
.qd-root h3 { margin: 0; }
.qd-root address { font-style: normal; }
.qd-root dl { margin: 0; }
.qd-root table { width: 100%; border-collapse: collapse; }
.qd-root ul { margin: 0; padding: 0; }
.qd-root img { max-width: 100%; max-height: 100%; object-fit: contain; }

.qd-page {
  width: 210mm;
  min-height: 297mm;
  padding: 12mm 12mm 8mm;
  background: #fff;
  display: flex;
  flex-direction: column;
}
.qd-page--legal { break-before: page; }

.qd-top { display: flex; gap: 12mm; align-items: flex-start; }
.qd-left { flex: 0 0 100mm; }
.qd-logo {
  width: 32mm;
  height: 32mm;
  background: var(--qd-panel);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.qd-parties { flex: 1; display: flex; flex-direction: column; gap: 5mm; }
.qd-label { color: var(--qd-muted); font-size: 8.5pt; }
.qd-name { font-weight: 700; font-size: 10.5pt; margin-top: 0.5mm; }
.qd-party p, .qd-party address { font-size: 9.5pt; }
.qd-party .qd-vat { margin-top: 0.5mm; }

.qd-title { font-size: 18pt; margin-top: 5mm; letter-spacing: -0.2pt; }
.qd-meta { margin: 3mm 0 0; }
.qd-meta div { display: flex; gap: 4mm; margin-bottom: 1.2mm; }
.qd-meta dt { width: 38mm; flex: 0 0 38mm; font-size: 10pt; }
.qd-meta dd { margin: 0; font-size: 10pt; }

.qd-products { margin-top: 8mm; }
.qd-products thead { display: table-header-group; }
.qd-products th {
  background: var(--qd-panel);
  font-weight: 400;
  font-size: 9pt;
  text-align: left;
  padding: 2.2mm 2mm;
}
.qd-products th.qd-num, .qd-products td.qd-num { text-align: right; }
.qd-products td { padding: 2.2mm 2mm; font-size: 9.5pt; vertical-align: top; }
.qd-products tr { break-inside: avoid; }
.qd-bullets { list-style: disc; margin: 2mm 0 1mm 4mm; padding-left: 4mm; }
.qd-bullets li { font-size: 8pt; line-height: 1.2; color: #444; margin-bottom: 0.1mm; }

.qd-bottom { display: flex; gap: 12mm; margin-top: 7mm; align-items: flex-start; }
.qd-vat { flex: 0 0 56%; }
.qd-recap { flex: 1; }
.qd-section-title { font-size: 13pt; font-weight: 700; margin-bottom: 3mm; }
.qd-vat th { color: var(--qd-muted); font-weight: 400; font-size: 9pt; text-align: left; padding: 1mm 0; }
.qd-vat td { font-size: 9.5pt; padding: 1mm 0; text-align: left; }
.qd-vat th.qd-num, .qd-vat td.qd-num { text-align: right; }
.qd-recap-row { display: flex; justify-content: space-between; font-size: 9.5pt; padding: 0.8mm 0; }
.qd-recap-total {
  display: flex;
  justify-content: space-between;
  align-items: center;
  background: var(--qd-panel);
  font-size: 10pt;
  font-weight: 700;
  padding: 2mm 3mm;
  margin-top: 1.5mm;
}

.qd-payment-row { display: flex; gap: 12mm; margin-top: 8mm; align-items: flex-start; }
.qd-payment { flex: 0 0 55%; background: var(--qd-box); padding: 4mm 6mm; }
.qd-payment h3 { font-size: 12pt; font-weight: 700; margin-bottom: 2mm; }
.qd-payment div { display: flex; gap: 3mm; margin-bottom: 1mm; font-size: 9.5pt; }
.qd-payment dt { width: 30mm; flex: 0 0 30mm; }
.qd-payment dd { margin: 0; }
.qd-mention { flex: 1; padding-top: 1mm; }
.qd-mention .qd-label { font-size: 9pt; }
.qd-mention p { font-size: 9.5pt; }

.qd-footer {
  margin-top: auto;
  padding-top: 5mm;
  display: flex;
  justify-content: space-between;
  gap: 6mm;
  font-size: 7.5pt;
  color: #444;
}

.qd-legal { font-size: 9.5pt; }
.qd-legal p { margin-bottom: 2mm; }
.qd-signature { margin-top: 8mm; }
.qd-signature-title { font-size: 11pt; margin-bottom: 6mm; }
.qd-sign-box {
  width: 55mm;
  height: 30mm;
  border: 1px solid var(--qd-line);
}
.qd-sign-line { margin-top: 6mm; font-size: 9.5pt; }
.qd-blank { display: inline-block; width: 45mm; border-bottom: 1px solid var(--qd-ink); }

@media screen {
  .qd-page { box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18); }
  .qd-page + .qd-page { margin-top: 24px; }
}

@media print {
  .qd-page {
    width: auto;
    min-height: 0;
    margin: 0;
    box-shadow: none;
    padding: 12mm 12mm 8mm;
  }
  .qd-footer { display: none; }
  .qd-page--legal { break-before: page; }
  .qd-products thead { display: table-header-group; }
  .qd-products tr { break-inside: avoid; }
}
`;
