"""LLM 工具入口：注册并适配清单、契约查看、执行与任务管理四个固定工具。"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

from astrbot.api import FunctionTool, logger
from astrbot.api.event import AstrMessageEvent

from ..core.runner import TASK_ACTIONS, WorkflowRejected, WorkflowRunner
from ..core.workflows import ContractError
from ..infra.comfy import ComfyError
from ..infra.media import MediaError

ToolHandler = Callable[..., Awaitable[Any]]

LIST_NAME = "comfy_list"
INSPECT_NAME = "comfy_inspect"
EXECUTE_NAME = "comfy_execute"
TASK_NAME = "comfy_task"
TOOL_NAMES = (LIST_NAME, INSPECT_NAME, EXECUTE_NAME, TASK_NAME)


LIST_DESCRIPTION = (
    "列出可用的 ComfyUI 工作流。用户要生成图片、改图或生成视频，或提到 ComfyUI 时，"
    "先调用本工具。不要用 shell、python、curl 直接请求 ComfyUI 的 HTTP 接口。"
)
INSPECT_DESCRIPTION = (
    "查看一个 ComfyUI 工作流的参数名、类型、约束、LoRA 挂载点与产物类型；"
    "传入 lora_query 时按关键词搜索该工作流可用的 LoRA 及其触发词与推荐强度"
)
EXECUTE_DESCRIPTION = (
    "提交一次 ComfyUI 工作流执行，是调用 ComfyUI 的唯一入口；提交成功后立即返回"
    "任务 ID，可根据 deliver 参数决定完成后是否自动发送到当前会话"
)
TASK_DESCRIPTION = (
    "查询、等待、下载、发送或取消工作流任务。不要用 shell、python、curl "
    "查询 ComfyUI 队列历史或手动发送产物。"
)

WORKFLOW_PROPERTY = {
    "type": "string",
    "description": "工作流名称，与 comfy_list 返回的 name 一致",
}

LIST_PARAMETERS: dict[str, Any] = {
    "type": "object",
    "properties": {},
    "required": [],
    "additionalProperties": False,
}

INSPECT_PARAMETERS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "workflow": WORKFLOW_PROPERTY,
        "lora_query": {
            "type": "string",
            "description": (
                "可选，按关键词筛选该工作流可用的 LoRA 及其触发词与推荐强度；"
                "传 '*' 列出全部允许的 LoRA"
            ),
        },
        "lora_slot": {
            "type": "string",
            "description": "可选，指定查询的 LoRA 挂载点名称",
        },
    },
    "required": ["workflow"],
    "additionalProperties": False,
}

EXECUTE_PARAMETERS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "workflow": WORKFLOW_PROPERTY,
        "arguments": {
            "type": "object",
            "description": "按该工作流的参数契约传入；不需要参数时可省略",
        },
        "loras": {
            "type": "object",
            "description": (
                "可选，按该工作流的 LoRA 挂载点名称映射 LoRA 列表，"
                "每项含 name、可选 strength 与可选 strength_clip；"
                "省略保留工作流默认 LoRA，传空列表 [] 清空，传非空列表整体替换"
            ),
        },
        "deliver": {
            "type": "boolean",
            "description": (
                "完成后是否自动将产物发送到当前会话，默认为 true；"
                "批量生成或作为下游工作流前置输入时可设为 false"
            ),
            "default": True,
        },
    },
    "required": ["workflow"],
    "additionalProperties": False,
}

TASK_PARAMETERS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "action": {
            "type": "string",
            "enum": list(TASK_ACTIONS),
            "description": (
                "操作类型：status 查看并发与任务状态；wait 等待任务完成；"
                "download 将产物下载到临时目录并返回路径；"
                "deliver 将任务产物发送到当前会话；cancel 取消队列或运行中的任务"
            ),
        },
        "prompt_id": {
            "type": "string",
            "description": (
                "目标任务 ID（或逗号分隔的多个任务 ID，用于 wait/cancel）；"
                "action 为 status 时可省略以列出最近任务"
            ),
        },
        "index": {
            "type": "integer",
            "minimum": 1,
            "description": (
                "可选，指定第几个产物（从 1 开始），用于 download 或 deliver"
            ),
        },
    },
    "required": ["action"],
    "additionalProperties": False,
}

def build_function_tools(
    runner: WorkflowRunner,
    module_path: str,
) -> list[FunctionTool]:
    """构建清单、查看、执行、任务管理四个固定工具。

    Args:
        runner: 工具调用的入口。
        module_path: 注册方模块路径，AstrBot 卸载插件时按它回收工具。

    Returns:
        可直接交给 ``Context.add_llm_tools`` 的工具列表；没有工作流时为空。
    """
    if not runner.has_workflows:
        return []

    specs = (
        (LIST_NAME, LIST_DESCRIPTION, LIST_PARAMETERS, runner.list_workflows),
        (
            INSPECT_NAME,
            INSPECT_DESCRIPTION,
            INSPECT_PARAMETERS,
            runner.inspect_workflow,
        ),
        (
            EXECUTE_NAME,
            EXECUTE_DESCRIPTION,
            EXECUTE_PARAMETERS,
            runner.execute_workflow,
        ),
        (
            TASK_NAME,
            TASK_DESCRIPTION,
            TASK_PARAMETERS,
            runner.manage_task,
        ),
    )

    built: list[FunctionTool] = []
    for name, description, parameters, handler in specs:
        function_tool = FunctionTool(
            name=name,
            description=description,
            parameters=parameters,
            handler=_guard(name, handler),
        )
        function_tool.__module__ = module_path
        built.append(function_tool)
    return built


def _guard(name: str, handler: ToolHandler) -> Callable[..., Awaitable[str]]:
    async def guarded(event: AstrMessageEvent, **arguments: Any) -> str:
        try:
            result = await handler(event, **arguments)
            if isinstance(result, str):
                return result
            return json.dumps(result, ensure_ascii=False, indent=2)
        except WorkflowRejected as exc:
            logger.info(f"[ComfyUI] {name} 拒绝本次调用: {exc}")
            return str(exc)
        except MediaError as exc:
            logger.warning(f"[ComfyUI] {name} 附件引用无法解析: {exc}")
            return f"⚠️ {exc}"
        except (ContractError, ComfyError) as exc:
            logger.warning(f"[ComfyUI] {name} 失败: {exc}")
            return f"❌ {exc}"

    return guarded
