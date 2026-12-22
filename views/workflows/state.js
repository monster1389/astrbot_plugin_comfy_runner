/**
 * 工作流与 LoRA 视图的状态与纯数据转换。
 *
 * 负责工具契约与表单草稿之间的无损转换、所见即所得默认值比对、
 * 节点字段智能推断、实时本地校验提示以及模型公开视图的本地预览构建。
 */

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const TOOL_NAME_MAX_LENGTH = 64;
const TOOL_NAME_PREFIX = "comfy_";
const DEFAULT_INPUT_TYPE = "string";
const DEFAULT_OUTPUT_TYPE = "image";
const ENUM_TYPES = new Set(["string", "integer", "number"]);
const TEXT_TYPES = new Set(["string"]);
const NUMBER_TYPES = new Set(["integer", "number"]);
const REFERENCE_TYPES = new Set(["image", "video", "audio", "file"]);
const DATE_PLACEHOLDER_RE = /%date(?::([^%]*))?%/g;
const DATE_TOKEN_RE = /(?:yyyy|yy|MM|M|dd|d|HH|H|hh|h|mm|m|ss|s)/;

export const OUTPUT_NODE_DEFAULTS = {
  SaveImage: { type: "image", field: "images", key: "image" },
  PreviewImage: { type: "image", field: "images", key: "image" },
  SaveAnimatedWEBP: { type: "image", field: "images", key: "image" },
  SaveVideo: { type: "video", field: "images", key: "video" },
  VHS_VideoCombine: { type: "video", field: "gifs", key: "video" },
  SaveAudio: { type: "audio", field: "audio", key: "audio" },
  SaveAudioMP3: { type: "audio", field: "audio", key: "audio" },
  SaveAudioFLAC: { type: "audio", field: "audio", key: "audio" },
};

const LOADER_FIELD_HINTS = {
  LoadImage: { image: "image" },
  LoadImageMask: { image: "image" },
  VHS_LoadVideo: { video: "video" },
  LoadVideo: { file: "video", video: "video" },
  LoadAudio: { audio: "audio" },
};

export const REMOTE_TYPE_MAP = {
  INT: "integer",
  FLOAT: "number",
  BOOLEAN: "boolean",
  STRING: "string",
  COMBO: "string",
  IMAGE: "image",
  VIDEO: "video",
  AUDIO: "audio",
};

const JSON_TYPES = {
  string: "string",
  integer: "integer",
  number: "number",
  boolean: "boolean",
  image: "string",
  video: "string",
  audio: "string",
  file: "string",
};

/**
 * 由工作流文件名推出合法的工具名。
 *
 * @param {string} stem 工作流文件名去掉 `.json` 的部分。
 * @returns {string} 符合 `^[a-z][a-z0-9_]{0,63}$` 的工具名。
 */
