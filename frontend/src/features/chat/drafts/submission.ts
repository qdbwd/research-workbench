import { readImageBytes, forgetImageBytes } from '../images/imageBytes';
import { uploadImage } from '../images/attachments';
import {limitWrites} from './writeCooldown';
import { api, ApiError, messageOf, send } from '../../../shared/api/api';
import type { DraftRecord, DraftStore } from './store';

export type SubmissionStore = Pick<DraftStore, 'read' | 'bind' | 'updatePending' | 'complete' | 'removeConversation'> & Partial<Pick<DraftStore,'replaceDraftImage'>>;
type Transport = {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown, method?: string): Promise<T>;
};
const transport: Transport = { get: api, post: send };
type CreationReceipt = { state: 'accepted' | 'not_accepted' | 'deleted'; conversation_id?: string };
type Receipt = { state: 'accepted' | 'not_accepted'; run_id?: string };
type ResearchStart = { id: string; initial_run_id?: string };
type ResearchReceipt = { state: 'accepted' | 'not_accepted'; task?: ResearchStart };
type Settings = { permission_mode: string; reasoning_effort: string; revision: number };

/** 刷新/重新打开时只读服务器事实；结果未知绝不能以重新 POST 作为查询方式。 */
export async function reconcileSubmission(store: SubmissionStore, scope: string, http = transport): Promise<DraftRecord> {
  let row = await store.read(scope);
  const pending = row.pending;
  if (!pending || row.deleted) return row;
  if (pending.state === 'unknown') row = await store.updatePending(scope, pending.id, { uncertain: true });
  try {
    if (!row.conversationId) {
      const receipt = await http.get<CreationReceipt>(`/api/conversations/creation-receipt?request_key=${encodeURIComponent(pending.creation.request_key)}`);
      if (receipt.state === 'not_accepted')
        return store.updatePending(scope, pending.id, { stage: 'creation', state: 'not_accepted', error: '' });
      if (!['accepted', 'deleted'].includes(receipt.state)) throw new Error('暂时无法确认创建结果，请重新核对。');
      if (!receipt.conversation_id) throw new Error('创建回执不完整，请稍后重新核对。');
      row = await store.bind(scope, pending.id, receipt.conversation_id);
      if (receipt.state === 'deleted') {
        await store.removeConversation(receipt.conversation_id);
        return store.read(scope);
      }
    }
    if (pending.intent === 'send') {
      const receipt = await http.get<Receipt>(`/api/conversations/${row.conversationId}/submission-receipt?request_key=${encodeURIComponent(pending.body.request_key)}`);
      if (receipt.state === 'accepted') {
        if (!receipt.run_id) throw new Error('提交回执不完整，请稍后重新核对。');
        return store.complete(scope, pending.id, receipt.run_id);
      }
      if (receipt.state !== 'not_accepted') throw new Error('暂时无法确认是否受理，请重新核对。');
    }
    if (pending.intent === 'guidance' && pending.guidance) {
      const action = pending.guidance.direct ? 'steer-receipt' : 'guide-and-resume-receipt';
      const path = `/api/runs/${encodeURIComponent(pending.guidance.runId)}/${action}`;
      const receipt = await http.get<Receipt>(`${path}?request_key=${encodeURIComponent(pending.body.request_key)}`);
      if (receipt.state === 'accepted' && receipt.run_id === pending.guidance.runId)
        return store.complete(scope, pending.id, receipt.run_id);
      if (receipt.state !== 'not_accepted') throw new Error('暂时无法确认引导是否受理，请重新核对。');
      return store.updatePending(scope, pending.id, { state: 'not_accepted', uncertain: false, error: '' });
    }
    if (pending.intent === 'research') {
      const path = `/api/conversations/${row.conversationId}/research-task/start-receipt`;
      const receipt = await http.get<ResearchReceipt>(`${path}?operation_id=${encodeURIComponent(pending.body.request_key)}`);
      if (receipt.state === 'accepted') {
        if (!receipt.task?.id) throw new Error('研发启动回执缺少任务身份。');
        return store.complete(scope, pending.id, receipt.task.initial_run_id);
      }
      if (receipt.state !== 'not_accepted') throw new Error('暂时无法确认研发是否已开始。');
    }
    if (row.pending?.needsSettings) {
      const settings = await http.get<Settings>(`/api/conversations/${row.conversationId}/runtime-settings`);
      if (settings.permission_mode === pending.data.permission && settings.reasoning_effort === pending.data.reasoning) {
        row = await store.updatePending(scope, pending.id, { needsSettings: false, stage: 'message' });
      } else if (settings.revision !== 0) {
        return store.updatePending(scope, pending.id, { state: 'not_accepted', error: '会话执行设置已变化，请在该会话中核对后继续。' });
      }
    }
    if (pending.intent === 'materials' && !row.pending?.needsSettings) return store.complete(scope, pending.id);
    return store.updatePending(scope, pending.id, { state: 'not_accepted', error: '' });
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 404) {
      if (pending.intent === 'guidance') {
        return store.updatePending(scope, pending.id, { state: 'rejected', uncertain: false,
          error: '原暂停任务已不存在或已删除，请返回编辑后重新发送。' });
      }
      if (row.conversationId) {
        // 回执/设置的 404 表示会话不可读，不通过创建新身份绕过删除。
        await store.removeConversation(row.conversationId);
        return store.read(scope);
      }
    }
    return store.updatePending(scope, pending.id, { state: 'unknown', uncertain: true,
      error: `暂时无法核对提交结果：${messageOf(failure)}` });
  }
}

