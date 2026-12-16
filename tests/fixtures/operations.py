"""浏览器运维验收。真实落库长分工、Markdown 结果和离线模型回执，不连接外部渠道。"""

from uuid import uuid4


def seed_operations(jobs, ledger):
    cid = jobs.create_conversation(title="缓存评审")["id"]
    root = jobs.enqueue(cid, "核对缓存策略与恢复流程", request_key=str(uuid4()))["id"]
    worker = "operations-fixture"
    assert jobs.claim(worker, run_id=root, generation=1)
    rows = ["键空间与过期策略", "故障恢复与重放", "写入顺序和幂等性", "容量与淘汰风险"]
    for label in rows:
        task = f"请复核{label}。\n" + "\n".join(
            f"{n}. 检查环境 {n} 的读写记录，注明异常时间、影响与核对依据。" for n in range(1, 15)
        )
        child = jobs.start_child(root, task)["id"]
        assert jobs.claim(worker, run_id=child, generation=1)
        answer = f"### {label}\n\n| 环境 | 结论 |\n| --- | --- |\n" + "\n".join(
            f"| staging-{n} | **已复核**，保留 `revision_{n}` |" for n in range(1, 15)
        )
        jobs.finish(child, worker, outcome={"answer": answer})
    for n in range(12):
        fallback = n == 2
        info = {"channel": "fallback" if fallback else "primary",
                "model": "reserve" if fallback else "primary-chat", "attempt": 2 if n == 1 else 1}
        receipt = ledger.reserve(root, root, "agent", {"resilience": info})
        ledger.finish(receipt, error=["timeout:fixture", "rate_limit:fixture"][n] if n < 2 else None,
                      first_token_ms=160 + n, duration_ms=1400 + 30 * n)
    jobs.finish(root, worker, outcome={"answer": (
        "## 评审结论\n> **四项核对完成**\n\n| 模块 | 进度 |\n|---|---|\n| 缓存 | 已完成 |\n"
        "![流程](diagram.png) [报告](report.md) ~~旧版~~\n```sql\nSELECT 42;\n```\n"
        + "建议在切换前核对读取路径、版本回执和过期时间。\n" * 24
    )})
