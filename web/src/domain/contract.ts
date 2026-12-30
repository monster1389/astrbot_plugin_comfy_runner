import type {
  ContractData,
  ContractInputSpec,
  ContractLoraSpec,
  ContractOutputSpec,
  InputType,
  InspectPreview,
  NodeField,
  NodeRemoteField,
  OutputType,
  WorkflowNode,
} from "./bridge.ts";

export const INPUT_TYPES: readonly InputType[] = [
  "string",
  "integer",
  "number",
  "boolean",
  "image",
  "video",
  "audio",
  "file",
];

export const OUTPUT_TYPES: readonly OutputType[] = [
  "image",
  "video",
  "audio",
  "text",
  "file",
];

export const OUTPUT_FIELD_PRESETS = ["images", "gifs", "videos", "audio", "text"] as const;

export const REMOTE_TYPE_MAP: Record<string, InputType> = {
  INT: "integer",
  FLOAT: "number",
  BOOLEAN: "boolean",
  STRING: "string",
  COMBO: "string",
  IMAGE: "image",
  VIDEO: "video",
  AUDIO: "audio",
};

export const OUTPUT_NODE_DEFAULTS: Record<
  string,
  { type: OutputType; field: string; key: string }
> = {
  SaveImage: { type: "image", field: "images", key: "image" },
  PreviewImage: { type: "image", field: "images", key: "image" },
  SaveAnimatedWEBP: { type: "image", field: "images", key: "image" },
  SaveVideo: { type: "video", field: "images", key: "video" },
  VHS_VideoCombine: { type: "video", field: "gifs", key: "video" },
  SaveAudio: { type: "audio", field: "audio", key: "audio" },
  SaveAudioMP3: { type: "audio", field: "audio", key: "audio" },
  SaveAudioFLAC: { type: "audio", field: "audio", key: "audio" },
};

const LOADER_FIELD_HINTS: Record<string, Record<string, InputType>> = {
  LoadImage: { image: "image" },
  LoadImageMask: { image: "image" },
  VHS_LoadVideo: { video: "video" },
  LoadVideo: { file: "video", video: "video" },
  LoadAudio: { audio: "audio" },
};

const JSON_TYPES: Record<InputType, "string" | "integer" | "number" | "boolean"> = {
  string: "string",
  integer: "integer",
  number: "number",
  boolean: "boolean",
  image: "string",
  video: "string",
  audio: "string",
  file: "string",
};

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const TOOL_NAME_MAX_LENGTH = 64;
const TOOL_NAME_PREFIX = "comfy_";
const DATE_PLACEHOLDER_RE = /%date(?::([^%]*))?%/g;
const DATE_TOKEN_GLOBAL_RE = /(?:yyyy|yy|MM|M|dd|d|HH|H|hh|h|mm|m|ss|s)/g;

const ENUM_TYPES = new Set<InputType>(["string", "integer", "number"]);
const NUMBER_TYPES = new Set<InputType>(["integer", "number"]);
const REFERENCE_TYPES = new Set<InputType>(["image", "video", "audio", "file"]);

let nextRowId = 1;
function makeRowId(prefix: string): string {
  const id = `${prefix}_${nextRowId}`;
  nextRowId += 1;
  return id;
}

export interface InputDraftRow {
  uid: string;
  key: string;
  type: InputType;
  description: string;
  visible: boolean;
  required: boolean;
  node: string;
  field: string;
  hasDefault: boolean;
  defaultText: string;
  enumText: string;
  minLength: string;
  maxLength: string;
  minimum: string;
  maximum: string;
}

export interface OutputDraftRow {
  uid: string;
  key: string;
  type: OutputType;
  node: string;
  field: string;
}

export interface LoraDraftRow {
  uid: string;
  key: string;
  description: string;
  node: string;
  allowText: string;
}

export interface ContractDraft {
  name: string;
  description: string;
  model_visible: boolean;
  inputs: InputDraftRow[];
  outputs: OutputDraftRow[];
  loras: LoraDraftRow[];
}

export type IssueTarget =
  | { section: "basics"; field: "name" | "description" }
  | { section: "input"; key?: string; index?: number }
  | { section: "output"; key?: string; index?: number }
  | { section: "lora"; key?: string; index?: number };

export interface ValidationIssue {
  source: "本地" | "远端";
  message: string;
  target: IssueTarget | null;
}

export function supportsDefaultValue(type: InputType): boolean {
  return !REFERENCE_TYPES.has(type);
}

export function supportsEnum(type: InputType): boolean {
  return ENUM_TYPES.has(type);
}

export function supportsNumberBounds(type: InputType): boolean {
  return NUMBER_TYPES.has(type);
}

export function supportsTextLength(type: InputType): boolean {
  return type === "string";
}

