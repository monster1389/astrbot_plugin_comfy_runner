"""聊天命令入口：管理命令与不经过模型的多轮工作流交互向导。"""

from __future__ import annotations

import asyncio
import math
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent, MessageEventResult
from astrbot.core.utils.session_waiter import (
    FILTERS,
    USER_SESSIONS,
    SessionController,
    SessionFilter,
    SessionWaiter,
)

from ..core.runner import WorkflowRejected, WorkflowRunner
from ..core.workflows import (
    ContractError,
    ContractReport,
    ParameterMapping,
    ToolContract,
    input_target_errors,
    inspect_contracts,
    parameter_defaults,
    read_workflow,
    remote_target_errors,
    validate_parameter_value,
)
from ..infra.access import AccessController, group_id, is_group_message, scoped_id
from ..infra.comfy import ComfyClient, ComfyError
from ..infra.config import CONTRACT_SUFFIX, POLICIES, Config, is_aux_file
from ..infra.media import KIND_LABELS, Attachments, MediaError, send_text

CANCEL_KEYWORDS = frozenset({"取消", "cancel", "/comfy cancel", "退出", "exit"})
SKIP_KEYWORDS = frozenset({"跳过", "skip"})
RUN_NOW_KEYWORDS = frozenset({"立即执行", "执行", "run"})
TRUE_KEYWORDS = frozenset({"true", "1", "yes", "y", "on", "是", "开", "开启"})
FALSE_KEYWORDS = frozenset({"false", "0", "no", "n", "off", "否", "关", "关闭"})
TYPE_LABELS = {
    "string": "文本",
    "integer": "整数",
    "number": "数字",
    "boolean": "布尔",
    "image": "图片",
    "video": "视频",
    "audio": "语音",
    "file": "文件",
}


def session_key(event: AstrMessageEvent) -> str:
    """生成隔离到会话来源与发送者的交互会话键。

    Args:
        event: 消息事件。

    Returns:
        会话键字符串。
    """
    return f"{event.unified_msg_origin}:{event.get_sender_id()}"


class UserSessionFilter(SessionFilter):
    """按会话来源与发送者隔离 AstrBot SessionWaiter。"""

    def filter(self, event: AstrMessageEvent) -> str:
        """返回与当前用户绑定的会话标识符。"""
        return session_key(event)


@dataclass(slots=True)
class _WizardState:
    """单个用户一次多轮命令调用的内部进度。"""

    contracts: tuple[ToolContract, ...]
    contract: ToolContract | None = None
    params: tuple[ParameterMapping, ...] = ()
    defaults: dict[str, Any] = field(default_factory=dict)
    index: int = 0
    values: dict[str, Any] = field(default_factory=dict)
    attachments: dict[str, list[Any]] = field(default_factory=dict)

    @property
    def label(self) -> str:
        """用于提示语的工作流名称。"""
        return f"工作流 {self.contract.name}" if self.contract else "工作流选择"

    @property
    def remaining_all_optional(self) -> bool:
        """当前及剩余参数是否全部为可选。"""
        return all(not item.required for item in self.params[self.index :])