export function suggestToolName(stem) {
  const normalized = String(stem ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefixed = /^[a-z]/.test(normalized)
    ? normalized
    : `${TOOL_NAME_PREFIX}${normalized}`;
  const clipped = prefixed
    .slice(0, TOOL_NAME_MAX_LENGTH)
    .replace(/_+$/, "");
  return TOOL_NAME_PATTERN.test(clipped) ? clipped : "comfy";
}

/**
 * 由字段名推出合法且不重复的蛇形标识符。
 *
 * @param {string} rawName 原始字段名或预设名。
 * @param {Iterable<string>} usedNames 已被占用的名称集合。
 * @param {string} fallback 无法规范化时的兜底前缀。
 * @returns {string} 合法且不重复的标识符。
 */
export function suggestUniqueKey(rawName, usedNames, fallback = "param") {
  let base = String(rawName ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(base)) {
    base = base ? `${fallback}_${base}` : fallback;
  }
  base = base.slice(0, 56).replace(/_+$/, "") || fallback;
  const taken = new Set(usedNames);
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base}_${seq}`)) {
    seq += 1;
  }
  return `${base}_${seq}`;
}

/**
 * 查找节点字段在工作流里的原始常量值。
 *
 * @param {Array<object>} nodes 工作流节点列表。
 * @param {string} nodeId 节点 ID。
 * @param {string} fieldName 字段名。
 * @returns {{ exists: boolean, value: unknown }} 原始值查找结果。
 */
export function findOriginalFieldValue(nodes, nodeId, fieldName) {
  const list = Array.isArray(nodes) ? nodes : [];
  const node = list.find((item) => String(item.id) === String(nodeId));
  if (!node) return { exists: false, value: undefined };
  const field = (node.fields ?? []).find((item) => item.name === fieldName);
  if (!field || field.is_link) return { exists: false, value: undefined };
  return { exists: true, value: field.value };
}

/**
 * 把默认值转成表单可编辑的字符串。
 *
 * @param {unknown} value 默认值或原值。
 * @param {string} type 参数类型。
 * @returns {string} 表单文本。
 */
export function formatDefaultEditable(value, type) {
  if (value === undefined || value === null) return "";
  if (type === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * 按参数类型把编辑框文本解析成契约默认值。
 *
 * @param {string} text 表单文本。
 * @param {string} type 参数类型。
 * @returns {unknown} 解析后的默认值。
 */
export function castDefaultValue(text, type) {
  if (type === "string") return String(text ?? "");
  if (type === "boolean") return String(text) === "true";
  if (NUMBER_TYPES.has(type)) {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return "";
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : trimmed;
  }
  return text;
}

/**
 * 判断编辑框当前值是否与工作流原值等价。
 *
 * @param {string} text 表单文本。
 * @param {unknown} origValue 工作流原值。
 * @param {string} type 参数类型。
 * @returns {boolean} 等价时为 true。
 */
export function isSameAsOriginal(text, origValue, type) {
  if (type === "string") {
    return String(text ?? "") === String(origValue ?? "");
  }
  if (type === "boolean") {
    return (String(text) === "true") === Boolean(origValue);
  }
  if (NUMBER_TYPES.has(type)) {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return false;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed === Number(origValue);
  }
  return false;
}

/**
 * 判断该参数行是否配置了任意高级约束。
 *
 * @param {object} row 参数草稿行。
 * @returns {boolean} 是否存在约束。
 */
export function hasInputConstraints(row) {
  if (!row) return false;
  return Boolean(
    String(row.enumText ?? "").trim() ||
      String(row.minLength ?? "").trim() ||
      String(row.maxLength ?? "").trim() ||
      String(row.minimum ?? "").trim() ||
      String(row.maximum ?? "").trim(),
  );
}

/**
 * 判断参数类型是否支持在契约里覆盖默认值。
 *
 * @param {string} type 参数类型。
 * @returns {boolean} 非文件引用类返回 true。
 */
export function supportsDefaultValue(type) {
  return !REFERENCE_TYPES.has(type);
}

/**
 * 为没有配套契约的工作流生成初始契约。
 *
 * @param {string} stem 工作流文件名去掉 `.json` 的部分。
 * @param {Array<object>} nodes 后端给出的节点列表。
 * @returns {object} 初始契约。
 */
export function createDraftContract(stem, nodes) {
  return {
    version: 1,
    name: suggestToolName(stem),
    description: "",
    model_visible: false,
    inputs: {},
    outputs: defaultOutputs(nodes),
  };
}

/**
 * 把一份契约转成表单编辑用的草稿。
 *
 * @param {object|null} rawContract 后端返回的契约；缺失时按无契约处理。
 * @param {string} stem 工作流文件名去掉 `.json` 的部分。
 * @param {Array<object>} nodes 后端给出的节点列表。
 * @returns {object} 含 `inputs`、`outputs`、`loras` 数组的草稿。
 */
export function contractToDraft(rawContract, stem, nodes) {
  const source =
    rawContract && typeof rawContract === "object"
      ? rawContract
      : createDraftContract(stem, nodes);
  return {
    name: source.name ?? suggestToolName(stem),
    description: source.description ?? "",
    model_visible: Boolean(source.model_visible),
    inputs: inputRows(source.inputs, nodes),
    outputs: outputRows(source.outputs),
    loras: loraRows(source.loras),
  };
}

/**
 * 把草稿序列化成稳定快照字符串，用于对比是否有未保存更改。
 *
 * @param {object|null} draft 表单草稿。
 * @returns {string} 快照字符串。
 */
export function draftSnapshot(draft) {
  if (!draft) return "";
  return JSON.stringify(draft);
}

/**
 * 把表单草稿转成契约对象（严格校验空名与重名）。
 *
 * @param {object} draft 表单草稿。
 * @returns {object} 符合契约 Schema 的对象。
 */
export function draftToContract(draft) {
  const errors = [];
  const inputs = collectNamedEntries(draft.inputs, "参数", inputSpec, errors);
  const outputs = collectNamedEntries(
    draft.outputs,
    "输出",
    (row) => ({
      type: row.type ?? DEFAULT_OUTPUT_TYPE,
      target: targetOf(row),
    }),
    errors,
  );
  const loras = collectNamedEntries(
    draft.loras ?? [],
    "LoRA 挂载点",
    loraSpec,
    errors,
  );
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  const result = {
    version: 1,
    name: String(draft.name ?? "").trim(),
    description: String(draft.description ?? "").trim(),
    model_visible: Boolean(draft.model_visible),
    inputs,
    outputs,
  };
  if (Object.keys(loras).length > 0) {
    result.loras = loras;
  }
  return result;
}

/**
 * 安全生成 JSON 源码展示用的对象，草稿存在空名或重名时不抛错。
 *
 * @param {object} draft 表单草稿。
 * @returns {{ contract: object, warnings: Array<string> }} 契约对象与非阻断提醒。
 */
export function draftToSafeObject(draft) {
  const warnings = [];
  const inputs = {};
  const outputs = {};

  for (const [index, row] of (draft?.inputs ?? []).entries()) {
    let key = String(row.key ?? "").trim();
    if (!key) {
      key = `__unnamed_input_${index + 1}`;
      warnings.push(`第 ${index + 1} 个参数未填写名称（源码中暂以占位名展示）`);
    } else if (Object.hasOwn(inputs, key)) {
      warnings.push(`参数名「${key}」重复`);
      key = `${key}__dup_${index + 1}`;
    }
    inputs[key] = inputSpec(row);
  }

  for (const [index, row] of (draft?.outputs ?? []).entries()) {
    let key = String(row.key ?? "").trim();
    if (!key) {
      key = `__unnamed_output_${index + 1}`;
      warnings.push(`第 ${index + 1} 个输出未填写名称（源码中暂以占位名展示）`);
    } else if (Object.hasOwn(outputs, key)) {
      warnings.push(`输出名「${key}」重复`);
      key = `${key}__dup_${index + 1}`;
    }
    outputs[key] = {
      type: row.type ?? DEFAULT_OUTPUT_TYPE,
      target: targetOf(row),
    };
  }

  const loras = {};
  for (const [index, row] of (draft?.loras ?? []).entries()) {
    let key = String(row.key ?? "").trim();
    if (!key) {
      key = `__unnamed_lora_${index + 1}`;
      warnings.push(`第 ${index + 1} 个 LoRA 挂载点未填写名称（源码中暂以占位名展示）`);
    } else if (Object.hasOwn(loras, key)) {
      warnings.push(`LoRA 挂载点名「${key}」重复`);
      key = `${key}__dup_${index + 1}`;
    }
    loras[key] = loraSpec(row);
  }

  const contract = {
    version: 1,
    name: String(draft?.name ?? "").trim(),
    description: String(draft?.description ?? "").trim(),
    model_visible: Boolean(draft?.model_visible),
    inputs,
    outputs,
  };
  if (Object.keys(loras).length > 0) {
    contract.loras = loras;
  }
  return {
    contract,
    warnings,
  };
}

/**
 * 校验字符串里的 `%date:...%` 占位符语法。
 *
 * @param {string} template 待校验字符串。
 * @returns {string|null} 错误信息或 null。
 */
export function dateTemplateError(template) {
  for (const match of String(template ?? "").matchAll(DATE_PLACEHOLDER_RE)) {
    const fmt = match[1];
    if (fmt === undefined) continue;
    if (fmt === "") return "存在空日期格式 %date:%";
    if (!DATE_TOKEN_RE.test(fmt)) return `日期格式 "${fmt}" 不包含有效日期标记`;
  }
  return null;
}

/**
 * 在本地做即时基础校验，返回可直接定位到表单行的问题列表。
 *
 * @param {object} draft 表单草稿。
 * @param {Array<object>} nodes 工作流节点列表。
 * @returns {Array<{ message: string, target?: { kind: string, index?: number, field?: string } }>} 问题列表。
 */
export function collectLocalDraftIssues(draft, nodes) {
  const issues = [];
  if (!draft) return issues;
  const name = String(draft.name ?? "").trim();
  if (!TOOL_NAME_PATTERN.test(name)) {
    issues.push({
      message: "工具名称需以小写字母开头，仅含小写字母、数字与下划线（最长 64 字符）",
      target: { kind: "basic", field: "name" },
    });
  }
  if (!String(draft.description ?? "").trim()) {
    issues.push({
      message: "请填写工具描述，帮助模型理解何时调用该工作流工具",
      target: { kind: "basic", field: "description" },
    });
  }

  const nodeMap = new Map((nodes ?? []).map((n) => [String(n.id), n]));
  const inputKeys = new Set();

  for (const [index, row] of (draft.inputs ?? []).entries()) {
    const key = String(row.key ?? "").trim();
    const label = key ? `参数「${key}」` : `第 ${index + 1} 个参数`;
    if (!key) {
      issues.push({
        message: `第 ${index + 1} 个参数未填写名称`,
        target: { kind: "input", index, field: "key" },
      });
    } else if (!TOOL_NAME_PATTERN.test(key)) {
      issues.push({
        message: `${label} 名称不合法，需以小写字母开头且仅含小写字母、数字和下划线`,
        target: { kind: "input", index, field: "key" },
      });
    } else if (inputKeys.has(key)) {
      issues.push({
        message: `参数名「${key}」重复`,
        target: { kind: "input", index, field: "key" },
      });
    } else {
      inputKeys.add(key);
    }

    if (!String(row.description ?? "").trim()) {
      issues.push({
        message: `${label} 未填写参数描述`,
        target: { kind: "input", index, field: "description" },
      });
    }

    if (row.hasDefault && supportsDefaultValue(row.type)) {
      if (row.type === "string") {
        const problem = dateTemplateError(row.defaultText);
        if (problem) {
          issues.push({
            message: `${label} 的默认值日期占位符不合法：${problem}`,
            target: { kind: "input", index, field: "defaultText" },
          });
        }
      } else if (NUMBER_TYPES.has(row.type)) {
        const trimmed = String(row.defaultText ?? "").trim();
        const num = Number(trimmed);
        if (!trimmed || !Number.isFinite(num) || (row.type === "integer" && !Number.isInteger(num))) {
          issues.push({
            message: `${label} 的默认值必须是合法的 ${row.type === "integer" ? "整数" : "数字"}`,
            target: { kind: "input", index, field: "defaultText" },
          });
        }
      }
    }

    const nodeId = String(row.node ?? "").trim();
    const fieldName = String(row.field ?? "").trim();
    if (!nodeId || !fieldName) {
      issues.push({
        message: `${label} 尚未选择映射节点与字段`,
        target: { kind: "input", index, field: nodeId ? "field" : "node" },
      });
    } else if (nodeMap.size > 0) {
      const node = nodeMap.get(nodeId);
      if (!node) {
        issues.push({
          message: `${label} 映射的节点 ${nodeId} 在工作流中不存在`,
          target: { kind: "input", index, field: "node" },
        });
      } else {
        const field = (node.fields ?? []).find((f) => f.name === fieldName);
        if (!field) {
          issues.push({
            message: `${label} 映射的字段 ${nodeId}.${fieldName} 在节点中不存在`,
            target: { kind: "input", index, field: "field" },
          });
        } else if (field.is_link) {
          issues.push({
            message: `${label} 映射的 ${nodeId}.${fieldName} 是节点连线，不能直接作为输入参数`,
            target: { kind: "input", index, field: "field" },
          });
        }
      }
    }
  }

  const outputKeys = new Set();
  if (!draft.outputs || draft.outputs.length === 0) {
    issues.push({
      message: "至少需要配置一条输出映射，否则无法交付产物",
      target: { kind: "output", index: -1 },
    });
  }
  for (const [index, row] of (draft.outputs ?? []).entries()) {
    const key = String(row.key ?? "").trim();
    const label = key ? `输出「${key}」` : `第 ${index + 1} 个输出`;
    if (!key) {
      issues.push({
        message: `第 ${index + 1} 个输出未填写名称`,
        target: { kind: "output", index, field: "key" },
      });
    } else if (!TOOL_NAME_PATTERN.test(key)) {
      issues.push({
        message: `${label} 名称不合法，需以小写字母开头且仅含小写字母、数字和下划线`,
        target: { kind: "output", index, field: "key" },
      });
    } else if (outputKeys.has(key)) {
      issues.push({
        message: `输出名「${key}」重复`,
        target: { kind: "output", index, field: "key" },
      });
    } else {
      outputKeys.add(key);
    }

    const nodeId = String(row.node ?? "").trim();
    const fieldName = String(row.field ?? "").trim();
    if (!nodeId || !fieldName) {
      issues.push({
        message: `${label} 尚未填写完整映射节点与字段`,
        target: { kind: "output", index, field: nodeId ? "field" : "node" },
      });
    } else if (nodeMap.size > 0 && !nodeMap.has(nodeId)) {
      issues.push({
        message: `${label} 映射的节点 ${nodeId} 在工作流中不存在`,
        target: { kind: "output", index, field: "node" },
      });
    }
  }

  const loraKeys = new Set();
  const loraNodes = new Set();
  for (const [index, row] of (draft.loras ?? []).entries()) {
    const key = String(row.key ?? "").trim();
    const label = key ? `LoRA 映射「${key}」` : `第 ${index + 1} 个 LoRA 映射`;
    if (!key) {
      issues.push({
        message: `第 ${index + 1} 个 LoRA 映射未填写挂载点名`,
        target: { kind: "lora", index, field: "key" },
      });
    } else if (!TOOL_NAME_PATTERN.test(key)) {
      issues.push({
        message: `${label} 名称不合法，需以小写字母开头且仅含小写字母、数字和下划线`,
        target: { kind: "lora", index, field: "key" },
      });
    } else if (loraKeys.has(key)) {
      issues.push({
        message: `LoRA 挂载点名「${key}」重复`,
        target: { kind: "lora", index, field: "key" },
      });
    } else {
      loraKeys.add(key);
    }

    if (!String(row.description ?? "").trim()) {
      issues.push({
        message: `${label} 缺少用途说明`,
        target: { kind: "lora", index, field: "description" },
      });
    }

    const nodeId = String(row.node ?? "").trim();
    if (!nodeId) {
      issues.push({
        message: `${label} 尚未选择目标节点`,
        target: { kind: "lora", index, field: "node" },
      });
    } else if (loraNodes.has(nodeId)) {
      issues.push({
        message: `${label} 与其他挂载点重复绑定了节点 ${nodeId}`,
        target: { kind: "lora", index, field: "node" },
      });
    } else {
      loraNodes.add(nodeId);
      const targetNode = nodeMap.get(nodeId);
      if (nodeMap.size > 0 && !targetNode) {
        issues.push({
          message: `${label} 映射的节点 ${nodeId} 在工作流中不存在`,
          target: { kind: "lora", index, field: "node" },
        });
      } else if (targetNode && !targetNode.lora_supported) {
        issues.push({
          message: `${label} 目标节点 ${nodeId} 不是受支持的 LoRA 加载器`,
          target: { kind: "lora", index, field: "node" },
        });
      }
    }
  }

  return issues;
}

/**
 * 基于当前草稿生成本地模型公开视图预览。
 *
 * @param {object} draft 表单草稿。
 * @param {Array<object>} nodes 工作流节点列表。
 * @returns {object} 包含名称、描述、参数 Schema 及隐藏参数清单的对象。
 */
export function buildInspectPreview(draft, nodes = []) {
  const properties = {};
  const required = [];
  const visibleRows = [];
  const hiddenKeys = [];

  for (const row of draft?.inputs ?? []) {
    const key = String(row.key ?? "").trim();
    if (!key) continue;
    if (!row.visible) {
      hiddenKeys.push(key);
      continue;
    }
    const spec = inputSpec(row);
    const prop = {
      type: JSON_TYPES[spec.type] ?? "string",
      description: REFERENCE_TYPES.has(spec.type)
        ? `${spec.description}${spec.description ? "。" : ""}传文件引用（附件、路径、file:// 或链接）`
        : spec.description,
    };
    if (spec.enum) prop.enum = spec.enum;
    if (spec.minLength !== undefined) prop.minLength = spec.minLength;
    if (spec.maxLength !== undefined) prop.maxLength = spec.maxLength;
    if (spec.minimum !== undefined) prop.minimum = spec.minimum;
    if (spec.maximum !== undefined) prop.maximum = spec.maximum;
    if (!spec.required && !REFERENCE_TYPES.has(spec.type)) {
      if (Object.hasOwn(spec, "default")) {
        prop.default = spec.default;
      } else {
        const orig = findOriginalFieldValue(nodes, row.node, row.field);
        if (orig.exists) prop.default = orig.value;
      }
    }
    properties[key] = prop;
    if (spec.required) required.push(key);
    visibleRows.push({
      key,
      type: spec.type,
      required: Boolean(spec.required),
      description: spec.description,
      defaultValue: Object.hasOwn(prop, "default") ? JSON.stringify(prop.default) : "",
      constraints: summarizeConstraints(spec),
    });
  }

  const parameters = {
    type: "object",
    properties,
  };
  if (required.length > 0) {
    parameters.required = required;
  }

  return {
    name: String(draft?.name ?? "").trim(),
    description: String(draft?.description ?? "").trim(),
    model_visible: Boolean(draft?.model_visible),
    parameters,
    visibleRows,
    hiddenKeys,
    outputs: (draft?.outputs ?? []).map((o) => ({
      key: String(o.key ?? "").trim(),
      type: o.type ?? DEFAULT_OUTPUT_TYPE,
      node: String(o.node ?? "").trim(),
      field: String(o.field ?? "").trim(),
    })),
    loras: (draft?.loras ?? [])
      .map((row) => ({
        key: String(row.key ?? "").trim(),
        description: String(row.description ?? "").trim(),
        node: String(row.node ?? "").trim(),
      }))
      .filter((row) => row.key),
  };
}

