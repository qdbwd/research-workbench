import { createContext, useContext } from 'react';

export const WorkspaceContext = createContext({ version: 0, refresh: () => {} });
export const useWorkspace = () => useContext(WorkspaceContext);

export const DIRECTORY_REFRESH_EVENT = 'knowledgeops:conversation-directory-refresh';

export type DirectoryRefreshDetail = {
  projectId?: string | null;
  conversationId?: string;
};

/** 通知左侧会话目录立即刷新，并按需自动展开新会话所属项目分组。 */
export function notifyConversationDirectory(detail?: DirectoryRefreshDetail) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DirectoryRefreshDetail>(DIRECTORY_REFRESH_EVENT, { detail }));
  }
}
