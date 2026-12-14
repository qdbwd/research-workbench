"""仅用普通小文件、收紧的测试阈值和内存元数据验证解析器边界。"""

import io
import struct
from copy import copy
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import pytest
from openpyxl import Workbook
from test_api_worker import client as client
from test_api_worker import services as services

from knowledgeops_agent.sources import office

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"


def _workbook(*, sheets=1, rows=1, columns=1) -> bytes:
    book = Workbook()
    sheet = book.active
    sheet.append(["编号", "备注"])
    sheet.append([0, "中文|条目\n第二行"])
    if rows > 2 or columns > 2:
        sheet.cell(rows, columns, "越界内容")
    for index in range(1, sheets):
        book.create_sheet(f"工作表{index + 1}").append([f"内容{index + 1}"])
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()


@pytest.mark.parametrize(
    "limits",
    [
        {"_MAX_MEMBERS": 2},
        {"_MAX_MEMBER_BYTES": 512},
        {"_MAX_TOTAL_BYTES": 2000},
        {"_MAX_RATIO": 1, "_RATIO_FLOOR": 128},
    ],
)
def test_rejects_office_package_over_each_limit(monkeypatch, limits):
    data = _workbook()
    for name, value in limits.items():
        monkeypatch.setattr(office, name, value)
    with pytest.raises(ValueError, match="上限|压缩比"):
        office.extract_office_markdown("工作簿.xlsx", data)


@pytest.mark.parametrize("compression", [ZIP_STORED, ZIP_DEFLATED])
def test_stream_budget_does_not_trust_reported_length(monkeypatch, compression):
    # 不改 ZIP 字节，只在测试边界传入与流不符的元数据副本。
    stream = io.BytesIO()
    with ZipFile(stream, "w", compression) as archive:
        archive.writestr("note.txt", "0123456789ABCDEF")
    with ZipFile(stream) as archive:
        info = copy(archive.getinfo("note.txt"))
        info.file_size = 10
        monkeypatch.setattr(office, "_MAX_MEMBER_BYTES", 12)
        with pytest.raises(ValueError, match="上限|长度|损坏"):
            office._verify_member(archive, info, 0)
        monkeypatch.setattr(office, "_MAX_MEMBER_BYTES", 100)
        with pytest.raises(ValueError, match="长度|损坏"):
            office._verify_member(archive, info, 0)


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16"])
def test_xml_declaration_filter_across_chunks(monkeypatch, encoding):
    # 只验证静态标记，不引用外部资源、不定义会展开的实体。
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr("word/document.xml.rels", "<!DOCTYPE note><note/>".encode(encoding))
    with ZipFile(stream) as archive:
        monkeypatch.setattr(office, "_CHUNK_BYTES", 5)
        with pytest.raises(ValueError, match="XML"):
            office._verify_member(archive, archive.infolist()[0], 0)


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "utf-16", "utf-16-le", "utf-16-be"])
def test_non_xml_extension_with_xml_payload_rejected_across_chunks(monkeypatch, encoding):
    # 非 .xml/.rels 扩展名只要内容按 XML 开头，仍须开启跨块 DOCTYPE/ENTITY 拦截。
    stream = io.BytesIO()
    payload = "  <!DOCTYPE note [<!ENTITY a 'x'>]><note/>".encode(encoding)
    with ZipFile(stream, "w") as archive:
        archive.writestr("word/evil.dat", payload)
    with ZipFile(stream) as archive:
        monkeypatch.setattr(office, "_CHUNK_BYTES", 5)
        with pytest.raises(ValueError, match="XML"):
            office._verify_member(archive, archive.infolist()[0], 0)


