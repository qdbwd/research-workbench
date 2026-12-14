"""EXEC-35：真实 Office 文件的 HTTP、存储、检索与回归验收。"""

import io
from time import monotonic
from urllib.parse import unquote
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
import xlsxwriter
from PIL import Image
from pptx import Presentation
from pptx.util import Inches
from test_api_worker import client as client
from test_api_worker import services as services
from test_pdf_sources import text_pdf

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG = "http://schemas.openxmlformats.org/package/2006/relationships"
CT = "http://schemas.openxmlformats.org/package/2006/content-types"


def _docx(*, empty=False):
    png = io.BytesIO()
    Image.new("RGB", (2, 2), "red").save(png, format="PNG")
    stream = io.BytesIO()
    body = "" if empty else """
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度研究标题</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>方法与结果</w:t></w:r></w:p>
        <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
             <w:r><w:t>海岸观测记录</w:t></w:r></w:p>
        <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr>
             <w:r><w:t>嵌套采样说明</w:t></w:r></w:p>
        <w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>
          <w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>合并表头</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>地点</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>甲|乙</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
        <w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="样本图" descr="样本图"/>
          <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId3"/>
          </pic:blipFill></pic:pic></a:graphicData></a:graphic>
        </wp:inline></w:drawing></w:r></w:p>
    """
    with ZipFile(stream, "w", ZIP_DEFLATED) as package:
        package.writestr("[Content_Types].xml", f"""<Types xmlns="{CT}">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Default Extension="png" ContentType="image/png"/>
          <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        </Types>""")
        package.writestr("_rels/.rels", f"""<Relationships xmlns="{PKG}">
          <Relationship Id="rId1" Type="{R}/officeDocument" Target="word/document.xml"/>
        </Relationships>""")
        package.writestr("word/_rels/document.xml.rels", f"""<Relationships xmlns="{PKG}">
          <Relationship Id="rId1" Type="{R}/styles" Target="styles.xml"/>
          <Relationship Id="rId2" Type="{R}/numbering" Target="numbering.xml"/>
          <Relationship Id="rId3" Type="{R}/image" Target="media/sample.png"/>
        </Relationships>""")
        package.writestr("word/styles.xml", f"""<w:styles xmlns:w="{W}">
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
          <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
        </w:styles>""")
        package.writestr("word/numbering.xml", f"""<w:numbering xmlns:w="{W}">
          <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        </w:numbering>""")
        package.writestr("word/document.xml", f"""<w:document xmlns:w="{W}" xmlns:r="{R}"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <w:body>{body}</w:body></w:document>""")
        package.writestr("word/media/sample.png", png.getvalue())
    return stream.getvalue()


def _pptx():
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[1])
    slide.shapes.title.text = "离线演示标题"
    slide.placeholders[1].text = "观测结论\n下一步行动"
    group = slide.shapes.add_group_shape()
    box = group.shapes.add_textbox(Inches(1), Inches(2), Inches(3), Inches(1))
    box.text = "分组图例"
    table = slide.shapes.add_table(2, 2, Inches(1), Inches(3), Inches(5), Inches(1)).table
    table.cell(0, 0).text = "指标栏"
    table.cell(0, 1).text = "数值栏"
    table.cell(1, 0).text = "风速"
    table.cell(1, 1).text = "30"
    slide.notes_slide.notes_text_frame.text = "演讲者备注"
    other = presentation.slides.add_slide(presentation.slide_layouts[5])
    other.shapes.title.text = "第二页复盘"
    stream = io.BytesIO()
    presentation.save(stream)
    return stream.getvalue()


def _xlsx(*, sparse=False):
    stream = io.BytesIO()
    with xlsxwriter.Workbook(stream, {"in_memory": True}) as workbook:
        sheet = workbook.add_worksheet("监测表")
        sheet.write_row(0, 0, ["样点", "数量", "说明"])
        sheet.write_row(1, 0, ["近岸", 42, "甲|乙\n分隔"])
        sheet.write_formula(1, 1, "=20+22", None, 42)
        sheet.write_row(3, 0, ["远岸", 9, "末端"])
        if sparse:
            sheet.write(99999, 49, "不应展示")
        other = workbook.add_worksheet("补充资料")
        other.write_row(0, 0, ["名称", "备注"])
        other.write_row(1, 0, ["气象", "已复核"])
    return stream.getvalue()


def _upload(client, filename, data, *, conversation_id=None):
    return client.post(
        "/api/sources/upload",
        params={"conversation_id": conversation_id} if conversation_id else None,
        files={"file": (filename, data, "application/octet-stream")},
    )


