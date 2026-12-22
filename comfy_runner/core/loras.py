"""LoRA 节点适配、允许范围过滤、执行图写入与按需查询。"""

from __future__ import annotations

import asyncio
import math
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from fnmatch import fnmatchcase
from typing import Any

from astrbot.api import logger

from ..infra.comfy import OBJECT_INFO_TIMEOUT_SECONDS, ComfyError, is_link_value
from ..infra.sqlite import LoraMetadata, LoraStore

RGTHREE_POWER_LORA = "Power Lora Loader (rgthree)"
LORA_LOADER_MODEL_ONLY = "LoraLoaderModelOnly"
LORA_LOADER = "LoraLoader"
SUPPORTED_LORA_CLASSES = frozenset(
    {
        RGTHREE_POWER_LORA,
        LORA_LOADER_MODEL_ONLY,
        LORA_LOADER,
    }
)
_RGTHREE_SLOT_RE = re.compile(r"^lora_(\d+)$")
_ALLOWED_SPEC_KEYS = frozenset({"name", "strength", "strength_clip"})


@dataclass(frozen=True, slots=True)
class LoraMapping:
    """一个 LoRA 挂载点到工作流节点的显式映射。"""

    name: str
    description: str
    node: str
    allow: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class LoraSpec:
    """单条已校验待写入工作流的 LoRA 配置。"""

    name: str
    strength: float
    strength_clip: float | None = None


def slot_summary(mapping: LoraMapping, node: dict[str, Any]) -> dict[str, Any]:
    """构造单个 LoRA 挂载点的静态摘要视图。

    Args:
        mapping: LoRA 挂载点映射。
        node: 目标工作流节点字典。

    Returns:
        含说明、是否支持 CLIP 强度及工作流原值 LoRA 列表的字典。
    """
    return {
        "description": mapping.description,
        "supports_clip": supports_clip(node),
        "default": read_default_loras(node),
    }