def _minimal_docx(
    *,
    content_types_name: str = "[Content_Types].xml",
    main_part_name: str = "word/document.xml",
    extra_entries: dict[str, bytes] | None = None,
    body_text: str = "大小写路径正文",
) -> bytes:
    stream = io.BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        archive.writestr(
            content_types_name,
            f'<Types xmlns="{CT_NS}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/{main_part_name}" '
            'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            "</Types>",
        )
        archive.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{PKG_NS}">'
            f'<Relationship Id="rId1" Type="{R_NS}/officeDocument" Target="{main_part_name}"/>'
            "</Relationships>",
        )
        archive.writestr(
            main_part_name,
            f'<w:document xmlns:w="{W_NS}"><w:body><w:p><w:r><w:t>{body_text}</w:t></w:r></w:p></w:body></w:document>',
        )
        for entry_name, entry_bytes in (extra_entries or {}).items():
            archive.writestr(entry_name, entry_bytes)
    return stream.getvalue()


def test_ooxml_case_insensitive_entry_paths_accepted():
    # 正向：Word/document.xml 与 [Content_Types].XML 大小写变体正常解析。
    docx_data = _minimal_docx(
        content_types_name="[Content_Types].XML",
        main_part_name="Word/document.xml",
        body_text="大小写文档验证",
    )
    docx_result = office.extract_office_markdown("大小写.docx", docx_data)
    assert "大小写文档验证" in docx_result.markdown

    # 正向：xl/Workbook.xml 大小写变体正常解析。
    base_xlsx = _workbook()
    rewritten = io.BytesIO()
    with ZipFile(io.BytesIO(base_xlsx)) as src, ZipFile(rewritten, "w", ZIP_DEFLATED) as dst:
        for info in src.infolist():
            raw = src.read(info.filename)
            if info.filename == "xl/workbook.xml":
                dst.writestr("xl/Workbook.xml", raw)
            elif info.filename == "[Content_Types].xml":
                dst.writestr(info.filename, raw.replace(b"/xl/workbook.xml", b"/xl/Workbook.xml"))
            elif info.filename == "_rels/.rels":
                dst.writestr(info.filename, raw.replace(b"xl/workbook.xml", b"xl/Workbook.xml"))
            elif info.filename == "xl/_rels/workbook.xml.rels":
                dst.writestr("xl/_rels/Workbook.xml.rels", raw)
            else:
                dst.writestr(info.filename, raw)
    xlsx_result = office.extract_office_markdown("大小写.xlsx", rewritten.getvalue())
    assert "编号" in xlsx_result.markdown


def test_ooxml_case_only_duplicate_paths_rejected():
    # 逆向：同时包含 word/document.xml 与 WORD/document.xml 必须被去重拦截。
    dup_docx = _minimal_docx(
        extra_entries={
            "WORD/document.xml": (
                f'<w:document xmlns:w="{W_NS}"><w:body><w:p><w:r><w:t>伪装副本</w:t></w:r></w:p></w:body></w:document>'
            ).encode(),
        },
    )
    with pytest.raises(ValueError, match="重复|路径"):
        office.extract_office_markdown("重复路径.docx", dup_docx)


def test_clean_markdown_preserves_external_images_and_cleans_embedded_ones():
    body = (
        "正文图示：![架构图](https://example.com/arch.png)\n\n"
        "普通外链：![说明](http://example.com/a.jpg)\n\n"
        "站内路径：![图标](/assets/icon.png)\n\n"
        '内嵌HTML：<img alt="图" src="data:image/png;base64,YWJjZA==" />\n\n'
        "内嵌MD：![样本](data:image/png;base64,YWJjZA==)\n\n"
        "占位图：![image.png](Picture1.jpg)\n\n"
        "截断：data:image/png;base64..."
    )
    text = office._clean_markdown(body, bounded=False)
    assert "![架构图](https://example.com/arch.png)" in text
    assert "![说明](http://example.com/a.jpg)" in text
    assert "![图标](/assets/icon.png)" in text
    assert "<img" not in text
    assert "data:image" not in text
    assert "Picture1.jpg" not in text
    assert text.count("[内嵌图片]") == 4