/**
 * 从节点字段与远端节点定义推断一条新参数草稿行。
 *
 * @param {object} node 工作流节点。
 * @param {object} field 节点字段对象。
 * @param {Array<object>} existingInputs 当前已有参数行。
 * @returns {object} 预填好的参数草稿行。
 */
export function buildInputRowFromField(node, field, existingInputs) {
  const used = (existingInputs ?? []).map((r) => String(r.key ?? "").trim()).filter(Boolean);
  const remote = node?.remote?.fields?.[field.name] ?? null;
  const inferredType = inferInputType(node, field, remote);
  const row = {
    key: suggestUniqueKey(field.name, used, "param"),
    type: inferredType,
    description: "",
    visible: true,
    required: false,
    node: String(node.id),
    field: String(field.name),
    enumText: "",
    minLength: "",
    maxLength: "",
    minimum: "",
    maximum: "",
    hasDefault: false,
    defaultText:
      supportsDefaultValue(inferredType) && !field.is_link
        ? formatDefaultEditable(field.value, inferredType)
        : "",
  };
  if (remote) {
    if (Array.isArray(remote.enum) && remote.enum.length > 0) {
      row.enumText = remote.enum.map((v) => String(v)).join("\n");
    }
    if (row.type === "integer" || row.type === "number") {
      row.minimum = editableLimit(remote.minimum);
      row.maximum = editableLimit(remote.maximum);
    }
  }
  return row;
}

