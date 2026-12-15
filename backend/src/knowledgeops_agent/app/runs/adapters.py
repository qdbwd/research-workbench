"""运行内核的领域扩展协议。实现由应用组合根注册。"""

from dataclasses import dataclass
from typing import Any, Protocol


@dataclass(frozen=True)
class FeaturePack:
    name: str
    prompt: str = ""


class FeatureAdapter(Protocol):
    name: str

    def assemble_pack(self, session, run) -> FeaturePack | None: ...


@dataclass(frozen=True)
class AdapterRegistry:
    # 领域专属钩子在各适配器中明确签名。统一拼装只消费 FeatureAdapter 协议。
    knowledge: Any
    research: Any
    learning: Any
    evolution: Any

    def assemble_packs(self, session, run) -> tuple[FeaturePack, ...]:
        adapters: tuple[FeatureAdapter, ...] = (self.knowledge, self.research, self.learning)
        return (FeaturePack("core"), *(
            pack for adapter in adapters if (pack := adapter.assemble_pack(session, run)) is not None
        ))

    def execution_guard(self, session, run, active_ms: int, *, lock_unit=False):
        self.research.guard(session, run, active_ms)
        return self.learning.active_unit(session, run, active_ms, lock=lock_unit)
