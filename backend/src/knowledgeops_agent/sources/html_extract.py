"""网页与浏览器快照共用的离线 HTML 抽取。仅在内存中处理 DOM。"""

import re
from dataclasses import dataclass
from urllib.parse import quote, urljoin, urlsplit

import trafilatura
from bs4 import BeautifulSoup, Tag
from markdownify import MarkdownConverter
from readability import Document

_FENCE_ONLY_RE = re.compile(r"^```[A-Za-z0-9_+-]*$")
_TRAILING_OPEN_FENCE_RE = re.compile(r"^(.+?\S)[ \t]*(```[A-Za-z0-9_+-]*)[ \t]*$")
_TRAILING_CLOSE_FENCE_RE = re.compile(r"^(.+?)[ \t]*(```)[ \t]*$")


def normalize_trafilatura_markdown(text: str) -> str:
    """修正 trafilatura 把 ``` 粘在列表/段落行尾导致后续全文代码围栏翻转的问题，并保证截断后围栏闭合。"""
    cleaned = text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    out: list[str] = []
    in_fence = False
    for line in cleaned.splitlines():
        stripped = line.strip()
        if _FENCE_ONLY_RE.match(stripped):
            in_fence = not in_fence
            out.append(stripped)
            continue
        if not in_fence:
            matched = _TRAILING_OPEN_FENCE_RE.match(line)
            if matched and line.count("```") % 2 == 1:
                out.append(matched.group(1))
                out.append("")
                out.append(matched.group(2))
                in_fence = True
                continue
        else:
            matched = _TRAILING_CLOSE_FENCE_RE.match(line)
            if matched and line.count("```") % 2 == 1:
                out.append(matched.group(1))
                out.append("```")
                out.append("")
                in_fence = False
                continue
        out.append(line)
    if in_fence:
        out.append("```")
    return "\n".join(out).strip()


@dataclass(frozen=True)
class ExtractedHtml:
    body: str
    title: str
    parser: str
    has_code_blocks: bool


_HIDDEN = re.compile(r"display\s*:\s*none|visibility\s*:\s*hidden", re.I)
_NOISE = re.compile(
    r"(?:^|[\W_])(?:copy[-_]?(?:btn|button|code|icon|wrapper|toolbar)|btn[-_]?copy|clipboard|toc|breadcrumb[s]?|pagination|sidebar|navbar|footer|cookie|toolbar|line-?numbers?)(?:$|[\W_])",
    re.I,
)
_LINE_NUMBERS = re.compile(r"(?:^|[\W_])(?:line-?numbers?|ln-?numbers?)(?:$|[\W_])", re.I)
_CALLOUT = re.compile(r"(?:^|[\W_])callout(?:$|[\W_])", re.I)
_HEADING_RE = re.compile(r"^h[1-6]$")
_OPEN_FENCE_RE = re.compile(r"^[ \t]*`{3,}[^`\n]*$", re.M)
_DECORATION = re.compile(
    r"(?:^|[\W_])(?:spacer|pixel|icons?|favicon|avatar|badge)(?:$|[\W_])", re.I
)
_LANGUAGE = re.compile(r"(?:^|\s)(?:language-|lang-|highlight-source-)([\w.+#-]+)", re.I)


def _has_code_fence(text: str) -> bool:
    return bool(_OPEN_FENCE_RE.search(text))


def _decode(data: bytes | str) -> str:
    if isinstance(data, bytes):
        meta = re.search(rb"""<meta\b[^>]*?charset\s*=\s*['"]?([\w.-]+)""", data[:4096], re.I)
        try:
            data = data.decode(meta[1].decode() if meta else "utf-8-sig", errors="replace")
        except (LookupError, UnicodeError):
            data = data.decode("utf-8", errors="replace")
    return data.replace("\x00", "")


def _absolute(base: str, raw: str) -> str:
    if not raw.strip() or "\\" in raw:
        return ""
    try:
        target = urljoin(base, raw.strip())
        parts = urlsplit(target)
        if parts.scheme in {"http", "https"} and parts.hostname and parts.username is None:
            return quote(target, safe=":/?#[]@!$&'*+,;=%~-")
    except ValueError:
        pass
    return ""


