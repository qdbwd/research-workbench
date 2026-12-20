"""所有 Hub 元数据和文件经过同一个固定 IP 的传输层。SDK 不持有网络客户端或自动读取本机令牌。"""

import ipaddress
import json
import os
import re
import socket
from contextlib import contextmanager, suppress
from fnmatch import fnmatchcase
from threading import Event, Lock, Thread
from urllib.parse import quote, urlencode, urljoin

import httpx

from knowledgeops_agent.sources import web

from . import AssetError
from .sampler import safe_path

SHA = r"(?:[0-9a-f]{40}|[0-9a-f]{64})"


def bounded_body(response):
    buf = bytearray()
    for block in response.iter_bytes(65536):
        buf.extend(block)
        if len(buf) > 8 * 1024**2:
            raise AssetError(422, "metadata_too_large")
    return bytes(buf)


class DirectHttpDownloader:
    def __init__(self, settings, policy):
        self.settings = settings
        self.domains = policy["allowed_domains"]
        self.mirror = policy["hf_mirror_url"]
        self._lock = Lock()
        self._socket = self._response = None
        self._interrupted = False

    def _trace(self, event, info):
        # TLS 握手会接管原 TCP 描述符。保留副本仅用于 shutdown，握手卡住也能唤醒。
        if event == "connection.connect_tcp.complete":
            stream = info["return_value"]
            with self._lock:
                if not self._interrupted:
                    self._socket = stream.get_extra_info("socket").dup()
                    return
            stream.close()
            raise AssetError(409, "cancelled")

    @contextmanager
    def _request(self, req):
        with httpx.HTTPTransport(trust_env=False) as transport:
            try:
                response = transport.handle_request(req)
                try:
                    with self._lock:
                        if self._interrupted:
                            raise AssetError(409, "cancelled")
                        self._response = response
                    yield response
                finally:
                    response.close()
            finally:
                with self._lock:
                    sock = self._socket
                    self._socket = self._response = None
                if sock is not None:
                    sock.close()

    def _interrupt(self):
        with self._lock:
            self._interrupted = True
            sock, response = self._socket, self._response
        # Linux 上另一个线程 close 未必唤醒 recv，先关闭双向通信。
        if sock is not None:
            with suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
        if response is not None:
            with suppress(OSError, httpx.HTTPError):
                response.close()

    @contextmanager
    def interruptible(self, cancelled):
        finished = Event()

        def watch():
            while not finished.wait(0.05):
                with self._lock:
                    active = self._socket is not None or self._response is not None
                if active and cancelled():
                    self._interrupt()
                    return

        watcher = Thread(target=watch, name="asset-cancel", daemon=True)
        watcher.start()
        try:
            yield
        finally:
            finished.set()
            watcher.join(timeout=0.5)

    def check(self, url):
        if not self.settings.external_downloads_enabled:
            raise AssetError(403, "downloads_disabled")
        try:
            current = web.public_url(url)
        except ValueError:
            raise AssetError(403, "domain_not_allowed") from None
        if not any(current.host == d or current.host.endswith("." + d) for d in self.domains):
            raise AssetError(403, "domain_not_allowed")
        return current

    def credentials(self, url):
        return {}

    @contextmanager
    def open(self, method, url, headers=None):
        # transport 单独创建，避免跨域复用同 IP 的 TLS 连接、Cookie 和自动重定向。
        for hop in range(6):
            if self._interrupted:
                raise AssetError(409, "cancelled")
            current = self.check(url)
            ips = web.resolve_addresses(
                current.host, current.port or (443 if current.scheme == "https" else 80)
            )
            addresses = [ipaddress.ip_address(ip) for ip in ips]
            if not addresses or any(
                not ip.is_global or ip.is_multicast or ip.is_reserved for ip in addresses
            ):
                raise AssetError(403, "domain_not_allowed")
            address = min(addresses, key=lambda ip: ip.version)
            req = httpx.Request(
                method,
                current.copy_with(host=str(address)),
                headers={
                    "Host": current.netloc.decode("ascii"),
                    "Accept-Encoding": "identity",
                    **(headers or {}),
                    **(self.credentials(current) if not hop else {}),
                },
                extensions={
                    "sni_hostname": current.host,
                    "timeout": httpx.Timeout(
                        connect=10.0, read=30.0, write=10.0, pool=10.0
                    ).as_dict(),
                    "trace": self._trace,
                },
            )
            with self._request(req) as response:
                if response.is_redirect:
                    url = urljoin(str(current), response.headers["location"])
                    continue
                if method == "HEAD" and response.status_code in (405, 501):
                    yield None
                    return
                if (
                    response.status_code not in (200, 206)
                    or response.headers.get("content-encoding", "identity").strip().lower()
                    != "identity"
                ):
                    raise AssetError(422, "remote_response_invalid")
                yield response
                return
        raise AssetError(403, "too_many_redirects")

    def preflight(self, body):
        current = self.check(body.uri)
        if body.revision or body.allow_patterns:
            raise AssetError(422, "invalid_direct_request")
        name = (
            re.sub(r"[^\w.+@()=-]", "_", current.path.split("/")[-1])[:150].strip(".") or "download"
        )
        if len(name.encode()) > 240:
            name = "download" + os.path.splitext(name)[1][:20]
        if body.target_domain == "reading_source" and not name.lower().endswith((".pdf", ".txt")):
            raise AssetError(422, "unsupported_source")
        with self.open("HEAD", body.uri) as r:
            size = (
                int(r.headers["content-length"])
                if r is not None and "content-length" in r.headers
                else None
            )
        return None, [dict(path=name, size=size)]

    def url(self, job, path):
        return job.uri

    def transfer(self, url, out, change, expected):
        # 同一执行内只对带强 ETag 的中断做 Range，禁止将不同版本拼在一起。
        offset = 0
        tag = None
        for attempt in range(3):
            headers = {"Range": f"bytes={offset}-", "If-Range": tag} if offset else {}
            try:
                with self.open("GET", url, headers) as r:
                    if offset:
                        match = re.fullmatch(
                            r"bytes (\d+)-(\d+)/(\d+)", r.headers.get("content-range", "")
                        )
                        if (
                            r.status_code != 206
                            or not match
                            or int(match[1]) != offset
                            or r.headers.get("etag") != tag
                            or int(match[2]) + 1 != int(match[3])
                        ):
                            raise AssetError(422, "invalid_range")
                        expected = int(match[3]) if expected is None else expected
                    elif r.status_code != 200:
                        raise AssetError(422, "invalid_range")
                    tag = r.headers.get("etag")
                    for block in r.iter_bytes(65536):
                        change(len(block))
                        if out.write(block) != len(block):
                            raise OSError("short write")
                        offset += len(block)
                    if expected is not None and offset != expected:
                        raise AssetError(422, "size_mismatch")
                    return
            except httpx.TransportError:
                if attempt == 2 or not offset or not tag or tag.startswith("W/"):
                    raise