@pytest.mark.parametrize("shape", [{"rows": 501}, {"columns": 51}, {"sheets": 21}])
def test_bounded_workbook_preserves_cells_but_not_overflow(shape):
    result = office.extract_office_markdown("排期.XLSX", _workbook(**shape))
    assert result.parser == "openpyxl-bounded-xlsx-v1"
    assert result.mime_type == office.OFFICE_MIME_TYPES[".xlsx"]
    assert "中文\\|条目 第二行" in result.markdown
    assert "| 0 |" in result.markdown
    assert "越界内容" not in result.markdown and "内容21" not in result.markdown
    assert "已按最多 20 个工作表" in result.markdown
    assert len(result.markdown) <= 200_000


def test_blank_workbook_rejected():
    buffer = io.BytesIO()
    book = Workbook()
    book.save(buffer)
    book.close()
    with pytest.raises(ValueError, match="PDF"):
        office.extract_office_markdown("空白.xlsx", buffer.getvalue())


def test_cleanup_retains_both_notices_and_hard_cap():
    body = "标题\r\n\r\n\r\n\r\n\r\n\r\n中文 data:image/png;base64,YWJjZA==\r\n" + "甲" * 210_000
    text = office._clean_markdown(body, bounded=True)
    assert text.startswith("标题\n\n\n中文 [内嵌图片]\n")
    assert "data:image" not in text
    assert "200,000" in text and "20 个工作表" in text
    assert len(text) <= 200_000


def _zip_bomb_xlsx(payload_bytes: int = 53 * 1024 * 1024) -> bytes:
    """真实字节级 Zip Bomb：在合法工作簿内用 ZIP_DEFLATED 写入大体积全零成员。"""
    buffer = io.BytesIO(_workbook())
    with ZipFile(buffer, "a", ZIP_DEFLATED) as archive:
        archive.writestr("xl/bomb.bin", b"\x00" * payload_bytes)
    return buffer.getvalue()


def _spoofed_size_zip_xlsx(actual_bytes: int = 21 * 1024 * 1024, claimed_size: int = 10) -> bytes:
    """真实字节级篡改 ZIP 头：将超过单成员上限的成员在 LFH/CDH 中声明的 uncompressed size 改为极小值。"""
    target_name = b"xl/spoofed.bin"
    buffer = io.BytesIO(_workbook())
    with ZipFile(buffer, "a", ZIP_DEFLATED) as archive:
        archive.writestr(target_name.decode("ascii"), b"\x00" * actual_bytes)
    raw = bytearray(buffer.getvalue())
    packed_actual = struct.pack("<I", actual_bytes)
    packed_claimed = struct.pack("<I", claimed_size)

    # 定位并篡改 Local File Header (PK\x03\x04) 中该成员的 uncompressed size（偏移 +22）
    lfh_pos = raw.find(b"PK\x03\x04")
    patched_lfh = False
    while lfh_pos != -1:
        name_len, extra_len = struct.unpack_from("<HH", raw, lfh_pos + 26)
        name = bytes(raw[lfh_pos + 30 : lfh_pos + 30 + name_len])
        if name == target_name:
            assert bytes(raw[lfh_pos + 22 : lfh_pos + 26]) == packed_actual
            raw[lfh_pos + 22 : lfh_pos + 26] = packed_claimed
            patched_lfh = True
            break
        lfh_pos = raw.find(b"PK\x03\x04", lfh_pos + 4)

    # 定位并篡改 Central Directory Header (PK\x01\x02) 中该成员的 uncompressed size（偏移 +24）
    cdh_pos = raw.find(b"PK\x01\x02")
    patched_cdh = False
    while cdh_pos != -1:
        name_len = struct.unpack_from("<H", raw, cdh_pos + 28)[0]
        name = bytes(raw[cdh_pos + 46 : cdh_pos + 46 + name_len])
        if name == target_name:
            assert bytes(raw[cdh_pos + 24 : cdh_pos + 28]) == packed_actual
            raw[cdh_pos + 24 : cdh_pos + 28] = packed_claimed
            patched_cdh = True
            break
        cdh_pos = raw.find(b"PK\x01\x02", cdh_pos + 4)

    assert patched_lfh and patched_cdh
    return bytes(raw)


