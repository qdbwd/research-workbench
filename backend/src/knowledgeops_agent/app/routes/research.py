"""手动启用研发、读写简报及查看固定版本的 HTTP 合同。"""

from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import Field

from knowledgeops_agent.app.dependencies import reasoning_service, svc
from knowledgeops_agent.assets.contracts import ComputeAssetDetail
from knowledgeops_agent.research import (
    autopilot,
    commits,
    deliveries,
    docs,
    execution_settings,
    experiments,
    export,
    maps,
)
from knowledgeops_agent.research import contracts as plan_api
from knowledgeops_agent.research.contracts import (
    ActivateBranchConversation,
    AdoptFromResearchCommit,
    AdoptResearchConclusion,
    ArchiveResearchBranch,
    AutoLoopControlInput,
    BindResearchConversation,
    CommitAdoptionPreview,
    ControlResearch,
    DeleteExperimentSeriesView,
    DeleteResearchBranch,
    DeleteResearchBranchResponse,
    DeliveryToKnowledgeDraft,
    EditResearchMap,
    ExperimentAction,
    ExperimentArtifactView,
    ExperimentLogChunkView,
    ExperimentNodeId,
    ExperimentRunDetailView,
    ExperimentRunListView,
    ExperimentRunView,
    ExperimentSeriesDetailView,
    ExperimentSeriesView,
    ForkResearchCommit,
    GoalText,
    Identity,
    Input,
    LockExperimentSeriesInput,
    MapAdoptionPreview,
    MethodSettingsView,
    OperationId,
    PromoteExperimentExportRequest,
    RenameResearchBranch,
    ResearchCommand,
    ResearchCommandView,
    ResearchMapView,
    RestoreResearchCommit,
    ReviewDelivery,
    SaveResearchCommit,
    SetResearchFocus,
    StartResearch,
    SwitchResearchWriteBranch,
    UpdateExperimentSeriesInput,
    UpdateMethods,
    UpdateResearchDocs,
    UpdateResearchMaterial,
)
from knowledgeops_agent.research.service import (
    FocusSkillUnavailable,
    ResearchConflict,
    ResearchService,
)

router = APIRouter()


class ActivateResearch(Input):
    operation_id: OperationId
    conversation_id: Identity
    title: Annotated[str, Field(min_length=1, max_length=300)] | None = None
    goal: GoalText


def service(request: Request) -> ResearchService:
    dependencies = svc(request)
    return ResearchService(dependencies.sessions, jobs=dependencies.jobs)


@router.post("/api/research-tasks", status_code=201)
def activate(body: ActivateResearch, request: Request):
    title = body.title or body.goal.splitlines()[0][:300]
    return service(request).create(body.conversation_id, body.operation_id, title, body.goal)


@router.get("/api/research-tasks")
def research_tasks(
    request: Request,
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=36),
):
    return service(request).tasks(limit, cursor)


@router.get("/api/conversations/{conversation_id}/research-task")
def current_for_conversation(conversation_id: str, request: Request):
    return service(request).for_conversation(conversation_id)


@router.post(
    "/api/conversations/{conversation_id}/research-task",
    status_code=201,
    response_model=plan_api.StartResearchView,
    response_model_exclude_unset=True,
)
def start_from_chat(conversation_id: str, body: StartResearch, request: Request):
    return service(request).start_from_chat(conversation_id, body, freeze_reasoning=reasoning_service(request).freeze_local)


@router.get("/api/conversations/{conversation_id}/research-task/start-receipt")
def start_receipt(conversation_id: str, operation_id: OperationId, request: Request):
    return service(request).start_receipt(conversation_id, operation_id)


@router.get("/api/research-tasks/{task_id}")
def research_task(task_id: str, request: Request, branch_id: Identity | None = None):
    return service(request).get(task_id, branch_id=branch_id)


@router.post("/api/research-tasks/{task_id}/write-branch")
def switch_write_branch(task_id: str, body: SwitchResearchWriteBranch, request: Request):
    return service(request).switch_write_branch(task_id, body)


@router.post("/api/research-tasks/{task_id}/conversation/bind")
def bind_research_conversation(task_id: str, body: BindResearchConversation, request: Request):
    return service(request).bind_conversation(task_id, body)


@router.post("/api/research-tasks/{task_id}/conversation/activate")
def activate_branch_conversation(task_id: str, body: ActivateBranchConversation, request: Request):
    return service(request).activate_conversation(task_id, body)


@router.post("/api/research-tasks/{task_id}/docs", response_model=ResearchCommandView)
def edit_research_docs(task_id: str, body: UpdateResearchDocs, request: Request):
    return docs.edit(svc(request).sessions, task_id, body)


