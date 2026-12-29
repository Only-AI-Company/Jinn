---
name: office-spreadsheet-xlsx
description: Create, audit, and transform commercial spreadsheets (.xlsx / .csv) such as lead trackers, pricing calculators, and P&L sheets in an authorized writable directory or scratch space.
---

# Commercial Spreadsheet (.xlsx / .csv) Generation Guide

When asked to build or update an Excel workbook (`.xlsx`) or structured CSV table for leads, pricing, inventory, or financial tracking:

1. **Choose the Right Output Format**:
   - If the user asks for a portable table or quick import into another tool, produce a UTF-8 CSV (with BOM `\ufeff` if intended for Excel on Windows/macOS so CJK characters open cleanly).
   - If the user asks for multi-sheet workbooks, formatted headers, column widths, or live Excel formulas (`SUM`, `AVERAGE`, `IF`), generate a real `.xlsx` file in an authorized writable directory (or the session's current scratch directory when no project Workspace is bound).

2. **Deterministic Generation in Sandbox**:
   - Check available runtime tools via `bash` (`python3 -c "import openpyxl"` or Node scripts).
   - Use dynamic Excel formulas (e.g. `=SUM(D2:D10)`, `=B2*C2`) instead of hardcoding calculated totals so the user can edit inputs in Excel/Numbers and see totals recalculate automatically.
   - Set explicit column widths with padding (`max_len + 4`) and freeze the header row (`ws.freeze_panes = "A2"`) for readability.

3. **Verification Before Delivery**:
   - Re-read the generated `.xlsx` / `.csv` (or inspect sheet names, row counts, and sample rows via script) to confirm there are zero `#REF!`, `#NAME?`, or `#VALUE!` formula errors and no temporary scratch files left behind.
