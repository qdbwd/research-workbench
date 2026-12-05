import { send } from '../../shared/api/api';
import type { Conversation, ConversationProject } from '../../shared/types/types';

export const conversationProjectsPath = '/api/conversation-projects';
const conversationPath = (id: string) => `/api/conversations/${encodeURIComponent(id)}`;
export const conversationProjectPath = (id: string) => `${conversationProjectsPath}/${encodeURIComponent(id)}`;

export function createConversationProject(name: string, requestKey: string) {
  return send<ConversationProject>(conversationProjectsPath, { name, request_key: requestKey });
}

export function patchConversationProject(id: string, patch: { name?: string; pinned?: boolean }) {
  return send<ConversationProject>(conversationProjectPath(id), patch, 'PATCH');
}

export function archiveProjectConversations(id: string) {
  return send<{ project_id: string; archived_count: number; skipped_active_count: number; archived_ids: string[] }>(
    `${conversationProjectPath(id)}/archive-conversations`,
  );
}

export function moveConversation(chat: Pick<Conversation, 'id' | 'project_revision'>, projectId: string | null) {
  // 移动必须带观察到的归属修订，两处入口共用同一冲突保护。
  return send<Pick<Conversation, 'id' | 'project_id' | 'project_revision'>>(`${conversationPath(chat.id)}/project`, {
    project_id: projectId, expected_revision: chat.project_revision ?? 0,
  }, 'PATCH');
}

export function patchConversation(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; manual_unread?: boolean }) {
  return send<Conversation>(conversationPath(id), patch, 'PATCH');
}

export function forkConversation(id: string, input: { request_key: string; up_to_message_id?: string | null; before_message_id?: string; title?: string | null }) {
  return send<Conversation & { message_count: number }>(`${conversationPath(id)}/fork`, input);
}
