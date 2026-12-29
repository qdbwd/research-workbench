"""只持久化有界摘要。事件回放由调用方按步骤身份去重。"""

from knowledgeops_agent.app.conversations import fingerprint


class ResearchStuckDetector:
    def __init__(self, state):
        self.state = dict(state)

    def tool(self, name, args, result, error):
        st = self.state
        key = fingerprint([name, args])
        st["errors"] = st.get("errors", 0) + 1 if error else 0
        st["same_error"] = (
            (st.get("same_error", 0) + 1 if key == st.get("last_error") else 1) if error else 0
        )
        st["last_error"] = key if error else None
        calls = st["calls"] = [*st.get("calls", [])[-5:], key]
        outcomes = st["results"] = [*st.get("results", [])[-3:], fingerprint([key, result])]
        if st["same_error"] >= 3 or st["errors"] >= 5:
            return "工具连续报错"
        if len(outcomes) == 4 and len(set(outcomes)) == 1:
            return "重复动作得到相同结果"
        if len(calls) == 6 and calls[0] != calls[1] and calls == calls[:2] * 3:
            return "两种动作往复振荡"

    def model(self, *, monologue=False, progress=False):
        st = self.state
        st["monologue"] = st.get("monologue", 0) + 1 if monologue else 0
        st["idle"] = 0 if progress else st.get("idle", 0) + 1
        if st["monologue"] >= 3:
            return "持续独白，未执行查证"
        if st["idle"] >= 25:
            return "长时间没有实质进展"

    def compression(self, ok):
        self.state["compression"] = 0 if ok else self.state.get("compression", 0) + 1
        if self.state["compression"] >= 2:
            return "连续上下文压缩失效"
