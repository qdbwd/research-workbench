"""只接收有界、有限的命名数值；对当前真实基线执行硬约束与方向比较。"""

import json
import math
import operator

_OPS = {"<=": operator.le, ">=": operator.ge, "<": operator.lt, ">": operator.gt, "==": operator.eq}


def _number(value):
    return type(value) in (float, int) and -1e300 <= value <= 1e300 and math.isfinite(value)


def _name(value):
    return isinstance(value, str) and 0 < len(value) <= 100 and value.isprintable() and value == value.strip()


def validate_spec(spec):
    if not isinstance(spec, dict) or not _name(spec.get("primary_metric")) or spec.get("direction") not in (
        "maximize", "minimize",
    ):
        raise ValueError("请指定主指标和合法优化方向。")
    seed = spec.get("seed", 0)
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("随机种子必须是无符号 32 位整数。")
    constraints = spec.get("constraints", [])
    if not isinstance(constraints, list) or len(constraints) > 64:
        raise ValueError("指标约束清单不合法。")
    for item in constraints:
        if (not isinstance(item, dict) or set(item) != {"op", "metric", "value"}
                or not _name(item["metric"]) or not isinstance(item["op"], str)
                or item["op"] not in _OPS or not _number(item["value"])):
            raise ValueError("指标约束的名称、操作符或阈值不合法。")
    return {"primary_metric": spec["primary_metric"], "direction": spec["direction"],
            "constraints": constraints, "seed": seed}


def _unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError("指标键重复。")
    return dict(pairs)


def parse_metrics(raw, spec):
    if not raw or len(raw) > 64 * 1024:
        return None
    try:
        data = json.loads(raw.decode(), object_pairs_hook=_unique)
    except (ValueError, RecursionError):
        return None
    if (not isinstance(data, dict) or len(data) > 128 or spec["primary_metric"] not in data
            or any(not _name(k) or not _number(v) for k, v in data.items())):
        return None
    return data


def compare(values, spec, baseline):
    current = values[spec["primary_metric"]]
    failed = [item for item in spec["constraints"]
              if item["metric"] not in values or not _OPS[item["op"]](values[item["metric"]], item["value"])]
    delta = current - baseline.metrics["primary_value"] if baseline is not None else None
    better = delta is None or (delta > 0 if spec["direction"] == "maximize" else delta < 0)
    return {
        "primary_value": current, "delta_vs_baseline": delta, "values": values,
        "constraints_passed": not failed, "failed_constraints": failed,
    }, "keep" if better and not failed else "discard"
