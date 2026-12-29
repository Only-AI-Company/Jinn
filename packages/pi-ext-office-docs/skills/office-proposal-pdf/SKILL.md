---
name: office-proposal-pdf
description: Generate clean, client-ready commercial quotes, proposals, invoices, and executive PDF reports in any authorized writable directory or scratch space.
---

# Commercial Quote & Proposal PDF Generation Guide

When asked to produce a client-facing quote, commercial proposal, invoice, or executive report as a PDF:

1. **Confirm Output Directory & Structure First**:
   - Write intermediate HTML/scripts and final PDFs into an authorized writable directory (or the session's current scratch directory when no project Workspace is bound — do not ask the user to bind a Workspace just to generate a PDF).
   - Structure commercial proposals with clear executive sections: **Header & Metadata** (client name, date, quote/proposal ID, validity window), **Scope & Deliverables**, **Itemized Pricing Table** (item, unit price, quantity, subtotal, tax/discount, total), **Timeline & Milestones**, and **Terms & Next Steps**.

2. **Preferred Rendering Paths (Use What Is Already Installed)**:
   - **Path A (Python / Headless Chrome CLI in `bash` — Fastest & Deterministic)**:
     - Write a self-contained, print-styled HTML file (`@page { size: A4; margin: 16mm; }`, clean system CJK + sans-serif fonts, `border-collapse: collapse` tables, `break-inside: avoid` on pricing blocks) and render it directly via:
       - macOS Chrome/Chromium headless CLI (`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --no-pdf-header-footer --print-to-pdf=proposal.pdf proposal.html`), OR
       - Python `weasyprint` (`weasyprint proposal.html proposal.pdf`) or `reportlab` script.
     - Verify non-zero file size and optionally inspect extracted text with `office_read_document`.
   - **Path B (Local `127.0.0.1` Temporary Static Server → Built-in Browser `mcp__browser__browser_pdf_save`)**:
     - **Never open `file://` URLs** in Jinn's built-in browser — Jinn's URL policy strictly rejects `file://`.
     - Instead, serve the HTML directory over loopback (`http://127.0.0.1:<ephemeral-port>/proposal.html`, e.g., via a short-lived `python3 -m http.server` bound to `127.0.0.1`), navigate to `http://127.0.0.1:<port>/proposal.html` in the built-in browser, call `mcp__browser__browser_pdf_save` to export the paginated PDF, and stop the temporary HTTP server immediately afterward.

3. **Quality & Outward Safety Check**:
   - Verify arithmetic totals in the pricing table match line items before finalizing.
   - Generating a local PDF file requires no approval, but **sending** it to a client via `gmail_send` or uploading it externally is gated by Jinn's outward approval redline — present the generated file path and summary to the user first.
