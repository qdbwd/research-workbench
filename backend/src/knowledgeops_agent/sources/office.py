"""Office 上传的离线入口：先验证整个 OOXML 包，再转换；本模块不做任何持久化。"""

from __future__ import annotations

import io
import re
import sys
from contextlib import closing
from copy import copy
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile, ZipInfo

OFFICE_MIME_TYPES = {
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
_MAIN_PART = {
    ".docx": "word/document.xml",
    ".pptx": "ppt/presentation.xml",
    ".xlsx": "xl/workbook.xml",
}
_MAX_MEMBERS = 2000
_MAX_MEMBER_BYTES = 20 * 1024 * 1024
_MAX_TOTAL_BYTES = 50 * 1024 * 1024
_MAX_RATIO = 100
_RATIO_FLOOR = 1024 * 1024
_CHUNK_BYTES = 64 * 1024
_MAX_SHEETS, _MAX_ROWS, _MAX_COLUMNS = 20, 500, 50
_MAX_TEXT = 200_000

_ENCRYPTED = "暂不支持旧版 Office 格式或已加密文档，请先另存为未加密的 .docx / .pptx / .xlsx 后再上传。"
_INVALID = "Office 文档格式与扩展名不符或文件已损坏，请重新另存为正确格式后上传。"
_EMPTY = "未提取到可用正文内容（文档可能仅包含图片或为空）；若为扫描件，建议另存为 PDF 后上传以启用文字识别。"
_SHEET_NOTICE = "> 注：工作簿内容超出展示上限，已按最多 20 个工作表、单表前 500 行 × 50 列截断，完整表格请下载原件查看。"
_TEXT_NOTICE = "> 注：文档正文超过 200,000 字符，已截断保留前段，完整内容请下载原件查看。"
_XML_BOMS = (
    b"\xef\xbb\xbf",
    b"\xff\xfe\x00\x00",
    b"\x00\x00\xfe\xff",
    b"\xff\xfe",
    b"\xfe\xff",
)
_HTML_DATA_IMG_RE = re.compile(
    r"""<img\b[^>]{0,2048}\bsrc\s*=\s*(?:"data:image/[^"]*"|'data:image/[^']*')[^>]{0,2048}>""",
    re.I,
)
_MD_IMG_RE = re.compile(r"!\[[^\]\n]*\]\(([^)\n]*)\)")
_LOCAL_MEDIA_EXT_RE = re.compile(
    r"\.(?:png|jpe?g|gif|webp|bmp|svg|tiff?|emf|wmf|ico)$",
    re.I,
)


@dataclass(frozen=True)
class OfficeExtractResult:
    markdown: str
    mime_type: str
    parser: str


class _OfficeError(ValueError):
    """只有本模块给出的错误文案允许直接回显给上传者。"""


def _verify_member(archive: ZipFile, info: ZipInfo, total: int) -> int:
    # ZipExtFile 会按声明的 file_size 提前截断读取。只给本次复核的副本
    # 设置实际预算外一字节，保留原压缩长度、偏移和 CRC，核对真实结束位置。
    probe = copy(info)
    budget = min(_MAX_MEMBER_BYTES, _MAX_TOTAL_BYTES - total)
    probe.file_size = budget + 1
    is_xml = info.filename.lower().endswith((".xml", ".rels", ".vml"))
    sniffed = is_xml
    bom_checked = False
    bom_buf = b""
    tail = b""
    size = 0
    try:
        with archive.open(probe) as stream:
            while chunk := stream.read(min(_CHUNK_BYTES, budget + 1 - size)):
                size += len(chunk)
                if size > budget:
                    raise _OfficeError("Office 文档实际解压大小超过安全上限。")
                scan_chunk = chunk
                if not sniffed:
                    # 非 .xml/.rels/.vml 成员按前导字节嗅探：去 BOM、零字节与 ASCII 空白后以 < 开头即按 XML 全流检查。
                    if not bom_checked:
                        combined = bom_buf + chunk
                        if len(combined) < 4 and any(bom.startswith(combined) for bom in _XML_BOMS):
                            bom_buf = combined
                            continue
                        bom_checked = True
                        bom_buf = b""
                        for bom in _XML_BOMS:
                            if combined.startswith(bom):
                                combined = combined[len(bom) :]
                                break
                        scan_chunk = combined
                    stripped = scan_chunk.replace(b"\x00", b"").lstrip(b" \t\r\n")
                    if stripped:
                        sniffed = True
                        is_xml = stripped.startswith(b"<")
                if is_xml:
                    # 保留跨块声明前缀；去掉 UTF-16/32 中夹在 ASCII 标记间的零字节。
                    block = tail + scan_chunk.replace(b"\x00", b"").lower()
                    if b"<!doctype" in block or b"<!entity" in block:
                        raise _OfficeError("Office 文档含不安全的 XML 声明，不能上传。")
                    tail = block[-10:]
    except BadZipFile as exc:
        raise _OfficeError("Office 压缩包成员损坏或实际解压大小超过安全上限。") from exc
    if size != info.file_size:
        raise _OfficeError("Office 压缩包成员的实际长度与声明不符。")
    return size


def _check_package(data: bytes, extension: str) -> None:
    if data.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
        raise _OfficeError(_ENCRYPTED)
    if not data.startswith(b"PK\x03\x04"):
        raise _OfficeError(_INVALID)

    with ZipFile(io.BytesIO(data)) as archive:
        members = archive.infolist()
        if len(members) > _MAX_MEMBERS:
            raise _OfficeError("Office 压缩包成员数超过 2,000 个的安全上限。")
        names = set()
        total = compressed = 0
        for info in members:
            name = info.orig_filename.replace("\\", "/")
            normalized = name.lower()
            if (
                name.startswith("/")
                or ".." in name.split("/")
                or re.match(r"^[a-zA-Z]:", name)
                or "\x00" in name
                or normalized in names
            ):
                raise _OfficeError("Office 压缩包存在不安全或重复的文件路径。")
            names.add(normalized)
            if info.flag_bits & 0x41:
                raise _OfficeError(_ENCRYPTED)
            if info.compress_type not in (ZIP_DEFLATED, ZIP_STORED):
                raise _OfficeError("不支持该 Office 文档的压缩方式，请重新另存为后上传。")
            total += info.file_size
            compressed += info.compress_size
            if info.file_size > _MAX_MEMBER_BYTES or total > _MAX_TOTAL_BYTES:
                raise _OfficeError("Office 文档解压大小超过安全上限（单项 20 MiB，合计 50 MiB）。")
        if total > _RATIO_FLOOR and total > compressed * _MAX_RATIO:
            raise _OfficeError("Office 文档压缩比超过安全上限，无法上传。")
        if not {"[content_types].xml", _MAIN_PART[extension]} <= names:
            raise _OfficeError(_INVALID)
        actual = 0
        for info in members:
            actual += _verify_member(archive, info, actual)


def _nonempty(value: object) -> bool:
    return value is not None and (not isinstance(value, str) or bool(value.strip()))


def _bounded_sheet_text(book) -> str:
    """只保留一张表的预览窗口，提前停止，不为远处的稀疏坐标生成空白行列。"""
    out = io.StringIO()
    for sheet in book.worksheets[:_MAX_SHEETS]:
        rows = []
        width = 0
        for row in sheet.iter_rows(max_row=_MAX_ROWS, max_col=_MAX_COLUMNS, values_only=True):
            filled = max((i for i, value in enumerate(row, 1) if _nonempty(value)), default=0)
            if filled:
                rows.append(row)
                width = max(width, filled)
        if not rows:
            continue
        out.write(f"## {sheet.title}\n\n")
        for index, row in enumerate(rows):
            out.write("|")
            for value in row[:width]:
                text = "" if value is None else str(value)
                text = " ".join(text[: _MAX_TEXT + 1].splitlines()).replace("|", r"\|")
                out.write(f" {text} |")
                if out.tell() > _MAX_TEXT:
                    return out.getvalue()
            out.write("\n")
            if not index:
                out.write("|" + " --- |" * width + "\n")
        out.write("\n")
    return out.getvalue()


def _preflight_xlsx(data: bytes) -> tuple[str | None, list]:
    """先用只读模式核验维度，再检查真实行列。原值供清理 pandas 缺失值占位。"""
    from openpyxl import load_workbook

    with closing(load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)) as book:
        if len(book.worksheets) > _MAX_SHEETS:
            return _bounded_sheet_text(book), []
        tables = []
        has_values = False
        chars = 0
        for sheet in book.worksheets:
            if (sheet.max_row or 0) > _MAX_ROWS or (sheet.max_column or 0) > _MAX_COLUMNS:
                return _bounded_sheet_text(book), []
            # 不能只信 <dimension>；pandas 也会 reset_dimensions 后读取整个数据区。
            sheet.reset_dimensions()
            rows = []
            for row in islice(sheet.iter_rows(values_only=True), _MAX_ROWS + 1):
                if len(rows) == _MAX_ROWS or len(row) > _MAX_COLUMNS:
                    return _bounded_sheet_text(book), []
                has_values |= any(map(_nonempty, row))
                # 共享字符串可能被许多单元格复用；避免 pandas 在 HTML 阶段成倍放大。
                chars += sum(len(value) for value in row if isinstance(value, str))
                if chars > _MAX_TEXT * 10:
                    return _bounded_sheet_text(book), []
                rows.append(row)
            tables.append(rows)
        if not has_values:
            raise _OfficeError(_EMPTY)
        return None, tables


