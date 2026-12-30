import { describe, expect, it } from "vitest";
import type { WorkflowNode } from "../src/domain/bridge.ts";
import {
  applyRemoteFieldToRow,
  buildInspectPreview,
  collectLocalDraftIssues,
  contractToDraft,
  draftToContract,
  hasInputConstraints,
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
  it("数值默认值输入 0 时不会被 null 原值误判相同而吞掉", () => {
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

    const contract = draftToContract({ ...draft, inputs: [updated] });
    expect(contract.inputs.steps?.default).toBe(0);
  });

  it("字符串 false 原值正确回填且无原值字段删空可取消默认值覆盖", () => {
    const draft = contractToDraft(
      {
        version: 1,
        name: "demo",
        description: "desc",
        model_visible: true,
        inputs: {
          enabled: {
            type: "boolean",
            description: "开关",
            target: { node: "1", field: "flag_str" },
          },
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
    );
    expect(draft.inputs[0]?.defaultText).toBe("false");
    expect(draft.inputs[0]?.hasDefault).toBe(false);

    const typed = updateRowDefaultText(draft.inputs[1]!, "12", NODES);
    expect(typed.hasDefault).toBe(true);
    const cleared = updateRowDefaultText(typed, "", NODES);
    expect(cleared.hasDefault).toBe(false);
    expect(draftToContract({ ...draft, inputs: [draft.inputs[0]!, cleared] }).inputs.count?.default).toBeUndefined();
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

  it("非法枚举项、非法上下界与日期占位符在校验和序列化阶段均被拦截而非静默丢弃", () => {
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
          prefix: {
            type: "string",
            description: "前缀",
            visible: false,
            default: "moss/%date:invalid%",
            target: { node: "1", field: "prefix" },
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
    expect(issues.some((item) => item.message.includes("日期占位符"))).toBe(true);
    expect(() => draftToContract(draft)).toThrow("最小值不能大于最大值");

    const badLimitDraft = {
      ...draft,
      inputs: [{ ...draft.inputs[0]!, minimum: "abc", maximum: "" }],
    };
    expect(() => draftToContract(badLimitDraft)).toThrow("最小值");

    const badEnumDraft = {
      ...draft,
      inputs: [{ ...draft.inputs[0]!, minimum: "", maximum: "", enumText: "10\nnot_int" }],
    };
    expect(() => draftToContract(badEnumDraft)).toThrow("枚举项");

    const dupDraft = {
      ...draft,
      inputs: [
        { ...draft.inputs[0]!, key: "dup", required: true, minimum: "", maximum: "" },
        { ...draft.inputs[0]!, uid: "in_dup_2", key: "dup", required: true, minimum: "", maximum: "" },
      ],
    };
    const preview = buildInspectPreview(dupDraft, NODES);
    expect(preview.schema.parameters.required).toEqual(["dup"]);
    expect(preview.visibleRows).toHaveLength(1);
  });
});