class LoraCatalog:
    """统一管理远端 LoRA 拉取、全局元数据读写、按需查询与执行期解析。"""

    def __init__(
        self,
        fetch_object_info: Callable[[str], Awaitable[dict[str, Any]]],
        store: LoraStore,
        *,
        timeout: float | None = None,
    ) -> None:
        """记录远端节点查询回调与本地元数据存储。

        Args:
            fetch_object_info: 按节点类名查询 ComfyUI 节点定义的异步回调。
            store: 全局 LoRA 元数据存储。
            timeout: 可选单次查询超时秒数；缺省使用模块默认短超时。
        """
        self._fetch_object_info = fetch_object_info
        self.store = store
        self._timeout = timeout

    async def remote_names(self) -> list[str]:
        """按短超时实时读取 ComfyUI 远端可用的 LoRA 文件名列表。

        Returns:
            去重后的 LoRA 相对路径列表。

        Raises:
            ComfyError: 远端查询失败或超过短超时。
        """
        timeout = (
            OBJECT_INFO_TIMEOUT_SECONDS if self._timeout is None else self._timeout
        )
        try:
            definition = await asyncio.wait_for(
                self._fetch_object_info(LORA_LOADER),
                timeout=timeout,
            )
        except TimeoutError as exc:
            raise ComfyError("拉取远端 LoRA 列表超时") from exc
        return extract_remote_loras(definition)

    async def list_with_metadata(self, *, remote: bool = True) -> dict[str, Any]:
        """读取本地全局元数据，并按需拉取远端 LoRA 列表合并展示。

        Args:
            remote: 是否连接 ComfyUI 拉取远端 LoRA 列表；为 False 时仅返回本地记录。

        Returns:
            含 ``remote_available``、``remote_error`` 与合并后 ``items`` 的字典。
        """
        stored = self.store.list_all()
        remote_names: list[str] = []
        remote_available = False
        remote_error = ""
        if remote:
            try:
                remote_names = await self.remote_names()
                remote_available = True
            except ComfyError as exc:
                remote_available = False
                remote_error = str(exc) or "拉取远端 LoRA 列表超时"

        remote_set = set(remote_names)
        ordered_names = list(remote_names)
        for name in sorted(stored):
            if name not in remote_set:
                ordered_names.append(name)

        items: list[dict[str, Any]] = []
        for name in ordered_names:
            meta = stored.get(name)
            items.append(
                {
                    "name": name,
                    "exists_remote": name in remote_set,
                    "description": meta.description if meta is not None else "",
                    "trigger_words": (
                        meta.trigger_words if meta is not None else ""
                    ),
                    "default_strength": (
                        meta.default_strength if meta is not None else None
                    ),
                }
            )
        return {
            "remote_available": remote_available,
            "remote_error": remote_error,
            "items": items,
        }

    def save_metadata(self, raw_items: Any) -> int:
        """校验并批量保存或清理全局 LoRA 元数据。

        Args:
            raw_items: 前端提交的 LoRA 条目列表。

        Returns:
            本次处理的条目数。

        Raises:
            ValueError: 顶层结构或任一条目字段不合法。
        """
        if not isinstance(raw_items, list):
            raise ValueError("字段 items 必须是数组")
        entries: list[tuple[Any, Any, Any, Any]] = []
        for index, item in enumerate(raw_items, start=1):
            if not isinstance(item, dict):
                raise ValueError(f"第 {index} 条 LoRA 必须是对象")
            entries.append(
                (
                    item.get("name"),
                    item.get("description", ""),
                    item.get("trigger_words", ""),
                    item.get("default_strength"),
                )
            )
        self.store.upsert_many(entries)
        return len(entries)

    def delete_metadata(self, raw_names: Any) -> int:
        """校验并批量删除全局 LoRA 元数据记录。

        Args:
            raw_names: 前端提交的待删除 LoRA 名称列表。

        Returns:
            实际删除的记录条数。

        Raises:
            ValueError: 参数不是非空字符串数组或包含空名称。
        """
        if not isinstance(raw_names, list) or not raw_names:
            raise ValueError("字段 names 必须是非空字符串数组")
        return self.store.delete_many(raw_names)

    async def slot_catalog_views(
        self,
        loras: Mapping[str, LoraMapping],
        graph: dict[str, Any],
    ) -> dict[str, dict[str, Any]]:
        """为工作流各 LoRA 挂载点生成含可用清单（不含触发词）的摘要视图。

        Args:
            loras: 工具契约声明的 LoRA 映射。
            graph: 已校验的工作流图。

        Returns:
            按挂载点名称索引的摘要字典，每项附带 ``available`` 清单。

        Raises:
            ComfyError: 拉取远端 LoRA 列表失败或超时。
        """
        remote_names = await self.remote_names()
        metadata_map = self.store.list_all()
        views: dict[str, dict[str, Any]] = {}
        for slot_name in sorted(loras):
            mapping = loras[slot_name]
            available: list[dict[str, Any]] = []
            for name in remote_names:
                if not is_lora_allowed(name, mapping.allow):
                    continue
                entry: dict[str, Any] = {"name": name}
                meta = metadata_map.get(name)
                if meta is not None and meta.description:
                    entry["description"] = meta.description
                available.append(entry)
            views[slot_name] = {
                **slot_summary(mapping, graph[mapping.node]),
                "available": available,
            }
        return views

    async def inspect_lora_details(
        self,
        workflow_name: str,
        loras: Mapping[str, LoraMapping],
        names: Sequence[str],
    ) -> dict[str, Any]:
        """按 LoRA 名称批量查询该工作流允许的 LoRA 触发词与推荐强度。

        Args:
            workflow_name: 工作流名称。
            loras: 工具契约声明的 LoRA 映射。
            names: 待查询的 LoRA 完整名称列表。

        Returns:
            含工作流名称与批量 LoRA 详情列表的字典。

        Raises:
            ValueError: 未声明挂载点、名称列表非法或包含不在允许范围/远端的 LoRA。
            ComfyError: 拉取远端 LoRA 列表失败或超时。
        """
        if not loras:
            raise ValueError(f"工作流 {workflow_name} 未声明任何 LoRA 挂载点")
        cleaned_names: list[str] = []
        seen: set[str] = set()
        for index, raw_name in enumerate(names, start=1):
            if not isinstance(raw_name, str) or not raw_name.strip():
                raise ValueError(f"lora_names 第 {index} 项必须是非空字符串")
            trimmed = raw_name.strip()
            if trimmed not in seen:
                seen.add(trimmed)
                cleaned_names.append(trimmed)
        if not cleaned_names:
            raise ValueError("参数 lora_names 必须是非空字符串数组")

        remote_names = await self.remote_names()
        remote_set = set(remote_names)
        metadata_map = self.store.list_all()

        items: list[dict[str, Any]] = []
        for name in cleaned_names:
            if not any(
                is_lora_allowed(name, mapping.allow) for mapping in loras.values()
            ):
                raise ValueError(
                    f"LoRA {name!r} 不在工作流 {workflow_name} 的允许范围内"
                )
            if name not in remote_set:
                raise ValueError(f"ComfyUI 远端不存在 LoRA {name!r}")
            meta = metadata_map.get(name)
            entry: dict[str, Any] = {"name": name}
            if meta is not None:
                if meta.description:
                    entry["description"] = meta.description
                if meta.trigger_words:
                    entry["trigger_words"] = meta.trigger_words
                if meta.default_strength is not None:
                    entry["default_strength"] = meta.default_strength
            items.append(entry)

        return {
            "workflow": workflow_name,
            "loras": items,
        }

    async def resolve_for_execution(
        self,
        loras: Mapping[str, LoraMapping],
        graph: dict[str, Any],
        raw_loras: Any,
    ) -> dict[str, list[LoraSpec]]:
        """在执行提交前按需拉取远端列表并解析全部 LoRA 配置。

        Args:
            loras: 工具契约声明的 LoRA 映射。
            graph: 已校验的工作流图。
            raw_loras: 调用方传入的 ``loras`` 参数。

        Returns:
            按挂载点名称索引的已校验 LoRA 列表。

        Raises:
            ValueError: 挂载点、LoRA 名称或强度非法。
            ComfyError: 拉取远端 LoRA 列表失败或超时。
        """
        remote_names: list[str] | None = None
        metadata_map: dict[str, LoraMetadata] = {}
        if has_non_empty_lora_items(raw_loras):
            remote_names = await self.remote_names()
            metadata_map = self.store.list_all()
        return resolve_lora_selections(
            loras,
            graph,
            raw_loras,
            remote_names,
            metadata_map,
        )


