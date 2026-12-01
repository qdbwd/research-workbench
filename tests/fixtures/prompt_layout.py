"""离线供应商读取实际模型请求里的工具正文和应用状态。"""

import json

from knowledgeops_agent.harness.context.budget import background_data, split_context_tail


def runtime_background(messages):
    return next(data for message in messages if (data := background_data(message)) is not None)


def fixed_task_info(messages):
    return next(
        json.loads(message.text.split("\n程序提供的固定任务信息：\n", 1)[1])
        for message in messages
        if message.type == "system" and "\n程序提供的固定任务信息：\n" in message.text
    )


def tool_result(message):
    return json.loads(split_context_tail(message)[0].text)