export function suggestToolName(stem: string): string {
  const normalized = String(stem ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefixed = /^[a-z]/.test(normalized)
    ? normalized
    : `${TOOL_NAME_PREFIX}${normalized}`;
  const clipped = prefixed.slice(0, TOOL_NAME_MAX_LENGTH).replace(/_+$/, "");
  return TOOL_NAME_PATTERN.test(clipped) ? clipped : "comfy";
}

export function suggestUniqueKey(
  rawName: string,
  usedNames: Iterable<string>,
  fallback = "param",
): string {
  let base = String(rawName ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(base)) {
    base = base ? `${fallback}_${base}` : fallback;
  }
  base = base.slice(0, 56).replace(/_+$/, "") || fallback;
  const taken = new Set(Array.from(usedNames, (name) => name.trim()));
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base}_${seq}`)) {
    seq += 1;
  }
  return `${base}_${seq}`;
}

export function findNode(
  nodes: readonly WorkflowNode[],
  nodeId: string,
): WorkflowNode | undefined {
  return nodes.find((item) => String(item.id) === String(nodeId));
}

export function findOriginalFieldValue(
  nodes: readonly WorkflowNode[],
  nodeId: string,
  fieldName: string,
): { exists: boolean; value: unknown } {
  const node = findNode(nodes, nodeId);
  if (!node) return { exists: false, value: undefined };
  const field = node.fields.find((item) => item.name === fieldName);
  if (!field || field.is_link) return { exists: false, value: undefined };
  return { exists: true, value: field.value };
}

export function parseBooleanLike(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
    return null;
  }
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  return null;
}

export function formatDefaultEditable(value: unknown, type: InputType): string {
  if (value === undefined || value === null) return "";
  if (type === "boolean") {
    const parsed = parseBooleanLike(value);
    return parsed === null ? "" : parsed ? "true" : "false";
  }
  return String(value);
}

export function castDefaultValue(text: string, type: InputType): unknown {
  if (type === "string") return text;
  if (type === "boolean") return text.trim().toLowerCase() === "true";
  if (NUMBER_TYPES.has(type)) {
    const trimmed = text.trim();
    if (!trimmed) return "";
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : trimmed;
  }
  return text;
}

export function isSameAsOriginal(
  text: string,
  origValue: unknown,
  type: InputType,
): boolean {
  if (type === "string") {
    if (origValue === undefined || origValue === null) return false;
    return text === String(origValue);
  }
  if (type === "boolean") {
    const origBool = parseBooleanLike(origValue);
    const inputBool = parseBooleanLike(text);
    return origBool !== null && inputBool !== null && origBool === inputBool;
  }
  if (NUMBER_TYPES.has(type)) {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return false;
    if (typeof origValue === "number") {
      return Number.isFinite(origValue) && parsed === origValue;
    }
    if (typeof origValue === "string" && origValue.trim() !== "") {
      const origNum = Number(origValue.trim());
      return Number.isFinite(origNum) && parsed === origNum;
    }
    return false;
  }
  return false;
}

export function hasInputConstraints(row: InputDraftRow): boolean {
  if (supportsEnum(row.type) && row.enumText.trim()) return true;
  if (supportsTextLength(row.type) && (row.minLength.trim() || row.maxLength.trim())) {
    return true;
  }
  if (supportsNumberBounds(row.type) && (row.minimum.trim() || row.maximum.trim())) {
    return true;
  }
  return false;
}

export function summarizeConstraints(row: InputDraftRow): string {
  const parts: string[] = [];
  if (supportsEnum(row.type)) {
    const items = splitLinesUnique(row.enumText);
    if (items.length > 0) parts.push(`枚举 ${items.length} 项`);
  }
  if (supportsTextLength(row.type) && (row.minLength.trim() || row.maxLength.trim())) {
    parts.push(`长度 ${row.minLength.trim() || "0"}..${row.maxLength.trim() || "不限"}`);
  }
  if (supportsNumberBounds(row.type) && (row.minimum.trim() || row.maximum.trim())) {
    parts.push(`范围 ${row.minimum.trim() || "不限"}..${row.maximum.trim() || "不限"}`);
  }
  return parts.join(" · ");
}

export function splitLinesUnique(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function parseEnumValues(
  enumText: string,
  type: InputType,
): { values: unknown[]; invalid: string[] } {
  const lines = splitLinesUnique(enumText);
  if (type === "string") {
    return { values: lines, invalid: [] };
  }
  const values: unknown[] = [];
  const invalid: string[] = [];
  for (const token of lines) {
    const num = Number(token);
    const ok =
      type === "integer"
        ? Number.isInteger(num)
        : Number.isFinite(num);
    if (ok) {
      values.push(num);
    } else {
      invalid.push(token);
    }
  }
  return { values, invalid };
}

export function dateTemplateError(value: string): string | null {
  let match: RegExpExecArray | null;
  DATE_PLACEHOLDER_RE.lastIndex = 0;
  while ((match = DATE_PLACEHOLDER_RE.exec(value)) !== null) {
    const fmt = match[1];
    if (fmt === undefined) continue;
    if (!fmt.trim()) {
      return "日期占位符格式不能为空（应如 %date:yyyy-MM-dd%）";
    }
    const stripped = fmt.replace(DATE_TOKEN_GLOBAL_RE, "");
    const hasToken = stripped !== fmt;
    const hasUnknownAlpha = /[A-Za-z]/.test(stripped);
    if (!hasToken || hasUnknownAlpha) {
      return `日期占位符 %date:${fmt}% 包含无法识别的格式符（可用 yyyy/yy/MM/M/dd/d/HH/H/hh/h/mm/m/ss/s）`;
    }
  }
  return null;
}

export function createDraftContract(
  stem: string,
  nodes: readonly WorkflowNode[],
): ContractData {
  return {
    version: 1,
    name: suggestToolName(stem),
    description: "",
    model_visible: false,
    inputs: {},
    outputs: defaultOutputs(nodes),
  };
}

function defaultOutputs(nodes: readonly WorkflowNode[]): Record<string, ContractOutputSpec> {
  for (const node of nodes) {
    const preset = OUTPUT_NODE_DEFAULTS[node.class_type];
    if (preset) {
      return {
        [preset.key]: {
          type: preset.type,
          target: { node: String(node.id), field: preset.field },
        },
      };
    }
    if (node.remote?.output_node) {
      return {
        image: {
          type: "image",
          target: { node: String(node.id), field: "images" },
        },
      };
    }
  }
  return {};
}

export function contractToDraft(
  rawContract: ContractData | null,
  stem: string,
  nodes: readonly WorkflowNode[],
  prevDraft?: ContractDraft | null,
): ContractDraft {
  const source = rawContract ?? createDraftContract(stem, nodes);
  return {
    name: typeof source.name === "string" ? source.name : suggestToolName(stem),
    description: typeof source.description === "string" ? source.description : "",
    model_visible: Boolean(source.model_visible),
    inputs: inputRowsFromContract(source.inputs, nodes, prevDraft?.inputs),
    outputs: outputRowsFromContract(source.outputs, prevDraft?.outputs),
    loras: loraRowsFromContract(source.loras, prevDraft?.loras),
  };
}

function normalizeInputType(value: unknown): InputType {
  return INPUT_TYPES.includes(value as InputType) ? (value as InputType) : "string";
}

function normalizeOutputType(value: unknown): OutputType {
  return OUTPUT_TYPES.includes(value as OutputType) ? (value as OutputType) : "image";
}

function reuseUidByKey(
  prev: readonly { uid: string; key: string }[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!prev) return map;
  for (const row of prev) {
    const k = row.key.trim();
    if (k && !map.has(k)) map.set(k, row.uid);
  }
  return map;
}

function inputRowsFromContract(
  inputs: Record<string, ContractInputSpec> | undefined,
  nodes: readonly WorkflowNode[],
  prevRows?: readonly InputDraftRow[],
): InputDraftRow[] {
  if (!inputs || typeof inputs !== "object") return [];
  const uidMap = reuseUidByKey(prevRows);
  return Object.entries(inputs).map(([key, spec]) => {
    const type = normalizeInputType(spec.type);
    const node = String(spec.target?.node ?? "");
    const field = String(spec.target?.field ?? "");
    const hasExplicit = supportsDefaultValue(type) && spec.default !== undefined;
    const orig = findOriginalFieldValue(nodes, node, field);
    const defaultText = hasExplicit
      ? formatDefaultEditable(spec.default, type)
      : supportsDefaultValue(type) && orig.exists
        ? formatDefaultEditable(orig.value, type)
        : "";
    return {
      uid: uidMap.get(key.trim()) ?? makeRowId("in"),
      key,
      type,
      description: String(spec.description ?? ""),
      visible: spec.visible !== false,
      required: Boolean(spec.required),
      node,
      field,
      hasDefault: hasExplicit,
      defaultText,
      enumText: Array.isArray(spec.enum) ? spec.enum.map(String).join("\n") : "",
      minLength: spec.minLength !== undefined ? String(spec.minLength) : "",
      maxLength: spec.maxLength !== undefined ? String(spec.maxLength) : "",
      minimum: spec.minimum !== undefined ? String(spec.minimum) : "",
      maximum: spec.maximum !== undefined ? String(spec.maximum) : "",
    };
  });
}

function outputRowsFromContract(
  outputs: Record<string, ContractOutputSpec> | undefined,
  prevRows?: readonly OutputDraftRow[],
): OutputDraftRow[] {
  if (!outputs || typeof outputs !== "object") return [];
  const uidMap = reuseUidByKey(prevRows);
  return Object.entries(outputs).map(([key, spec]) => ({
    uid: uidMap.get(key.trim()) ?? makeRowId("out"),
    key,
    type: normalizeOutputType(spec.type),
    node: String(spec.target?.node ?? ""),
    field: String(spec.target?.field ?? ""),
  }));
}

function loraRowsFromContract(
  loras: Record<string, ContractLoraSpec> | undefined,
  prevRows?: readonly LoraDraftRow[],
): LoraDraftRow[] {
  if (!loras || typeof loras !== "object") return [];
  const uidMap = reuseUidByKey(prevRows);
  return Object.entries(loras).map(([key, spec]) => ({
    uid: uidMap.get(key.trim()) ?? makeRowId("lora"),
    key,
    description: String(spec.description ?? ""),
    node: String(spec.target?.node ?? ""),
    allowText: Array.isArray(spec.allow) ? spec.allow.join("\n") : "",
  }));
}

export function newInputRow(usedKeys: Iterable<string>): InputDraftRow {
  return {
    uid: makeRowId("in"),
    key: suggestUniqueKey("param", usedKeys, "param"),
    type: "string",
    description: "",
    visible: true,
    required: false,
    node: "",
    field: "",
    hasDefault: false,
    defaultText: "",
    enumText: "",
    minLength: "",
    maxLength: "",
    minimum: "",
    maximum: "",
  };
}

export function newOutputRow(usedKeys: Iterable<string>): OutputDraftRow {
  return {
    uid: makeRowId("out"),
    key: suggestUniqueKey("output", usedKeys, "output"),
    type: "image",
    node: "",
    field: "images",
  };
}

export function newLoraRow(
  usedKeys: Iterable<string>,
  nodeId = "",
): LoraDraftRow {
  return {
    uid: makeRowId("lora"),
    key: suggestUniqueKey("lora", usedKeys, "lora"),
    description: "选择要挂载的 LoRA 及强度",
    node: String(nodeId),
    allowText: "",
  };
}

export function inferFieldType(
  node: WorkflowNode,
  field: NodeField,
): InputType {
  const remoteField = node.remote?.fields?.[field.name];
  if (remoteField?.suggested_type && REMOTE_TYPE_MAP[remoteField.suggested_type]) {
    return REMOTE_TYPE_MAP[remoteField.suggested_type]!;
  }
  const loaderHint = LOADER_FIELD_HINTS[node.class_type]?.[field.name];
  if (loaderHint) return loaderHint;
  if (typeof field.value === "boolean") return "boolean";
  if (typeof field.value === "number") {
    return Number.isInteger(field.value) ? "integer" : "number";
  }
  return "string";
}

export function buildInputRowFromField(
  node: WorkflowNode,
  field: NodeField,
  usedKeys: Iterable<string>,
): InputDraftRow {
  const type = inferFieldType(node, field);
  const remoteField = node.remote?.fields?.[field.name];
  const defaultText =
    supportsDefaultValue(type) && !field.is_link
      ? formatDefaultEditable(field.value, type)
      : "";
  const enumText =
    supportsEnum(type) && Array.isArray(remoteField?.enum) && remoteField.enum.length > 0
      ? remoteField.enum.map(String).join("\n")
      : "";
  return {
    uid: makeRowId("in"),
    key: suggestUniqueKey(field.name, usedKeys, "param"),
    type,
    description: `${node.title} 的 ${field.name}`,
    visible: true,
    required: false,
    node: String(node.id),
    field: field.name,
    hasDefault: false,
    defaultText,
    enumText,
    minLength: "",
    maxLength: "",
    minimum:
      supportsNumberBounds(type) && typeof remoteField?.minimum === "number"
        ? String(remoteField.minimum)
        : "",
    maximum:
      supportsNumberBounds(type) && typeof remoteField?.maximum === "number"
        ? String(remoteField.maximum)
        : "",
  };
}

export function buildOutputRowFromNode(
  node: WorkflowNode,
  usedKeys: Iterable<string>,
): OutputDraftRow {
  const preset = OUTPUT_NODE_DEFAULTS[node.class_type];
  return {
    uid: makeRowId("out"),
    key: suggestUniqueKey(preset?.key ?? "image", usedKeys, "output"),
    type: preset?.type ?? "image",
    node: String(node.id),
    field: preset?.field ?? "images",
  };
}

export function syncRowAfterTypeChange(
  row: InputDraftRow,
  nextType: InputType,
  nodes: readonly WorkflowNode[],
): InputDraftRow {
  const next: InputDraftRow = {
    ...row,
    type: nextType,
    enumText: supportsEnum(nextType) ? row.enumText : "",
    minLength: supportsTextLength(nextType) ? row.minLength : "",
    maxLength: supportsTextLength(nextType) ? row.maxLength : "",
    minimum: supportsNumberBounds(nextType) ? row.minimum : "",
    maximum: supportsNumberBounds(nextType) ? row.maximum : "",
  };
  if (!supportsDefaultValue(nextType)) {
    next.hasDefault = false;
    next.defaultText = "";
    return next;
  }
  const orig = findOriginalFieldValue(nodes, next.node, next.field);
  if (!next.hasDefault) {
    next.defaultText = orig.exists ? formatDefaultEditable(orig.value, nextType) : "";
    return next;
  }
  if (nextType === "boolean") {
    const parsed = parseBooleanLike(next.defaultText);
    if (parsed === null) {
      next.hasDefault = false;
      next.defaultText = orig.exists ? formatDefaultEditable(orig.value, nextType) : "";
    } else {
      next.defaultText = parsed ? "true" : "false";
    }
    return next;
  }
  if (NUMBER_TYPES.has(nextType)) {
    const trimmed = next.defaultText.trim();
    const num = Number(trimmed);
    const valid =
      trimmed !== "" &&
      (nextType === "integer" ? Number.isInteger(num) : Number.isFinite(num));
    if (!valid) {
      next.hasDefault = false;
      next.defaultText = orig.exists ? formatDefaultEditable(orig.value, nextType) : "";
    }
  }
  return next;
}

export function syncRowAfterTargetChange(
  row: InputDraftRow,
  nodes: readonly WorkflowNode[],
): InputDraftRow {
  if (!supportsDefaultValue(row.type)) {
    return { ...row, hasDefault: false, defaultText: "" };
  }
  const orig = findOriginalFieldValue(nodes, row.node, row.field);
  if (!row.hasDefault) {
    return {
      ...row,
      defaultText: orig.exists ? formatDefaultEditable(orig.value, row.type) : "",
    };
  }
  if (orig.exists && isSameAsOriginal(row.defaultText, orig.value, row.type)) {
    return { ...row, hasDefault: false };
  }
  return row;
}

export function updateRowDefaultText(
  row: InputDraftRow,
  nextText: string,
  nodes: readonly WorkflowNode[],
): InputDraftRow {
  if (!supportsDefaultValue(row.type)) {
    return { ...row, hasDefault: false, defaultText: "" };
  }
  const orig = findOriginalFieldValue(nodes, row.node, row.field);
  if (!orig.exists) {
    if (nextText === "") {
      return { ...row, hasDefault: false, defaultText: "" };
    }
    return { ...row, hasDefault: true, defaultText: nextText };
  }
  const same = isSameAsOriginal(nextText, orig.value, row.type);
  return {
    ...row,
    defaultText: nextText,
    hasDefault: !same,
  };
}

export function resetRowDefaultToOriginal(
  row: InputDraftRow,
  nodes: readonly WorkflowNode[],
): InputDraftRow {
  if (!supportsDefaultValue(row.type)) {
    return { ...row, hasDefault: false, defaultText: "" };
  }
  const orig = findOriginalFieldValue(nodes, row.node, row.field);
  return {
    ...row,
    hasDefault: false,
    defaultText: orig.exists ? formatDefaultEditable(orig.value, row.type) : "",
  };
}

export function applyRemoteFieldToRow(
  row: InputDraftRow,
  remoteField: NodeRemoteField,
  nodes: readonly WorkflowNode[],
): InputDraftRow {
  const mappedType =
    remoteField.suggested_type && REMOTE_TYPE_MAP[remoteField.suggested_type]
      ? REMOTE_TYPE_MAP[remoteField.suggested_type]!
      : row.type;
  const next = syncRowAfterTypeChange(row, mappedType, nodes);
  if (supportsEnum(next.type) && Array.isArray(remoteField.enum) && remoteField.enum.length > 0) {
    next.enumText = remoteField.enum.map(String).join("\n");
  }
  if (supportsNumberBounds(next.type)) {
    if (typeof remoteField.minimum === "number") {
      next.minimum = String(remoteField.minimum);
    }
    if (typeof remoteField.maximum === "number") {
      next.maximum = String(remoteField.maximum);
    }
  }
  return next;
}

function parseStrictLimit(
  raw: string,
  integerOnly: boolean,
  nonNegative: boolean,
  fieldLabel: string,
): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  const valid =
    Number.isFinite(num) &&
    (!integerOnly || Number.isInteger(num)) &&
    (!nonNegative || num >= 0);
  if (!valid) {
    throw new Error(`${fieldLabel} 必须是合法${nonNegative ? "非负" : ""}${integerOnly ? "整数" : "数字"}`);
  }
  return num;
}

function buildInputSpec(row: InputDraftRow, strict: boolean): ContractInputSpec {
  const label = row.key.trim() ? `参数 ${row.key.trim()}` : "未命名参数";
  const spec: ContractInputSpec = {
    type: row.type,
    description: row.description.trim(),
    target: { node: String(row.node).trim(), field: row.field.trim() },
  };
  if (!row.visible) {
    spec.visible = false;
  } else if (row.required) {
    spec.required = true;
  }
  if (supportsEnum(row.type) && row.enumText.trim()) {
    const { values, invalid } = parseEnumValues(row.enumText, row.type);
    if (strict && invalid.length > 0) {
      throw new Error(`${label} 的枚举项包含非法 ${row.type} 值：${invalid.slice(0, 3).join("、")}`);
    }
    if (values.length > 0) {
      spec.enum = values;
    }
  }
  if (supportsTextLength(row.type)) {
    const minL = strict
      ? parseStrictLimit(row.minLength, true, true, `${label} 的最小长度`)
      : parseLimitNumber(row.minLength, true);
    const maxL = strict
      ? parseStrictLimit(row.maxLength, true, true, `${label} 的最大长度`)
      : parseLimitNumber(row.maxLength, true);
    if (strict && minL !== undefined && maxL !== undefined && minL > maxL) {
      throw new Error(`${label} 的最小长度不能大于最大长度`);
    }
    if (minL !== undefined) spec.minLength = minL;
    if (maxL !== undefined) spec.maxLength = maxL;
  }
  if (supportsNumberBounds(row.type)) {
    const isInt = row.type === "integer";
    const minV = strict
      ? parseStrictLimit(row.minimum, isInt, false, `${label} 的最小值`)
      : parseLimitNumber(row.minimum, isInt);
    const maxV = strict
      ? parseStrictLimit(row.maximum, isInt, false, `${label} 的最大值`)
      : parseLimitNumber(row.maximum, isInt);
    if (strict && minV !== undefined && maxV !== undefined && minV > maxV) {
      throw new Error(`${label} 的最小值不能大于最大值`);
    }
    if (minV !== undefined) spec.minimum = minV;
    if (maxV !== undefined) spec.maximum = maxV;
  }
  if (supportsDefaultValue(row.type) && row.hasDefault) {
    spec.default = castDefaultValue(row.defaultText, row.type);
  }
  return spec;
}

function parseLimitNumber(raw: string, integerOnly: boolean): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return undefined;
  if (integerOnly && !Number.isInteger(num)) return undefined;
  return num;
}

export function draftToContract(draft: ContractDraft): ContractData {
  const inputs: Record<string, ContractInputSpec> = {};
  for (const row of draft.inputs) {
    const key = row.key.trim();
    if (!key) throw new Error("存在未填写参数名的参数映射");
    if (key in inputs) throw new Error(`参数名 ${key} 重复`);
    inputs[key] = buildInputSpec(row, true);
  }

  const outputs: Record<string, ContractOutputSpec> = {};
  for (const row of draft.outputs) {
    const key = row.key.trim();
    if (!key) throw new Error("存在未填写产物名的输出映射");
    if (key in outputs) throw new Error(`产物名 ${key} 重复`);
    outputs[key] = {
      type: row.type,
      target: { node: String(row.node).trim(), field: row.field.trim() },
    };
  }

  const contract: ContractData = {
    version: 1,
    name: draft.name.trim(),
    description: draft.description.trim(),
    model_visible: Boolean(draft.model_visible),
    inputs,
    outputs,
  };

  if (draft.loras.length > 0) {
    const loras: Record<string, ContractLoraSpec> = {};
    for (const row of draft.loras) {
      const key = row.key.trim();
      if (!key) throw new Error("存在未填写名称的 LoRA 映射");
      if (key in loras) throw new Error(`LoRA 映射名 ${key} 重复`);
      const spec: ContractLoraSpec = {
        description: row.description.trim(),
        target: { node: String(row.node).trim() },
      };
      const allow = splitLinesUnique(row.allowText);
      if (allow.length > 0) {
        spec.allow = allow;
      }
      loras[key] = spec;
    }
    contract.loras = loras;
  }

  return contract;
}

export function draftToSafeContract(draft: ContractDraft): ContractData {
  const inputs: Record<string, ContractInputSpec> = {};
  draft.inputs.forEach((row, index) => {
    const key = row.key.trim() || `param_${index + 1}`;
    const safeKey = key in inputs ? `${key}_${index + 1}` : key;
    inputs[safeKey] = buildInputSpec(row, false);
  });

  const outputs: Record<string, ContractOutputSpec> = {};
  draft.outputs.forEach((row, index) => {
    const key = row.key.trim() || `output_${index + 1}`;
    const safeKey = key in outputs ? `${key}_${index + 1}` : key;
    outputs[safeKey] = {
      type: row.type,
      target: { node: String(row.node).trim(), field: row.field.trim() },
    };
  });

  const contract: ContractData = {
    version: 1,
    name: draft.name.trim(),
    description: draft.description.trim(),
    model_visible: Boolean(draft.model_visible),
    inputs,
    outputs,
  };

  if (draft.loras.length > 0) {
    const loras: Record<string, ContractLoraSpec> = {};
    draft.loras.forEach((row, index) => {
      const key = row.key.trim() || `lora_${index + 1}`;
      const safeKey = key in loras ? `${key}_${index + 1}` : key;
      const spec: ContractLoraSpec = {
        description: row.description.trim(),
        target: { node: String(row.node).trim() },
      };
      const allow = splitLinesUnique(row.allowText);
      if (allow.length > 0) spec.allow = allow;
      loras[safeKey] = spec;
    });
    contract.loras = loras;
  }
  return contract;
}

export function draftSnapshot(draft: ContractDraft): string {
  const normalized = {
    name: draft.name,
    description: draft.description,
    model_visible: draft.model_visible,
    inputs: draft.inputs.map(({ uid: _uid, ...rest }) => rest),
    outputs: draft.outputs.map(({ uid: _uid, ...rest }) => rest),
    loras: draft.loras.map(({ uid: _uid, ...rest }) => rest),
  };
  return JSON.stringify(normalized);
}

export function collectLocalDraftIssues(
  draft: ContractDraft,
  nodes: readonly WorkflowNode[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const name = draft.name.trim();
  if (!name) {
    issues.push({
      source: "本地",
      message: "工具名称不能为空",
      target: { section: "basics", field: "name" },
    });
  } else if (!TOOL_NAME_PATTERN.test(name)) {
    issues.push({
      source: "本地",
      message: "工具名称必须以小写字母开头，仅含小写字母、数字和下划线（最长 64 字符）",
      target: { section: "basics", field: "name" },
    });
  }

  if (!draft.description.trim()) {
    issues.push({
      source: "本地",
      message: "工具描述不能为空",
      target: { section: "basics", field: "description" },
    });
  }

  const seenInputs = new Set<string>();
  draft.inputs.forEach((row, index) => {
    const key = row.key.trim();
    const label = key ? `参数 ${key}` : `第 ${index + 1} 个参数`;
    const target: IssueTarget = { section: "input", key: key || undefined, index };

    if (!key) {
      issues.push({ source: "本地", message: `${label} 缺少参数名`, target });
    } else if (!TOOL_NAME_PATTERN.test(key)) {
      issues.push({
        source: "本地",
        message: `${label} 名称必须以小写字母开头，仅含小写字母、数字和下划线`,
        target,
      });
    } else if (seenInputs.has(key)) {
      issues.push({ source: "本地", message: `${label} 名称重复`, target });
    } else {
      seenInputs.add(key);
    }

    if (!row.description.trim()) {
      issues.push({ source: "本地", message: `${label} 缺少参数描述`, target });
    }
    if (!row.node.trim() || !row.field.trim()) {
      issues.push({ source: "本地", message: `${label} 必须选择映射节点与字段`, target });
    } else {
      const node = findNode(nodes, row.node.trim());
      if (!node) {
        issues.push({
          source: "本地",
          message: `${label} 映射的节点 ${row.node.trim()} 不在工作流中`,
          target,
        });
      } else {
        const field = node.fields.find((item) => item.name === row.field.trim());
        if (!field) {
          issues.push({
            source: "本地",
            message: `${label} 映射的字段 ${row.node.trim()}.${row.field.trim()} 不在节点输入中`,
            target,
          });
        } else if (field.is_link) {
          issues.push({
            source: "本地",
            message: `${label} 映射的字段 ${row.node.trim()}.${row.field.trim()} 是节点连线，不能直接覆写`,
            target,
          });
        }
      }
    }

    if (!row.visible && row.required) {
      issues.push({
        source: "本地",
        message: `${label} 为隐藏参数，不能设为必填`,
        target,
      });
    }

    if (supportsDefaultValue(row.type) && row.hasDefault) {
      if (row.type === "integer") {
        const n = Number(row.defaultText.trim());
        if (!row.defaultText.trim() || !Number.isInteger(n)) {
          issues.push({ source: "本地", message: `${label} 的默认值必须是整数`, target });
        }
      } else if (row.type === "number") {
        const n = Number(row.defaultText.trim());
        if (!row.defaultText.trim() || !Number.isFinite(n)) {
          issues.push({ source: "本地", message: `${label} 的默认值必须是合法数字`, target });
        }
      } else if (row.type === "boolean") {
        if (parseBooleanLike(row.defaultText) === null) {
          issues.push({ source: "本地", message: `${label} 的默认值必须是 true 或 false`, target });
        }
      } else if (row.type === "string" && !row.visible) {
        const dateErr = dateTemplateError(row.defaultText);
        if (dateErr) {
          issues.push({ source: "本地", message: `${label} ${dateErr}`, target });
        }
      }
    }

    if (supportsEnum(row.type) && row.enumText.trim()) {
      const { values, invalid } = parseEnumValues(row.enumText, row.type);
      if (invalid.length > 0) {
        issues.push({
          source: "本地",
          message: `${label} 的枚举项包含非法 ${row.type} 值：${invalid.slice(0, 3).join("、")}`,
          target,
        });
      } else if (row.hasDefault && values.length > 0) {
        const defVal = castDefaultValue(row.defaultText, row.type);
        if (!values.includes(defVal)) {
          issues.push({
            source: "本地",
            message: `${label} 的默认值不在枚举列表中`,
            target,
          });
        }
      }
    }

    if (supportsTextLength(row.type)) {
      const minRaw = row.minLength.trim();
      const maxRaw = row.maxLength.trim();
      const minVal = minRaw ? Number(minRaw) : undefined;
      const maxVal = maxRaw ? Number(maxRaw) : undefined;
      if (minRaw && (minVal === undefined || !Number.isInteger(minVal) || minVal < 0)) {
        issues.push({ source: "本地", message: `${label} 的最小长度必须是非负整数`, target });
      }
      if (maxRaw && (maxVal === undefined || !Number.isInteger(maxVal) || maxVal < 0)) {
        issues.push({ source: "本地", message: `${label} 的最大长度必须是非负整数`, target });
      }
      if (
        minVal !== undefined &&
        maxVal !== undefined &&
        Number.isInteger(minVal) &&
        Number.isInteger(maxVal) &&
        minVal > maxVal
      ) {
        issues.push({ source: "本地", message: `${label} 的最小长度不能大于最大长度`, target });
      }
    }

    if (supportsNumberBounds(row.type)) {
      const isInt = row.type === "integer";
      const minRaw = row.minimum.trim();
      const maxRaw = row.maximum.trim();
      const minVal = minRaw ? Number(minRaw) : undefined;
      const maxVal = maxRaw ? Number(maxRaw) : undefined;
      const minValid =
        !minRaw || (minVal !== undefined && (isInt ? Number.isInteger(minVal) : Number.isFinite(minVal)));
      const maxValid =
        !maxRaw || (maxVal !== undefined && (isInt ? Number.isInteger(maxVal) : Number.isFinite(maxVal)));
      if (!minValid) {
        issues.push({
          source: "本地",
          message: `${label} 的最小值必须是合法${isInt ? "整数" : "数字"}`,
          target,
        });
      }
      if (!maxValid) {
        issues.push({
          source: "本地",
          message: `${label} 的最大值必须是合法${isInt ? "整数" : "数字"}`,
          target,
        });
      }
      if (
        minValid &&
        maxValid &&
        minVal !== undefined &&
        maxVal !== undefined &&
        minVal > maxVal
      ) {
        issues.push({ source: "本地", message: `${label} 的最小值不能大于最大值`, target });
      }
      if (row.hasDefault) {
        const defNum = Number(row.defaultText.trim());
        if (Number.isFinite(defNum)) {
          if (minValid && minVal !== undefined && defNum < minVal) {
            issues.push({ source: "本地", message: `${label} 的默认值小于最小值`, target });
          }
          if (maxValid && maxVal !== undefined && defNum > maxVal) {
            issues.push({ source: "本地", message: `${label} 的默认值大于最大值`, target });
          }
        }
      }
    }
  });

  if (draft.outputs.length === 0) {
    issues.push({
      source: "本地",
      message: "至少需要配置 1 个输出映射",
      target: { section: "output", index: 0 },
    });
  }

  const seenOutputs = new Set<string>();
  draft.outputs.forEach((row, index) => {
    const key = row.key.trim();
    const label = key ? `产物 ${key}` : `第 ${index + 1} 个输出`;
    const target: IssueTarget = { section: "output", key: key || undefined, index };
    if (!key) {
      issues.push({ source: "本地", message: `${label} 缺少产物名`, target });
    } else if (!TOOL_NAME_PATTERN.test(key)) {
      issues.push({
        source: "本地",
        message: `${label} 名称必须以小写字母开头，仅含小写字母、数字和下划线`,
        target,
      });
    } else if (seenOutputs.has(key)) {
      issues.push({ source: "本地", message: `${label} 名称重复`, target });
    } else {
      seenOutputs.add(key);
    }
    if (!row.node.trim() || !row.field.trim()) {
      issues.push({ source: "本地", message: `${label} 必须选择输出节点与输出字段`, target });
    } else if (!findNode(nodes, row.node.trim())) {
      issues.push({
        source: "本地",
        message: `${label} 映射的节点 ${row.node.trim()} 不在工作流中`,
        target,
      });
    }
  });

  const seenLoras = new Set<string>();
  const seenLoraNodes = new Set<string>();
  draft.loras.forEach((row, index) => {
    const key = row.key.trim();
    const label = key ? `LoRA 映射 ${key}` : `第 ${index + 1} 个 LoRA 映射`;
    const target: IssueTarget = { section: "lora", key: key || undefined, index };
    if (!key) {
      issues.push({ source: "本地", message: `${label} 缺少名称`, target });
    } else if (!TOOL_NAME_PATTERN.test(key)) {
      issues.push({
        source: "本地",
        message: `${label} 名称必须以小写字母开头，仅含小写字母、数字和下划线`,
        target,
      });
    } else if (seenLoras.has(key)) {
      issues.push({ source: "本地", message: `${label} 名称重复`, target });
    } else {
      seenLoras.add(key);
    }
    if (!row.description.trim()) {
      issues.push({ source: "本地", message: `${label} 缺少说明`, target });
    }
    const nodeId = row.node.trim();
    if (!nodeId) {
      issues.push({ source: "本地", message: `${label} 必须选择 LoRA 节点`, target });
    } else {
      const node = findNode(nodes, nodeId);
      if (!node) {
        issues.push({
          source: "本地",
          message: `${label} 映射的节点 ${nodeId} 不在工作流中`,
          target,
        });
      } else if (!node.lora_supported) {
        issues.push({
          source: "本地",
          message: `${label} 节点 ${nodeId} (${node.class_type}) 不是支持的 LoRA 加载器`,
          target,
        });
      }
      if (seenLoraNodes.has(nodeId)) {
        issues.push({
          source: "本地",
          message: `${label} 重复绑定了同一个 LoRA 节点 ${nodeId}`,
          target,
        });
      } else {
        seenLoraNodes.add(nodeId);
      }
    }
  });

  return issues;
}

export function inferTargetFromMessage(message: string): IssueTarget | null {
  const inputMatch = message.match(/参数\s+([^\s:：]+)/);
  if (inputMatch?.[1]) {
    return { section: "input", key: inputMatch[1] };
  }
  const outputMatch = message.match(/产物\s+([^\s:：]+)/);
  if (outputMatch?.[1]) {
    return { section: "output", key: outputMatch[1] };
  }
  const loraMatch = message.match(/LoRA\s*映射\s+([^\s:：]+)/i);
  if (loraMatch?.[1]) {
    return { section: "lora", key: loraMatch[1] };
  }
  if (/工具名/.test(message)) {
    return { section: "basics", field: "name" };
  }
  return null;
}

export function mergeValidationItems(
  localIssues: readonly ValidationIssue[],
  serverErrors: readonly string[],
): ValidationIssue[] {
  const merged: ValidationIssue[] = [...localIssues];
  const seenMessages = new Set(localIssues.map((item) => item.message));
  for (const raw of serverErrors) {
    const message = String(raw).trim();
    if (!message || seenMessages.has(message)) continue;
    seenMessages.add(message);
    merged.push({
      source: "远端",
      message,
      target: inferTargetFromMessage(message),
    });
  }
  return merged;
}

export function buildInspectPreview(
  draft: ContractDraft,
  nodes: readonly WorkflowNode[],
): {
  schema: InspectPreview;
  visibleRows: Array<{
    key: string;
    type: InputType;
    required: boolean;
    defaultValue: unknown;
    hasDefault: boolean;
    constraints: string;
    description: string;
  }>;
  hiddenKeys: string[];
} {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  const visibleRows: Array<{
    key: string;
    type: InputType;
    required: boolean;
    defaultValue: unknown;
    hasDefault: boolean;
    constraints: string;
    description: string;
  }> = [];
  const hiddenKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const row of draft.inputs) {
    const key = row.key.trim();
    if (!key) continue;
    if (!row.visible) {
      if (!hiddenKeys.includes(key)) hiddenKeys.push(key);
      continue;
    }
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const prop: Record<string, unknown> = {
      type: JSON_TYPES[row.type],
      description: row.description.trim(),
    };
    if (supportsEnum(row.type) && row.enumText.trim()) {
      const { values } = parseEnumValues(row.enumText, row.type);
      if (values.length > 0) prop.enum = values;
    }
    if (supportsTextLength(row.type)) {
      const minL = parseLimitNumber(row.minLength, true);
      const maxL = parseLimitNumber(row.maxLength, true);
      if (minL !== undefined) prop.minLength = minL;
      if (maxL !== undefined) prop.maxLength = maxL;
    }
    if (supportsNumberBounds(row.type)) {
      const isInt = row.type === "integer";
      const minV = parseLimitNumber(row.minimum, isInt);
      const maxV = parseLimitNumber(row.maximum, isInt);
      if (minV !== undefined) prop.minimum = minV;
      if (maxV !== undefined) prop.maximum = maxV;
    }

    let shownDefault: unknown = undefined;
    let hasShownDefault = false;
    if (!row.required && supportsDefaultValue(row.type)) {
      if (row.hasDefault) {
        shownDefault = castDefaultValue(row.defaultText, row.type);
        hasShownDefault = true;
      } else {
        const orig = findOriginalFieldValue(nodes, row.node.trim(), row.field.trim());
        if (orig.exists && orig.value !== undefined && orig.value !== null) {
          shownDefault = orig.value;
          hasShownDefault = true;
        }
      }
      if (hasShownDefault) {
        prop.default = shownDefault;
      }
    }

    properties[key] = prop;
    if (row.required) required.push(key);
    visibleRows.push({
      key,
      type: row.type,
      required: row.required,
      defaultValue: shownDefault,
      hasDefault: hasShownDefault,
      constraints: summarizeConstraints(row),
      description: row.description.trim(),
    });
  }

  const outputs: Record<string, { type: OutputType; target: string }> = {};
  for (const row of draft.outputs) {
    const key = row.key.trim();
    if (!key || key in outputs) continue;
    outputs[key] = {
      type: row.type,
      target: `${row.node.trim()}.${row.field.trim()}`,
    };
  }

  const loras: Record<string, { description: string; target: string; allow?: string[] }> = {};
  for (const row of draft.loras) {
    const key = row.key.trim();
    if (!key || key in loras) continue;
    const allow = splitLinesUnique(row.allowText);
    loras[key] = {
      description: row.description.trim(),
      target: row.node.trim(),
      ...(allow.length > 0 ? { allow } : {}),
    };
  }

  const schema: InspectPreview = {
    name: draft.name.trim(),
    description: draft.description.trim(),
    model_visible: Boolean(draft.model_visible),
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    outputs,
    ...(Object.keys(loras).length > 0 ? { loras } : {}),
  };

  return { schema, visibleRows, hiddenKeys };
}

export function formatPreviewValue(value: unknown): string {
  if (value === undefined || value === null) return "-";
  if (typeof value === "string") {
    return value.length > 36 ? JSON.stringify(`${value.slice(0, 36)}...`) : JSON.stringify(value);
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  try {
    const text = JSON.stringify(value);
    return text.length > 36 ? `${text.slice(0, 36)}...` : text;
  } catch {
    return String(value);
  }
}