class InteractiveManager:
    """管理不经过模型的多轮工作流命令向导。"""

    def __init__(
        self,
        adapter: WorkflowRunner,
        timeout_seconds: int,
    ) -> None:
        """记录提交入口与交互空闲超时。

        Args:
            adapter: 共享的准入、敏感词与提交适配器。
            timeout_seconds: 每一轮等待用户输入的超时秒数。
        """
        self.adapter = adapter
        self.timeout_seconds = timeout_seconds
        self._sessions: dict[str, tuple[SessionWaiter, asyncio.Task[None]]] = {}

    def is_active(self, event: AstrMessageEvent) -> bool:
        """判断当前发送者是否正处于未完成的向导中。

        Args:
            event: 消息事件。

        Returns:
            已有活跃会话时为 True。
        """
        session = USER_SESSIONS.get(session_key(event))
        return bool(session and not session.session_controller.future.done())

    async def cancel_all(self) -> None:
        """插件卸载时结束所有尚未完成的交互向导。"""
        items = list(self._sessions.values())
        self._sessions.clear()
        for waiter, task in items:
            waiter.session_controller.stop()
            task.cancel()
        if items:
            await asyncio.gather(*(task for _, task in items), return_exceptions=True)

    async def start_run(
        self,
        event: AstrMessageEvent,
        contracts: tuple[ToolContract, ...],
        query: str,
    ) -> str:
        """处理 /comfy run 命令，按情况立即提交或进入多轮收集。

        Args:
            event: 触发命令的消息事件。
            contracts: 当前可用的全部工作流契约。
            query: 命令后附带的工作流名称，空串表示先选工作流。

        Returns:
            给用户的即时回复文本。
        """
        try:
            self.adapter.admit(event)
        except WorkflowRejected as exc:
            return str(exc)

        if self.is_active(event):
            return (
                "⚠️ 当前已有正在进行的工作流向导，"
                "请继续输入参数，或发送「取消」中止"
            )

        if not contracts:
            return "⚠️ 当前没有可用的工作流"

        target = query.strip()
        if not target:
            state = _WizardState(contracts=contracts)
            await self._launch_session(event, state)
            return _format_workflow_list(contracts)

        parts = target.split()
        if len(parts) > 1:
            return (
                "⚠️ 用法：/comfy run [序号或工作流名]，"
                "参数请在进入向导后逐轮输入"
            )

        selector = parts[0]
        contract = _pick_contract(contracts, selector)
        if contract is None:
            choices = "\n".join(
                f"{idx}. {item.name}" for idx, item in enumerate(contracts, start=1)
            )
            return f"❌ 未找到工作流：{selector}\n可用工作流：\n{choices}"

        try:
            params, defaults = _prepare_contract(contract)
        except ContractError as exc:
            return f"❌ {exc}"

        if not params:
            return await self._submit(event, contract, {}, Attachments(items={}))

        state = _WizardState(
            contracts=contracts,
            contract=contract,
            params=params,
            defaults=defaults,
        )
        await self._launch_session(event, state)
        return _format_param_prompt(state)

    async def _launch_session(
        self,
        event: AstrMessageEvent,
        state: _WizardState,
    ) -> None:
        key = session_key(event)
        session_filter = UserSessionFilter()
        FILTERS.append(session_filter)
        waiter = SessionWaiter(session_filter, key, False)

        async def handler(
            controller: SessionController,
            turn_event: AstrMessageEvent,
        ) -> None:
            await self._handle_turn(controller, turn_event, state)

        task = asyncio.create_task(
            self._run_waiter(
                key,
                waiter,
                handler,
                event,
                lambda: state.label,
            )
        )
        self._sessions[key] = (waiter, task)
        await asyncio.sleep(0)

    async def _run_waiter(
        self,
        key: str,
        waiter: SessionWaiter,
        handler: Any,
        origin_event: AstrMessageEvent,
        label_fn: Callable[[], str],
    ) -> None:
        try:
            await waiter.register_wait(handler, timeout=self.timeout_seconds)
        except TimeoutError:
            await send_text(
                origin_event,
                f"⚠️ 等待输入超时（{self.timeout_seconds} 秒），"
                f"已取消{label_fn()}",
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.error(f"[ComfyUI] 交互向导异常: {exc}", exc_info=True)
            await send_text(origin_event, f"❌ 交互向导异常：{exc}")
        finally:
            self._sessions.pop(key, None)

    async def _handle_turn(
        self,
        controller: SessionController,
        event: AstrMessageEvent,
        state: _WizardState,
    ) -> None:
        controller.keep(self.timeout_seconds, reset_timeout=True)
        text = (getattr(event, "message_str", "") or "").strip()
        lowered = text.lower()

        if lowered in CANCEL_KEYWORDS:
            controller.stop()
            await send_text(event, f"已取消{state.label}")
            return

        if lowered.startswith(("/comfy run", "comfy run")):
            await send_text(
                event,
                "⚠️ 当前已有正在进行的工作流向导，"
                "请继续输入当前内容，或发送「取消」中止",
            )
            return

        if state.contract is None:
            await self._handle_selection(controller, event, state, text)
            return

        if state.remaining_all_optional and lowered in RUN_NOW_KEYWORDS:
            await self._finish_and_submit(controller, event, state)
            return

        param = state.params[state.index]
        if not param.required and lowered in SKIP_KEYWORDS:
            await self._advance(controller, event, state)
            return

        error = self._collect_parameter(event, state, param, text)
        if error is not None:
            await send_text(event, error)
            return

        await self._advance(controller, event, state)

    async def _handle_selection(
        self,
        controller: SessionController,
        event: AstrMessageEvent,
        state: _WizardState,
        text: str,
    ) -> None:
        contract = _pick_contract(state.contracts, text)
        if contract is None:
            await send_text(
                event,
                f"⚠️ 未找到工作流，请回复序号（1-{len(state.contracts)}）"
                "或工作流名称，或发送「取消」",
            )
            return

        try:
            params, defaults = _prepare_contract(contract)
        except ContractError as exc:
            controller.stop()
            await send_text(event, f"❌ {exc}")
            return

        state.contract = contract
        state.params = params
        state.defaults = defaults
        if not params:
            await self._finish_and_submit(controller, event, state)
            return

        await send_text(event, _format_param_prompt(state))

    def _collect_parameter(
        self,
        event: AstrMessageEvent,
        state: _WizardState,
        param: ParameterMapping,
        text: str,
    ) -> str | None:
        contract = state.contract
        assert contract is not None
        if param.is_reference:
            return self._collect_reference(event, state, param, text)

        try:
            value = _parse_scalar_input(param, text)
            validate_parameter_value(param, value)
            self.adapter.ensure_parameter_sensitive(
                param,
                event,
                contract.name,
                value,
            )
        except WorkflowRejected as exc:
            return str(exc)
        except (ValueError, ContractError) as exc:
            return f"⚠️ {exc}"

        state.values[param.name] = value
        return None

    def _collect_reference(
        self,
        event: AstrMessageEvent,
        state: _WizardState,
        param: ParameterMapping,
        text: str,
    ) -> str | None:
        label = KIND_LABELS[param.type]
        turn_attachments = Attachments.from_event(event)
        components = turn_attachments.items.get(param.type, ())
        if components:
            bucket = state.attachments.setdefault(param.type, [])
            bucket.append(components[0])
            state.values[param.name] = f"attachment:{len(bucket)}"
            return None

        if text.startswith(("http://", "https://")):
            suffix = Path(urlparse(text).path).suffix
            if not suffix:
                return (
                    f"⚠️ 链接缺少文件扩展名，请发送{label}、"
                    f"回复带{label}的消息或带扩展名的 http(s) 链接"
                )
            state.values[param.name] = text
            return None

        return (
            f"⚠️ 命令模式仅支持直接发送{label}、回复带{label}的消息或 "
            "http(s) 链接，不支持本地路径，请重新输入"
        )

    async def _advance(
        self,
        controller: SessionController,
        event: AstrMessageEvent,
        state: _WizardState,
    ) -> None:
        state.index += 1
        if state.index >= len(state.params):
            await self._finish_and_submit(controller, event, state)
            return
        await send_text(event, _format_param_prompt(state))

    async def _finish_and_submit(
        self,
        controller: SessionController,
        event: AstrMessageEvent,
        state: _WizardState,
    ) -> None:
        assert state.contract is not None
        controller.stop()
        attachments = Attachments(
            items={kind: tuple(items) for kind, items in state.attachments.items()}
        )
        reply = await self._submit(event, state.contract, state.values, attachments)
        await send_text(event, reply)

    async def _submit(
        self,
        event: AstrMessageEvent,
        contract: ToolContract,
        values: dict[str, Any],
        attachments: Attachments,
    ) -> str:
        try:
            message = await self.adapter.submit_contract(
                event,
                contract,
                values,
                attachments,
            )
            return f"✅ {message}"
        except WorkflowRejected as exc:
            logger.info(f"[ComfyUI] 命令调用被拒绝 {contract.name}: {exc}")
            return str(exc)
        except MediaError as exc:
            logger.warning(f"[ComfyUI] 命令调用附件解析失败 {contract.name}: {exc}")
            return f"⚠️ {exc}"
        except (ContractError, ComfyError) as exc:
            logger.warning(f"[ComfyUI] 命令调用失败 {contract.name}: {exc}")
            return f"❌ {exc}"


def _prepare_contract(
    contract: ToolContract,
) -> tuple[tuple[ParameterMapping, ...], dict[str, Any]]:
    graph = read_workflow(contract.workflow_path)
    problems = input_target_errors(contract, graph, contract.path.name)
    if problems:
        raise ContractError("\n".join(problems))
    params = tuple(param for param in contract.inputs.values() if param.visible)
    defaults = parameter_defaults(contract, graph)
    return params, defaults


def _pick_contract(
    contracts: tuple[ToolContract, ...],
    text: str,
) -> ToolContract | None:
    if text.isdigit():
        index = int(text)
        if 1 <= index <= len(contracts):
            return contracts[index - 1]
        return None
    return next((item for item in contracts if item.name == text), None)


def _parse_scalar_input(param: ParameterMapping, text: str) -> Any:
    if param.enum and text.isdigit():
        index = int(text)
        if 1 <= index <= len(param.enum):
            return param.enum[index - 1]

    if param.type == "string":
        if not text:
            raise ValueError("请输入文本内容")
        return text

    if param.type == "integer":
        try:
            return int(text)
        except ValueError as exc:
            raise ValueError("请输入整数") from exc

    if param.type == "number":
        try:
            value = float(text)
        except ValueError as exc:
            raise ValueError("请输入数字") from exc
        if not math.isfinite(value):
            raise ValueError("请输入有限数字")
        return value

    if param.type == "boolean":
        lowered = text.lower()
        if lowered in TRUE_KEYWORDS:
            return True
        if lowered in FALSE_KEYWORDS:
            return False
        raise ValueError("请输入布尔值（true/false、是/否、1/0、on/off、开/关）")

    raise ValueError(f"不支持的参数类型: {param.type}")


def _format_workflow_list(contracts: tuple[ToolContract, ...]) -> str:
    lines = ["请选择要执行的工作流：", ""]
    for index, contract in enumerate(contracts, start=1):
        lines.append(f"{index}. {contract.name} - {contract.description}")
    lines.extend(["", "请回复序号或工作流名称，发送「取消」中止。"])
    return "\n".join(lines)


def _format_param_prompt(state: _WizardState) -> str:
    param = state.params[state.index]
    total = len(state.params)
    kind = TYPE_LABELS.get(param.type, param.type)
    req = "必填" if param.required else "可选"
    lines: list[str] = []
    if state.index == 0 and state.contract is not None:
        lines.append(f"工作流：{state.contract.name}")
    lines.extend(
        [
            f"[{state.index + 1}/{total}] {param.name}（{kind}，{req}）",
            f"说明：{param.description}",
        ]
    )

    if param.enum:
        lines.append("可选值（回复序号或原值）：")
        for idx, item in enumerate(param.enum, start=1):
            lines.append(f"  {idx}. {item}")
    elif param.type == "boolean":
        lines.append("可选值：true/false、是/否、1/0、on/off、开/关")
    elif param.is_reference:
        label = KIND_LABELS[param.type]
        lines.append(f"请直接发送{label}、回复带{label}的消息，或输入 http(s) 链接")

    constraints = _format_constraints(param)
    if constraints:
        lines.append(f"约束：{constraints}")

    if not param.required:
        if param.name in state.defaults:
            lines.append(f"工作流原值：{state.defaults[param.name]}")
        hint = "发送「跳过」保留原值"
        if state.remaining_all_optional:
            hint += "，或发送「立即执行」直接提交"
        lines.append(hint)

    lines.append("发送「取消」中止。")
    return "\n".join(lines)


def _format_constraints(param: ParameterMapping) -> str:
    parts: list[str] = []
    if param.min_length is not None:
        parts.append(f"最短 {param.min_length} 字符")
    if param.max_length is not None:
        parts.append(f"最长 {param.max_length} 字符")
    if param.minimum is not None:
        parts.append(f"最小 {param.minimum}")
    if param.maximum is not None:
        parts.append(f"最大 {param.maximum}")
    return "，".join(parts)

@dataclass(frozen=True, slots=True)
class CommandContext:
    """命令需要的依赖。"""

    cfg: Config
    access: AccessController
    client: ComfyClient
    plugin_dir: Path
    contracts: tuple[ToolContract, ...]
    interactive: InteractiveManager

    @property
    def workflow_names(self) -> tuple[str, ...]:
        """全部可用工作流名。"""
        return tuple(contract.name for contract in self.contracts)


def command_arguments(event: AstrMessageEvent, depth: int = 2) -> str:
    """取出子命令后面跟的全部文本。

    Args:
        event: 消息事件。
        depth: 要跳过的词数，``comfy <子命令>`` 为 2。

    Returns:
        参数文本，没有参数时为空串。
    """
    text = (getattr(event, "message_str", "") or "").strip()
    parts = text.split(None, depth)
    return parts[depth].strip() if len(parts) > depth else ""


async def help_command(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """显示命令清单与当前访问状态。"""
    allowed, reason = ctx.access.check_access(event)
    if not allowed:
        yield event.plain_result(reason)
        return

    gid = group_id(event)
    policy = ctx.access.policy_for(event)
    user_id = str(event.get_sender_id())
    is_admin = ctx.access.is_admin(event)

    tips = [
        "ComfyUI 工作流工具",
        "",
        "直接对话说出需求即可，模型会自己发现并调用对模型可见的工作流；",
        "也可使用 /comfy run 手动逐轮输入参数直接执行（不经过模型）。",
        "",
        "【指令】",
        "  /comfy help         显示此帮助",
        "  /comfy ls           查看可用工作流",
        "  /comfy run [序号或工作流] 手动触发工作流",
        "  /comfy cancel [任务ID] 取消参数收集或指定任务",
    ]

    if is_admin:
        tips.extend(
            [
                "",
                "【管理员指令】",
                "  /comfy check [remote] 检查工具契约",
                "  /comfy reload         重新加载工具契约",
                "  /comfy lock on|off    切换全局锁定",
                "  /comfy policy         设置群违禁级别",
            ]
        )

    tips.append("")
    tips.append(f"可用工作流：{', '.join(ctx.workflow_names) or '无'}")
    location = (
        f"群聊 {scoped_id(event, gid)}"
        if gid
        else f"私聊 {scoped_id(event, user_id)}"
    )
    tips.append(f"当前位置：{location}")
    tips.append(f"违禁级别：{policy}")
    tips.append(f"冷却时间：{ctx.cfg.control.cooldown_seconds} 秒")
    tips.append(f"并发上限：{ctx.cfg.execution.max_concurrency}")
    tips.append(f"全局锁定：{'开启' if ctx.access.lockdown else '关闭'}")
    if is_admin:
        tips.append("身份：管理员")
        tips.append(f"数据目录：{ctx.cfg.data_dir}")

    yield event.plain_result("\n".join(tips))


async def set_policy(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """查看或设置本群的违禁级别。"""
    allowed, reason = ctx.access.check_access(event)
    if not allowed:
        yield event.plain_result(reason)
        return

    if not is_group_message(event):
        yield event.plain_result("⚠️ 该指令仅支持在群聊中使用")
        return

    if not ctx.access.is_admin(event):
        yield event.plain_result("🚫 权限不足，仅管理员可修改违禁级别")
        return

    level_text = command_arguments(event)
    gid = group_id(event) or "未知"

    if not level_text:
        current = ctx.access.policy_for(event)
        yield event.plain_result(
            f"本群当前违禁级别：{current}\n"
            "\n"
            "可选级别：\n"
            "  none - 不过滤\n"
            "  lite - 轻度过滤\n"
            "  full - 完全过滤\n"
            "\n"
            "用法：/comfy policy <级别>"
        )
        return

    level = level_text.split()[0].lower()
    if level not in POLICIES:
        yield event.plain_result("❌ 无效级别，可选：none / lite / full")
        return

    policy_key = scoped_id(event, gid)
    actor = scoped_id(event, str(event.get_sender_id()))
    ctx.access.set_policy(policy_key, level)
    logger.info(f"[ComfyUI] 群 {policy_key} 违禁级别已设为 {level}（操作者：{actor}）")
    yield event.plain_result(f"✅ 已将本群违禁级别设置为：{level}")


async def toggle_lockdown(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """管理员动态切换全局锁定状态。"""
    if not ctx.access.is_admin(event):
        yield event.plain_result("🚫 权限不足，仅管理员可切换全局锁定")
        return

    if not ctx.cfg.control.lockdown_command_enabled:
        yield event.plain_result(
            "⚠️ 锁定命令开关已关闭，请在插件配置中启用 "
            "control.lockdown_command_enabled"
        )
        return

    args = command_arguments(event).split()
    action = args[0].lower() if args else "status"

    if action in ("status", "状态", "查询"):
        yield event.plain_result(
            "全局锁定状态\n"
            "\n"
            f"当前: {'开启' if ctx.access.lockdown else '关闭'}\n"
            "命令开关: "
            f"{'开启' if ctx.cfg.control.lockdown_command_enabled else '关闭'}\n"
            "用法: /comfy lock on|off|status"
        )
        return

    actor = scoped_id(event, str(event.get_sender_id()))
    if action in ("on", "true", "1", "enable", "start", "开启"):
        ctx.access.lockdown = True
        logger.warning(f"[ComfyUI] 管理员 {actor} 通过命令开启全局锁定")
        yield event.plain_result("✅ 已开启全局锁定：当前仅管理员可调用工作流工具")
        return

    if action in ("off", "false", "0", "disable", "stop", "关闭"):
        ctx.access.lockdown = False
        logger.info(f"[ComfyUI] 管理员 {actor} 通过命令关闭全局锁定")
        yield event.plain_result("✅ 已关闭全局锁定：恢复正常的访问控制")
        return

    yield event.plain_result("❌ 参数无效，用法：/comfy lock on|off|status")


async def list_workflows(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """列出可用工作流（普通用户看清单，管理员看文件与校验状态）。"""
    allowed, reason = ctx.access.check_access(event)
    if not allowed:
        yield event.plain_result(reason)
        return

    if not ctx.access.is_admin(event):
        yield event.plain_result(_user_workflow_list(ctx.contracts))
        return

    workflow_dir = ctx.cfg.workflow_dir
    if not workflow_dir.exists():
        yield event.plain_result("❌ 工作流目录不存在")
        return

    reports = {
        report.path: report
        for report in inspect_contracts(workflow_dir, ctx.plugin_dir)
    }
    files = sorted(
        path.name for path in workflow_dir.glob("*.json") if not is_aux_file(path.name)
    )

    run_index = {
        contract.name: index for index, contract in enumerate(ctx.contracts, start=1)
    }
    numbered: list[tuple[int, str]] = []
    others: list[str] = []
    handled: set[Path] = set()

    for name in files:
        contract_path = workflow_dir / f"{Path(name).stem}{CONTRACT_SUFFIX}"
        handled.add(contract_path)
        report = reports.get(contract_path)
        if (
            report is not None
            and report.ok
            and report.contract is not None
            and report.contract.name in run_index
        ):
            idx = run_index[report.contract.name]
            numbered.append((idx, f"{idx}. {_workflow_line(name, report)}"))
            continue
        if report is not None and report.ok and report.contract is not None:
            others.append(f"{_workflow_line(name, report)}（待 /comfy reload 生效）")
            continue
        others.append(_workflow_line(name, report))

    for path in sorted(reports):
        if path in handled:
            continue
        others.append(_orphan_line(reports[path]))

    lines = ["工作流与契约", f"目录: {workflow_dir}", ""]
    numbered.sort(key=lambda item: item[0])
    lines.extend(line for _, line in numbered)
    if numbered and others:
        lines.append("")
    lines.extend(others)
    if not numbered and not others:
        lines.append("目录中没有工作流文件")
    lines.append("")
    lines.append(
        "发送 /comfy run [序号或工作流名] 可直接调用；用 /comfy check 查看细节"
    )
    yield event.plain_result("\n".join(lines))


async def run_workflow_command(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """手动触发工作流并在不经过模型的情况下逐轮收集参数。"""
    query = command_arguments(event)
    reply = await ctx.interactive.start_run(event, ctx.contracts, query)
    yield event.plain_result(reply)


async def cancel_workflow_command(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """取消指定任务，或在不在向导中且无参数时告知用户。"""
    allowed, reason = ctx.access.check_access(event)
    if not allowed:
        yield event.plain_result(reason)
        return
    target = command_arguments(event)
    if not target:
        yield event.plain_result("⚠️ 当前没有进行中的工作流向导")
        return
    reply = await ctx.interactive.adapter.cancel_task_by_command(event, target)
    yield event.plain_result(reply)


def _user_workflow_list(contracts: tuple[ToolContract, ...]) -> str:
    if not contracts:
        return "当前没有可用的工作流"
    lines = ["可用工作流：", ""]
    for index, contract in enumerate(contracts, start=1):
        scope = "模型可见" if contract.model_visible else "仅命令"
        lines.append(f"{index}. {contract.name} [{scope}]：{contract.description}")
    lines.extend(["", "发送 /comfy run [序号或工作流名] 可直接调用。"])
    return "\n".join(lines)


def _visibility_label(contract: ToolContract) -> str:
    return "模型可见" if contract.model_visible else "仅命令"


def _workflow_line(name: str, report: ContractReport | None) -> str:
    """渲染一行工作流与契约的配对状态。"""
    if report is None:
        return f"⚠️ {name} 无配套契约"
    contract = report.contract
    if contract is None:
        return f"❌ {name} 契约 {report.path.name} 无法读取"
    state = _visibility_label(contract)
    mark = "✅" if report.ok else "❌"
    problems = f"（{len(report.errors)} 个问题）" if report.errors else ""
    return f"{mark} {name} -> {contract.name} [{state}]{problems}"


def _orphan_line(report: ContractReport) -> str:
    """渲染一行找不到配对工作流的契约。"""
    contract = report.contract
    if contract is None:
        return f"❌ {report.path.name} 无法读取，且没有同名工作流"
    workflow_name = contract.workflow_path.name
    state = _visibility_label(contract)
    return (
        f"❌ {report.path.name} -> {contract.name} [{state}] "
        f"缺少工作流 {workflow_name}"
    )


async def check_contracts(
    ctx: CommandContext,
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """检查全部工具契约并报告定位。"""
    if not ctx.access.is_admin(event):
        yield event.plain_result("🚫 权限不足，仅管理员可检查工具契约")
        return

    remote = "remote" in command_arguments(event).lower().split()
    reports = inspect_contracts(ctx.cfg.workflow_dir, ctx.plugin_dir)
    if remote:
        reports = await _apply_remote_check(ctx, reports)

    model_visible = sum(1 for report in reports if report.model_visible)
    lines = [
        "工具契约检查",
        f"目录: {ctx.cfg.workflow_dir}",
        f"共 {len(reports)} 个契约文件，模型可见 {model_visible} 个",
    ]
    if remote:
        lines.append("已附带 ComfyUI 节点定义核对")
    lines.append("")

    if not reports:
        lines.append("目录中没有契约文件")
        yield event.plain_result("\n".join(lines))
        return

    for report in reports:
        lines.append(_report_header(report))
        lines.extend(f"  {error}" for error in report.errors)
        hidden = _hidden_line(report)
        if hidden:
            lines.append(hidden)

    yield event.plain_result("\n".join(lines))


def _report_header(report: ContractReport) -> str:
    contract = report.contract
    if contract is None:
        return f"❌ {report.path.name} 无法读取"
    state = _visibility_label(contract)
    mark = "✅" if report.ok else "❌"
    total = len(contract.inputs)
    visible = sum(1 for item in contract.inputs.values() if item.visible)
    return (
        f"{mark} {report.path.name} -> {contract.name} [{state}] "
        f"工作流 {contract.workflow_path.name} | "
        f"参数 {total}（对外 {visible}，隐藏 {total - visible}）"
    )


def _hidden_line(report: ContractReport) -> str:
    contract = report.contract
    if contract is None:
        return ""
    names = sorted(name for name, item in contract.inputs.items() if not item.visible)
    return f"  隐藏参数: {', '.join(names)}" if names else ""


async def reload_contracts_command(
    ctx: CommandContext,
    reload_fn: Callable[[], tuple[str, ...]],
    event: AstrMessageEvent,
) -> AsyncIterator[MessageEventResult]:
    """重新读取并校验全部工具契约，在内存中刷新运行状态。

    Args:
        ctx: 命令上下文。
        reload_fn: 执行热刷新的回调，返回当前可用工作流名。
        event: 消息事件。
    """
    if not ctx.access.is_admin(event):
        yield event.plain_result("🚫 权限不足，仅管理员可重新加载工具契约")
        return

    try:
        names = reload_fn()
    except ContractError as exc:
        yield event.plain_result(f"❌ 重新加载失败，保持原运行状态:\n{exc}")
        return

    yield event.plain_result(
        f"✅ 已重新加载工具契约，当前可用：{', '.join(names) or '无'}"
    )


async def _apply_remote_check(
    ctx: CommandContext,
    reports: list[ContractReport],
) -> list[ContractReport]:
    """用 ComfyUI 节点定义核对参数与产物的映射目标。"""
    graphs: dict[Path, dict[str, Any]] = {}
    class_types: set[str] = set()
    for report in reports:
        contract = report.contract
        if contract is None:
            continue
        try:
            graphs[report.path] = read_workflow(contract.workflow_path)
        except ContractError:
            continue
        graph = graphs[report.path]
        node_ids = [parameter.node for parameter in contract.inputs.values()]
        node_ids.extend(output.node for output in contract.outputs.values())
        for node_id in node_ids:
            node = graph.get(node_id)
            if isinstance(node, dict) and node.get("class_type"):
                class_types.add(str(node["class_type"]))

    node_defs: dict[str, dict[str, Any]] = {}
    failures: dict[str, str] = {}
    for class_type in sorted(class_types):
        try:
            node_defs[class_type] = await ctx.client.object_info(class_type)
        except ComfyError as exc:
            failures[class_type] = str(exc)
            logger.warning(f"[ComfyUI] 读取节点定义失败 {class_type}: {exc}")

    checked: list[ContractReport] = []
    for report in reports:
        contract = report.contract
        graph = graphs.get(report.path)
        if contract is None or graph is None:
            checked.append(report)
            continue
        errors = remote_target_errors(contract, graph, node_defs, failures)
        checked.append(
            replace(report, errors=report.errors + tuple(errors)) if errors else report
        )
    return checked
