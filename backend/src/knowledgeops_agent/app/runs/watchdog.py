"""执行进展与数据库租约心跳各自计时。"""

from threading import Event, Lock
from time import monotonic

STALL_REASON = "运行长时间无进展已自动中断，请核对后手动继续"


class ProgressWatchdog:
    def __init__(self, timeout: float):
        self.timeout = timeout
        self._lock = Lock()
        self._last_progress = monotonic()
        self.interrupted = Event()

    def touch(self) -> None:
        with self._lock:
            self._last_progress = monotonic()

    def stalled(self) -> bool:
        with self._lock:
            return monotonic() - self._last_progress >= self.timeout