def _traversal_docx() -> bytes:
    """真实字节级路径穿越 .docx：直接写入 ../../evil.xml 成员。"""
    buffer = io.BytesIO(_minimal_docx())
    with ZipFile(buffer, "a", ZIP_DEFLATED) as archive:
        archive.writestr("../../evil.xml", b"x")
    return buffer.getvalue()


@pytest.mark.parametrize(
    ("case", "filename", "detail"),
    [
        ("s1_size", "炸弹.xlsx", "上限"),
        ("s1_ratio", "高压缩比.xlsx", "压缩比"),
        ("s2", "伪造长度.xlsx", "上限"),
        ("s3", "实体注入.xlsx", "XML"),
        ("s4", "路径穿越.docx", "路径"),
    ],
)
def test_unsafe_upload_rejected_before_writes(client, tmp_path, case, filename, detail):
    if case == "s1_size":
        data = _zip_bomb_xlsx(53 * 1024 * 1024)
        assert len(data) < 200 * 1024
    elif case == "s1_ratio":
        data = _zip_bomb_xlsx(2 * 1024 * 1024)
    elif case == "s2":
        data = _spoofed_size_zip_xlsx(21 * 1024 * 1024, claimed_size=10)
    elif case == "s3":
        buffer = io.BytesIO(_workbook())
        with ZipFile(buffer, "a") as archive:
            archive.writestr("custom.xml", "<!DOCTYPE note><note/>")
        data = buffer.getvalue()
    else:
        data = _traversal_docx()
    before = sorted(tmp_path.rglob("*"))
    response = client.post("/api/sources/upload", files={"file": (filename, data)})
    assert response.status_code == 422, response.text
    assert detail in response.json()["detail"]
    assert client.get("/api/sources").json() == []
    assert sorted(tmp_path.rglob("*")) == before


@pytest.mark.parametrize("error_kind", ["import", "memory", "missing_dep"])
def test_server_dependency_and_memory_errors_propagate(monkeypatch, error_kind):
    from markitdown import MissingDependencyException

    error_map = {
        "import": ImportError("missing dependency"),
        "memory": MemoryError("oom"),
        "missing_dep": MissingDependencyException("missing extra"),
    }
    exc = error_map[error_kind]

    def boom(*_args, **_kwargs):
        raise exc

    monkeypatch.setattr(office, "_convert", boom)
    with pytest.raises(type(exc)):
        office.extract_office_markdown("工作簿.xlsx", _workbook())


def test_missing_html_converter_attribute_raises_runtime_error(monkeypatch):
    from markitdown import converters

    class BrokenDocxConverter:
        pass

    monkeypatch.setattr(converters, "DocxConverter", BrokenDocxConverter)
    with pytest.raises(RuntimeError, match="_html_converter"):
        office.extract_office_markdown("接口变更.docx", _minimal_docx())


def test_xlsx_table_normalizes_literal_newlines_and_skips_html_comments(monkeypatch):
    # 1) 真实 .xlsx：pandas.to_html() 产生的字面 \n 应被规整为空格，与 bounded 分支一致。
    result = office.extract_office_markdown("常规.xlsx", _workbook())
    assert result.parser == "markitdown-xlsx-v1"
    assert "中文\\|条目 第二行" in result.markdown
    assert r"\n" not in result.markdown

    # 2) 验证单元格内 HTML 注释不会被 replace_with 泄漏成可见文本，且真实换行被规整为空格。
    from markitdown import converters

    original_docx_convert = converters.DocxConverter.convert

    def fake_convert(self, file_stream, stream_info, **kwargs):
        html = "<table><tr><td><!-- 内部注释|不外泄 -->甲|乙\n第二行</td></tr></table>"
        return self._html_converter.convert_string(html, **kwargs)

    monkeypatch.setattr(converters.DocxConverter, "convert", fake_convert)
    try:
        docx_result = office.extract_office_markdown("注释表格.docx", _minimal_docx())
    finally:
        monkeypatch.setattr(converters.DocxConverter, "convert", original_docx_convert)
    assert "内部注释" not in docx_result.markdown
    assert r"甲\|乙 第二行" in docx_result.markdown
