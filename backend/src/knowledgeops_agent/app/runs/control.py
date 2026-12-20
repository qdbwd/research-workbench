"""短事务的统一控制锁，避免暂停与发布采用相反的行锁顺序。

控制锁仅保护配额与数据库状态转换，不跨模型、工具或网络调用持锁。
"""

from sqlalchemy import text


def lock_control(session, scope=None):
    if scope == "compute_assets_quota":
        session.execute(text("SELECT pg_advisory_xact_lock(748616002, 77)"))
        return
    if scope is not None:
        raise ValueError("unknown control lock")
    session.execute(text("SELECT pg_advisory_xact_lock(748616002)"))