def supports_clip(node: dict[str, Any]) -> bool:
    """判断目标 LoRA 节点是否支持独立的 CLIP 强度。

    Args:
        node: 工作流中的单个节点字典。

    Returns:
        节点同时加载或连接了 CLIP 时为 True。
    """
    class_type = node.get("class_type")
    if class_type == LORA_LOADER:
        return True
    if class_type == RGTHREE_POWER_LORA:
        inputs = node.get("inputs")
        return isinstance(inputs, dict) and "clip" in inputs
    return False


def lora_target_errors(
    loras: Mapping[str, LoraMapping],
    graph: dict[str, Any],
    label: str,
) -> list[str]:
    """校验 LoRA 映射在给定工作流图上的节点存在性、类型与连线。

    Args:
        loras: 契约声明的 LoRA 映射表。
        graph: 工作流图。
        label: 出现在错误消息里的文件名。

    Returns:
        面向管理员的问题描述列表；为空表示校验通过。
    """
    errors: list[str] = []
    seen_nodes: dict[str, str] = {}
    for mapping in loras.values():
        if mapping.node in seen_nodes:
            other = seen_nodes[mapping.node]
            errors.append(
                f"{label}: LoRA 映射 {mapping.name} 与 {other} 重复绑定同一节点 "
                f"{mapping.node}"
            )
            continue
        seen_nodes[mapping.node] = mapping.name

        node = graph.get(mapping.node)
        if not isinstance(node, dict):
            errors.append(
                f"{label}: LoRA 映射 {mapping.name} 的目标节点 {mapping.node} "
                "不在工作流里"
            )
            continue
        class_type = node.get("class_type")
        if class_type not in SUPPORTED_LORA_CLASSES:
            supported = ", ".join(sorted(SUPPORTED_LORA_CLASSES))
            errors.append(
                f"{label}: LoRA 映射 {mapping.name} 的节点 {mapping.node} "
                f"类型为 {class_type!r}，当前仅支持 {supported}"
            )
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            errors.append(
                f"{label}: LoRA 映射 {mapping.name} 的节点 {mapping.node} 缺少 inputs"
            )
            continue
        if class_type in (LORA_LOADER, LORA_LOADER_MODEL_ONLY):
            if not is_link_value(inputs.get("model")):
                errors.append(
                    f"{label}: LoRA 映射 {mapping.name} 的节点 {mapping.node} "
                    "缺少上游 model 连线"
                )
            if class_type == LORA_LOADER and not is_link_value(inputs.get("clip")):
                errors.append(
                    f"{label}: LoRA 映射 {mapping.name} 的节点 {mapping.node} "
                    "缺少上游 clip 连线"
                )
    return errors


