"""网页/PDF Markdown 页内骨架提取与中英双语 BM25-lite 精准片段定位。"""

from __future__ import annotations

import math
import re
from collections import Counter

import jieba

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
_ASCII_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_+#.-]{1,}")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
_STOPWORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "from",
        "are",
        "was",
        "were",
        "have",
        "has",
        "not",
        "but",
        "you",
        "your",
        "can",
        "all",
        "的",
        "了",
        "和",
        "是",
        "在",
        "与",
        "及",
        "对",
        "等",
    }
)


def tokenize_bilingual(text: str) -> list[str]:
    """中英双语分词：中文走 jieba.cut_for_search，英文/标识符走正则小写切分。"""
    if not text:
        return []
    tokens: list[str] = []
    lowered = text.lower()
    for token in _ASCII_TOKEN_RE.findall(lowered):
        cleaned = token.strip(".-_")
        if len(cleaned) >= 2 and cleaned not in _STOPWORDS:
            tokens.append(cleaned)
    for run in _CJK_RUN_RE.findall(text):
        for seg in jieba.cut_for_search(run):
            seg = seg.strip()
            if len(seg) >= 2 and seg not in _STOPWORDS:
                tokens.append(seg)
    return tokens


def extract_outline(markdown: str, *, max_items: int = 20) -> list[dict]:
    """提取 Markdown 标题骨架（忽略代码围栏内的注释井号），最多 max_items 条。"""
    outline: list[dict] = []
    in_fence = False
    offset = 0
    for line in markdown.splitlines(keepends=True):
        stripped = line.rstrip("\r\n")
        if _FENCE_RE.match(stripped):
            in_fence = not in_fence
            offset += len(line)
            continue
        if not in_fence:
            match = _HEADING_RE.match(stripped)
            if match:
                outline.append(
                    {
                        "level": len(match.group(1)),
                        "heading": match.group(2).strip()[:200],
                        "start": offset,
                        "end": offset + len(stripped),
                    }
                )
                if len(outline) >= max_items:
                    break
        offset += len(line)
    return outline