def _body(client, source):
    response = client.get(f"/api/source-versions/{source['version_id']}/content")
    assert response.status_code == 200, response.text
    assert response.json()["integrity"] == "verified"
    return response.json()["text"]


def test_o1_word_real_upload_download_search_and_dedup(client, services):
    name = "季度研究.docx"
    contents = _docx()
    response = _upload(client, name, contents)
    assert response.status_code == 201, response.text
    source = response.json()
    assert set(source) == {
        "id", "title", "kind", "origin", "ownership_known", "independently_saved", "deleted",
        "version_id", "version", "status", "error", "content_hash", "content_hash_kind",
        "body_hash", "body_format", "original_available", "mime_type", "parser", "captured_at",
        "segments",
    }
    assert source["body_format"] == "markdown" and source["parser"] == "markitdown-docx-v1"
    body = _body(client, source)
    assert "# 季度研究标题" in body and "## 方法与结果" in body
    assert "海岸观测记录" in body and "嵌套采样说明" in body and "合并表头" in body
    assert "甲" in body and "乙" in body and "data:image/" not in body
    assert services.sources.search("海岸观测记录")
    original = client.get(f"/api/source-versions/{source['version_id']}/original")
    assert original.status_code == 200 and original.content == contents
    assert unquote(original.headers["content-disposition"]) == f"attachment; filename*=UTF-8''{name}"
    assert original.headers["x-content-type-options"] == "nosniff"
    assert original.headers["content-security-policy"] == "sandbox; default-src 'none'"
    repeated = _upload(client, name, contents)
    assert repeated.status_code == 201
    assert repeated.json()["version_id"] == source["version_id"]
    versions = client.get(f"/api/sources/{source['id']}").json()["versions"]
    assert len(versions) == 1


def test_o2_powerpoint_slides_groups_tables_and_notes(client, services):
    response = _upload(client, "汇报.pptx", _pptx())
    assert response.status_code == 201, response.text
    body = _body(client, response.json())
    for fragment in ("离线演示标题", "观测结论", "分组图例", "指标栏", "演讲者备注", "第二页复盘"):
        assert fragment in body
    assert services.sources.search("演讲者备注")


def test_o3_workbook_sheets_formula_pipe_and_blank_rows(client):
    response = _upload(client, "监测.xlsx", _xlsx())
    assert response.status_code == 201, response.text
    source = response.json()
    assert source["parser"] == "markitdown-xlsx-v1"
    body = _body(client, source)
    assert all(value in body for value in ("监测表", "补充资料", "42", "远岸", "分隔", "已复核"))
    assert r"甲\|乙" in body
    assert "NaN" not in body


def test_o4_sparse_workbook_uses_bounded_markdown(client):
    start = monotonic()
    response = _upload(client, "稀疏表.xlsx", _xlsx(sparse=True))
    assert response.status_code == 201, response.text
    assert monotonic() - start < 20
    source = response.json()
    assert source["parser"] == "openpyxl-bounded-xlsx-v1"
    body = _body(client, source)
    assert "截断" in body and "不应展示" not in body and len(body) <= 200_000


def test_o5_chat_office_link_and_pdf_stays_asynchronous(client, services, monkeypatch):
    from knowledgeops_agent.app.routes import sources as routes

    conversation = services.jobs.create_conversation("办公文档验收")["id"]
    response = _upload(client, "会话附件.docx", _docx(), conversation_id=conversation)
    assert response.status_code == 201, response.text
    source = response.json()
    assert source["independently_saved"] is True
    assert [item["id"] for item in client.get("/api/sources").json()] == [source["id"]]
    scoped = client.get(
        "/api/sources", params={"conversation_id": conversation, "include_library": False}
    )
    assert scoped.json() == []  # 现有非试用聊天上传进入 L1，不另建 L2 来源。

    def fail_office_path(*_):
        pytest.fail("PDF must not enter the Office converter")

    monkeypatch.setattr(routes, "extract_office_markdown", fail_office_path)
    response = _upload(client, "原有文本.pdf", text_pdf(), conversation_id=conversation)
    assert response.status_code == 202, response.text
    assert set(response.json()) == {"source_id", "job_id"}
    assert client.get(f"/api/sources/{response.json()['source_id']}").json()["status"] == "pending"


