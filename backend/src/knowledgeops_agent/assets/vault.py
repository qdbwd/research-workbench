"""所有路径逐级打开。发布及其 PG 登记共用卷锁，GC 不会删掉尚在提交的内容。"""

import fcntl
import hashlib
import json
import os
import re
import stat
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from knowledgeops_agent.persistence.temporary import ManagedTemporary

from . import AssetError
from .sampler import safe_path, tree


def published_mode(fd, mode):
    if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
        os.fchmod(fd, mode)
        os.fsync(fd)


@contextmanager
def directory(base, parts, create=False, *, published=False):
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(base, flags) if isinstance(base, str) else os.dup(base)
    try:
        if published:
            published_mode(fd, 0o755)
        for part in parts:
            if part in ("", ".", "..") or "/" in part:
                raise AssetError(422, "unsafe_path")
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            if published:
                published_mode(fd, 0o755)
        yield fd
    finally:
        os.close(fd)


def remove(parent, name):
    try:
        if stat.S_ISDIR(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
            with directory(parent, [name]) as fd:
                for entry in os.listdir(fd):
                    remove(fd, entry)
            os.rmdir(name, dir_fd=parent)
        else:
            os.unlink(name, dir_fd=parent)
        os.fsync(parent)
    except FileNotFoundError:
        pass


def regular(parent, name):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode):
        raise AssetError(422, "unsafe_path")
    return info


def publish_permissions(parent, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise AssetError(422, "unsafe_path")
        published_mode(fd, 0o644)
    finally:
        os.close(fd)


def digest(stream, cancel=lambda: None):
    stream.seek(0)
    h = hashlib.sha256()
    while block := stream.read(1024**2):
        cancel()
        h.update(block)
    return h.hexdigest()


def verify_existing(parent, name, size, sha):
    fd = os.open(name, os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_size != size
            or digest(stream) != sha
            or not os.path.samestat(info, regular(parent, name))
        ):
            raise AssetError(409, "content_conflict")


@contextmanager
def idle_part(tmp, name):
    # 清扫可能已持卷锁，绝不阻塞等待反向持锁的合并线程。缺失文件没有可恢复的内容。
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=tmp)
    except FileNotFoundError:
        yield True
        return
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise AssetError(422, "unsafe_path")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            yield True
    finally:
        os.close(fd)