def _clean(root: Tag, url: str) -> None:
    # 先移除不可见子树，再按正文密度处理可能包住技术正文的导航外壳。
    for node in reversed(root.find_all(True)):
        if node.name in {"html", "body", "head"}:
            continue
        if (
            node.name
            in {
                "script",
                "style",
                "iframe",
                "noscript",
                "template",
                "object",
                "embed",
                "svg",
                "form",
                "input",
                "select",
                "textarea",
                "dialog",
                "button",
                "video",
                "audio",
            }
            or node.has_attr("hidden")
            or node.get("aria-hidden") == "true"
            or _HIDDEN.search(node.get("style", ""))
        ):
            node.decompose()
            continue
        if node.name == "img":
            src = next(
                (
                    resolved
                    for key in ("data-src", "data-original", "src")
                    if (resolved := _absolute(url, node.get(key, "")))
                ),
                "",
            )
            sizes = [
                re.fullmatch(r"(\d+(?:\.\d+)?)(?:px)?", node.get(key, "").strip(), re.I)
                for key in ("width", "height")
            ]
            if not src or _DECORATION.search(src) or any(m and float(m[1]) <= 24 for m in sizes):
                node.decompose()
            else:
                alt = re.sub(r"[\[\]\\]", "", node.get("alt", ""))
                node.attrs = {"src": src, "alt": " ".join(alt.split())}
            continue
        if node.name == "a":
            href = _absolute(url, node.get("href", ""))
            if href:
                node.attrs = {"href": href}
            elif node.find_parent(_HEADING_RE) and node.get_text(strip=True) in {
                "",
                "#",
                "¶",
                "🔗",
            }:
                node.decompose()
            else:
                node.unwrap()
            continue
        classes = " ".join(node.get("class", []))
        if node.name in {"div", "aside", "section"} and (
            node.get("role") == "note" or _CALLOUT.search(classes)
        ):
            node.name = "blockquote"
        ident = classes + " " + node.get("id", "")
        if (
            node.name not in {"pre", "code", "main", "article", "html", "body", "head", "p"}
            and not node.find(["pre", "article", "main", "table"])
            and _LINE_NUMBERS.search(ident)
            and (node.find_parent("pre") or re.fullmatch(r"[\d\s]*", node.get_text()))
        ):
            node.decompose()
            continue
        if node.name == "p":
            continue
        noisy = (
            node.name in {"nav", "aside", "header", "footer"}
            or node.get("role") in {"navigation", "banner", "contentinfo", "complementary"}
            or _NOISE.search(ident)
        )
        if noisy or node.name in {"ul", "ol", "div", "section"}:
            if node.name in {
                "pre",
                "code",
                "main",
                "article",
                "html",
                "body",
                "head",
                "p",
            } or node.find(["pre", "article", "main", "table"]):
                continue
            links = node.find_all("a")
            if not noisy and len(links) < 2:
                continue
            total = len(node.get_text(strip=True))
            linked = sum(len(a.get_text(strip=True)) for a in links)
            if (noisy and total - linked < 120) or (
                len(links) >= 2
                and linked >= 0.85 * total
                and total - linked < 60
                and not node.find(["img", "p", "h1", "h2"])
            ):
                if node.name == "header" and node.find_parent(["article", "main"]):
                    for heading in node.find_all(["h1", "h2"]):
                        node.insert_before(heading.extract())
                node.decompose()


def _language(pre: Tag) -> str:
    candidates: list[Tag | None] = [pre.code, pre]
    parent = pre.parent
    for _ in range(3):
        if not isinstance(parent, Tag) or parent.name in {"html", "body", "main", "article"}:
            break
        candidates.append(parent)
        parent = parent.parent
    for tag in candidates:
        if not tag:
            continue
        value = tag.get("data-language") or tag.get("data-lang")
        if value and re.fullmatch(r"[\w.+#-]+", value):
            return value
        match = _LANGUAGE.search(" ".join(tag.get("class", [])))
        if match:
            return match[1]
    return ""


