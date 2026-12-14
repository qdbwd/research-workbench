import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';

const output = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';

// 用标准库在内存里生成带段落样式、表头和中英文数据行的 OOXML 原件，不依赖额外测试包。
function makeDocx() {
  return execFileSync('/workspace/.venv/bin/python', ['-c', String.raw`
import io
import sys
from zipfile import ZIP_DEFLATED, ZipFile

doc = io.BytesIO()
oo = "http://schemas.openxmlformats.org"
word = f"{oo}/wordprocessingml/2006/main"
rel = f"{oo}/officeDocument/2006/relationships"
mime = "application/vnd.openxmlformats-officedocument.wordprocessingml"

def relationship(kind, target):
    return f"""<Relationships xmlns="{oo}/package/2006/relationships">
        <Relationship Id="rId1" Type="{rel}/{kind}" Target="{target}"/>
    </Relationships>"""

def row(left, right, header=False):
    props = "<w:trPr><w:tblHeader/></w:trPr>" if header else ""
    cells = "".join(f"<w:tc><w:p><w:r><w:t>{s}</w:t></w:r></w:p></w:tc>" for s in (left, right))
    return f"<w:tr>{props}{cells}</w:tr>"

with ZipFile(doc, "w", compression=ZIP_DEFLATED) as package:
    package.writestr("[Content_Types].xml", f"""<Types xmlns="{oo}/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="{mime}.document.main+xml"/>
        <Override PartName="/word/styles.xml" ContentType="{mime}.styles+xml"/>
    </Types>""")
    package.writestr("_rels/.rels", relationship("officeDocument", "word/document.xml"))
    package.writestr("word/_rels/document.xml.rels", relationship("styles", "styles.xml"))
    package.writestr("word/styles.xml", f"""<w:styles xmlns:w="{word}">
        <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
    </w:styles>""")
    package.writestr("word/document.xml", f"""<w:document xmlns:w="{word}"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>容量复核</w:t></w:r></w:p>
        <w:tbl><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>
            {row("区域", "余量", True)}{row("华东", "52 GB")}{row("西南", "31 GB")}
        </w:tbl>
    </w:body></w:document>""")
sys.stdout.buffer.write(doc.getvalue())
`]);
}

test('E1: upload a real DOCX, render its Markdown and download the original', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('response', res => {
    if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`);
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/sources');
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  const buffer = makeDocx();
  const uploaded = page.waitForResponse(
    res => res.url().endsWith('/api/sources/upload') && res.request().method() === 'POST',
  );
  await page.getByLabel('上传材料文件').setInputFiles({
    name: '存储周报.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer,
  });
  const response = await uploaded;
  expect(response.status()).toBe(201);
  const source = await response.json();
  expect(source.body_format).toBe('markdown');
  await expect(page).toHaveURL('/sources/' + source.id);
  const reader = page.locator('.document-reader .markdown');
  const original = '/api/source-versions/' + source.version_id + '/original';
  await expect(page.getByRole('link', { name: '下载原件' })).toHaveAttribute('href', original);
  const saved = await page.request.get(original);
  expect(saved.status()).toBe(200);
  expect(saved.headers()['content-disposition']).toContain("attachment; filename*=UTF-8''");
  expect(await saved.body()).toEqual(buffer);

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await expect(reader.getByRole('heading', { name: '容量复核' })).toBeVisible();
    const table = reader.getByRole('table');
    await expect(table).toContainText('区域');
    await expect(table.getByRole('cell', { name: '华东' })).toBeVisible();
    await expect(table.getByRole('cell', { name: '31 GB' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await table.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `${output}/office-${width}.png`, animations: 'disabled' });
  }
  expect(errors).toEqual([]);
});