@router.post("/api/research-tasks/{task_id}/materials")
def edit_research_material(task_id: str, body: UpdateResearchMaterial, request: Request):
    return docs.edit(svc(request).sessions, task_id, body, materials=True)


@router.post("/api/research-tasks/{task_id}/conversation/unbind")
def unbind_research_conversation(task_id: str, body: ResearchCommand, request: Request):
    return service(request).unbind_conversation(task_id, body)



@router.get(
    "/api/research-tasks/{task_id}/map", response_model=ResearchMapView, response_model_exclude_unset=True,
)
def research_map(
    task_id: str,
    request: Request,
    revision_id: Identity | None = None,
    branch_id: Identity | None = None,
):
    return maps.get(svc(request).sessions, task_id, revision_id, branch_id=branch_id)


@router.post("/api/research-tasks/{task_id}/map")
def edit_map(task_id: str, body: EditResearchMap, request: Request):
    return maps.edit(svc(request).sessions, task_id, body)


@router.get("/api/research-tasks/{task_id}/map/compare")
def compare_maps(task_id: str, before: Identity, after: Identity, request: Request):
    return maps.compare(svc(request).sessions, task_id, before, after)


@router.get("/api/research-tasks/{task_id}/map/evidence")
def map_evidence(
    task_id: str,
    request: Request,
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=50),
    branch_id: Identity | None = None,
):
    return maps.evidence_catalog(svc(request).sessions, task_id, offset, limit, branch_id=branch_id)


@router.get("/api/research-tasks/{task_id}/evidence/{evidence_id}")
def fixed_excerpt(task_id: str, evidence_id: str, request: Request):
    return maps.read_excerpt(svc(request).sessions, task_id, evidence_id)


@router.post("/api/research-tasks/{task_id}/map/adoption-preview")
def preview_adoption(task_id: str, body: MapAdoptionPreview, request: Request):
    return maps.preview(svc(request).sessions, task_id, body)


@router.post("/api/research-tasks/{task_id}/map/adopt")
def adopt_conclusion(task_id: str, body: AdoptResearchConclusion, request: Request):
    return maps.adopt(svc(request).sessions, task_id, body)


@router.post("/api/research-tasks/{task_id}/map/commit-adoption-preview")
def preview_commit_adoption(task_id: str, body: CommitAdoptionPreview, request: Request):
    return maps.preview(svc(request).sessions, task_id, body, from_commit=True)


@router.post("/api/research-tasks/{task_id}/map/commit-adopt")
def adopt_from_commit(task_id: str, body: AdoptFromResearchCommit, request: Request):
    return maps.adopt(svc(request).sessions, task_id, body, from_commit=True)


@router.get("/api/research-tasks/{task_id}/deliveries")
def research_deliveries(task_id: str, request: Request, branch_id: Identity | None = None):
    return deliveries.list_deliveries(svc(request).sessions, task_id, branch_id=branch_id)


@router.get("/api/research-tasks/{task_id}/deliveries/{delivery_id}")
def research_delivery(task_id: str, delivery_id: Identity, request: Request):
    return deliveries.get_delivery(svc(request).sessions, task_id, delivery_id)


@router.get("/api/research-tasks/{task_id}/experiment-series", response_model=list[ExperimentSeriesView])
def research_experiment_series(
    task_id: str, request: Request, branch_id: Identity | None = None, target_node_id: ExperimentNodeId | None = None,
):
    deps = svc(request)
    return experiments.list_series(
        deps.sessions, task_id, branch_id=branch_id, target_node_id=target_node_id, ledger=getattr(deps.jobs, "experiment_ledger", None),
    )


@router.get("/api/research-tasks/{task_id}/experiment-series/{series_id}", response_model=ExperimentSeriesDetailView)
def research_experiment_series_detail(task_id: str, series_id: Identity, request: Request):
    deps = svc(request)
    return experiments.get_series(deps.sessions, task_id, series_id, ledger=getattr(deps.jobs, "experiment_ledger", None))


@router.patch("/api/research-tasks/{task_id}/experiment-series/{series_id}", response_model=ExperimentSeriesDetailView)
def update_series(task_id: str, series_id: Identity, body: UpdateExperimentSeriesInput, request: Request):
    deps = svc(request)
    try:
        return experiments.change_series(deps.sessions, task_id, series_id, body, action="update", jobs=deps.jobs)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/api/research-tasks/{task_id}/experiment-series/{series_id}/archive", response_model=ExperimentSeriesView)