class AssetVault:
    def __init__(self, root):
        self.root = Path(root).absolute()
        if self.root == Path("/"):
            raise ValueError("dedicated assets root required")

    @contextmanager
    def access(self, *, lock=False):
        try:
            with directory("/", self.root.parts[1:], True) as fd:
                if lock:
                    fcntl.flock(fd, fcntl.LOCK_EX)
                yield fd
        except OSError as exc:
            if exc.errno in {20, 40, 21}:
                raise AssetError(422, "unsafe_path") from None
            raise

    @contextmanager
    def part(self, key, *, create=False):
        with self.access() as root, directory(root, [".tmp"], True) as tmp:
            name = key + ".part"
            flags = os.O_NOFOLLOW | os.O_RDWR | os.O_NONBLOCK
            if create:
                flags |= os.O_CREAT | os.O_EXCL
            try:
                fd = os.open(name, flags, 0o600, dir_fd=tmp)
            except FileNotFoundError:
                raise AssetError(409, "upload_not_active") from None
            with os.fdopen(fd, "r+b", buffering=0) as stream:
                fcntl.flock(fd, fcntl.LOCK_EX)
                if not stat.S_ISREG(os.fstat(fd).st_mode) or os.fstat(fd).st_nlink != 1:
                    raise AssetError(409, "upload_not_active")
                if create:
                    os.fsync(tmp)
                yield stream

    @contextmanager
    def idle(self, key):
        with self.access() as root, directory(root, [".tmp"], True) as tmp:
            with idle_part(tmp, key + ".part") as available:
                yield available

    def discard(self, key):
        with self.access() as root, directory(root, [".tmp"], True) as tmp:
            remove(tmp, key + ".part")

    @contextmanager
    def staging(self):
        with self.access() as root, directory(root, [".tmp"], True) as tmp:
            key = uuid4().hex
            # 创建和领取租约在卷锁下完成，随后整个传输期间只占用私有目录锁。
            fcntl.flock(root, fcntl.LOCK_EX)
            with directory(tmp, [key], True) as fd:
                fcntl.flock(fd, fcntl.LOCK_EX)
                fcntl.flock(root, fcntl.LOCK_UN)
                try:
                    yield key, fd
                finally:
                    remove(tmp, key)

    @staticmethod
    @contextmanager
    def output(stage, path):
        *parents, name = safe_path(path)
        with directory(stage, parents, True) as parent:
            fd = os.open(
                name, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_RDWR, 0o600, dir_fd=parent
            )
            with os.fdopen(fd, "w+b") as stream:
                yield stream
                stream.flush()
                os.fsync(fd)
            os.fsync(parent)

    def publish_file(self, root, src, name, sha, size, preview):
        safe_path(name)
        path = f"blobs/{sha[:2]}/{sha}/{name}"
        with (
            directory(root, path.split("/")[:-1], True, published=True) as dst,
            directory(root, [".tmp", *src.split("/")[:-1]]) as tmp,
        ):
            source = src.split("/")[-1]
            publish_permissions(tmp, source)
            try:
                os.link(source, name, src_dir_fd=tmp, dst_dir_fd=dst, follow_symlinks=False)
            except FileExistsError:
                verify_existing(dst, name, size, sha)
            os.fsync(dst)
        return dict(
            content_sha256=sha,
            storage_kind="file",
            storage_relpath=path,
            byte_size=size,
            file_count=1,
            preview_json=preview,
        )

    def publish_bundle(self, root, key, files, *, source=".tmp", deferred=None):
        files = sorted(files, key=lambda e: e["path"])
        raw = json.dumps(files, sort_keys=True, separators=(",", ":")).encode()
        sha = hashlib.sha256(raw).hexdigest()
        base = f"bundles/{sha[:2]}"
        manifest = sha + ".json"
        with (
            directory(root, base.split("/"), True, published=True) as parent,
            directory(root, [source]) as tmp,
            directory(root, ["manifests"], True, published=True) as manifests,
        ):
            with ManagedTemporary(Path(f"/proc/self/fd/{root}"), kind="atomic") as t:
                if t.stream.write(raw) != len(raw):
                    raise OSError("short manifest write")
                os.fchmod(t.stream.fileno(), 0o644)
                os.fsync(t.stream.fileno())
                os.replace(t.path, manifest, dst_dir_fd=manifests)
                os.fsync(manifests)
            try:
                with directory(parent, [sha]) as existing:
                    expected = {e["path"]: e for e in files}

                    def verify_tree(fd, prefix=""):
                        for name in os.listdir(fd):
                            path = prefix + name
                            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                            if stat.S_ISDIR(info.st_mode):
                                safe_path(path)
                                with directory(fd, [name]) as child:
                                    verify_tree(child, path + "/")
                            else:
                                entry = expected.pop(path, None)
                                if not entry:
                                    raise AssetError(409, "content_conflict")
                                verify_existing(fd, name, entry["size"], entry["sha256"])

                    verify_tree(existing)
                    if expected:
                        raise AssetError(409, "content_conflict")
            except FileNotFoundError:
                # 暂存根 .tmp 保持私有，仅发布前调整清单所列的树，再一次性改名。
                with directory(tmp, [key]) as stage:
                    # 文件清单不含空目录；目录树仍需逐级去链接并开放给非 root 读者。
                    def publish_dirs(fd):
                        published_mode(fd, 0o755)
                        for child_name in os.listdir(fd):
                            info = os.stat(child_name, dir_fd=fd, follow_symlinks=False)
                            if stat.S_ISDIR(info.st_mode):
                                safe_path(child_name)
                                with directory(fd, [child_name]) as child:
                                    publish_dirs(child)
                            elif not stat.S_ISREG(info.st_mode):
                                raise AssetError(422, "unsafe_path")

                    publish_dirs(stage)
                    for entry in files:
                        *parents, name = safe_path(entry["path"])
                        with directory(stage, parents, published=True) as folder:
                            publish_permissions(folder, name)
                if deferred is not None:
                    deferred.append((base, sha))
                else:
                    os.rename(key, sha, src_dir_fd=tmp, dst_dir_fd=parent)
                    os.fsync(parent)
                    os.fsync(tmp)
        return dict(
            storage_kind="bundle",
            content_sha256=sha,
            storage_relpath=f"{base}/{sha}",
            manifest_relpath="manifests/" + manifest,
            byte_size=sum(e["size"] for e in files),
            file_count=len(files),
            preview_json=tree(files),
        )

    def sweep(self, root, live, uploads):
        # 只清理由本服务生成的内容地址，绝不沿目录软链向外遍历。
        for kind in ("blobs", "bundles", "manifests", ".tmp"):
            with directory(root, [kind], True) as top:
                for item in os.listdir(top):
                    if kind == ".tmp":
                        if item.endswith(".part") and item[:-5] not in uploads:
                            with idle_part(top, item) as available:
                                if available:
                                    remove(top, item)
                        elif re.fullmatch("[0-9a-f]{32}", item):
                            try:
                                with directory(top, [item]) as stage:
                                    fcntl.flock(stage, fcntl.LOCK_EX | fcntl.LOCK_NB)
                                    remove(top, item)
                            except (BlockingIOError, FileNotFoundError):
                                continue
                    elif kind == "manifests":
                        if (
                            re.fullmatch(r"[a-f0-9]{64}\.json", item)
                            and f"{kind}/{item}" not in live
                        ):
                            remove(top, item)
                    elif re.fullmatch("[0-9a-f]{2}", item):
                        with directory(top, [item]) as prefix:
                            for sha in os.listdir(prefix):
                                if not re.fullmatch("[0-9a-f]{64}", sha):
                                    continue
                                base = f"{kind}/{item}/{sha}"
                                if kind == "bundles":
                                    if base not in live:
                                        remove(prefix, sha)
                                else:
                                    with directory(prefix, [sha]) as blob:
                                        for name in os.listdir(blob):
                                            if f"{base}/{name}" not in live:
                                                remove(blob, name)
                                    with directory(prefix, [sha]) as blob:
                                        if not os.listdir(blob):
                                            remove(prefix, sha)