def repo(body):
    name = body.uri
    if name.startswith("https://"):
        try:
            url = web.public_url(name)
        except ValueError:
            raise AssetError(403, "domain_not_allowed") from None
        valid = {
            "huggingface": {"huggingface.co", "hf-mirror.com"},
            "modelscope": {"modelscope.cn", "www.modelscope.cn"},
        }
        if url.host not in valid[body.provider] or url.query:
            raise AssetError(403, "domain_not_allowed")
        name = url.path.strip("/").removeprefix("datasets/").removeprefix("models/")
    if (
        not re.fullmatch(r"[\w-][\w.-]*/[\w-][\w.-]*", name)
        or body.revision
        and not re.fullmatch(r"[\w-][\w.-]*", body.revision)
    ):
        raise AssetError(422, "invalid_repository")
    return name


def subset(files, patterns, revision):
    if not re.fullmatch(SHA, revision or ""):
        raise AssetError(422, "unresolved_revision")
    selected = []
    seen = set()
    for path, size in files:
        if path in {".gitattributes", ".gitignore"}:
            continue
        if patterns and not any(fnmatchcase(path, p) for p in patterns):
            continue
        safe_path(path)
        if path in seen or len(seen) >= 10000:
            raise AssetError(422, "invalid_manifest")
        seen.add(path)
        selected.append(dict(path=path, size=size))
    if not selected:
        raise AssetError(422, "empty_selection")
    return revision, selected


