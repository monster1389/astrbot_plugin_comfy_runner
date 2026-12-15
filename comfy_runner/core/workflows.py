"""工作流与工具契约：扫描、Schema/语义/远端校验、图填参与产物提取。"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any

from astrbot.api import logger
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError

from ..infra.comfy import ArtifactRef, OutputError, artifact_ref, ensure_success
from ..infra.config import CONTRACT_SUFFIX, WORKFLOW_SUFFIX

SCHEMA_RELATIVE_PATH = Path("schemas") / "tool-contract-v1.schema.json"
JSON_TYPES = {
    "string": "string",
    "integer": "integer",
    "number": "number",
    "boolean": "boolean",
    "image": "string",
    "video": "string",
    "audio": "string",
    "file": "string",
}
TEXT_OUTPUT_TYPE = "text"
FILE_OUTPUT_TYPES = frozenset({"image", "video", "audio", "file"})
REFERENCE_HINT = (
    "取值可以是 attachment 或 attachment:N"
    "（该类型第 N 个附件，本条消息的排在引用消息前面）、"
    "task:<任务ID> 或 task:<任务ID>:N（引用已有任务的产物），"
    "也可以是本地绝对路径、file:// URI 或 http(s) 链接"
)
NUMERIC_MARKERS = frozenset({"INT", "FLOAT", "BOOLEAN"})
DECLARED_MARKERS = NUMERIC_MARKERS | {"STRING", "COMBO"}
_DATE_PLACEHOLDER_RE = re.compile(r"%date(?::([^%]*))?%")
_DATE_TOKEN_RE = re.compile(r"yyyy|yy|MM|M|dd|d|HH|H|hh|h|mm|m|ss|s")


class ContractError(ValueError):
    """工具契约不合法，消息面向管理员。"""


@dataclass(frozen=True, slots=True)
class ParameterMapping:
    """一个参数（可见或隐藏）到工作流节点输入字段的映射。"""

    name: str
    type: str
    description: str
    required: bool
    visible: bool
    node: str
    field: str
    enum: tuple[Any, ...] = ()
    min_length: int | None = None
    max_length: int | None = None
    minimum: float | None = None
    maximum: float | None = None
    value_template: str | None = None

    @property
    def target(self) -> str:
        """参数映射目标的显示写法。"""
        return f"{self.node}.{self.field}"

    @property
    def is_reference(self) -> bool:
        """是否是需要上传附件的文件类参数。"""
        return self.type in FILE_OUTPUT_TYPES


@dataclass(frozen=True, slots=True)
class OutputMapping:
    """一个正式产物到工作流输出字段的映射。"""

    name: str
    type: str
    node: str
    field: str

    @property
    def target(self) -> str:
        """输出映射目标的显示写法。"""
        return f"{self.node}.{self.field}"


@dataclass(frozen=True, slots=True)
class ToolContract:
    """一个工作流的完整工具契约。"""

    path: Path
    version: int
    name: str
    description: str
    model_visible: bool
    inputs: dict[str, ParameterMapping]
    outputs: dict[str, OutputMapping]

    @property
    def workflow_path(self) -> Path:
        """配对的工作流文件路径。"""
        stem = self.path.name[: -len(CONTRACT_SUFFIX)]
        return self.path.with_name(f"{stem}{WORKFLOW_SUFFIX}")


def load_contract_schema(plugin_dir: Path) -> dict[str, Any]:
    """读取契约 Schema 文件。

    Args:
        plugin_dir: 插件根目录。

    Returns:
        Schema 字典。

    Raises:
        ContractError: 文件缺失或不是合法 JSON 对象。
    """
    path = plugin_dir / SCHEMA_RELATIVE_PATH
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ContractError(f"读取契约 Schema 失败: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError(f"契约 Schema 不是合法 JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ContractError(f"契约 Schema 顶层必须是对象: {path}")
    return data


def load_contract(path: Path, schema: dict[str, Any]) -> ToolContract:
    """读取一个契约文件并做单文件 Schema 校验。

    Args:
        path: 契约文件路径。
        schema: 契约 Schema。

    Returns:
        契约对象。

    Raises:
        ContractError: 文件不可读、不是合法 JSON 对象或不符合 Schema。
    """
    label = path.name
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ContractError(f"{label}: 无法读取文件: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError(f"{label}: 不是合法 JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ContractError(f"{label}: 顶层必须是对象")
    return parse_contract_data(path, data, schema)


def parse_contract_data(
    path: Path,
    data: Any,
    schema: dict[str, Any],
) -> ToolContract:
    """对内存里的契约数据做单文件 Schema 校验并构造契约对象。

    Args:
        path: 契约文件路径，决定错误前缀与配对工作流。
        data: 已解析的契约数据。
        schema: 契约 Schema。

    Returns:
        契约对象。

    Raises:
        ContractError: 顶层不是对象或不符合 Schema。
    """
    label = path.name
    if not isinstance(data, dict):
        raise ContractError(f"{label}: 顶层必须是对象")

    errors = sorted(
        Draft202012Validator(schema).iter_errors(data),
        key=lambda error: str(error.json_path),
    )
    if errors:
        detail = "\n".join(
            f"{label}: {_schema_error_location(error)} {error.message}"
            for error in errors
        )
        raise ContractError(detail)

    return _build_contract(path, data)


def validate_workflow_data(data: Any, label: str) -> dict[str, Any]:
    """校验一份工作流图的顶层与节点结构。

    Args:
        data: 已解析的工作流数据。
        label: 出现在错误里的文件名。

    Returns:
        同一份工作流数据。

    Raises:
        ContractError: 顶层不是对象、是画布格式、为空或节点结构不符。
    """
    if not isinstance(data, dict):
        raise ContractError(f"{label}: 工作流顶层必须是 JSON 对象")
    if "nodes" in data and isinstance(data.get("nodes"), list):
        raise ContractError(
            f"{label}: 检测到 ComfyUI 画布格式，"
            "请在 ComfyUI 中使用 Save (API Format) 导出"
        )
    if not data:
        raise ContractError(f"{label}: 工作流不能为空")
    for node_id, node in data.items():
        if (
            not isinstance(node, dict)
            or not isinstance(node.get("class_type"), str)
            or not node["class_type"].strip()
            or not isinstance(node.get("inputs"), dict)
        ):
            raise ContractError(
                f"{label}: 节点 {node_id} 缺少 class_type 或 inputs，"
                "请在 ComfyUI 中使用 Save (API Format) 导出"
            )
    return data


def read_workflow(path: Path) -> dict[str, Any]:
    """读取工作流文件。

    Args:
        path: 工作流文件路径。

    Returns:
        工作流图。

    Raises:
        ContractError: 文件缺失、不可读或不是 JSON 对象。
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ContractError(f"缺少配对工作流 {path.name}") from exc
    except OSError as exc:
        raise ContractError(f"无法读取工作流 {path.name}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError(f"工作流 {path.name} 不是合法 JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ContractError(f"工作流 {path.name} 顶层必须是对象")
    return data


def validate_contract(contract: ToolContract) -> list[str]:
    """检查单文件 Schema 之外的语义约束。

    Args:
        contract: 已通过单文件 Schema 校验的契约。

    Returns:
        面向管理员的问题描述；为空表示契约可用。
    """
    label = contract.path.name
    errors = _limit_errors(contract, label)
    errors.extend(_visibility_errors(contract, label))

    try:
        graph = read_workflow(contract.workflow_path)
    except ContractError as exc:
        return errors + [f"{label}: {exc}"]

    errors.extend(graph_target_errors(contract, graph, label))
    return errors


def graph_target_errors(
    contract: ToolContract,
    graph: dict[str, Any],
    label: str,
) -> list[str]:
    """检查契约映射在给定工作流图上是否成立，不读工作流文件。

    Args:
        contract: 工具契约。
        graph: 工作流图。
        label: 出现在错误里的文件名。

    Returns:
        面向管理员的问题描述；为空表示映射成立。
    """
    errors = input_target_errors(contract, graph, label)
    errors.extend(_output_target_errors(contract, graph, label))
    errors.extend(_optional_value_errors(contract, graph, label))
    return errors


def remote_target_errors(
    contract: ToolContract,
    graph: dict[str, Any],
    node_defs: dict[str, dict[str, Any]],
    failures: dict[str, str],
) -> list[str]:
    """用 ComfyUI 节点定义核对参数与产物映射的目标字段。

    Args:
        contract: 工具契约。
        graph: 配对的工作流图。
        node_defs: 取到定义的节点类型到 ``/object_info`` 条目的映射。
        failures: 取不到定义的节点类型到失败原因的映射。

    Returns:
        面向管理员的问题描述；为空表示远端核对通过。
    """
    label = contract.path.name
    errors: list[str] = []
    for parameter in contract.inputs.values():
        class_type, definition, problem = _remote_definition(
            graph,
            parameter.node,
            node_defs,
            failures,
        )
        if problem is not None:
            errors.append(f"{label}: 参数 {parameter.name} {problem}")
            continue
        if parameter.field not in _declared_fields(definition):
            errors.append(
                f"{label}: 参数 {parameter.name} 的字段 {parameter.target} "
                f"不在节点类型 {class_type} 的输入中"
            )
            continue
        marker = _scalar_marker(_field_spec(definition, parameter.field))
        if parameter.is_reference and marker in NUMERIC_MARKERS:
            errors.append(
                f"{label}: 参数 {parameter.name} 是文件类参数，"
                f"但目标字段 {parameter.target} 的值类型是 {marker}"
            )

    for output in contract.outputs.values():
        class_type, definition, problem = _remote_definition(
            graph,
            output.node,
            node_defs,
            failures,
        )
        if problem is not None:
            errors.append(f"{label}: 产物 {output.name} {problem}")
            continue
        if definition.get("output_node") is not True:
            errors.append(
                f"{label}: 产物 {output.name} 的节点类型 {class_type} 不是输出节点"
            )
    return errors


def build_parameter_schema(
    contract: ToolContract,
    defaults: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """生成给模型看的参数 Schema。

    Args:
        contract: 工具契约。
        defaults: 参数名到工作流原值的映射；只对这里的参数写 ``default``。

    Returns:
        根对象为 ``type: object`` 且带 ``additionalProperties: false`` 的 Schema；
        只含模型可见的参数。
    """
    shown = defaults or {}
    properties: dict[str, Any] = {}
    required: list[str] = []
    for name in sorted(contract.inputs):
        parameter = contract.inputs[name]
        if not parameter.visible:
            continue
        schema = _parameter_schema(parameter)
        if name in shown:
            schema["default"] = shown[name]
        properties[name] = schema
        if parameter.required:
            required.append(name)

    return {
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": False,
    }


def contract_view(
    contract: ToolContract,
    graph: dict[str, Any],
) -> dict[str, Any]:
    """生成给模型看的契约视图。

    Args:
        contract: 工具契约。
        graph: 配对的工作流图，提供可选参数的工作流原值。

    Returns:
        只含名称、说明、参数 Schema 与产物类型的字典。
    """
    return {
        "name": contract.name,
        "description": contract.description,
        "parameters": build_parameter_schema(
            contract,
            parameter_defaults(contract, graph),
        ),
        "outputs": {
            name: {"type": contract.outputs[name].type}
            for name in sorted(contract.outputs)
        },
    }


def parameter_defaults(
    contract: ToolContract,
    graph: dict[str, Any],
) -> dict[str, Any]:
    """取出可省略参数在工作流里的原值。

    必填参数不会被省略，文件类参数的原理值是 ComfyUI input 目录里的文件名，
    两者都不展示；目标是连线的字段没有值可展示。

    Args:
        contract: 工具契约。
        graph: 配对的工作流图。

    Returns:
        可省略且能展示原值的参数名到工作流原值的映射。

    Raises:
        ContractError: 参数的目标节点或字段在本次读取的工作流里不存在。
    """
    label = contract.path.name
    defaults: dict[str, Any] = {}
    for name in sorted(contract.inputs):
        parameter = contract.inputs[name]
        if parameter.required or not parameter.visible or parameter.is_reference:
            continue
        node = graph.get(parameter.node)
        if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
            raise ContractError(
                f"{label}: 参数 {name} 的目标节点 {parameter.node} 不存在"
            )
        inputs = node["inputs"]
        if parameter.field not in inputs:
            raise ContractError(
                f"{label}: 参数 {name} 的目标字段 {parameter.target} 不存在"
            )
        value = inputs[parameter.field]
        if is_link_value(value):
            continue
        defaults[name] = value
    return defaults


def validate_arguments(contract: ToolContract, arguments: dict[str, Any]) -> None:
    """按生成的参数 Schema 校验一次调用的实参。

    Args:
        contract: 工具契约。
        arguments: 调用给出的参数。

    Raises:
        ContractError: 缺少必填参数、出现未声明参数或取值不合法。
    """
    validator = Draft202012Validator(build_parameter_schema(contract))
    problems = [
        _argument_error(error, contract) for error in validator.iter_errors(arguments)
    ]
    if problems:
        raise ContractError("\n".join(problems))


def validate_parameter_value(parameter: ParameterMapping, value: Any) -> None:
    """按单个参数的 Schema 校验输入值。

    Args:
        parameter: 参数映射定义。
        value: 待校验的实参值。

    Raises:
        ContractError: 取值不符合参数类型或约束。
    """
    validator = Draft202012Validator(_parameter_schema(parameter))
    problems = [
        f"参数 {parameter.name} 取值不合法: {error.message}"
        for error in validator.iter_errors(value)
    ]
    if problems:
        raise ContractError("\n".join(problems))


def _build_contract(path: Path, data: dict[str, Any]) -> ToolContract:
    inputs = {
        name: ParameterMapping(
            name=name,
            type=spec["type"],
            description=spec["description"],
            required=bool(spec.get("required", False)),
            visible=bool(spec.get("visible", True)),
            node=str(spec["target"]["node"]),
            field=str(spec["target"]["field"]),
            enum=tuple(spec.get("enum", ())),
            min_length=spec.get("minLength"),
            max_length=spec.get("maxLength"),
            minimum=spec.get("minimum"),
            maximum=spec.get("maximum"),
            value_template=spec.get("value_template"),
        )
        for name, spec in data["inputs"].items()
    }
    outputs = {
        name: OutputMapping(
            name=name,
            type=spec["type"],
            node=str(spec["target"]["node"]),
            field=str(spec["target"]["field"]),
        )
        for name, spec in data["outputs"].items()
    }
    return ToolContract(
        path=path,
        version=data["version"],
        name=data["name"],
        description=data["description"],
        model_visible=data["model_visible"],
        inputs=inputs,
        outputs=outputs,
    )


def _schema_error_location(error: ValidationError) -> str:
    location = str(error.json_path)
    if location in ("", "$"):
        return "顶层"
    return location[2:] if location.startswith("$.") else location


def _argument_error(error: ValidationError, contract: ToolContract) -> str:
    if error.validator == "required":
        missing = [name for name in error.validator_value if name not in error.instance]
        detail = f"缺少必填参数: {', '.join(missing)}"
        hints = [name for name in missing if contract.inputs[name].is_reference]
        if hints:
            detail = f"{detail}（{', '.join(hints)} 的 {REFERENCE_HINT}）"
        return detail
    if error.validator == "additionalProperties":
        allowed = set(error.schema.get("properties", {}))
        extra = [name for name in error.instance if name not in allowed]
        return f"出现未声明参数: {', '.join(extra)}"
    name = next(iter(error.absolute_path), "")
    return f"参数 {name} 取值不合法: {error.message}"


def _limit_errors(contract: ToolContract, label: str) -> list[str]:
    errors: list[str] = []
    for name in sorted(contract.inputs):
        parameter = contract.inputs[name]
        if (
            parameter.min_length is not None
            and parameter.max_length is not None
            and parameter.max_length < parameter.min_length
        ):
            errors.append(f"{label}: 参数 {name} 的 maxLength 小于 minLength")
        if (
            parameter.minimum is not None
            and parameter.maximum is not None
            and parameter.maximum < parameter.minimum
        ):
            errors.append(f"{label}: 参数 {name} 的 maximum 小于 minimum")
        errors.extend(_enum_errors(parameter, label))
    return errors


def _enum_errors(parameter: ParameterMapping, label: str) -> list[str]:
    errors: list[str] = []
    for value in parameter.enum:
        if parameter.type == "string" and isinstance(value, str):
            too_short = (
                parameter.min_length is not None and len(value) < parameter.min_length
            )
            too_long = (
                parameter.max_length is not None and len(value) > parameter.max_length
            )
            if too_short or too_long:
                errors.append(
                    f"{label}: 参数 {parameter.name} 的枚举值 {value} 超出长度范围"
                )
        elif parameter.type in ("integer", "number") and isinstance(value, int | float):
            too_small = parameter.minimum is not None and value < parameter.minimum
            too_large = parameter.maximum is not None and value > parameter.maximum
            if too_small or too_large:
                errors.append(
                    f"{label}: 参数 {parameter.name} 的枚举值 {value} 超出取值范围"
                )
    return errors


def input_target_errors(
    contract: ToolContract,
    graph: dict[str, Any],
    label: str,
) -> list[str]:
    """检查参数映射在当前工作流里是否成立。

    目标字段可以是连线：提供值就替成常量，省略就保持连线；但必填参数不能
    落在连线上，因为没有原值可回退。

    Args:
        contract: 工具契约。
        graph: 工作流图。
        label: 出现在错误里的文件名。

    Returns:
        面向管理员的问题描述；为空表示映射成立。
    """
    errors: list[str] = []
    for name in sorted(contract.inputs):
        parameter = contract.inputs[name]
        node = graph.get(parameter.node)
        if node is None:
            errors.append(f"{label}: 参数 {name} 的目标节点 {parameter.node} 不存在")
            continue
        if not isinstance(node, dict):
            errors.append(
                f"{label}: 参数 {name} 的目标节点 {parameter.node} 不是节点对象"
            )
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            errors.append(
                f"{label}: 参数 {name} 的目标节点 {parameter.node} 没有 inputs 对象"
            )
            continue
        if parameter.field not in inputs:
            errors.append(f"{label}: 参数 {name} 的目标字段 {parameter.target} 不存在")
            continue
        if is_link_value(inputs[parameter.field]) and parameter.required:
            errors.append(
                f"{label}: 参数 {name} 是必填参数，但目标字段 {parameter.target} "
                "是连线，省略时没有原值可用"
            )
    return errors


def _output_target_errors(
    contract: ToolContract,
    graph: dict[str, Any],
    label: str,
) -> list[str]:
    errors: list[str] = []
    for name in sorted(contract.outputs):
        output = contract.outputs[name]
        if not isinstance(graph.get(output.node), dict):
            errors.append(f"{label}: 产物 {name} 的输出节点 {output.node} 不存在")
    return errors


def _optional_value_errors(
    contract: ToolContract,
    graph: dict[str, Any],
    label: str,
) -> list[str]:
    errors: list[str] = []
    for name in sorted(contract.inputs):
        parameter = contract.inputs[name]
        if parameter.required:
            continue
        node = graph.get(parameter.node)
        if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
            continue
        inputs = node["inputs"]
        if parameter.field not in inputs:
            continue
        value = inputs[parameter.field]
        if is_link_value(value):
            continue
        validator = Draft202012Validator(_parameter_schema(parameter))
        for error in validator.iter_errors(value):
            errors.append(
                f"{label}: 参数 {name} 的工作流原值不满足契约: {error.message}"
            )
    return errors


def value_template_error(template: str) -> str | None:
    """校验隐藏参数的时间模板占位符语法。

    Args:
        template: 待校验的值模板。

    Returns:
        错误原因；合法时为 None。
    """
    for match in _DATE_PLACEHOLDER_RE.finditer(template):
        fmt = match.group(1)
        if fmt is None:
            continue
        if fmt == "":
            return "存在空日期格式 %date:%"
        if not _DATE_TOKEN_RE.search(fmt):
            return f"日期格式 {fmt!r} 不包含有效日期标记"
    return None


def expand_value_template(template: str, now: datetime | None = None) -> str:
    """展开值模板里的 ComfyUI 日期占位符。

    Args:
        template: 含 ``%date:...%`` 或 ``%date%`` 的值模板。
        now: 基准本地时间；省略时取当前时间。

    Returns:
        展开后的字符串。

    Raises:
        ContractError: 模板里包含空的或无效的日期占位符。
    """
    problem = value_template_error(template)
    if problem is not None:
        raise ContractError(f"value_template 不合法: {problem}")
    current = now or datetime.now()
    hour_12 = current.hour % 12 or 12
    tokens = {
        "yyyy": f"{current:%Y}",
        "yy": f"{current:%y}",
        "MM": f"{current:%m}",
        "M": str(current.month),
        "dd": f"{current:%d}",
        "d": str(current.day),
        "HH": f"{current:%H}",
        "H": str(current.hour),
        "hh": f"{hour_12:02d}",
        "h": str(hour_12),
        "mm": f"{current:%M}",
        "m": str(current.minute),
        "ss": f"{current:%S}",
        "s": str(current.second),
    }
    return _DATE_PLACEHOLDER_RE.sub(
        lambda match: _DATE_TOKEN_RE.sub(
            lambda item: tokens[item.group(0)],
            "yyyy-MM-dd" if match.group(1) is None else match.group(1),
        ),
        template,
    )


def _visibility_errors(contract: ToolContract, label: str) -> list[str]:
    errors: list[str] = []
    for name in sorted(contract.inputs):
        parameter = contract.inputs[name]
        if not parameter.visible and parameter.required:
            errors.append(
                f"{label}: 参数 {name} 对模型不可见，不能声明为必填"
            )
        if parameter.value_template is None:
            continue
        if parameter.visible:
            errors.append(
                f"{label}: 参数 {name} 对模型可见，不能声明 value_template"
            )
            continue
        if parameter.type != "string":
            errors.append(
                f"{label}: 参数 {name} 类型不是 string，不能声明 value_template"
            )
            continue
        problem = value_template_error(parameter.value_template)
        if problem is not None:
            errors.append(
                f"{label}: 参数 {name} 的 value_template 不合法: {problem}"
            )
    return errors


def _parameter_schema(parameter: ParameterMapping) -> dict[str, Any]:
    description = parameter.description
    if parameter.is_reference:
        description = f"{description}。{REFERENCE_HINT}"
    schema: dict[str, Any] = {
        "type": JSON_TYPES[parameter.type],
        "description": description,
    }
    if parameter.enum:
        schema["enum"] = list(parameter.enum)
    if parameter.min_length is not None:
        schema["minLength"] = parameter.min_length
    if parameter.max_length is not None:
        schema["maxLength"] = parameter.max_length
    if parameter.minimum is not None:
        schema["minimum"] = parameter.minimum
    if parameter.maximum is not None:
        schema["maximum"] = parameter.maximum
    return schema


def _remote_definition(
    graph: dict[str, Any],
    node_id: str,
    node_defs: dict[str, dict[str, Any]],
    failures: dict[str, str],
) -> tuple[str, dict[str, Any], str | None]:
    node = graph.get(node_id)
    if not isinstance(node, dict):
        return "", {}, f"的目标节点 {node_id} 不是节点对象"
    class_type = str(node.get("class_type"))
    problem = failures.get(class_type)
    if problem is not None:
        return class_type, {}, f"的节点类型 {class_type} 无法核对: {problem}"
    definition = node_defs.get(class_type)
    if definition is None:
        return class_type, {}, f"的节点类型 {class_type} 不存在"
    return class_type, definition, None


def _declared_fields(definition: dict[str, Any]) -> set[str]:
    declared: set[str] = set()
    for section in ("required", "optional"):
        fields = definition.get("input", {}).get(section, {})
        if isinstance(fields, dict):
            declared.update(str(name) for name in fields)
    return declared


def _field_spec(definition: dict[str, Any], field: str) -> Any:
    for section in ("required", "optional"):
        fields = definition.get("input", {}).get(section, {})
        if isinstance(fields, dict) and field in fields:
            return fields[field]
    return None


def _scalar_marker(spec: Any) -> str | None:
    if not isinstance(spec, list) or not spec:
        return None
    head = spec[0]
    return head if isinstance(head, str) and head in DECLARED_MARKERS else None


def is_link_value(value: Any) -> bool:
    """判断一个节点输入值是不是指向其他节点输出的连线。

    Args:
        value: 工作流节点里的输入值。

    Returns:
        形如 ``[节点 ID, 输出序号]`` 时返回 True。
    """
    return (
        isinstance(value, list)
        and len(value) == 2
        and isinstance(value[0], str)
        and isinstance(value[1], int)
        and not isinstance(value[1], bool)
    )

@dataclass(frozen=True, slots=True)
class ContractReport:
    """一个契约文件的检查结果。"""

    path: Path
    contract: ToolContract | None
    errors: tuple[str, ...]

    @property
    def ok(self) -> bool:
        """没有任何问题时为 True。"""
        return not self.errors

    @property
    def model_visible(self) -> bool:
        """契约可用且声明对模型可见时为 True。"""
        return self.contract is not None and self.contract.model_visible


def discover_contracts(workflow_dir: Path) -> list[Path]:
    """列出目录里的全部契约文件。

    Args:
        workflow_dir: 工作流目录。

    Returns:
        按文件名排序的契约路径；目录不存在时为空列表。
    """
    if not workflow_dir.exists():
        return []
    return sorted(workflow_dir.glob(f"*{CONTRACT_SUFFIX}"))


def inspect_contracts(workflow_dir: Path, plugin_dir: Path) -> list[ContractReport]:
    """检查全部契约。

    Args:
        workflow_dir: 工作流目录。
        plugin_dir: 插件根目录，用于定位契约 Schema。

    Returns:
        每个契约文件的检查结果。

    Raises:
        ContractError: 契约 Schema 文件本身不可用。
    """
    schema = load_contract_schema(plugin_dir)
    reports: list[ContractReport] = []
    for path in discover_contracts(workflow_dir):
        try:
            contract = load_contract(path, schema)
        except ContractError as exc:
            problems = tuple(str(exc).splitlines())
            reports.append(ContractReport(path, None, problems))
            continue
        reports.append(
            ContractReport(path, contract, tuple(validate_contract(contract))),
        )
    return _with_name_errors(reports)


def load_contracts(workflow_dir: Path, plugin_dir: Path) -> list[ToolContract]:
    """构建全部合法的契约集合。

    Args:
        workflow_dir: 工作流目录。
        plugin_dir: 插件根目录。

    Returns:
        按工具名排序的契约列表；没有契约时为空列表。

    Raises:
        ContractError: 任一契约文件不符合格式、语义不成立或名称重复。
    """
    reports = inspect_contracts(workflow_dir, plugin_dir)
    blocking = [report for report in reports if not report.ok]
    if blocking:
        detail = "\n".join(error for report in blocking for error in report.errors)
        raise ContractError(f"工具契约不合法:\n{detail}")

    contracts = [
        report.contract for report in reports if report.contract is not None
    ]
    contracts.sort(key=lambda contract: contract.name)
    return contracts


def _with_name_errors(reports: list[ContractReport]) -> list[ContractReport]:
    grouped: dict[str, list[ContractReport]] = {}
    for report in reports:
        contract = report.contract
        if contract is None:
            continue
        grouped.setdefault(contract.name, []).append(report)

    duplicates: dict[Path, str] = {}
    for name in sorted(grouped):
        group = grouped[name]
        if len(group) < 2:
            continue
        for report in group:
            others = [item.path.name for item in group if item.path != report.path]
            duplicates[report.path] = (
                f"{report.path.name}: 工具名 {name} 与 {', '.join(others)} 重复"
            )

    if not duplicates:
        return reports
    return [
        replace(report, errors=report.errors + (duplicates[report.path],))
        if report.path in duplicates
        else report
        for report in reports
    ]

@dataclass(frozen=True, slots=True)
class FileArtifact:
    """一个待按需拉取的文件类正式产物。"""

    output: str
    type: str
    ref: ArtifactRef

    @property
    def suffix(self) -> str:
        """产物文件的扩展名。"""
        return Path(self.ref.filename).suffix

    @property
    def filename(self) -> str:
        """产物在 ComfyUI 里的原文件名。"""
        return Path(self.ref.filename).name


@dataclass(frozen=True, slots=True)
class TextArtifact:
    """一个从执行结果直接取到的文本正式产物。"""

    output: str
    text: str


Artifact = FileArtifact | TextArtifact


@dataclass(frozen=True, slots=True)
class ExecutionResult:
    """一次执行的产物集合。"""

    prompt_id: str
    artifacts: tuple[Artifact, ...]

def extract_execution_result(
    contract: ToolContract,
    prompt_id: str,
    entry: dict[str, Any],
) -> ExecutionResult:
    """从 ComfyUI ``history`` 条目里提取并校验全部正式产物。

    Args:
        contract: 工具契约。
        prompt_id: 任务 ID。
        entry: ``history`` 里的任务结果。

    Returns:
        结构化的产物元数据集合。

    Raises:
        ExecutionFailed: 执行状态为失败。
        ExecutionUnknown: 执行状态不完整。
        OutputError: 声明的产物缺失、为空或结构不符。
    """
    artifacts: list[Artifact] = []
    for output, mapping, index, value in declared_outputs(contract, entry):
        if mapping.type == TEXT_OUTPUT_TYPE:
            if not isinstance(value, str) or not value:
                raise OutputError(f"产物 {output} 的第 {index} 项不是文本")
            artifacts.append(TextArtifact(output=output, text=value))
            continue
        ref = artifact_ref(value)
        if ref is None:
            raise OutputError(f"产物 {output} 的第 {index} 项不是可下载的产物")
        artifacts.append(
            FileArtifact(output=output, type=mapping.type, ref=ref)
        )
    return ExecutionResult(prompt_id=prompt_id, artifacts=tuple(artifacts))


def apply_arguments(
    contract: ToolContract,
    graph: dict[str, Any],
    arguments: dict[str, Any],
) -> None:
    """只覆盖本次显式提供的参数。

    Args:
        contract: 工具契约。
        graph: 本次执行专用的工作流副本。
        arguments: 本次调用显式提供的参数。
    """
    for name, value in arguments.items():
        parameter = contract.inputs[name]
        graph[parameter.node]["inputs"][parameter.field] = value
        logger.debug(f"[ComfyUI] 覆盖 {parameter.target} <- {name}")


def declared_outputs(
    contract: ToolContract,
    entry: dict[str, Any],
) -> list[tuple[str, OutputMapping, int, Any]]:
    """从执行结果里取出全部正式产物的原始条目。

    Args:
        contract: 工具契约。
        entry: ``history`` 里的任务结果。

    Returns:
        产物名、输出映射、项序号与原始条目，同一字段内保持 ComfyUI
        返回顺序，不同输出映射按产物名排序。

    Raises:
        ExecutionFailed: 执行状态为失败。
        ExecutionUnknown: 执行状态不完整。
        OutputError: 声明的产物缺失或为空。
    """
    ensure_success(entry)

    outputs = entry.get("outputs")
    if not isinstance(outputs, dict):
        raise OutputError("执行结果缺少 outputs")

    items: list[tuple[str, OutputMapping, int, Any]] = []
    for name in sorted(contract.outputs):
        mapping = contract.outputs[name]
        node_output = outputs.get(mapping.node)
        if not isinstance(node_output, dict):
            raise OutputError(f"产物 {name} 的输出节点 {mapping.node} 没有结果")

        values = node_output.get(mapping.field)
        if not isinstance(values, list) or not values:
            raise OutputError(f"产物 {name} 的字段 {mapping.target} 没有内容")

        for index, value in enumerate(values, start=1):
            items.append((name, mapping, index, value))
    return items
