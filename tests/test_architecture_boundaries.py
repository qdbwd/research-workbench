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