def split_passages(markdown: str, *, max_chunk_chars: int = 1500) -> list[dict]:
    """按标题块与自然段落切块并记录精确字符偏移。"""
    if not markdown.strip():
        return []
    sections: list[tuple[str, int, int]] = []
    current_heading = ""
    section_start = 0
    in_fence = False
    offset = 0
    for line in markdown.splitlines(keepends=True):
        stripped = line.rstrip("\r\n")
        if _FENCE_RE.match(stripped):
            in_fence = not in_fence
            offset += len(line)
            continue
        if not in_fence:
            match = _HEADING_RE.match(stripped)
            if match:
                if offset > section_start:
                    sections.append((current_heading, section_start, offset))
                current_heading = match.group(2).strip()[:200]
                section_start = offset
        offset += len(line)
    if offset > section_start:
        sections.append((current_heading, section_start, offset))

    def _emit_windowed(
        block_text: str,
        block_heading: str,
        base_offset: int,
        start_pos: int,
        end_pos: int,
    ) -> None:
        pos = start_pos
        while pos < end_pos:
            win_end = min(end_pos, pos + max_chunk_chars)
            if win_end < end_pos:
                newline = block_text.rfind("\n", pos + max_chunk_chars // 2, win_end)
                if newline > pos:
                    win_end = newline
            piece = block_text[pos:win_end].strip()
            if piece:
                passages.append(
                    {
                        "heading": block_heading,
                        "start": base_offset + pos,
                        "end": base_offset + win_end,
                        "text": piece,
                    }
                )
            pos = win_end

    passages: list[dict] = []
    for heading, sec_start, sec_end in sections:
        block = markdown[sec_start:sec_end]
        if not block.strip():
            continue
        if len(block) <= max_chunk_chars:
            passages.append(
                {
                    "heading": heading,
                    "start": sec_start,
                    "end": sec_end,
                    "text": block.strip(),
                }
            )
            continue
        # 长节按空行段落组合成不超过 max_chunk_chars 的有界片段；单个超长段按硬窗口切分
        cursor = 0
        chunk_start = 0
        for part in re.finditer(r"(?:\n[ \t]*\n)+", block):
            seg_end = part.start()
            if seg_end - chunk_start > max_chunk_chars:
                if cursor > chunk_start:
                    _emit_windowed(block, heading, sec_start, chunk_start, cursor)
                    chunk_start = cursor
                if seg_end - chunk_start > max_chunk_chars:
                    _emit_windowed(block, heading, sec_start, chunk_start, seg_end)
                    chunk_start = part.end()
            cursor = part.end()
        if chunk_start < len(block):
            _emit_windowed(block, heading, sec_start, chunk_start, len(block))
    return passages


def locate_passages(
    markdown: str,
    query: str,
    *,
    top_k: int = 4,
    max_total_chars: int = 6000,
) -> dict:
    """按子问题对长网页/PDF 执行 BM25-lite + 标题加权匹配，返回骨架与最相关核心片段。"""
    outline = extract_outline(markdown, max_items=20)
    passages = split_passages(markdown, max_chunk_chars=1500)
    if not passages:
        return {"outline": outline, "matched_passages": [], "total_chars": len(markdown)}

    q_tokens = tokenize_bilingual(query)
    raw_needle = query.strip().lower()
    if not q_tokens:
        scored_literal: list[tuple[float, int, dict]] = []
        for idx, item in enumerate(passages):
            score = 0.0
            if raw_needle:
                if raw_needle in item["heading"].lower():
                    score += 2.0
                if raw_needle in item["text"].lower():
                    score += 3.0
            scored_literal.append((score, idx, item))
        scored_literal.sort(key=lambda row: (-row[0], row[1]))
        selected = []
        used_chars = 0
        for score, _idx, item in scored_literal[:top_k]:
            remaining = max_total_chars - used_chars
            if remaining <= 0:
                break
            text = item["text"]
            end = item["end"]
            if len(text) > remaining:
                text = text[:remaining]
                end = item["start"] + len(text)
            selected.append(
                {
                    "heading": item["heading"],
                    "start": item["start"],
                    "end": end,
                    "score": score,
                    "text": text,
                }
            )
            used_chars += len(text)
        return {"outline": outline, "matched_passages": selected, "total_chars": len(markdown)}

    doc_tokens = [tokenize_bilingual(item["text"]) for item in passages]
    heading_tokens = [set(tokenize_bilingual(item["heading"])) for item in passages]
    doc_count = len(passages)
    avg_len = sum(len(toks) for toks in doc_tokens) / max(1, doc_count)
    df: Counter[str] = Counter()
    for toks in doc_tokens:
        for tok in set(toks):
            df[tok] += 1

    k1 = 1.5
    b = 0.75
    scored: list[tuple[float, int, dict]] = []
    q_unique = list(dict.fromkeys(q_tokens))
    for idx, (item, toks, h_toks) in enumerate(zip(passages, doc_tokens, heading_tokens, strict=True)):
        tf = Counter(toks)
        dl = max(1, len(toks))
        score = 0.0
        for term in q_unique:
            freq = tf.get(term, 0)
            if freq > 0:
                idf = math.log((doc_count - df[term] + 0.5) / (df[term] + 0.5) + 1.0)
                score += idf * (freq * (k1 + 1.0)) / (freq + k1 * (1.0 - b + b * dl / max(1.0, avg_len)))
            if term in h_toks:
                score += 2.0
        # 保留原始字面子串命中兜底（覆盖短专有名词或版本号）
        if query.strip().lower() in item["text"].lower():
            score += 3.0
        scored.append((round(score, 4), idx, item))

    scored.sort(key=lambda row: (-row[0], row[1]))
    matched: list[dict] = []
    used_chars = 0
    for score, _idx, item in scored[:top_k]:
        remaining = max_total_chars - used_chars
        if remaining <= 0:
            break
        text = item["text"]
        end = item["end"]
        if len(text) > remaining:
            text = text[:remaining]
            end = item["start"] + len(text)
        matched.append(
            {
                "heading": item["heading"],
                "start": item["start"],
                "end": end,
                "score": score,
                "text": text,
            }
        )
        used_chars += len(text)

    return {
        "outline": outline,
        "matched_passages": matched,
        "total_chars": len(markdown),
    }
