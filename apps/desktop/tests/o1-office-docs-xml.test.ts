/**
 * Layer: unit — the document parsers of `@jinn/pi-ext-office-docs` on fixture files.
 *
 * Says a parser reads what it is given and stays inside its output budget. It says nothing about a
 * window, a real turn, or whether a model would choose to read a document at all.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { TOOL_TEXT_BUDGET_BYTES, utf8Bytes } from "../../../packages/host-sdk/src/index";
import { extractDocxMarkdown } from "../../../packages/pi-ext-office-docs/src/docxParser";
import { extractXlsxMarkdown } from "../../../packages/pi-ext-office-docs/src/xlsxParser";
import { extractPptxMarkdown } from "../../../packages/pi-ext-office-docs/src/pptxParser";
import { decodeXmlEntities } from "../../../packages/pi-ext-office-docs/src/zipReader";
import { readOfficeDocument } from "../../../packages/pi-ext-office-docs/src/index";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function buildMinimalZip(files: Readonly<Record<string, string>>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(content, "utf8");
    const comp = deflateRawSync(raw);

    const local = Buffer.alloc(30 + nameBuf.length + comp.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    comp.copy(local, 30 + nameBuf.length);
    locals.push(local);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);

    offset += local.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

describe("O1 office-docs DOM XML parser invariants", () => {
  it("handles self-closing <w:p/> and nested <w:tbl> in docx without swallowing siblings", () => {
    const zip = buildMinimalZip({
      "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>
            <w:p/>
            <w:p><w:r><w:t>After self-closing paragraph</w:t></w:r></w:p>
            <w:tbl>
              <w:tr>
                <w:tc><w:p><w:r><w:t>Col A</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>Col B</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc>
                  <w:p><w:r><w:t>Outer</w:t></w:r></w:p>
                  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Inner1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
                </w:tc>
                <w:tc><w:p><w:r><w:t>Right</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
          </w:body>
        </w:document>`,
    });
    const md = extractDocxMarkdown(zip);
    expect(md).toContain("# Title");
    expect(md).toContain("After self-closing paragraph");
    expect(md).toContain("| Col A | Col B |");
    expect(md).toContain("| Outer Inner1 | Right |");
  });

  it("handles namespace-prefixed <x:row>, self-closing empty rows, and ./ rels in xlsx", () => {
    const zip = buildMinimalZip({
      "xl/workbook.xml": `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Q4" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="./worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>Metric</x:t></x:is></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>Value</x:t></x:is></x:c></x:row><x:row r="2"/><x:row r="3"><x:c r="A3" t="inlineStr"><x:is><x:t>MRR</x:t></x:is></x:c><x:c r="B3"><x:v>4200</x:v></x:c></x:row></x:sheetData></x:worksheet>`,
    });
    const md = extractXlsxMarkdown(zip);
    expect(md).toContain("## 工作表：Q4");
    expect(md).toContain("| Metric | Value |");
    expect(md).toContain("| MRR | 4200 |");
  });

  it("handles self-closing <a:p/> and relative rels in pptx", () => {
    const zip = buildMinimalZip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="./slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p/><a:p><a:r><a:t>Slide Heading</a:t></a:r></a:p></p:sld>`,
    });
    const md = extractPptxMarkdown(zip);
    expect(md).toContain("## 第 1 页");
    expect(md).toContain("- Slide Heading");
  });

  it("decodes XML entities single-pass without RangeError on invalid code points", () => {
    expect(decodeXmlEntities("&amp;lt;tag&amp;gt;")).toBe("&lt;tag&gt;");
    expect(decodeXmlEntities("&#99999999;&#xFFFFFF;ok")).toBe("ok");
  });

  it("accepts file:// URIs and keeps wrapped output within TOOL_TEXT_BUDGET_BYTES for long CJK names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-o1-"));
    tempDirs.push(dir);
    const longName = `${"年度财务季度复盘报告汇总归档文档".repeat(4)}.docx`;
    const filePath = join(dir, longName);
    const bigBody = "重要业务正文内容。".repeat(2000);
    const zip = buildMinimalZip({
      "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${bigBody}</w:t></w:r></w:p></w:body></w:document>`,
    });
    writeFileSync(filePath, zip);
    const res = await readOfficeDocument(pathToFileURL(filePath).toString());
    expect(utf8Bytes(res.text)).toBeLessThanOrEqual(TOOL_TEXT_BUDGET_BYTES);
    expect(res.nextOffsetChars).not.toBeNull();
  });
});
