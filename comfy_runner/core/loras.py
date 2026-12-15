"""LoRA 节点适配、允许范围过滤、执行图写入与按需查询。"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from fnmatch import fnmatchcase
from typing import Any

from astrbot.api import logger

from ..infra.sqlite import LoraMetadata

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
LORA_QUERY_DETAIL_LIMIT = 30
_RGTHREE_SLOT_RE = re.compile(r"^lora_(\d+)$")
_ALLOWED_SPEC_KEYS = frozenset({"name", "strength", "strength_clip"})


@dataclass(frozen=True, slots=True)
class LoraMapping:
    """一个 LoRA 挂载点到工作流节点的显式映射。"""

    name: str
    description: str
    node: str
    allow: tuple[str, ...] = ()

    @property
    def target(self) -> str:
        """挂载点目标节点的显示写法。"""
        return self.node


@dataclass(frozen=True, slots=True)
class LoraSpec:
    """单条已校验待写入工作流的 LoRA 配置。"""

    name: str
    strength: float
    strength_clip: float | None = None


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
            if not _is_link(inputs.get("model")):
                errors.append(
                    f"{label}: LoRA 映射 {mapping.name} 的节点 {mapping.node} "
                    "缺少上游 model 连线"
                )
            if class_type == LORA_LOADER and not _is_link(inputs.get("clip")):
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


def filter_allowed_loras(
    remote_names: Sequence[str],
    allow: tuple[str, ...],
) -> list[str]:
    """按挂载点允许规则过滤远端 LoRA 列表。

    Args:
        remote_names: ComfyUI 返回的全部 LoRA 名称。
        allow: 允许规则列表。

    Returns:
        通过过滤的 LoRA 名称列表。
    """
    return [name for name in remote_names if is_lora_allowed(name, allow)]


def query_slot_loras(
    remote_names: Sequence[str],
    metadata_map: Mapping[str, LoraMetadata],
    allow: tuple[str, ...],
    query: str,
) -> dict[str, Any]:
    """按关键词筛选单个挂载点可用的 LoRA 并拼接全局元数据。

    Args:
        remote_names: ComfyUI 实时返回的全部 LoRA 名称。
        metadata_map: 全局 LoRA 元数据映射。
        allow: 该挂载点的允许规则。
        query: 搜索关键词，为空或 ``*`` 时列出全部允许项。

    Returns:
        包含总数、命中项与是否精简的结构化字典。
    """
    allowed = filter_allowed_loras(remote_names, allow)
    cleaned_query = query.strip()
    tokens = (
        []
        if cleaned_query in ("", "*")
        else [token.lower() for token in cleaned_query.split() if token]
    )

    matched: list[tuple[str, LoraMetadata | None]] = []
    for name in allowed:
        meta = metadata_map.get(name)
        if _matches_query(name, meta, tokens):
            matched.append((name, meta))

    compact = len(matched) > LORA_QUERY_DETAIL_LIMIT
    items: list[dict[str, Any]] = []
    for name, meta in matched:
        entry: dict[str, Any] = {"name": name}
        if meta is not None and meta.description:
            entry["description"] = meta.description
        if not compact and meta is not None:
            if meta.trigger_words:
                entry["trigger_words"] = list(meta.trigger_words)
            if meta.default_strength is not None:
                entry["default_strength"] = meta.default_strength
        items.append(entry)

    result: dict[str, Any] = {
        "total_allowed": len(allowed),
        "matched": len(matched),
        "items": items,
    }
    if compact:
        result["detail_omitted"] = True
        result["hint"] = (
            f"命中超过 {LORA_QUERY_DETAIL_LIMIT} 条，已省略触发词与推荐强度；"
            "请缩小 lora_query 关键词查看详情"
        )
    return result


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


def _is_link(value: Any) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 2
        and isinstance(value[0], str)
        and isinstance(value[1], int)
        and not isinstance(value[1], bool)
    )


def _normalize_path(value: str) -> str:
    return value.replace("\\", "/")


def _matches_query(
    name: str,
    meta: LoraMetadata | None,
    tokens: Sequence[str],
) -> bool:
    if not tokens:
        return True
    parts = [name.lower()]
    if meta is not None:
        if meta.description:
            parts.append(meta.description.lower())
        parts.extend(word.lower() for word in meta.trigger_words)
    haystack = " ".join(parts)
    return all(token in haystack for token in tokens)


def _parse_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} 必须是数字")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{label} 必须是有限数字")
    return number