def _convert(data: bytes, extension: str, tables: list) -> str:
    # 延迟加载 pandas、Magika 等，只为已通过校验的 Office 上传付初始化成本。
    from bs4 import BeautifulSoup, Comment
    from markitdown import MarkItDown, StreamInfo
    from markitdown.converters import DocxConverter, HtmlConverter, PptxConverter, XlsxConverter

    worksheets = iter(tables)

    class TableHtml(HtmlConverter):
        """在单元格边界仍明确时保护字面量 | 与换行，避免转成 Markdown 后破坏表格。"""

        def convert_string(self, html_content, **kwargs):
            rows = next(worksheets, []) if extension == ".xlsx" else []
            if rows or "|" in html_content or "<tr" in html_content.lower():
                soup = BeautifulSoup(html_content, "html.parser")
                for i, tr in enumerate(soup.select("tr")):
                    for j, cell in enumerate(tr.find_all(["td", "th"], recursive=False)):
                        if rows and cell.get_text(strip=True) in {"NaN", "NaT", "<NA>"}:
                            value = rows[i][j] if i < len(rows) and j < len(rows[i]) else None
                            cell.string = "" if value is None else str(value)
                        for node in list(cell.find_all(string=True)):
                            if isinstance(node, Comment):
                                continue
                            raw = str(node)
                            cleaned = raw
                            if extension == ".xlsx":
                                cleaned = cleaned.replace("\\r\\n", "\n").replace("\\n", "\n").replace("\\r", "\n")
                            if "\n" in cleaned or "\r" in cleaned:
                                cleaned = " ".join(cleaned.splitlines())
                            if "|" in cleaned:
                                cleaned = cleaned.replace("|", r"\|")
                            if cleaned != raw:
                                node.replace_with(cleaned)
                html_content = str(soup)
            return super().convert_string(html_content, **kwargs)

    # 只注册目标格式的官方转换器，禁止失败后走通用 ZIP 递归解压或其他格式猜测。
    engine = MarkItDown(enable_plugins=False, enable_builtins=False)
    converter = {".docx": DocxConverter, ".pptx": PptxConverter, ".xlsx": XlsxConverter}[extension]()
    # pyproject.toml 声明 >=0.1,<1（uv.lock 锁定 0.1.10），三个 Office 转换器共享该实例级 HTML 转换入口。
    if not hasattr(converter, "_html_converter"):
        raise RuntimeError("MarkItDown 内部接口已变更，需适配 _html_converter")
    converter._html_converter = TableHtml()
    engine.register_converter(converter)
    return engine.convert_stream(
        io.BytesIO(data),
        stream_info=StreamInfo(extension=extension, mimetype=OFFICE_MIME_TYPES[extension]),
        keep_data_uris=False,
        table_infer_header=True,
    ).markdown


