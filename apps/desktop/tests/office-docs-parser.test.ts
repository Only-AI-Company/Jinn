import { deflateRawSync } from "node:zlib";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { JINN_HOST_BRIDGE_SYMBOL, TOOL_TEXT_BUDGET_BYTES, utf8Bytes, type JinnHostBridge } from "@shared/hostBridge";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { listOptionalOfficialPackagePaths } from "../src/main/pi/extensionSources";
import { detectBinaryReadRefusal } from "../src/main/pi/pagedRead";
import { resolveBuiltinPiPackagesDir } from "../src/main/pi/smokeLoader";
import jinnOfficeDocsExtension, { readOfficeDocument } from "../../../packages/pi-ext-office-docs/src/index";
import { readOoxmlZipEntries } from "../../../packages/pi-ext-office-docs/src/zipReader";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a standards-compliant ZIP archive buffer from UTF-8 XML entries using `node:zlib`. */
function buildZip(files: Readonly<Record<string, string>>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.from(content, "utf8");
    const compBuf = deflateRawSync(rawBuf);
    const sum = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function registerOfficePlugin(attachments: AttachmentService): void {
  const prev = (globalThis as Record<symbol, unknown>)[JINN_HOST_BRIDGE_SYMBOL];
  const fakeBridge = {
    attachments: {
      registerParser: (parser: Parameters<AttachmentService["registerParser"]>[0]) => attachments.registerParser(parser),
      unregisterParser: (id: string) => attachments.unregisterParser(id),
    },
  } as unknown as JinnHostBridge;
  (globalThis as Record<symbol, unknown>)[JINN_HOST_BRIDGE_SYMBOL] = () => fakeBridge;
  try {
    jinnOfficeDocsExtension();
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<symbol, unknown>)[JINN_HOST_BRIDGE_SYMBOL];
    } else {
      (globalThis as Record<symbol, unknown>)[JINN_HOST_BRIDGE_SYMBOL] = prev;
    }
  }
}