/** 只由明确的发送/继续按钮调用。参数从已提交的本地事务读取，不从当前输入框重建。 */
export async function dispatchSubmission(store: SubmissionStore, scope: string, fresh = false, http = transport, signal?: AbortSignal): Promise<DraftRecord> {
  let row = fresh ? await store.read(scope) : await reconcileSubmission(store, scope, http);
  let pending = row.pending;
  if (!pending || row.deleted || (!fresh && pending.state !== 'not_accepted')) return row;
  const id = pending.id;
  try {
    if (!row.conversationId) {
      row = await store.updatePending(scope, id, { stage: 'creation', state: 'unknown', error: '' });
      if (row.pending?.id !== id) return row;
      const created = await http.post<{ id: string }>('/api/conversations', pending.creation);
      if (!created.id) throw new Error('创建响应缺少会话身份。');
      row = await store.bind(scope, id, created.id);
    }
    pending = row.pending;
    if (!pending || pending.id !== id) return row;
    if (pending.needsSettings) {
      const path = `/api/conversations/${row.conversationId}/runtime-settings`;
      const current = await http.get<Settings>(path);
      if (current.permission_mode !== pending.data.permission || current.reasoning_effort !== pending.data.reasoning) {
        if (current.revision !== 0) throw new Error('会话执行设置已变化，请先核对。');
        row = await store.updatePending(scope, id, { stage: 'settings', state: 'unknown' });
        if (row.pending?.id !== id) return row;
        await http.post(path, { expected_revision: 0, permission_mode: pending.data.permission,
          reasoning_effort: pending.data.reasoning }, 'PATCH');
      }
      row = await store.updatePending(scope, id, { needsSettings: false, stage: 'message' });
    }
    if (row.pending?.id !== id) return row;
    if (pending.intent === 'materials') return store.complete(scope, id);
    if(pending.intent==='send') {
      for(const image of pending.data.attachments??[]){
        if(!image.file)continue;
        if(!store.replaceDraftImage||!row.conversationId)throw new Error('无法保存图片上传回执。');
        const remote=await uploadImage(row.conversationId,new Blob([await readImageBytes(image.file)],{type:image.mime_type}),image.filename,signal);
        row=await store.replaceDraftImage(scope,id,image.id,remote);
        if(row.pending?.id!==id)return row;
        await forgetImageBytes(image.file);
      }
      pending=row.pending!;
    }
    row = await store.updatePending(scope, id, { stage: 'message', state: 'unknown', error: '' });
    if (row.pending?.id !== id) return row;
    if (pending.intent === 'research') {
      const { request_key, content, ...preferences } = pending.body;
      delete preferences.replace_paused_run_id;
      delete preferences.replace_paused_generation;
      const task = await http.post<ResearchStart>(`/api/conversations/${row.conversationId}/research-task`,
        { operation_id: request_key, goal: content, ...preferences, plan_mode: pending.data.researchPlanMode ?? 'plan', expected_runtime_revision: pending.expectedRuntimeRevision });
      if (!task.id) throw new Error('研发启动响应缺少任务身份。');
      return store.complete(scope, id, task.initial_run_id);
    }
    if (pending.intent === 'guidance') {
      if (!pending.guidance) throw new Error('引导请求缺少暂停任务。');
      const { runId, generation, direct } = pending.guidance;
      const action = direct ? 'steer' : 'guide-and-resume';
      const instruction = pending.body.content.trim();
      const accepted = await http.post<{ run_id: string }>(`/api/runs/${encodeURIComponent(runId)}/${action}`, {
        request_key: pending.body.request_key, expected_generation: generation,
        ...(direct ? { content: instruction, ...(pending.guidance.resume !== undefined && { resume: pending.guidance.resume }) } : { message: instruction }),
      });
      if (accepted.run_id !== runId) throw new Error('引导响应缺少任务身份。');
      return store.complete(scope, id, runId);
    }
    const accepted = await http.post<{ id: string }>(`/api/conversations/${row.conversationId}/messages`, pending.body);
    if (!accepted.id) throw new Error('发送响应缺少任务身份。');
    return store.complete(scope, id, accepted.id);
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 429) {
      limitWrites(failure.retryAfterSeconds);
      if (fresh && !pending?.uncertain) return store.updatePending(scope, id, 'rate_limited');
    }
    // 首次请求的明确参数/权限拒绝可回到编辑；曾有丢失响应时继续保护原身份。
    const rejected = !pending?.uncertain && failure instanceof ApiError
      && ([400, 403, 404, 422].includes(failure.status)
        || failure.code==='vision_not_supported' || failure.code==='attachment_already_attached' || failure.status===413
        || (pending?.intent === 'research' && ['conversation_bound', 'conversation_archived', 'conversation_unavailable',
          'runtime_revision_conflict', 'conflict'].includes(failure.code ?? ''))
        || (pending?.intent === 'guidance' && [409, 410].includes(failure.status)));
    return store.updatePending(scope, id, { state: rejected ? 'rejected' : 'unknown', uncertain: !rejected,
      error: rejected ? messageOf(failure) : `提交结果尚未确认，请核对原请求：${messageOf(failure)}` });
  }
}