def _image_only_pptx():
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    png = io.BytesIO()
    Image.new("RGB", (8, 8), "blue").save(png, format="PNG")
    png.seek(0)
    slide.shapes.add_picture(png, Inches(1), Inches(1), width=Inches(1))
    stream = io.BytesIO()
    presentation.save(stream)
    return stream.getvalue()


def _evil_non_xml_part_docx():
    """构造 _rels/.rels 指向 word/evil.dat 且含实体膨胀的真实 .docx。"""
    stream = io.BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as package:
        package.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="{CT}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/evil.dat" '
            'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            "</Types>",
        )
        package.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{PKG}">'
            f'<Relationship Id="rId1" Type="{R}/officeDocument" Target="word/evil.dat"/>'
            "</Relationships>",
        )
        # 放一个合法 word/document.xml 以绕过旧代码的主入口检查，真实渲染走 _rels/.rels -> word/evil.dat
        package.writestr(
            "word/document.xml",
            f'<w:document xmlns:w="{W}"><w:body><w:p><w:r><w:t>占位</w:t></w:r></w:p></w:body></w:document>',
        )
        package.writestr(
            "word/evil.dat",
            '<!DOCTYPE foo [<!ENTITY a "实体膨胀段"><!ENTITY b "&a;&a;&a;">]>'
            f'<w:document xmlns:w="{W}"><w:body><w:p><w:r><w:t>&b;&b;</w:t></w:r></w:p></w:body></w:document>',
        )
    return stream.getvalue()


def _markdown_link_docx():
    """构造正文包含 Markdown 外链图片语法和真实内嵌 PNG 的 .docx。"""
    png = io.BytesIO()
    Image.new("RGB", (2, 2), "green").save(png, format="PNG")
    stream = io.BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as package:
        package.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="{CT}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Default Extension="png" ContentType="image/png"/>'
            '<Override PartName="/word/document.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            "</Types>",
        )
        package.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{PKG}">'
            f'<Relationship Id="rId1" Type="{R}/officeDocument" Target="word/document.xml"/>'
            "</Relationships>",
        )
        package.writestr(
            "word/_rels/document.xml.rels",
            f'<Relationships xmlns="{PKG}">'
            f'<Relationship Id="rId1" Type="{R}/image" Target="media/embedded.png"/>'
            "</Relationships>",
        )
        package.writestr(
            "word/document.xml",
            f'<w:document xmlns:w="{W}" xmlns:r="{R}" '
            'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
            'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>'
            "<w:p><w:r><w:t>参考图示：![架构图](https://example.com/arch.png)</w:t></w:r></w:p>"
            '<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="内嵌图" descr="内嵌图"/>'
            '<a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/>'
            "</pic:blipFill></pic:pic></a:graphicData></a:graphic>"
            "</wp:inline></w:drawing></w:r></w:p>"
            "</w:body></w:document>",
        )
        package.writestr("word/media/embedded.png", png.getvalue())
    return stream.getvalue()


def test_p0_non_xml_part_entity_expansion_rejected(client, tmp_path):
    before = sorted(tmp_path.rglob("*"))
    response = _upload(client, "非xml实体炸弹.docx", _evil_non_xml_part_docx())
    assert response.status_code == 422, response.text
    assert "XML" in response.json()["detail"]
    assert client.get("/api/sources").json() == []
    assert sorted(tmp_path.rglob("*")) == before


def test_p1_docx_preserves_markdown_external_image_text(client):
    response = _upload(client, "架构说明.docx", _markdown_link_docx())
    assert response.status_code == 201, response.text
    body = _body(client, response.json())
    assert "![架构图](https://example.com/arch.png)" in body
    assert "data:image/" not in body
    assert "[内嵌图片]" in body


@pytest.mark.parametrize(
    ("name", "make_data", "message"),
    [
        ("假文件.docx", lambda: b"not a word document", "Office"),
        ("不匹配.docx", _xlsx, "Office"),
        ("旧文件.doc", lambda: b"legacy", "旧版 Office"),
        ("加密.docx", lambda: bytes.fromhex("d0cf11e0a1b11ae1"), "加密"),
        ("空白.docx", lambda: _docx(empty=True), "PDF"),
        ("纯图.pptx", _image_only_pptx, "PDF"),
    ],
)
def test_s5_bad_format_returns_422_without_database_or_file_writes(client, tmp_path, name, make_data, message):
    before = sorted(tmp_path.rglob("*"))
    response = _upload(client, name, make_data())
    assert response.status_code == 422, response.text
    assert message in response.json()["detail"]
    assert client.get("/api/sources").json() == []
    assert sorted(tmp_path.rglob("*")) == before
