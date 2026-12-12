import type { ThreadSnapshot } from '../thread/threadStore';
import type { DraftData } from './store';

export function conversationPreferences(snapshot: ThreadSnapshot, trial: boolean): Partial<DraftData> {
  const prefs = snapshot.last_run_preferences;
  if (!prefs) return snapshot.conversation.selected_learning_task_id ? { knowledgeMode: true } : {};
  return {
    mode: prefs.publication_mode, searchFocus: prefs.search_focus ?? undefined,
    knowledgeOnly: prefs.knowledge_only,
    knowledgeMode: prefs.knowledge_mode || snapshot.conversation.selected_learning_task_id ? true : undefined,
    delegation: prefs.delegation,
    browserMode: trial || prefs.knowledge_only ? undefined : prefs.browser_mode ?? undefined,
    ragScope: trial || prefs.rag_scope === 'auto' ? undefined : prefs.rag_scope,
    collectionIds: !trial && prefs.rag_scope === 'collections' ? prefs.collection_ids : undefined,
    staleCollectionIds: !trial && prefs.stale_collection_ids.length ? prefs.stale_collection_ids : undefined,
  };
}

/** 分支继承用户设置，材料、启动意图和试用身份仍由各会话管理。 */
export function branchPreferences(data: DraftData, trial: boolean): Partial<DraftData> {
  return {
    mode: data.mode, searchFocus: data.searchFocus, knowledgeOnly: data.knowledgeOnly, knowledgeMode: data.knowledgeMode, delegation: data.delegation,
    browserMode: trial || data.knowledgeOnly ? undefined : data.browserMode,
    ragScope: trial ? undefined : data.ragScope,
    collectionIds: trial ? undefined : data.collectionIds,
    staleCollectionIds: trial ? undefined : data.staleCollectionIds,
  };
}