def archive_series(task_id: str, series_id: Identity, body: ResearchCommand, request: Request):
    deps = svc(request)
    return experiments.change_series(deps.sessions, task_id, series_id, body, action="archive", jobs=deps.jobs)


@router.delete("/api/research-tasks/{task_id}/experiment-series/{series_id}", response_model=DeleteExperimentSeriesView)
def delete_series(task_id: str, series_id: Identity, body: ResearchCommand, request: Request):
    deps = svc(request)
    return experiments.change_series(deps.sessions, task_id, series_id, body, action="delete", jobs=deps.jobs)


@router.post("/api/research-tasks/{task_id}/experiment-series/{series_id}/lock", response_model=ExperimentSeriesView)
def lock_experiment_series(task_id: str, series_id: Identity, body: LockExperimentSeriesInput, request: Request):
    dependencies = svc(request)
    return experiments.lock_series(dependencies.sessions, task_id, series_id, body, jobs=dependencies.jobs)


@router.post("/api/research-tasks/{task_id}/experiment-series/{series_id}/auto-loop", response_model=ExperimentSeriesView)
def control_experiment_auto_loop(task_id: str, series_id: Identity, body: AutoLoopControlInput, request: Request):
    dependencies = svc(request)
    try:
        return experiments.auto_loop(dependencies.sessions, task_id, series_id, body, jobs=dependencies.jobs)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


@router.get("/api/research-tasks/{task_id}/experiments", response_model=ExperimentRunListView)
def research_experiments(
    task_id: str, request: Request, branch_id: Identity | None = None, series_id: Identity | None = None,
    target_node_id: ExperimentNodeId | None = None,
):
    return experiments.list_attempts(
        svc(request).sessions, task_id, branch_id=branch_id, series_id=series_id, target_node_id=target_node_id,
    )


@router.get("/api/research-tasks/{task_id}/experiments/{attempt_id}", response_model=ExperimentRunDetailView)
def research_experiment(task_id: str, attempt_id: Identity, request: Request, diff_against: Identity | None = None):
    return experiments.get_attempt(svc(request).sessions, task_id, attempt_id, diff_against=diff_against)


@router.post("/api/research-tasks/{task_id}/experiments/{attempt_id}", response_model=ExperimentRunView)
def control_experiment(task_id: str, attempt_id: Identity, body: ExperimentAction, request: Request):
    dependencies = svc(request)
    try:
        return experiments.act(dependencies.sessions, task_id, attempt_id, body, jobs=dependencies.jobs)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


_ARTIFACT_MEDIA_TYPES = ("application/json", "text/plain", "text/csv", "image/png")


@router.get(
    "/api/research-tasks/{task_id}/experiments/{attempt_id}/artifacts/{name}",
    response_model=ExperimentArtifactView, response_class=Response,
    responses={200: {"content": {
        mime: {"schema": {"type": "string", "format": "binary"}} for mime in _ARTIFACT_MEDIA_TYPES
    }}},
)
def research_experiment_artifact(task_id: str, attempt_id: Identity, name: str, request: Request):
    # 文件名只是清单索引，绝不拼接用户路径。领域层校验任务、完整性、PNG 魔数和类型。
    try:
        data, mime = experiments.get_artifact(svc(request).sessions, task_id, attempt_id, name)
    except OSError:
        raise HTTPException(404, "实验产物不可用。") from None
    except ValueError:
        raise HTTPException(400, "实验产物名称、类型或内容校验失败。") from None
    if mime not in _ARTIFACT_MEDIA_TYPES:
        raise HTTPException(400, "不支持的实验产物类型。")
    # 直接返回原始字节，不能由框架当作 JSON 串；文件名仅允许 RFC 5987 编码形式。
    return Response(content=ExperimentArtifactView(data).root, media_type=mime, headers={
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name, safe='')}",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


@router.post("/api/research-tasks/{task_id}/deliveries/{delivery_id}/refresh")
def refresh_delivery(task_id: str, delivery_id: str, request: Request):
    dependencies = svc(request)
    return deliveries.refresh_drain(dependencies.sessions, dependencies.jobs, task_id, delivery_id)


@router.post("/api/research-tasks/{task_id}/deliveries/{delivery_id}/knowledge-draft", status_code=201)
def delivery_knowledge_draft(task_id: str, delivery_id: str, body: DeliveryToKnowledgeDraft, request: Request):
    return deliveries.knowledge_draft(svc(request).knowledge, task_id, delivery_id, body)


@router.post("/api/research-tasks/{task_id}/deliveries/{delivery_id}/review")
def review_delivery(task_id: str, delivery_id: str, body: ReviewDelivery, request: Request):
    from knowledgeops_agent.evolution.service import EvolutionService

    services = svc(request)
    return deliveries.review(services.sessions, task_id, delivery_id, body, evolution=EvolutionService(services))


