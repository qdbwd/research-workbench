"""Benign contract checks for two-stage authored research scripts."""
import ast
import json
import subprocess
import sys
from pathlib import Path

from fixtures.research_experiment_provider import EXPERIMENT, VERIFIER

from knowledgeops_agent.research.methods import EXPERIMENT_GUIDANCE
from knowledgeops_agent.research.tools import create_experiment_series, propose_experiment_run


def test_r1_b_p1_3_authoring_guidance_and_browser_fixture_use_data_only_handoff():
    assert "work/" in EXPERIMENT_GUIDANCE and "out/metrics.json" in EXPERIMENT_GUIDANCE
    assert "work/" in create_experiment_series.description
    assert "work/" in propose_experiment_run.description
    assert "work/rankings.json" in EXPERIMENT and "out/" not in EXPERIMENT
    assert "work/rankings.json" in VERIFIER and "out/metrics.json" in VERIFIER
    for syntax in ast.walk(ast.parse(VERIFIER)):
        if isinstance(syntax, ast.Import):
            assert not any(item.name == "experiment" for item in syntax.names)
        if isinstance(syntax, ast.ImportFrom):
            assert syntax.module != "experiment"


def test_r1_stage_fixture_passes_only_data_to_independent_verifier(tmp_path):
    """Exercise the harmless browser fixture as two separate scripts, without a live service."""
    for name in ("input", "work", "out"):
        (tmp_path / name).mkdir()
    original = Path(__file__).with_name("fixtures") / "research_retrieval_case.json"
    (tmp_path / "input" / "cases.json").write_bytes(original.read_bytes())
    subprocess.run([sys.executable, "-I", "-c", EXPERIMENT], cwd=tmp_path, check=True, timeout=5)
    assert sorted(p.name for p in (tmp_path / "work").iterdir()) == ["rankings.json"]
    assert not list((tmp_path / "out").iterdir())
    subprocess.run([sys.executable, "-I", "-c", VERIFIER], cwd=tmp_path, check=True, timeout=5)
    result = json.loads((tmp_path / "out" / "metrics.json").read_text())
    assert result == {"hit_count": 2, "missing": 1, "misused": 1}