/**
 * 从工作流节点推断一条新输出映射行。
 *
 * @param {object} node 工作流节点。
 * @param {Array<object>} existingOutputs 当前已有输出行。
 * @returns {object} 预填好的输出映射草稿行。
 */
export function buildOutputRowFromNode(node, existingOutputs) {
  const used = (existingOutputs ?? []).map((r) => String(r.key ?? "").trim()).filter(Boolean);
  const preset = OUTPUT_NODE_DEFAULTS[node?.class_type];
  const type = preset?.type ?? DEFAULT_OUTPUT_TYPE;
  const field = preset?.field ?? "images";
  const baseKey = preset?.key ?? "output";
  return {
    key: suggestUniqueKey(baseKey, used, "output"),
    type,
    node: String(node.id),
    field,
  };
}

/**
 * 把节点字段的取值格式化成一行可读文字。
 *
 * @param {object|null} fieldObj 节点字段。
 * @returns {string} 格式化后的原值说明。
 */
export function formatOriginalValue(fieldObj) {
  if (!fieldObj || typeof fieldObj !== "object") return "";
  if (fieldObj.is_link) {
    const link = Array.isArray(fieldObj.link) ? fieldObj.link : [];
    return `连线 [${link.map((part) => String(part)).join(", ")}]`;
  }
  return `原值: ${JSON.stringify(fieldObj.value ?? null)}`;
}

