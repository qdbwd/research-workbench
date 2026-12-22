"""资产 ID 解析为受限卷挂载。引用只关联系列，不反向约束资产生命周期。"""

import re
from dataclasses import dataclass
from typing import Protocol

from sqlalchemy import delete, func, select

from knowledgeops_agent.persistence.models import (
    ComputeAsset,
)
from knowledgeops_agent.persistence.models import (
    ResearchExperiment as E,
)
from knowledgeops_agent.persistence.models import (
    ResearchExperimentAssetRef as Ref,
)
from knowledgeops_agent.persistence.models import (
    ResearchExperimentSeries as S,
)

from . import AssetError


@dataclass(frozen=True)
class ResolvedAssetMount:
    mount_subpath: str
    storage_kind: str
    entry_filename: str | None = None
    backend_uri: str | None = None


class MountResolver(Protocol):
    def resolve(self, asset: ComputeAsset) -> ResolvedAssetMount: ...


class AssetStorage(Protocol):
    def access(self, *, lock: bool = False): ...


class LocalVolumeMountResolver:
    def resolve(self, asset):
        if asset is None or asset.status != "ready":
            raise AssetError(
                409, "asset_evicted" if asset and asset.status == "evicted" else "asset_missing"
            )
        sha = asset.content_sha256
        file = asset.storage_kind == "file"
        sub = f"{'blobs' if file else 'bundles'}/{sha[:2]}/{sha}"
        path = asset.storage_relpath or ""
        name = path.rsplit("/", 1)[-1] if file else None
        if (
            not re.fullmatch("[0-9a-f]{64}", sha)
            or path != (sub + "/" + name if file else sub)
            or file
            and name in {"", ".", ".."}
        ):
            raise AssetError(409, "asset_missing")
        return ResolvedAssetMount(sub, asset.storage_kind, name)


def usages(s, key):
    return [
        dict(experiment_id=eid, title=title)
        for eid, title in s.execute(
            select(E.id, S.title)
            .join(S, E.series_id == S.id)
            .join(Ref, Ref.series_id == S.id)
            .where(
                Ref.asset_id == key,
                E.status.in_(("approved", "dispatched", "running", "cancel_requested", "unknown")),
            )
            .distinct()
        )
    ]


def history(s, key):
    return s.scalar(
        select(func.count(func.distinct(Ref.series_id))).where(Ref.asset_id == key)
    ) + s.scalar(select(func.count()).select_from(E).where(E.exported_asset_id == key))


def bind(s, series, items):
    if len(items) > 16 or len({m.alias for m in items}) != len(items):
        raise AssetError(400, "invalid_asset_mounts")
    s.execute(delete(Ref).where(Ref.series_id == series.id))
    snapshots = []
    visibility = {}
    for item in items:
        a = s.get(ComputeAsset, item.asset_id)
        resolved = LocalVolumeMountResolver().resolve(a)
        if visibility.setdefault(resolved.mount_subpath, item.visibility) != item.visibility:
            raise AssetError(400, "invalid_asset_mounts")
        data = dict(
            **item.model_dump(),
            asset_name_snapshot=a.name,
            asset_sha256=a.content_sha256,
            asset_category=a.category,
            storage_kind=a.storage_kind,
        )
        snapshots.append(data)
        s.add(Ref(series_id=series.id, **data))
    series.asset_mounts = snapshots


def mounts(s, series, *, display=False):
    result = []
    for item in series.asset_mounts:
        a = s.get(ComputeAsset, item["asset_id"])
        if display:
            result.append(
                dict(
                    **item,
                    current_status=a.status if a else "missing",
                    current_size_bytes=a.byte_size if a and a.status == "ready" else None,
                )
            )
        else:
            resolved = LocalVolumeMountResolver().resolve(a)
            if a.content_sha256 != item["asset_sha256"]:
                raise AssetError(409, "asset_missing")
            result.append(
                dict(
                    alias=item["alias"],
                    visibility=item["visibility"],
                    subpath=resolved.mount_subpath,
                    storage_kind=resolved.storage_kind,
                    entry_filename=resolved.entry_filename,
                )
            )
    return result
