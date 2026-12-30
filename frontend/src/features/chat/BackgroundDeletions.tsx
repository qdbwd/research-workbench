import { createContext, useContext, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';
import { useApplicationActivity } from '../activity/ApplicationActivity';

const DeletionContext = createContext<{ track: (id: string) => void }>({ track: () => {} });
export const useBackgroundDeletions = () => useContext(DeletionContext);

/** PG 的清理作业是唯一事实来源；共用 Layout 观察者，不再逐会话启动轮询。 */
export function BackgroundDeletions({ children }: { children: ReactNode }) {
  const { data, refresh } = useApplicationActivity();
  const context = useMemo(() => ({ track: refresh }), [refresh]);
  useEffect(() => {
    if (data) {
      try { localStorage.removeItem('knowledgeops:pending-conversation-deletions'); }
      catch { /* 旧浏览器索引不影响服务端作业和新的查询入口。 */ }
    }
  }, [data]);
  return <DeletionContext.Provider value={context}>{children}</DeletionContext.Provider>;
}