@router.post("/api/research-tasks/{task_id}/delete")
def delete_research(task_id: str, body: ResearchCommand, request: Request):
    return service(request).delete(task_id, body)


@router.post("/api/research-tasks/{task_id}/focus", response_model=ResearchCommandView)
def set_focus(task_id: str, body: SetResearchFocus, request: Request):
    try:
        return service(request).set_focus(task_id, body)
    except FocusSkillUnavailable as error:
        raise HTTPException(422, detail=str(error)) from None


@router.post("/api/research-tasks/{task_id}/control", response_model=ResearchCommandView)
def control_research(task_id: str, body: ControlResearch, request: Request):
    return service(request).control(task_id, body)


@router.get("/api/research-tasks/{task_id}/branches")
def research_branches(task_id: str, request: Request):
    return commits.branches(svc(request).sessions, task_id)


@router.post("/api/research-tasks/{task_id}/branches", status_code=201)
def fork_research_commit(task_id: str, body: ForkResearchCommit, request: Request):
    return commits.fork(svc(request).sessions, task_id, body)


class ForkCommitConversation(Input):
    operation_id: OperationId
    name: Annotated[str, Field(min_length=1, max_length=100)]
    conversation_mode: Literal["none", "clean", "fork_current"] = "none"


@router.post("/api/research-tasks/{task_id}/commits/{commit_id}/fork", status_code=201)
def fork_fixed_commit(task_id: str, commit_id: Identity, body: ForkCommitConversation, request: Request):
    return commits.fork(svc(request).sessions, task_id, ForkResearchCommit(
        source_commit_id=commit_id, **body.model_dump(),
    ))


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/export")
def export_research_branch(
    task_id: str, branch_id: str, request: Request, revision_id: Identity | None = None, commit_id: Identity | None = None,
):
    if revision_id and commit_id:
        raise HTTPException(422, "请选择固定修订或提交。")
    payload, filename = export.branch_zip(svc(request).sessions, task_id, branch_id,
                                          revision_id=revision_id, commit_id=commit_id)
    return Response(content=payload, media_type="application/zip", headers={
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
        "Cache-Control": "no-store",
    })


@router.patch("/api/research-tasks/{task_id}/branches/{branch_id}")
def rename_research_branch(task_id: str, branch_id: str, body: RenameResearchBranch, request: Request):
    return commits.rename(svc(request).sessions, task_id, branch_id, body)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/delete",
             response_model=DeleteResearchBranchResponse)
def delete_research_branch(task_id: str, branch_id: str, body: DeleteResearchBranch, request: Request):
    return commits.delete_branch(svc(request).sessions, task_id, branch_id, body)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/archive")
def archive_research_branch(task_id: str, branch_id: str, body: ArchiveResearchBranch, request: Request):
    return commits.archive(svc(request).sessions, task_id, branch_id, body)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/unarchive")
def unarchive_research_branch(task_id: str, branch_id: str, body: ArchiveResearchBranch, request: Request):
    return commits.unarchive(svc(request).sessions, task_id, branch_id, body)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/restart")
def restart_research_branch(task_id: str, branch_id: str, body: ResearchCommand, request: Request):
    return commits.restart(svc(request).sessions, task_id, branch_id, body)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/restore")
def restore_research_commit(task_id: str, branch_id: str, body: RestoreResearchCommit, request: Request):
    return commits.restore(svc(request).sessions, task_id, branch_id, body)


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/commit-preview")
def preview_research_commit(task_id: str, branch_id: str, request: Request):
    return commits.preview(svc(request).sessions, task_id, branch_id)


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/commits")
def research_commits(task_id: str, branch_id: str, request: Request):
    return commits.history(svc(request).sessions, task_id, branch_id)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/commits", status_code=201)
def save_research_commit(task_id: str, branch_id: str, body: SaveResearchCommit, request: Request):
    return commits.save(svc(request).sessions, task_id, branch_id, body)


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/commits/{commit_id}")
def fixed_research_commit(task_id: str, branch_id: str, commit_id: str, request: Request):
    return commits.get(svc(request).sessions, task_id, branch_id, commit_id)


@router.get("/api/research-tasks/{task_id}/commit-comparison")
def compare_research_commits(
    task_id: str, request: Request, before: Annotated[str, Query(min_length=1, max_length=41)],
    after: Annotated[str, Query(min_length=1, max_length=41)],
):
    return commits.compare(svc(request).sessions, task_id, before, after)


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/working-diff")
def research_working_diff(task_id: str, branch_id: str, request: Request):
    return commits.working_diff(svc(request).sessions, task_id, branch_id)


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/revisions")
def revisions(
    task_id: str,
    branch_id: str,
    request: Request,
    limit: int = Query(20, ge=1, le=100),
    before: int | None = Query(None, ge=1),
):
    return service(request).revisions(task_id, branch_id, limit, before)