def _replace_embedded_md_image(match: re.Match[str]) -> str:
    target = match.group(1).strip()
    if not target:
        return "[内嵌图片]"
    url_part = re.split(r'\s+["\']', target, maxsplit=1)[0].strip().strip("<>")
    lowered = url_part.lower()
    if lowered.startswith("data:image/"):
        return "[内嵌图片]"
    # 保留外链协议（http/https 等）与根相对/协议相对路径，不误伤正文中的合法 Markdown 图片语法。
    if "://" in url_part or url_part.startswith("/") or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", url_part):
        return match.group(0)
    if _LOCAL_MEDIA_EXT_RE.search(lowered):
        return "[内嵌图片]"
    return match.group(0)


def _clean_markdown(markdown: str, *, bounded: bool) -> str:
    text = markdown.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"<!-- Slide number: \d+ -->", "", text)
    text = _HTML_DATA_IMG_RE.sub("[内嵌图片]", text)
    text = _MD_IMG_RE.sub(_replace_embedded_md_image, text)
    # MarkItDown 自身还可能只留下截断形式的 data:image/...;base64...。
    text = re.sub(
        r"data:image/[\w.+-]+(?:;[\w.-]+=[\w.+-]+)*;base64(?:,[a-zA-Z0-9+/_=-]*|\.{3})",
        "[内嵌图片]",
        text,
        flags=re.I,
    )
    text = re.sub(r"\n(?:[ \t]*\n){4,}", "\n\n\n", text).strip()
    if not text.replace("[内嵌图片]", "").strip(" \n\t|:-#*"):
        raise _OfficeError(_EMPTY)
    notice = "\n\n" + _SHEET_NOTICE if bounded else ""
    if len(text) + len(notice) > _MAX_TEXT:
        notice += "\n\n" + _TEXT_NOTICE
        text = text[: _MAX_TEXT - len(notice)].rstrip()
    return text + notice