def read_default_loras(node: dict[str, Any]) -> list[dict[str, Any]]:
    """读取工作流节点当前默认配置的 LoRA 列表。

    Args:
        node: 工作流中的目标 LoRA 节点字典。

    Returns:
        结构化的默认 LoRA 列表，供契约视图向模型展示。
    """
    class_type = node.get("class_type")
    inputs = node.get("inputs")
    if not isinstance(inputs, dict):
        return []

    if class_type == RGTHREE_POWER_LORA:
        slots: list[tuple[int, dict[str, Any]]] = []
        for key, value in inputs.items():
            matched = _RGTHREE_SLOT_RE.match(key)
            if not matched or not isinstance(value, dict):
                continue
            slots.append((int(matched.group(1)), value))
        slots.sort(key=lambda item: item[0])
        has_clip = supports_clip(node)
        items: list[dict[str, Any]] = []
        for _, slot in slots:
            if slot.get("on") is not True:
                continue
            lora_name = slot.get("lora")
            if not isinstance(lora_name, str) or not lora_name:
                continue
            entry: dict[str, Any] = {
                "name": lora_name,
                "strength": slot.get("strength", 1.0),
            }
            if has_clip and "strengthTwo" in slot and slot["strengthTwo"] is not None:
                entry["strength_clip"] = slot["strengthTwo"]
            items.append(entry)
        return items

    if class_type == LORA_LOADER_MODEL_ONLY:
        lora_name = inputs.get("lora_name")
        if not isinstance(lora_name, str) or not lora_name:
            return []
        return [
            {
                "name": lora_name,
                "strength": inputs.get("strength_model", 1.0),
            }
        ]

    if class_type == LORA_LOADER:
        lora_name = inputs.get("lora_name")
        if not isinstance(lora_name, str) or not lora_name:
            return []
        return [
            {
                "name": lora_name,
                "strength": inputs.get("strength_model", 1.0),
                "strength_clip": inputs.get("strength_clip", 1.0),
            }
        ]

    return []


def extract_remote_loras(definition: dict[str, Any]) -> list[str]:
    """从 ComfyUI 的 LoraLoader 节点定义中提取可用 LoRA 文件名列表。

    Args:
        definition: ``/object_info/LoraLoader`` 返回的节点定义字典。

    Returns:
        去重后的 LoRA 相对路径列表，保持 ComfyUI 返回顺序。
    """
    inputs = definition.get("input")
    if not isinstance(inputs, dict):
        return []
    required = inputs.get("required")
    if not isinstance(required, dict):
        return []
    spec = required.get("lora_name")
    if not isinstance(spec, list) or not spec:
        return []

    raw_options: Any = None
    if isinstance(spec[0], list):
        raw_options = spec[0]
    elif spec[0] == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
        raw_options = spec[1].get("options")

    if not isinstance(raw_options, list):
        return []
    seen: set[str] = set()
    result: list[str] = []
    for item in raw_options:
        if isinstance(item, str) and item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


def is_lora_allowed(name: str, allow: tuple[str, ...]) -> bool:
    """判断一个 LoRA 名称是否落在挂载点允许范围内。

    Args:
        name: LoRA 相对路径。
        allow: 允许规则列表；为空时允许全部。

    Returns:
        允许选用时为 True。
    """
    if not allow:
        return True
    normalized = _normalize_path(name)
    for pattern in allow:
        norm_pattern = _normalize_path(pattern)
        if normalized == norm_pattern or fnmatchcase(normalized, norm_pattern):
            return True
    return False