@router.post("/api/research-tasks/{task_id}/branches/{branch_id}/revisions")
def revise(task_id: str, branch_id: str):
    raise ResearchConflict("brief_edit_in_chat", "请在对话中更新研发简报。")


@router.get("/api/research-tasks/{task_id}/branches/{branch_id}/revisions/{revision_id}")
def fixed_revision(task_id: str, branch_id: str, revision_id: str, request: Request):
    return service(request).revision(task_id, branch_id, revision_id)


@router.get("/api/research-methods/settings", response_model=MethodSettingsView)
def method_settings(request: Request):
    return service(request).method_settings()


@router.patch("/api/research-methods/settings", response_model=MethodSettingsView)
def update_method_settings(body: UpdateMethods, request: Request):
    return service(request).method_settings(body)


@router.get(
    "/api/research-tasks/{task_id}/experiments/{attempt_id}/logs",
    response_model=ExperimentLogChunkView,
)
def experiment_logs(
    task_id: str,
    attempt_id: Identity,
    request: Request,
    offset: int = Query(0, ge=0),
    limit: int = Query(65536, ge=1024, le=262144),
    stage: Literal["stage1", "stage2", "all"] = "stage1",
):
    from knowledgeops_agent.research.runtime_logs import read

    return read(svc(request), task_id, attempt_id, stage, offset, limit)


@router.post(
    "/api/research-tasks/{task_id}/experiments/{attempt_id}/promote-export",
    response_model=ComputeAssetDetail,
)
def promote_export(
    task_id: str, attempt_id: Identity, body: PromoteExperimentExportRequest, request: Request
):
    from knowledgeops_agent.research.exports import promote_export

    return promote_export(svc(request), task_id, attempt_id, body)


@router.get(
    "/api/research-execution/settings", response_model=plan_api.ResearchExecutionSettingsView
)
def execution_preferences(request: Request):
    return execution_settings.access(svc(request).sessions)


@router.patch(
    "/api/research-execution/settings", response_model=plan_api.ResearchExecutionSettingsView
)
def update_execution_preferences(request: Request, body: plan_api.UpdateResearchExecutionSettings):
    return execution_settings.access(svc(request).sessions, body)


@router.get(
    "/api/research-tasks/{task_id}/autopilot", response_model=plan_api.ResearchAutopilotView
)
def autopilot_state(request: Request, task_id: Identity, branch_id: Identity | None = None):
    services = svc(request)
    with services.sessions() as s:
        task = commits._task(s, task_id)
        return autopilot.view(
            s, services.jobs, commits._branch(s, task, branch_id or task.writing_branch_id)
        )


@router.post(
    "/api/research-tasks/{task_id}/autopilot/control", response_model=plan_api.ResearchAutopilotView
)
def control_autopilot(request: Request, task_id: Identity, body: plan_api.ControlResearchAutopilot):
    return autopilot.manage(svc(request), task_id, body)


@router.post(
    "/api/research-tasks/{task_id}/autopilot/decisions/{decision_id}/resolve",
    response_model=plan_api.ResearchAutopilotView,
)
def resolve_autopilot_decision(
    request: Request,
    task_id: Identity,
    decision_id: Identity,
    body: plan_api.ResolveAutopilotDecision,
):
    return autopilot.manage(svc(request), task_id, body, decision_id)


@router.get(
    "/api/research-tasks/{task_id}/evaluations",
    response_model=list[plan_api.ResearchEvaluationView],
)
def research_evaluations(
    request: Request,
    task_id: Identity,
    branch_id: Identity | None = None,
    delivery_id: Identity | None = None,
    limit: int = Query(20, ge=1, le=100),
):
    with svc(request).sessions() as s:
        task = commits._task(s, task_id)
        branch = commits._branch(s, task, branch_id or task.writing_branch_id)
        return autopilot.evaluations(s, branch.id, delivery_id, limit)


@router.post(
    "/api/research-tasks/{task_id}/experiment-series/{series_id}/precheck-verifier",
    response_model=plan_api.VerifierPrecheckView,
)
def verifier_precheck(
    request: Request, task_id: Identity, series_id: Identity, body: plan_api.PrecheckVerifierRequest
):
    from knowledgeops_agent.research.verifier_precheck import check

    return check(svc(request), task_id, series_id, body)
