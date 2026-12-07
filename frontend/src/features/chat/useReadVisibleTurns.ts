import { useEffect, useRef } from 'react';
import { send, terminal } from '../../shared/api/api';
import type { ThreadSnapshot } from './thread/threadStore';

export function useReadVisibleTurns(snapshot: ThreadSnapshot | null, runUnread: boolean, checkedAt: string | undefined, refresh: () => void) {
  type Observed = { id: string; latest: number; versions: Map<string, number>; pending: Map<string, number>; reading: boolean };
  const observed = useRef<Observed>(null);
  useEffect(() => {
    if (!snapshot || snapshot.conversation.archived_at) {
      observed.current = null;
      return;
    }
    const id = snapshot.conversation.id;
    const entered = observed.current?.id !== id;
    const state = !entered && observed.current ? observed.current : {
      id, latest: 0, versions: new Map<string, number>(), pending: new Map<string, number>(), reading: false,
    };
    observed.current = state;
    for (const turn of snapshot.turns) {
      const version = terminal(turn.status) ? turn.result_version ?? 0 : 0;
      const sequence = turn.conversation_sequence ?? 0;
      const previous = state.versions.get(turn.id);
      if (!entered && version > 0 && (previous === undefined ? sequence > state.latest : version > previous)
          && !['withdrawn', 'guidance'].includes(turn.outcome?.kind ?? '')) {
        state.pending.set(turn.id, version);
      }
      state.versions.set(turn.id, Math.max(version, previous ?? 0));
    }
    state.latest = Math.max(state.latest, ...snapshot.turns.map((turn) => turn.conversation_sequence ?? 0));
    async function acknowledge() {
      if (state.reading || !state.pending.size || document.visibilityState !== 'visible') return;
      state.reading = true;
      let changed = false;
      try {
        for (const [runId, version] of [...state.pending]) {
          if (observed.current !== state || document.visibilityState !== 'visible') break;
          await send(`/api/activity/runs/${encodeURIComponent(runId)}/read`, { version, preserve_manual_unread: true });
          if (state.pending.get(runId) === version) state.pending.delete(runId);
          changed = true;
        }
      } catch {
        // 下次活动轮询或窗口回前台时仍可重试同一个幂等回执。
      } finally {
        state.reading = false;
        if (changed && observed.current === state) refresh();
      }
    }
    void acknowledge();
    document.addEventListener('visibilitychange', acknowledge);
    return () => document.removeEventListener('visibilitychange', acknowledge);
  }, [snapshot, runUnread, checkedAt, refresh]);
}