def resolve_lora_selections(
    loras_map: Mapping[str, LoraMapping],
    graph: dict[str, Any],
    raw_loras: Any,
    remote_names: Sequence[str] | None,
    metadata_map: Mapping[str, LoraMetadata],
) -> dict[str, list[LoraSpec]]:
    """校验并解析本次执行传入的 LoRA 选择。

    Args:
        loras_map: 契约声明的 LoRA 映射表。
        graph: 本次执行读取的工作流图。
        raw_loras: 模型传入的顶层 ``loras`` 参数。
        remote_names: ComfyUI 实时返回的可用 LoRA 列表；仅当存在非空项时需要。
        metadata_map: 全局 LoRA 元数据表，用于回落默认推荐强度。

    Returns:
        校验通过的 ``挂载点名称 -> LoraSpec 列表`` 映射。

    Raises:
        ValueError: 传入结构、挂载点名、LoRA 名称或强度不合法。
    """
    if not isinstance(raw_loras, dict):
        raise ValueError("参数 loras 必须是对象（按挂载点名称映射到 LoRA 列表）")
    if not loras_map and raw_loras:
        raise ValueError("当前工作流未声明任何 LoRA 挂载点")

    remote_set = set(remote_names) if remote_names is not None else None
    resolved: dict[str, list[LoraSpec]] = {}

    for slot_name, raw_items in raw_loras.items():
        if not isinstance(slot_name, str) or slot_name not in loras_map:
            available = ", ".join(sorted(loras_map)) or "无"
            raise ValueError(f"未知的 LoRA 挂载点 {slot_name!r}，可选: {available}")
        if not isinstance(raw_items, list):
            raise ValueError(f"LoRA 挂载点 {slot_name} 的值必须是列表")

        mapping = loras_map[slot_name]
        node = graph[mapping.node]
        clip_ok = supports_clip(node)
        specs: list[LoraSpec] = []

        for index, item in enumerate(raw_items, start=1):
            if not isinstance(item, dict):
                raise ValueError(f"LoRA 挂载点 {slot_name} 第 {index} 项必须是对象")
            extra = set(item) - _ALLOWED_SPEC_KEYS
            if extra:
                bad = ", ".join(sorted(extra))
                raise ValueError(
                    f"LoRA 挂载点 {slot_name} 第 {index} 项包含未知字段: {bad}"
                )
            lora_name = item.get("name")
            if not isinstance(lora_name, str) or not lora_name.strip():
                raise ValueError(
                    f"LoRA 挂载点 {slot_name} 第 {index} 项缺少有效的 name"
                )
            if not is_lora_allowed(lora_name, mapping.allow):
                raise ValueError(
                    f"LoRA {lora_name!r} 不在挂载点 {slot_name} 的允许范围内"
                )
            if remote_set is not None and lora_name not in remote_set:
                raise ValueError(f"ComfyUI 远端不存在 LoRA {lora_name!r}")

            meta = metadata_map.get(lora_name)
            if "strength" in item and item["strength"] is not None:
                strength = _parse_number(
                    item["strength"],
                    f"LoRA 挂载点 {slot_name} 第 {index} 项的 strength",
                )
            elif meta is not None and meta.default_strength is not None:
                strength = meta.default_strength
            else:
                strength = 1.0

            strength_clip: float | None = None
            if "strength_clip" in item and item["strength_clip"] is not None:
                if not clip_ok:
                    raise ValueError(
                        f"LoRA 挂载点 {slot_name} 的目标节点不支持 strength_clip"
                    )
                strength_clip = _parse_number(
                    item["strength_clip"],
                    f"LoRA 挂载点 {slot_name} 第 {index} 项的 strength_clip",
                )

            specs.append(
                LoraSpec(
                    name=lora_name,
                    strength=strength,
                    strength_clip=strength_clip,
                )
            )
        resolved[slot_name] = specs

    return resolved


def has_non_empty_lora_items(raw_loras: Any) -> bool:
    """判断传入的原始 loras 参数中是否包含至少一条 LoRA 项。

    Args:
        raw_loras: 原始 ``loras`` 参数。

    Returns:
        包含非空列表项时为 True。
    """
    if not isinstance(raw_loras, dict):
        return False
    return any(isinstance(v, list) and len(v) > 0 for v in raw_loras.values())


