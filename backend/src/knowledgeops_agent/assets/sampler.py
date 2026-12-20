"""只读取表头和小样本；压缩包永不解压到磁盘。"""

import csv
import io
import json
import math
import re
import stat
import tarfile
import zipfile
from pathlib import PurePosixPath

from . import AssetError

LIMIT = 65536


def safe_path(path):
    parts = path.split("/")
    if (
        len(parts) > 32
        or len(path.encode()) > 2048
        or any(
            not p
            or p != p.strip()
            or p.startswith(".")
            or len(p.encode()) > 240
            or not re.fullmatch(r"[\w .+@()=-]+", p)
            for p in parts
        )
    ):
        raise AssetError(422, "unsafe_path")
    return parts


def bounded(data):
    def finite(value):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        if isinstance(value, dict):
            return {k: finite(v) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return [finite(v) for v in value]
        return value

    raw = json.dumps(finite(data), ensure_ascii=False, default=str, allow_nan=False)
    if len(raw.encode()) <= LIMIT and "\\u0000" not in raw:
        return json.loads(raw)
    return {"truncated": True}


def tree(files):
    result = []
    size = 0
    for entry in files:
        size += len(json.dumps(entry).encode()) + 2
        if size > LIMIT - 100:
            break
        result.append(entry)
    return {"files": result, "truncated": len(result) < len(files)}


def archive(stream, zip_format):
    entries = []
    total = 0
    try:
        if zip_format:
            # ZipFile 会把中央目录读进内存，先限制目录大小与成员数。
            end = zipfile._EndRecData(stream)
            if (
                not end
                or end[zipfile._ECD_ENTRIES_TOTAL] > 10000
                or end[zipfile._ECD_SIZE] > 8 * 1024**2
            ):
                raise ValueError
        else:
            compressed_size = stream.seek(0, io.SEEK_END)
            root_seen = False
        stream.seek(0)
        with (
            zipfile.ZipFile(stream) if zip_format else tarfile.open(fileobj=stream, mode="r|*")
        ) as z:
            for e in z.infolist() if zip_format else z:
                name = e.filename if zip_format else e.name
                if not zip_format:
                    if name in (".", "./") and e.isdir() and not root_seen and e.size == 0:
                        root_seen = True
                        continue
                    name = name.removeprefix("./")
                safe_path(name.removesuffix("/"))
                if zip_format:
                    if (
                        stat.S_IFMT(e.external_attr >> 16) not in (0, stat.S_IFREG, stat.S_IFDIR)
                        or e.flag_bits & 1
                        or e.file_size > max(1024**2, 200 * e.compress_size)
                    ):
                        raise ValueError
                elif not (e.isfile() or e.isdir()):
                    raise ValueError
                size = e.file_size if zip_format else e.size
                total += size
                # tar 下一次迭代会解压并跳过当前成员，必须在读取下一头部前拒绝。
                if not zip_format and total > max(1024**2, 200 * max(1, compressed_size)):
                    raise ValueError
                if total > 4 * 1024**3 or size < 0 or len(entries) >= 10000:
                    raise ValueError
                entries.append({"path": name, "size": size})
    except Exception:
        raise AssetError(422, "unsafe_archive") from None
    return tree(entries)


def sample(stream, name):
    stream.seek(0)
    ext = PurePosixPath(name.lower()).suffix
    try:
        if ext in {".zip", ".tar", ".tgz"} or name.lower().endswith(".tar.gz"):
            return archive(stream, ext == ".zip")
        if ext == ".parquet":
            import pyarrow.parquet as pq

            pf = pq.ParquetFile(
                stream, thrift_string_size_limit=8 * 1024**2, thrift_container_size_limit=100000
            )
            # 超宽表或巨型首行组只展示结构，避免恶意文件诱发超大分配。
            if pf.metadata.num_columns > 1024 or (
                pf.num_row_groups and pf.metadata.row_group(0).total_byte_size > 256 * 1024**2
            ):
                return bounded(
                    {
                        "columns": pf.schema_arrow.names,
                        "row_count": pf.metadata.num_rows,
                        "sample_unavailable": True,
                    }
                )
            rows = []
            for batch in pf.iter_batches(batch_size=5, use_threads=False):
                rows.extend([v.as_py() for v in row] for row in zip(*batch.columns, strict=True))
                if len(rows) >= 5:
                    break
            return bounded(
                {
                    "columns": pf.schema_arrow.names,
                    "row_count": pf.metadata.num_rows,
                    "rows": rows[:5],
                }
            )
        if ext in {".csv", ".tsv", ".jsonl"}:
            import itertools

            text = io.StringIO(
                stream.read(1024**2).decode("utf-8-sig", errors="replace"), newline=""
            )
            if ext == ".jsonl":
                rows = [json.loads(x) for x in itertools.islice(text, 5)]
                cols = list(rows[0]) if rows and isinstance(rows[0], dict) else []
            else:
                reader = csv.reader(text, delimiter="," if ext == ".csv" else "\t")
                cols = next(reader, [])
                rows = list(itertools.islice(reader, 5))
            return bounded({"columns": cols, "rows": rows})
        return {"filename": name}
    except AssetError:
        raise
    except Exception:
        return {"sample_unavailable": True}