/**
 * 把节点字段的纯值格式化为紧凑预览字符串（不含前缀）。
 *
 * @param {object|null} fieldObj 节点字段对象。
 * @returns {string} 值文本。
 */
export function formatRawValue(fieldObj) {
  if (!fieldObj || typeof fieldObj !== "object") return "";
  if (fieldObj.is_link) {
    const link = Array.isArray(fieldObj.link) ? fieldObj.link : [];
    return `[${link.map((part) => String(part)).join(", ")}]`;
  }
  return JSON.stringify(fieldObj.value ?? null);
}

/**
 * 推断节点字段对应的参数类型。
 *
 * @param {object} node 节点对象。
 * @param {object} field 字段对象。
 * @param {object|null} remote 远端字段定义。
 * @returns {string} 契约参数类型。
 */
export function inferInputType(node, field, remote) {
  const loaderType = LOADER_FIELD_HINTS[node?.class_type]?.[field?.name];
  if (loaderType) return loaderType;
  if (remote?.suggested_type) {
    const mapped = REMOTE_TYPE_MAP[String(remote.suggested_type).toUpperCase()];
    if (mapped) return mapped;
  }
  const value = field?.value;
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return DEFAULT_INPUT_TYPE;
}

/**
 * 汇总单个参数的约束描述，用于折叠区标题和预览表格展示。
 *
 * @param {object} spec 契约参数条目。
 * @returns {string} 简洁约束摘要。
 */
