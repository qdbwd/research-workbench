"""Office 文档边界：解析器不掌握传输、应用状态、存储或外部服务。"""

import ast
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1] / "backend" / "src" / "knowledgeops_agent"


def test_office_parser_is_independent_of_http_persistence_and_external_services():
    tree = ast.parse((PACKAGE / "sources" / "office.py").read_text(encoding="utf-8"))
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert not node.level, "保持解析器独立，不从上层应用导入状态"
            imported.add(node.module)
    forbidden = (
        "knowledgeops_agent.app", "knowledgeops_agent.persistence", "knowledgeops_agent.harness",
        "fastapi", "sqlalchemy", "psycopg", "redis", "celery",
        "requests", "httpx", "socket", "subprocess", "tempfile",
    )
    assert not {name for name in imported if any(
        name == prefix or name.startswith(prefix + ".") for prefix in forbidden
    )}


def test_office_route_runs_extraction_in_worker_and_preserves_pdf_job_path():
    tree = ast.parse((PACKAGE / "app" / "routes" / "sources.py").read_text(encoding="utf-8"))
    upload = next(node for node in tree.body if isinstance(node, ast.AsyncFunctionDef)
                  and node.name == "upload")
    offloaded = {
        ast.unparse(node.args[0])
        for node in ast.walk(upload)
        if isinstance(node, ast.Call) and ast.unparse(node.func) == "asyncio.to_thread" and node.args
    }
    assert {"extract_office_markdown", "svc(request).sources.register_pdf",
            "svc(request).jobs.enqueue_material"} <= offloaded


def test_p01_external_mcp_sdk_boundary():
    import os
    import tomllib

    root = PACKAGE.parents[2]
    adapter = "backend/src/knowledgeops_agent/external_mcp/sdk_http.py"
    # 旧版出站连接器及其独立协议模拟服务器，不得增加新的测试豁免。
    allowed = {
        "backend/src/knowledgeops_agent/harness/mcp/" + name + ".py"
        for name in ("calls", "input", "transport")
    } | {adapter}
    # 只扣除 7bba1c1 已有的具体测试导入语句，同文件新增依赖仍须失败。
    elicitation = (
        "from mcp.types import ElicitRequest, ElicitRequestFormParams, "
        "ElicitRequestURLParams, InputRequiredResult"
    )
    baseline = {
        "tests/fixtures/harness_trial_mcp.py": {"from fastmcp import FastMCP"},
        "tests/fixtures/mcp_input.py": {
            "from fastmcp import Context, FastMCP",
            "from mcp.server.request_state import RequestStateSecurity",
            elicitation,
        },
        "tests/fixtures/mcp_stateful.py": {"from fastmcp import Context, FastMCP"},
        "tests/fixtures/mcp_probe.py": {"from fastmcp import FastMCP"},
        "tests/test_mcp_input_policy.py": {elicitation},
    }
    found = set()
    for folder in root.iterdir():
        if folder.name in {"artifacts", "data", "docs", "node_modules", "runs"} or folder.name.startswith("."):
            continue
        paths = [folder] if folder.suffix == ".py" else []
        for directory, dirs, files in os.walk(folder):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in {"node_modules", "__pycache__", "dist", "build"}]
            paths.extend(Path(directory) / f for f in files if f.endswith(".py"))
        for path in paths:
            source = path.read_text(encoding="utf-8-sig")
            if "mcp" not in source:
                continue
            for node in ast.walk(ast.parse(source)):
                names = []
                if isinstance(node, ast.Import):
                    names = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and not node.level:
                    names = [node.module]
                elif isinstance(node, ast.Call) and ast.unparse(node.func).split(".")[-1] in {"import_module","__import__"}:
                    arg = node.args[0] if node.args else next(
                        (kw.value for kw in node.keywords if kw.arg == "name"), None
                    )
                    if isinstance(arg, ast.Constant):
                        names = [str(arg.value)]
                if any(n.split(".")[0] in {"mcp", "fastmcp"} for n in names):
                    relative = path.relative_to(root).as_posix()
                    if ast.unparse(node) not in baseline.get(relative, ()):
                        found.add(relative)
    assert not found - allowed
    assert adapter in found
    assert "mcp>=2.3,<3" in tomllib.loads((root/"pyproject.toml").read_text(encoding="utf-8"))["project"]["dependencies"]
    for module in ("tools", "anti_cheat", "contracts", "service"):
        assert (PACKAGE/"external_mcp"/f"{module}.py").is_file()
