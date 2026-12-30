export interface NodeField {
  name: string;
  is_link: boolean;
  value: unknown;
  link: unknown;
}

export interface NodeRemoteField {
  suggested_type: string | null;
  required: boolean;
  enum: unknown[] | null;
  minimum: number | null;
  maximum: number | null;
}

export interface NodeRemoteInfo {
  output_node: boolean;
  error: string | null;
  fields: Record<string, NodeRemoteField>;
}

export interface WorkflowNode {
  id: string;
  class_type: string;
  title: string;
  lora_supported: boolean;
  fields: NodeField[];
  remote?: NodeRemoteInfo;
}

export interface WorkflowListItem {
  stem: string;
  workflow_file: string;
  has_workflow: boolean;
  contract_file: string;
  has_contract: boolean;
  model_visible: boolean;
  tool_name: string | null;
  description: string | null;
  ok: boolean;
  errors: string[];
  input_count: number;
  visible_input_count: number;
  hidden_inputs: string[];
  output_count: number;
}

export interface WorkflowListResponse {
  workflow_dir: string;
  active_tools: string[];
  remote_available: boolean;
  remote_error: string;
  items: WorkflowListItem[];
}

export interface ContractTarget {
  node: string;
  field: string;
}

export interface ContractInputSpec {
  type: InputType;
  description: string;
  visible?: boolean;
  required?: boolean;
  target: ContractTarget;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  default?: unknown;
}

export interface ContractOutputSpec {
  type: OutputType;
  target: ContractTarget;
}

export interface ContractLoraSpec {
  description: string;
  target: { node: string };
  allow?: string[];
}

export interface ContractData {
  version: 1;
  name: string;
  description: string;
  model_visible: boolean;
  inputs: Record<string, ContractInputSpec>;
  outputs: Record<string, ContractOutputSpec>;
  loras?: Record<string, ContractLoraSpec>;
}

export type InputType =
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "image"
  | "video"
  | "audio"
  | "file";

export type OutputType = "image" | "video" | "audio" | "text" | "file";

export interface InspectPreview {
  name: string;
  description: string;
  model_visible: boolean;
  parameters: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: false;
  };
  outputs: Record<string, { type: OutputType; target: string }>;
  loras?: Record<string, { description: string; target: string; allow?: string[] }>;
}

export interface WorkflowDetail {
  stem: string;
  has_workflow: boolean;
  has_contract: boolean;
  nodes: WorkflowNode[];
  contract: ContractData | null;
  ok: boolean;
  errors: string[];
  inspect_preview: InspectPreview | null;
  remote_available: boolean;
  remote_error: string;
  active_tools?: string[];
}

export interface PreviewResponse {
  ok: boolean;
  errors: string[];
  inspect_preview: InspectPreview | null;
  remote_available: boolean;
  remote_error: string;
}

export interface DeleteWorkflowResponse {
  deleted: "contract" | "all";
  stem: string;
  active_tools: string[];
}

export interface LoraApiItem {
  name: string;
  exists_remote: boolean;
  description: string;
  trigger_words: string;
  default_strength: number | null;
}

export interface LoraCatalogResponse {
  remote_available: boolean;
  remote_error: string;
  items: LoraApiItem[];
}

export interface BridgeContext {
  isDark?: boolean;
  locale?: string;
  themeColors?: Record<string, string>;
}

export interface PluginBridge {
  ready(): Promise<BridgeContext | null | undefined>;
  apiGet<T>(route: string, params?: Record<string, string>): Promise<T>;
  apiPost<T>(route: string, body: Record<string, unknown>): Promise<T>;
  upload<T>(route: string, file: File): Promise<T>;
  onContext?(handler: (context: BridgeContext | null) => void): () => void;
  getContext?(): BridgeContext | null;
}

declare global {
  interface Window {
    AstrBotPluginView?: PluginBridge;
    AstrBotPluginPage?: PluginBridge;
  }
}

export const ROUTES = {
  LIST: "workflows",
  DETAIL: "workflow",
  UPLOAD: "workflow/upload",
  SAVE: "workflow/contract",
  PREVIEW: "workflow/preview",
  DELETE: "workflow/delete",
  LORAS: "loras",
  LORAS_DELETE: "loras/delete",
} as const;

export function resolveBrowserBridge(): PluginBridge | null {
  if (typeof window === "undefined") return null;
  return window.AstrBotPluginView ?? window.AstrBotPluginPage ?? null;
}