export function summarizeConstraints(spec) {
  const parts = [];
  if (Array.isArray(spec.enum) && spec.enum.length > 0) {
    parts.push(`枚举 ${spec.enum.length} 项`);
  }
  if (spec.minLength !== undefined || spec.maxLength !== undefined) {
    parts.push(`长度 ${spec.minLength ?? 0}..${spec.maxLength ?? "∞"}`);
  }
  if (spec.minimum !== undefined || spec.maximum !== undefined) {
    parts.push(`范围 ${spec.minimum ?? "-∞"}..${spec.maximum ?? "∞"}`);
  }
  return parts.join(" · ");
}

/**
 * 汇总草稿行的约束摘要。
 *
 * @param {object} row 参数草稿行。
 * @returns {string} 简洁约束摘要。
 */
export function summarizeRowConstraints(row) {
  return summarizeConstraints(inputSpec(row));
}

function collectNamedEntries(rows, kindLabel, buildSpec, errors) {
  const entries = {};
  for (const [index, row] of (rows ?? []).entries()) {
    const key = String(row.key ?? "").trim();
    if (!key) {
      errors.push(`第 ${index + 1} 个${kindLabel}未填写名称`);
      continue;
    }
    if (Object.hasOwn(entries, key)) {
      errors.push(`${kindLabel}名「${key}」重复`);
      continue;
    }
    entries[key] = buildSpec(row);
  }
  return entries;
}