def apply_loras(
    loras_map: Mapping[str, LoraMapping],
    graph: dict[str, Any],
    selections: Mapping[str, Sequence[LoraSpec]],
) -> None:
    """把已校验的 LoRA 选择写入本次执行专用的工作流图副本。

    Args:
        loras_map: 契约声明的 LoRA 映射表。
        graph: 本次执行专用的工作流副本。
        selections: 挂载点名称到 LoRA 列表的映射；未出现的挂载点保留原图默认。
    """
    for slot_name, specs in selections.items():
        mapping = loras_map[slot_name]
        node_id = mapping.node
        node = graph[node_id]
        class_type = node["class_type"]

        if class_type == RGTHREE_POWER_LORA:
            _apply_rgthree(node, specs)
        elif class_type == LORA_LOADER_MODEL_ONLY:
            _apply_chain_loader(graph, node_id, specs, with_clip=False)
        elif class_type == LORA_LOADER:
            _apply_chain_loader(graph, node_id, specs, with_clip=True)
        else:
            raise ValueError(f"不支持的 LoRA 节点类型: {class_type}")

        logger.debug(
            f"[ComfyUI] 应用 LoRA 挂载点 {slot_name} ({node_id}) <- {len(specs)} 项"
        )


def _apply_rgthree(node: dict[str, Any], specs: Sequence[LoraSpec]) -> None:
    inputs = node["inputs"]
    old_keys = [key for key in inputs if _RGTHREE_SLOT_RE.match(key)]
    for key in old_keys:
        del inputs[key]

    has_clip = supports_clip(node)
    for index, spec in enumerate(specs, start=1):
        slot: dict[str, Any] = {
            "on": True,
            "lora": spec.name,
            "strength": spec.strength,
        }
        if has_clip and spec.strength_clip is not None:
            slot["strengthTwo"] = spec.strength_clip
        inputs[f"lora_{index}"] = slot


def _apply_chain_loader(
    graph: dict[str, Any],
    node_id: str,
    specs: Sequence[LoraSpec],
    *,
    with_clip: bool,
) -> None:
    node = graph[node_id]
    inputs = node["inputs"]
    upstream_model = inputs["model"]
    upstream_clip = inputs["clip"] if with_clip else None

    if not specs:
        _rewire_outputs(graph, node_id, 0, upstream_model)
        if with_clip:
            _rewire_outputs(graph, node_id, 1, upstream_clip)
        del graph[node_id]
        return

    _write_single_loader(inputs, specs[0], with_clip=with_clip)
    if len(specs) == 1:
        return

    prev_id = node_id
    created_ids: set[str] = set()
    for index, spec in enumerate(specs[1:], start=2):
        new_id = _next_clone_id(graph, node_id, index)
        clone_inputs: dict[str, Any] = {
            "model": [prev_id, 0],
            "lora_name": spec.name,
            "strength_model": spec.strength,
        }
        if with_clip:
            clone_inputs["clip"] = [prev_id, 1]
            clone_inputs["strength_clip"] = (
                spec.strength_clip
                if spec.strength_clip is not None
                else spec.strength
            )
        graph[new_id] = {
            "class_type": node["class_type"],
            "inputs": clone_inputs,
        }
        if "_meta" in node:
            graph[new_id]["_meta"] = dict(node["_meta"])
        created_ids.add(new_id)
        prev_id = new_id

    _rewire_outputs(graph, node_id, 0, [prev_id, 0], skip_nodes=created_ids)
    if with_clip:
        _rewire_outputs(graph, node_id, 1, [prev_id, 1], skip_nodes=created_ids)


def _write_single_loader(
    inputs: dict[str, Any],
    spec: LoraSpec,
    *,
    with_clip: bool,
) -> None:
    inputs["lora_name"] = spec.name
    inputs["strength_model"] = spec.strength
    if with_clip:
        inputs["strength_clip"] = (
            spec.strength_clip if spec.strength_clip is not None else spec.strength
        )


def _rewire_outputs(
    graph: dict[str, Any],
    source_id: str,
    slot_index: int,
    replacement: Any,
    *,
    skip_nodes: set[str] | None = None,
) -> None:
    skipped = skip_nodes or set()
    for nid, node in graph.items():
        if nid == source_id or nid in skipped or not isinstance(node, dict):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        for field, value in list(inputs.items()):
            if (
                isinstance(value, list)
                and len(value) == 2
                and str(value[0]) == source_id
                and value[1] == slot_index
            ):
                inputs[field] = list(replacement)


def _next_clone_id(graph: dict[str, Any], base_id: str, index: int) -> str:
    candidate = f"{base_id}__lora_{index}"
    suffix = index
    while candidate in graph:
        suffix += 1
        candidate = f"{base_id}__lora_{suffix}"
    return candidate


def _normalize_path(value: str) -> str:
    return value.replace("\\", "/")


def _parse_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} 必须是数字")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{label} 必须是有限数字")
    return number