class HuggingFaceDownloader(DirectHttpDownloader):
    @property
    def endpoint(self):
        value = (self.mirror or os.getenv("HF_ENDPOINT") or "https://huggingface.co").rstrip("/")
        u = self.check(value)
        if u.scheme != "https" or u.path != "/" or u.query:
            raise AssetError(403, "invalid_mirror")
        return value

    def credentials(self, url):
        token = self.settings.hf_token.get_secret_value()
        return (
            {"Authorization": "Bearer " + token}
            if token and url.host == "huggingface.co" and url.scheme == "https"
            else {}
        )

    def preflight(self, body):
        from huggingface_hub import HfApi
        from huggingface_hub.hf_api import DatasetInfo, ModelInfo

        download = self

        class PinnedApi(HfApi):
            # 保留 SDK repo_info 类型分派和响应解析，替换会绕过逐跳校验的 SDK 默认网络层。
            def _info(self, kind, repo_id, revision):
                url = f"{self.endpoint}/api/{kind}/{repo_id}/revision/{quote(revision, safe='')}?blobs=true"
                with download.open("GET", url) as r:
                    data = json.loads(bounded_body(r))
                return (DatasetInfo if kind == "datasets" else ModelInfo)(**data)

            def model_info(self, repo_id, *, revision, **kwargs):
                return self._info("models", repo_id, revision)

            def dataset_info(self, repo_id, *, revision, **kwargs):
                return self._info("datasets", repo_id, revision)

        info = PinnedApi(endpoint=self.endpoint, token=False).repo_info(
            repo(body),
            repo_type="dataset" if body.asset_category == "dataset" else "model",
            revision=body.revision or "main",
            files_metadata=True,
        )
        return subset(((f.rfilename, f.size) for f in info.siblings), body.allow_patterns, info.sha)

    def url(self, job, path):
        prefix = "datasets/" if job.asset_category == "dataset" else ""
        return f"{self.endpoint}/{prefix}{repo(job)}/resolve/{job.revision}/{quote(path)}"


class ModelScopeDownloader(DirectHttpDownloader):
    def credentials(self, url):
        token = self.settings.modelscope_token.get_secret_value()
        return (
            {"Cookie": "m_session_id=" + token}
            if token and url.host == "www.modelscope.cn" and url.scheme == "https"
            else {}
        )

    def base(self, job):
        kind = "datasets" if job.asset_category == "dataset" else "models"
        return f"https://www.modelscope.cn/api/v1/{kind}/{repo(job)}"

    def listing(self, body, ref):
        suffix = "tree" if body.asset_category == "dataset" else "files"
        with self.open(
            "GET", f"{self.base(body)}/repo/{suffix}?Revision={quote(ref)}&Recursive=True"
        ) as r:
            data = json.loads(bounded_body(r))["Data"]
            return {"Files": data} if isinstance(data, list) else data

    def preflight(self, body):
        from modelscope_hub.types import FileInfo

        ref = body.revision or "master"
        data = self.listing(body, ref)
        commit = ref if re.fullmatch(SHA, ref) else data.get("CommitId") or data.get("Revision")
        if not re.fullmatch(SHA, commit or ""):
            # 旧版 files 响应可能只有每个文件的最后变更版本；按 git 公布的分支指针重新取树。
            prefix = "datasets/" if body.asset_category == "dataset" else ""
            url = f"https://www.modelscope.cn/{prefix}{repo(body)}.git/info/refs?service=git-upload-pack"
            with self.open("GET", url) as r:
                refs = bounded_body(r).splitlines()
            candidates = [line.split(b"\0")[0][-len(ref) - 100 :] for line in refs]
            match = next(
                (
                    m
                    for line in candidates
                    if (
                        m := re.search(
                            rb"([a-f0-9]{40}) refs/(?:heads|tags)/"
                            + re.escape(ref.encode())
                            + rb"$",
                            line,
                        )
                    )
                ),
                None,
            )
            if not match:
                raise AssetError(422, "unresolved_revision")
            commit = match[1].decode()
            data = self.listing(body, commit)
        if data.get("TotalCount", 0) > len(data["Files"]) or data.get("HasMore"):
            raise AssetError(422, "incomplete_manifest")
        files = [
            FileInfo(path=f["Path"], size=f.get("Size"), type=f.get("Type", "blob"))
            for f in data["Files"]
        ]
        return subset(
            ((f.path, f.size) for f in files if not f.is_dir), body.allow_patterns, commit
        )

    def url(self, job, path):
        return self.base(job) + "/repo?" + urlencode({"Revision": job.revision, "FilePath": path})


def adapter(provider, settings, policy):
    if not settings.external_downloads_enabled:
        raise AssetError(403, "downloads_disabled")
    return {
        "direct_url": DirectHttpDownloader,
        "huggingface": HuggingFaceDownloader,
        "modelscope": ModelScopeDownloader,
    }[provider](settings, policy)