function defaultOutputs(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const saver = list.find((node) => OUTPUT_NODE_DEFAULTS[node?.class_type]);
  if (saver) {
    const preset = OUTPUT_NODE_DEFAULTS[saver.class_type];
    return {
      [preset.key]: {
        type: preset.type,
        target: { node: saver.id, field: preset.field },
      },
    };
  }
  const first = list[0];
  return {
    output: {
      type: DEFAULT_OUTPUT_TYPE,
      target: { node: first ? String(first.id) : "", field: "" },
    },
  };
}

function inputRows(inputs, nodes) {
  if (!inputs || typeof inputs !== "object") return [];
  return Object.entries(inputs).map(([key, spec]) => {
    const target = spec?.target ?? {};
    const type = spec?.type ?? DEFAULT_INPUT_TYPE;
    const node = target.node ?? "";
    const field = target.field ?? "";
    const hasExplicitDefault =
      supportsDefaultValue(type) &&
      Object.hasOwn(spec ?? {}, "default") &&
      spec.default !== undefined &&
      spec.default !== null;
    const orig = findOriginalFieldValue(nodes, node, field);
    return {
      key,
      type,
      description: spec?.description ?? "",
      visible: spec?.visible ?? true,
      required: Boolean(spec?.required),
      node,
      field,
      enumText: Array.isArray(spec?.enum) ? spec.enum.map(String).join("\n") : "",
      minLength: editableLimit(spec?.minLength),
      maxLength: editableLimit(spec?.maxLength),
      minimum: editableLimit(spec?.minimum),
      maximum: editableLimit(spec?.maximum),
      hasDefault: hasExplicitDefault,
      defaultText: hasExplicitDefault
        ? formatDefaultEditable(spec.default, type)
        : supportsDefaultValue(type) && orig.exists
          ? formatDefaultEditable(orig.value, type)
          : "",
    };
  });
}

function outputRows(outputs) {
  if (!outputs || typeof outputs !== "object") return [];
  return Object.entries(outputs).map(([key, spec]) => {
    const target = spec?.target ?? {};
    return {
      key,
      type: spec?.type ?? DEFAULT_OUTPUT_TYPE,
      node: target.node ?? "",
      field: target.field ?? "",
    };
  });
}

function editableLimit(value) {
  return value === undefined || value === null ? "" : String(value);
}

function inputSpec(row) {
  const type = row.type ?? DEFAULT_INPUT_TYPE;
  const spec = {
    type,
    description: String(row.description ?? "").trim(),
  };
  if (!row.visible) spec.visible = false;
  if (row.visible && row.required) spec.required = true;
  if (row.visible) {
    if (ENUM_TYPES.has(type)) {
      const values = parseEnumText(row.enumText, type);
      if (values.length) spec.enum = values;
    }
    if (TEXT_TYPES.has(type)) {
      assignLimit(spec, "minLength", row.minLength);
      assignLimit(spec, "maxLength", row.maxLength);
    }
    if (NUMBER_TYPES.has(type)) {
      assignLimit(spec, "minimum", row.minimum);
      assignLimit(spec, "maximum", row.maximum);
    }
  }
  if (row.hasDefault && supportsDefaultValue(type)) {
    spec.default = castDefaultValue(row.defaultText, type);
  }
  spec.target = targetOf(row);
  return spec;
}

function targetOf(row) {
  return {
    node: String(row.node ?? "").trim(),
    field: String(row.field ?? "").trim(),
  };
}

function parseEnumText(text, type) {
  return String(text ?? "")
    .split(/[\n,]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => castEnumValue(part, type));
}

function castEnumValue(text, type) {
  if (!NUMBER_TYPES.has(type)) return text;
  const value = Number(text);
  return Number.isFinite(value) ? value : text;
}

function assignLimit(spec, name, raw) {
  const text = String(raw ?? "").trim();
  if (!text) return;
  const value = Number(text);
  spec[name] = Number.isFinite(value) ? value : text;
}