def _prepare(root: Tag, soup: BeautifulSoup) -> None:
    for heading in root.find_all(_HEADING_RE):
        for a in heading.find_all("a"):
            if a.get_text(strip=True) in {"", "#", "¶", "🔗"}:
                a.decompose()
        label = heading.get_text().strip()
        if label.strip("# "):
            heading.string = label
        else:
            heading.decompose()
    for pre in root.find_all("pre"):
        for br in pre.find_all("br"):
            br.replace_with("\n")
        raw_lines = pre.select("span.line, span.token-line, div.token-line, div.code-line")
        if raw_lines:
            line_ids = {id(line) for line in raw_lines}
            lines = [
                line
                for line in raw_lines
                if not any(id(parent) in line_ids for parent in line.parents)
            ]
        else:
            lines = []
            direct_divs = [
                child for child in pre.children if isinstance(child, Tag) and child.name == "div"
            ]
            if len(direct_divs) >= 2:
                lines = direct_divs
            elif pre.code:
                code_divs = [
                    child
                    for child in pre.code.children
                    if isinstance(child, Tag) and child.name == "div"
                ]
                if len(code_divs) >= 2:
                    lines = code_divs
        text = (
            "\n".join(
                line.get_text().replace("\r\n", "\n").replace("\r", "\n").strip("\n")
                for line in lines
            )
            if lines
            else pre.get_text()
        )
        lang = _language(pre)
        code = soup.new_tag("code")
        code.string = text
        pre["data-lang"] = lang
        code["class"] = ["language-" + lang]
        pre.clear()
        pre.append(code)
    for node in root.find_all(["a", "strong", "em", "code", "b", "i"]):
        if node.find_parent("pre"):
            continue
        text = node.get_text()
        before, after = node.previous_sibling, node.next_sibling
        if (
            before
            and re.search("[a-zA-Z0-9]$", before.get_text())
            and re.match("[a-zA-Z0-9]", text)
        ):
            node.insert_before(" ")
        if after and re.search("[a-zA-Z0-9:]$", text) and re.match("[a-zA-Z0-9]", after.get_text()):
            node.insert_after(" ")


class _Converter(MarkdownConverter):
    def convert_pre(self, el, text, parent_tags):
        # 直接读取规整后的代码，避免 Markdown 转义和空白折叠。
        raw = el.get_text().strip("\n")
        fence = "`" * max(3, 1 + max(map(len, re.findall(r"`+", raw)), default=0))
        lang = self.options["code_language_callback"](el)
        return f"\n\n{fence}{lang}\n{raw}\n{fence}\n\n" if raw else ""

    def convert_img(self, el, text, parent_tags):
        return f"![{el.get('alt', '')}]({el['src']})" if el.get("src") else ""

    def _table_cell(self, el, text):
        colspan = 1
        if "colspan" in el.attrs and str(el["colspan"]).isdigit():
            colspan = max(1, min(1000, int(el["colspan"])))
        cell = re.sub(r"\s*[\r\n]+\s*", " ", text.strip())
        cell = re.sub(r"(?<!\\)((?:\\\\)*)\|", r"\1\\|", cell)
        return " " + cell + " |" * colspan

    def convert_td(self, el, text, parent_tags):
        return self._table_cell(el, text)

    def convert_th(self, el, text, parent_tags):
        return self._table_cell(el, text)


def close_fences(text: str) -> str:
    """仅压缩围栏外的空行；浏览器按长度截断时补齐结尾。"""
    out = []
    fence = ""
    for line in text.split("\n"):
        stripped = line.strip()
        if fence:
            if stripped.startswith(fence) and not stripped.strip("`"):
                fence = ""
        elif stripped.startswith("```") and "`" not in stripped.lstrip("`"):
            fence = stripped[: len(stripped) - len(stripped.lstrip("`"))]
        elif re.fullmatch(r"#{1,6}", stripped) or (
            not stripped and (not out or not out[-1].strip())
        ):
            continue
        out.append(line)
    if fence:
        out.append(fence)
    return "\n".join(out).strip()