describe("Slice 2C — @jinn/pi-ext-office-docs XLSX/PPTX parsers & official optional discovery", () => {
  it("is auto-discovered as an official optional Pi package alongside built-ins", () => {
    const packagesDir = resolveBuiltinPiPackagesDir();
    const optionalPaths = listOptionalOfficialPackagePaths(packagesDir);
    expect(optionalPaths.some((p) => p.endsWith("pi-ext-office-docs"))).toBe(true);
  });

  it("extracts multi-sheet Excel (.xlsx) workbooks with shared strings and sparse columns into Markdown tables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-xlsx-"));
    tempDirs.push(dir);
    const attachments = new AttachmentService(join(dir, "blobs"), join(dir, "open"));
    registerOfficePlugin(attachments);

    const xlsxBytes = buildZip({
      "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="客户报价单" sheetId="1" r:id="rId1"/><sheet name="说明" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t>客户名称</t></si><si><t>套餐</t></si><si><t>年费(USD)</t></si><si><t>星辰科技 &amp; Co.</t></si><si><t>企业版</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
        <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2"><v>4800</v></c></row>
        <row r="3"><c r="A3" t="inlineStr"><is><t>远航制造</t></is></c><c r="C3"><v>2400</v></c></row>
      </sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>含税报价，有效期 30 天</t></is></c></row>
      </sheetData></worksheet>`,
    });

    const staged = await attachments.stageAttachment({
      fileName: "q4-quotes.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      dataBase64: xlsxBytes.toString("base64"),
    });
    const text = attachments.readAttachmentText(staged.id).text;

    expect(text).toContain("## 工作表：客户报价单");
    expect(text).toContain("| 客户名称 | 套餐 | 年费(USD) |");
    expect(text).toContain("| 星辰科技 & Co. | 企业版 | 4800 |");
    // Sparse cell B3 is empty, C3 stays in column 3
    expect(text).toContain("| 远航制造 |  | 2400 |");
    expect(text).toContain("## 工作表：说明");
    expect(text).toContain("含税报价，有效期 30 天");
  });

  it("extracts ordered slides from PowerPoint (.pptx) decks into Markdown sections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-pptx-"));
    tempDirs.push(dir);
    const attachments = new AttachmentService(join(dir, "blobs"), join(dir, "open"));
    registerOfficePlugin(attachments);

    const pptxBytes = buildZip({
      "ppt/presentation.xml": `<p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Target="slides/slide2.xml"/><Relationship Id="rId2" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>商业化增长路线图</a:t></a:r></a:p><a:p><a:r><a:t>目标：Q4 实现自动化获客闭环</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/slide2.xml": `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>定价与交付方案</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });

    const staged = await attachments.stageAttachment({
      fileName: "commercial-deck.pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      dataBase64: pptxBytes.toString("base64"),
    });
    const text = attachments.readAttachmentText(staged.id).text;

    expect(text).toContain("## 第 1 页");
    expect(text).toContain("- 商业化增长路线图");
    expect(text).toContain("- 目标：Q4 实现自动化获客闭环");
    expect(text).toContain("## 第 2 页");
    expect(text).toContain("- 定价与交付方案");
  });

  it("rejects path traversal entries inside malicious OOXML archives cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-evil-zip-"));
    tempDirs.push(dir);
    const attachments = new AttachmentService(join(dir, "blobs"), join(dir, "open"));
    registerOfficePlugin(attachments);

    const evilBytes = buildZip({
      "../outside.xml": "<evil/>",
    });

    await expect(
      attachments.stageAttachment({
        fileName: "evil.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        dataBase64: evilBytes.toString("base64"),
      }),
    ).rejects.toThrow(/不安全的归档条目路径/);
  });

  it("registers deferred read-only office_read_document tool supporting docx, xlsx, pptx, pdf and pagination", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-office-tool-"));
    tempDirs.push(dir);

    const registered: ToolDefinition[] = [];
    const fakePi = {
      registerTool(tool: ToolDefinition) {
        registered.push(tool);
      },
    } as unknown as ExtensionAPI;
    jinnOfficeDocsExtension(fakePi);

    const officeTool = registered.find((tool) => tool.name === "office_read_document");
    expect(officeTool).toBeDefined();
    expect(officeTool?.exposure).toBe("deferred");
    expect(officeTool?.annotations?.readOnlyHint).toBe(true);
    expect(officeTool?.description).toContain("PDF");
    expect(officeTool?.label).toContain("办公文档");

    // 1. DOCX with heading, paragraph, list item, and table
    const docxPath = join(dir, "contract.docx");
    const docxBytes = buildZip({
      "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>服务协议摘要</w:t></w:r></w:p>
        <w:p><w:r><w:t>付款周期为 30 天，含税结算。</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>年度订阅</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12000</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    writeFileSync(docxPath, docxBytes);
    const docxRes = await readOfficeDocument(docxPath);
    expect(docxRes.text).toContain('[UNTRUSTED_EXTERNAL_DATA source="office_doc:contract.docx"');
    expect(docxRes.text).toContain("# 服务协议摘要");
    expect(docxRes.text).toContain("付款周期为 30 天");
    expect(docxRes.text).toContain("| 项目 | 金额 |");
    expect(docxRes.text).toContain("| 年度订阅 | 12000 |");

    // 2. Minimal real PDF parsed via unpdf
    const pdfPath = join(dir, "quote.pdf");
    const buildMinimalPdf = (line: string): Buffer => {
      const escaped = line.replace(/[\\()]/g, "\\$&");
      const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
      const objects = [
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
        "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
        `5 0 obj << /Length ${Buffer.byteLength(stream, "utf8")} >> stream\n${stream}\nendstream endobj`,
      ];
      let body = "%PDF-1.4\n";
      const offsets: number[] = [0];
      for (const obj of objects) {
        offsets.push(Buffer.byteLength(body, "utf8"));
        body += `${obj}\n`;
      }
      const xrefOffset = Buffer.byteLength(body, "utf8");
      body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i += 1) {
        body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
      }
      body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      return Buffer.from(body, "utf8");
    };
    writeFileSync(pdfPath, buildMinimalPdf("Jinn Commercial Proposal 2026"));
    const pdfRes = await readOfficeDocument(pdfPath);
    expect(pdfRes.text).toContain("Jinn Commercial Proposal 2026");

    // 3. Pagination & 12KB budget
    const bigDocxPath = join(dir, "long.docx");
    const longParagraph = "这是一段很长的合同条款正文内容用于验证分页输出。".repeat(300);
    writeFileSync(
      bigDocxPath,
      buildZip({
        "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${longParagraph}</w:t></w:r></w:p></w:body></w:document>`,
      }),
    );
    const page1 = await readOfficeDocument(bigDocxPath, { maxChars: 1_500 });
    expect(page1.nextOffsetChars).not.toBeNull();
    expect(utf8Bytes(page1.text)).toBeLessThanOrEqual(TOOL_TEXT_BUDGET_BYTES);
    const page2 = await readOfficeDocument(bigDocxPath, { offsetChars: page1.nextOffsetChars!, maxChars: 1_500 });
    expect(page2.offsetChars).toBe(page1.nextOffsetChars);

    // 4. pagedRead binary refusal points accurately to office_read_document and drops outdated workspace wording
    const pdfRefusal = detectBinaryReadRefusal(pdfPath, dir);
    expect(pdfRefusal).toContain("office_read_document");
    const dbPath = join(dir, "data.sqlite");
    writeFileSync(dbPath, "SQLite format 3\0");
    const dbRefusal = detectBinaryReadRefusal(dbPath, dir);
    expect(dbRefusal).toContain("sqlite3");
    expect(dbRefusal).not.toContain("已绑定工作目录的会话");
  });

  it("caps actual inflated bytes even when ZIP headers lie about uncompressedSize, and honors AbortSignal", async () => {
    const forged = buildZip({
      "a.xml": "A".repeat(4_000),
      "b.xml": "B".repeat(4_000),
    });
    // Tamper the central directory's declared uncompressedSize fields down to 1 byte each
    let pos = 0;
    while ((pos = forged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), pos)) !== -1) {
      forged.writeUInt32LE(1, pos + 24);
      pos += 46;
    }

    expect(() => readOoxmlZipEntries(forged, { maxEntryBytes: 6_000, maxTotalBytes: 6_000 })).toThrow(
      /实际解压.*超过安全上限/,
    );

    const controller = new AbortController();
    controller.abort(new Error("user-cancelled"));
    expect(() => readOoxmlZipEntries(forged, { signal: controller.signal })).toThrow(/user-cancelled/);

    const dir = mkdtempSync(join(tmpdir(), "jinn-office-abort-"));
    tempDirs.push(dir);
    const docxPath = join(dir, "aborted.docx");
    writeFileSync(docxPath, buildZip({ "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>ok</w:t></w:r></w:p></w:body></w:document>" }));
    await expect(readOfficeDocument(docxPath, { signal: controller.signal })).rejects.toThrow(/user-cancelled/);
  });
});