export function newInputRow() {
  return {
    key: "",
    type: DEFAULT_INPUT_TYPE,
    description: "",
    visible: true,
    required: false,
    node: "",
    field: "",
    enumText: "",
    minLength: "",
    maxLength: "",
    minimum: "",
    maximum: "",
    hasDefault: false,
    defaultText: "",
  };
}

export function newOutputRow() {
  return { key: "", type: DEFAULT_OUTPUT_TYPE, node: "", field: "images" };
}

export function newLoraRow(nodeId = "") {
  return {
    key: "",
    description: "",
    node: String(nodeId ?? ""),
    allowText: "",
  };
}

export function mergeValidationItems(localIssues, errors) {
  const items = [];
  const seen = new Set();
  for (const issue of localIssues ?? []) {
    if (!seen.has(issue.message)) {
      seen.add(issue.message);
      items.push({ message: issue.message, target: issue.target, source: "本地" });
    }
  }
  for (const msg of errors ?? []) {
    if (!seen.has(msg)) {
      seen.add(msg);
      items.push({ message: msg, target: inferTargetFromMessage(msg), source: "校验" });
    }
  }
  return items;
}

function inferTargetFromMessage(message) {
  const paramMatch = /参数\s+([a-z0-9_]+)/.exec(message);
  if (paramMatch) return { kind: "inputKey", key: paramMatch[1] };
  const outputMatch = /输出\s+([a-z0-9_]+)/.exec(message);
  if (outputMatch) return { kind: "outputKey", key: outputMatch[1] };
  const loraMatch = /LoRA\s*映射\s+([a-z0-9_]+)/.exec(message);
  if (loraMatch) return { kind: "loraKey", key: loraMatch[1] };
  return null;
}

export function parseLoraCatalogItems(items) {
  return (items ?? []).map((item) => ({
    name: String(item.name ?? ""),
    existsRemote: Boolean(item.exists_remote),
    description: String(item.description ?? ""),
    triggerText:
      typeof item.trigger_words === "string"
        ? item.trigger_words
        : Array.isArray(item.trigger_words)
          ? item.trigger_words.join(", ")
          : "",
    strengthText:
      item.default_strength === null || item.default_strength === undefined
        ? ""
        : String(item.default_strength),
  }));
}

export function isLoraConfigured(item) {
  if (!item) return false;
  return Boolean(
    String(item.description ?? "").trim() ||
      String(item.triggerText ?? "").trim() ||
      String(item.strengthText ?? "").trim(),
  );
}

export function loraItemSnapshot(item) {
  if (!item) return "";
  return JSON.stringify({
    description: String(item.description ?? ""),
    triggerText: String(item.triggerText ?? ""),
    strengthText: String(item.strengthText ?? ""),
  });
}

export function filterLoraItems(
  items,
  query,
  statusFilter = "all",
  remoteAvailable = true,
) {
  const q = String(query ?? "").trim().toLowerCase();
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (statusFilter === "configured" && !isLoraConfigured(item)) return false;
    if (statusFilter === "unconfigured" && isLoraConfigured(item)) return false;
    if (statusFilter === "missing" && (!remoteAvailable || item.existsRemote)) {
      return false;
    }
    if (!q) return true;
    return [item.name, item.description, item.triggerText]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });
}

export function serializeLoraCatalogItems(items) {
  const payloadItems = [];
  for (const item of items ?? []) {
    const strengthRaw = String(item.strengthText ?? "").trim();
    let defaultStrength = null;
    if (strengthRaw !== "") {
      const parsed = Number(strengthRaw);
      if (!Number.isFinite(parsed)) {
        return {
          error: `LoRA ${item.name} 的推荐强度必须是有效数字`,
          items: null,
        };
      }
      defaultStrength = parsed;
    }
    const triggerWords = String(item.triggerText ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .trim();
    payloadItems.push({
      name: item.name,
      description: String(item.description ?? "").trim(),
      trigger_words: triggerWords,
      default_strength: defaultStrength,
    });
  }
  return { error: "", items: payloadItems };
}

function loraRows(loras) {
  if (!loras || typeof loras !== "object") return [];
  return Object.entries(loras).map(([key, spec]) => ({
    key,
    description: String(spec?.description ?? ""),
    node: String(spec?.target?.node ?? ""),
    allowText: Array.isArray(spec?.allow) ? spec.allow.join(", ") : "",
  }));
}

function loraSpec(row) {
  const spec = {
    description: String(row?.description ?? "").trim(),
    target: {
      node: String(row?.node ?? "").trim(),
    },
  };
  const allow = String(row?.allowText ?? "")
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (allow.length > 0) {
    spec.allow = Array.from(new Set(allow));
  }
  return spec;
}