def _convert(root: Tag) -> str:
    converter = _Converter(
        heading_style="ATX",
        bullets="-",
        table_infer_header=True,
        autolinks=False,
        code_language_callback=lambda el: el.get("data-lang") or _language(el),
    )
    return close_fences(converter.convert_soup(root))


def _select_main_container(root: Tag) -> Tag | None:
    main = max(
        root.select('main,article,[role="main"]'),
        key=lambda t: len(t.get_text(strip=True)),
        default=None,
    )
    if main is not None and main.name != "article":
        articles = [a for a in main.find_all("article") if a.find_parent("article") is None]
        if len(articles) == 1:
            article = articles[0]
            article_len = len(article.get_text(strip=True))
            aside_len = sum(
                len(aside.get_text(strip=True))
                for aside in main.find_all(["aside", "nav"])
                if article not in aside.parents and aside not in article.parents
            )
            core_len = max(1, len(main.get_text(strip=True)) - aside_len)
            if article_len > 0 and (
                article_len >= core_len * 0.5
                or (article.find("pre") and article_len >= core_len * 0.3)
            ):
                return article
        elif len(articles) > 1:
            best = max(articles, key=lambda t: len(t.get_text(strip=True)))
            best_len = len(best.get_text(strip=True))
            main_len = max(1, len(main.get_text(strip=True)))
            if best_len >= 120 and best_len >= main_len * 0.6:
                return best
    return main


def extract_html_to_markdown(html: bytes | str, *, url: str) -> ExtractedHtml:
    soup = BeautifulSoup(_decode(html), "lxml")
    _clean(soup, url)
    meta = soup.find("meta", property="og:title")
    title = (soup.title.get_text(strip=True) if soup.title else "").strip() or (
        str(meta.get("content", "")).strip() if meta else ""
    )
    if soup.head:
        soup.head.decompose()
    root = soup.body or soup
    _prepare(root, soup)
    main = _select_main_container(root)
    selected = main or root
    title = (
        title
        or (selected.h1.get_text(strip=True) if selected.h1 else "")
        or (root.h1.get_text(strip=True) if root.h1 else "")
        or url
    )
    body = _convert(selected)
    parser = "html-fidelity-markdown-v1"
    # 有明确主容器时保护短技术页结构；无主容器时允许 Readability 提纯主体，同时守住代码块不丢失。
    has_code = _has_code_fence(body)
    protected = selected.find(["pre", "img", "table", "blockquote", "ul", "ol"])
    headings = [line for line in body.splitlines() if re.match(r"^#{1,6} ", line)]

    def preserves_structure(candidate: str) -> bool:
        if has_code and not _has_code_fence(candidate):
            return False
        if main:
            return not protected and all(line in candidate for line in headings)
        return True

    if not main or len(selected.get_text(strip=True)) < 120:
        cleaned = str(soup)
        try:
            fragment = Document(cleaned).summary(html_partial=True)
            readable = BeautifulSoup(fragment, "lxml")
            candidate = _convert(readable)
            if (
                candidate
                and preserves_structure(candidate)
                and ((not main and len(candidate) >= 120) or (bool(main) and len(candidate) > len(body)))
            ):
                body, parser = candidate, "readability-fidelity-markdown-v1"
        except Exception:
            # Readability 对空页、残缺 HTML 可能无法评分，保留已有正文。
            pass
        if len(body) < 120 and root.get_text(strip=True):
            alternate = trafilatura.extract(
                cleaned,
                url=url,
                include_comments=False,
                include_links=True,
                include_formatting=True,
                include_tables=True,
                include_images=True,
                output_format="markdown",
            )
            if alternate:
                candidate = close_fences(normalize_trafilatura_markdown(alternate))
                if (
                    len(candidate) > len(body)
                    and preserves_structure(candidate)
                    and (not has_code or len(candidate) >= 120)
                ):
                    body, parser = candidate, "trafilatura-fidelity-markdown-v1"
    return ExtractedHtml(body, title, parser, _has_code_fence(body))