def extract_office_markdown(filename: str, data: bytes) -> OfficeExtractResult:
    extension = Path(filename).suffix.lower()
    if extension in {".doc", ".ppt", ".xls"}:
        raise _OfficeError(_ENCRYPTED)
    if extension not in OFFICE_MIME_TYPES:
        raise _OfficeError(_INVALID)
    try:
        _check_package(data, extension)
        bounded_text, tables = _preflight_xlsx(data) if extension == ".xlsx" else (None, [])
        bounded = bounded_text is not None
        body = bounded_text if bounded else _convert(data, extension, tables)
        return OfficeExtractResult(
            markdown=_clean_markdown(body, bounded=bounded),
            mime_type=OFFICE_MIME_TYPES[extension],
            parser="openpyxl-bounded-xlsx-v1" if bounded else f"markitdown-{extension[1:]}-v1",
        )
    except (_OfficeError, ImportError, MemoryError):
        raise
    except Exception as exc:
        markitdown_mod = sys.modules.get("markitdown")
        missing_dep = getattr(markitdown_mod, "MissingDependencyException", None)
        if isinstance(missing_dep, type) and isinstance(exc, missing_dep):
            raise
        if isinstance(exc, RuntimeError) and "_html_converter" in str(exc):
            raise
        # 第三方库的解析错误类型、错误字符串均不稳定，可能含文件内容和内部路径。
        raise _OfficeError(_INVALID) from exc
