import { describe, expect, it } from "vitest";
import type { WorkflowNode } from "../src/domain/bridge.ts";
import {
  applyRemoteFieldToRow,
  buildInspectPreview,
  collectLocalDraftIssues,
  contractToDraft,
  dateTemplateError,
  draftToContract,
  formatDefaultEditable,
  hasInputConstraints,
  isSameAsOriginal,
  syncRowAfterTypeChange,
  updateRowDefaultText,
} from "../src/domain/contract.ts";

const NODES: WorkflowNode[] = [
  {
    id: "1",
    class_type: "TestNode",
    title: "测试节点",
    lora_supported: false,
    fields: [
      { name: "num_null", is_link: false, value: null, link: null },
      { name: "num_empty", is_link: false, value: "", link: null },
      { name: "flag_str", is_link: false, value: "false", link: null },
      { name: "ratio", is_link: false, value: "16:9, HD", link: null },
      { name: "prefix", is_link: false, value: "out", link: null },
    ],
  },
  {
    id: "2",
    class_type: "SaveImage",
    title: "保存图像",
    lora_supported: false,
    fields: [{ name: "images", is_link: true, value: null, link: ["1", 0] }],
  },
];

describe("contract domain invariants", () => {
  it("数值默认值输入 0 时不会被 null 或空字符串原值误判为相同而吞掉", () => {
    expect(isSameAsOriginal("0", null, "integer")).toBe(false);
    expect(isSameAsOriginal("0", "", "number")).toBe(false);
    expect(isSameAsOriginal("0", false, "integer")).toBe(false);
    expect(isSameAsOriginal("0", 0, "integer")).toBe(true);

    const draft = contractToDraft(
      {
        version: 1,
        name: "demo",
        description: "desc",
        model_visible: true,
        inputs: {
          steps: {
            type: "integer",
            description: "步数",
            target: { node: "1", field: "num_null" },
          },
        },
        outputs: {
          image: { type: "image", target: { node: "2", field: "images" } },
        },
      },
      "demo",
      NODES,
    );
    const updated = updateRowDefaultText(draft.inputs[0]!, "0", NODES);
    expect(updated.hasDefault).toBe(true);
    expect(updated.defaultText).toBe("0");

    const contract = draftToContract({ ...draft, inputs: [updated] });
    expect(contract.inputs.steps?.default).toBe(0);
  });

  it("字符串 false 作为 boolean 原值正确格式化且无原值字段删空可取消 hasDefault", () => {
    expect(formatDefaultEditable("false", "boolean")).toBe("false");
    expect(isSameAsOriginal("false", "false", "boolean")).toBe(true);
    expect(isSameAsOriginal("true", "false", "boolean")).toBe(false);

    const draft = contractToDraft(null, "demo", NODES);
    const row = {
      ...contractToDraft(
        {
          version: 1,
          name: "demo",
          description: "desc",
          model_visible: true,
          inputs: {
            count: {
              type: "integer",
              description: "数量",
              target: { node: "999", field: "missing" },
            },
          },
          outputs: {
            image: { type: "image", target: { node: "2", field: "images" } },
          },
        },
        "demo",
        NODES,
      ).inputs[0]!,
    };
    const typed = updateRowDefaultText(row, "12", NODES);
    expect(typed.hasDefault).toBe(true);
    const cleared = updateRowDefaultText(typed, "", NODES);
    expect(cleared.hasDefault).toBe(false);
    expect(cleared.defaultText).toBe("");
    expect(draft.name).toBe("demo");
  });

  it("切换类型和同步远端约束会清理不适用约束与脏默认值", () => {
    const draft = contractToDraft(
      {
        version: 1,
        name: "demo",
        description: "desc",
        model_visible: true,
        inputs: {
          prompt: {
            type: "string",
            description: "提示词",
            default: "hello",
            minLength: 1,
            enum: ["a", "b"],
            target: { node: "1", field: "ratio" },
          },
        },
        outputs: {
          image: { type: "image", target: { node: "2", field: "images" } },
        },
      },
      "demo",
      NODES,
    );
    const asBool = syncRowAfterTypeChange(draft.inputs[0]!, "boolean", NODES);
    expect(asBool.hasDefault).toBe(false);
    expect(asBool.enumText).toBe("");
    expect(asBool.minLength).toBe("");
    expect(hasInputConstraints(asBool)).toBe(false);

    const syncedImg = applyRemoteFieldToRow(
      draft.inputs[0]!,
      {
        suggested_type: "IMAGE",
        required: true,
        enum: null,
        minimum: null,
        maximum: null,
      },
      NODES,
    );
    expect(syncedImg.type).toBe("image");
    expect(syncedImg.hasDefault).toBe(false);
    expect(syncedImg.defaultText).toBe("");
  });

  it("枚举与 LoRA 白名单仅按换行拆分以保留含逗号的真实名称", () => {
    const draft = contractToDraft(
      {
        version: 1,
        name: "demo",
        description: "desc",
        model_visible: true,
        inputs: {
          ratio: {
            type: "string",
            description: "比例",
            enum: ["16:9, Widescreen", "1:1, Square"],
            target: { node: "1", field: "ratio" },
          },
        },
        outputs: {
          image: { type: "image", target: { node: "2", field: "images" } },
        },
        loras: {
          style: {
            description: "风格",
            target: { node: "1" },
            allow: ["anime, v2.safetensors", "photo_v1.safetensors"],
          },
        },
      },
      "demo",
      NODES,
    );
    const out = draftToContract(draft);
    expect(out.inputs.ratio?.enum).toEqual(["16:9, Widescreen", "1:1, Square"]);
    expect(out.loras?.style?.allow).toEqual([
      "anime, v2.safetensors",
      "photo_v1.safetensors",
    ]);
  });

  it("严格校验日期占位符、数值上下界倒挂及重名预览去重", () => {
    expect(dateTemplateError("moss/%date:yyyy-MM-dd_HH-mm-ss%")).toBeNull();
    expect(dateTemplateError("moss/%date:invalid%")).not.toBeNull();
    expect(dateTemplateError("moss/%date:month%")).not.toBeNull();
    expect(dateTemplateError("moss/%date:%")).not.toBeNull();

    const draft = contractToDraft(
      {
        version: 1,
        name: "demo",
        description: "desc",
        model_visible: true,
        inputs: {
          steps: {
            type: "integer",
            description: "步数",
            minimum: 20,
            maximum: 10,
            target: { node: "1", field: "num_null" },
          },
        },
        outputs: {
          image: { type: "image", target: { node: "2", field: "images" } },
        },
      },
      "demo",
      NODES,
    );
    const issues = collectLocalDraftIssues(draft, NODES);
    expect(issues.some((item) => item.message.includes("最小值不能大于最大值"))).toBe(true);

    const dupDraft = {
      ...draft,
      inputs: [
        { ...draft.inputs[0]!, key: "dup", required: true },
        { ...draft.inputs[0]!, uid: "in_dup_2", key: "dup", required: true },
      ],
    };
    const preview = buildInspectPreview(dupDraft, NODES);
    expect(preview.schema.parameters.required).toEqual(["dup"]);
    expect(preview.visibleRows).toHaveLength(1);
  });
});
