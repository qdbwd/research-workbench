import type { ThreadSnapshot } from '../thread/threadStore';
import type { DraftData } from './store';

export function conversationPreferences(snapshot: ThreadSnapshot): Partial<DraftData> {
  const prefs = snapshot.last_run_preferences;
  if (!prefs) return snapshot.conversation.selected_learning_task_id ? { knowledgeMode: true } : {};
  return {
    mode: prefs.publication_mode, searchFocus: prefs.search_focus ?? undefined,
    knowledgeOnly: prefs.knowledge_only,
    knowledgeMode: prefs.knowledge_mode || snapshot.conversation.selected_learning_task_id ? true : undefined,
    delegation: prefs.delegation,
    browserMode: prefs.knowledge_only ? undefined : prefs.browser_mode ?? undefined,
    ragScope: prefs.rag_scope === 'auto' ? undefined : prefs.rag_scope,
    collectionIds: prefs.rag_scope === 'collections' ? prefs.collection_ids : undefined,
    staleCollectionIds: prefs.stale_collection_ids.length ? prefs.stale_collection_ids : undefined,
  };
}

/** 分支继承用户设置，材料和启动意图仍由各会话管理。 */
export function branchPreferences(data: DraftData): Partial<DraftData> {
  return {
    mode: data.mode, searchFocus: data.searchFocus, knowledgeOnly: data.knowledgeOnly, knowledgeMode: data.knowledgeMode, delegation: data.delegation,
    browserMode: data.knowledgeOnly ? undefined : data.browserMode,
    ragScope: data.ragScope,
    collectionIds: data.collectionIds,
    staleCollectionIds: data.staleCollectionIds,
  };
}
