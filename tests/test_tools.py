"""工作流工具：清单、查看、准入与后台任务回收。"""

import asyncio
import json
from pathlib import Path

from helpers import FakeComfyServer, FakeEvent, make_plugin, run_tool, tool_of

WORKFLOW = {
    "1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
    "2": {"class_type": "KSampler", "inputs": {"seed": 4242}},
    "3": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
}

CONTRACT = {
    "version": 1,
    "name": "comfy_moss_t2i",
    "description": "使用 MOSS 工作流根据提示词生成图片",
    "model_visible": True,
    "inputs": {
        "prompt": {
            "type": "string",
            "description": "提示词",
            "required": True,
            "minLength": 1,
            "target": {"node": "1", "field": "text"},
        },
        "seed": {
            "type": "integer",
            "description": "随机种子",
            "target": {"node": "2", "field": "seed"},
        },
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "3", "field": "images"}},
    },
}


def setup(
    tmp_path: Path,
    monkeypatch,
    control: dict | None = None,
    execution: dict | None = None,
):
    """写一对启用契约与一对仅命令契约、装配插件并接管 HTTP。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True, exist_ok=True)
    hidden = json.loads(json.dumps(CONTRACT))
    hidden.update(model_visible=False, name="comfy_hidden")
    for stem, contract in (("moss", CONTRACT), ("hidden", hidden)):
        (workflow_dir / f"{stem}.json").write_text(
            json.dumps(WORKFLOW),
            encoding="utf-8",
        )
        (workflow_dir / f"{stem}.tool.json").write_text(
            json.dumps(contract),
            encoding="utf-8",
        )
    kwargs: dict = {
        "control": control
        or {"admin_ids": ["9"], "whitelist_ids": ["2"], "cooldown_seconds": 0},
    }
    if execution is not None:
        kwargs["execution"] = execution
    plugin, _ = make_plugin(tmp_path, monkeypatch, **kwargs)
    server = FakeComfyServer().install(monkeypatch)
    return plugin, server


def test_list_and_inspect_expose_public_contract_and_hide_internals(
    tmp_path, monkeypatch
):
    """清单只含模型可见工作流；查看带原值且隐藏节点映射，未知或仅命令工作流报错。"""
    plugin, _ = setup(tmp_path, monkeypatch)
    event = FakeEvent(sender="9", group="2")

    listed = json.loads(run_tool(plugin, "comfy_list", event))
    assert listed == [
        {
            "name": "comfy_moss_t2i",
            "description": "使用 MOSS 工作流根据提示词生成图片",
        }
    ]

    summary = run_tool(plugin, "comfy_inspect", event, workflow="comfy_moss_t2i")
    view = json.loads(summary)
    props = view["parameters"]["properties"]
    assert props["seed"]["default"] == 4242
    assert "default" not in props["prompt"]
    assert view["outputs"] == {"image": {"type": "image"}}
    assert "target" not in summary
    assert "1.text" not in summary
    assert str(tmp_path) not in summary

    unknown = run_tool(plugin, "comfy_inspect", event, workflow="comfy_hidden")
    assert unknown.startswith("❌")
    assert "未知的工作流: comfy_hidden" in unknown
    assert "comfy_moss_t2i" in unknown


def test_inspect_reads_default_from_current_workflow(tmp_path, monkeypatch):
    """工作流文件改动后，查看到的默认值实时同步。"""
    plugin, _ = setup(tmp_path, monkeypatch)
    workflow_path = tmp_path / "plugin_data" / "workflow" / "moss.json"
    workflow = json.loads(workflow_path.read_text(encoding="utf-8"))
    workflow["2"]["inputs"]["seed"] = 77
    workflow_path.write_text(json.dumps(workflow), encoding="utf-8")

    view = json.loads(
        run_tool(
            plugin,
            "comfy_inspect",
            FakeEvent(sender="9", group="2"),
            workflow="comfy_moss_t2i",
        )
    )

    assert view["parameters"]["properties"]["seed"]["default"] == 77


def test_access_guards_block_unlisted_and_lockdown(tmp_path, monkeypatch):
    """白名单外的群与全局锁定下的普通用户均无法发现工作流。"""
    plugin, _ = setup(tmp_path, monkeypatch)
    unlisted = run_tool(plugin, "comfy_list", FakeEvent(sender="5", group="8"))
    assert "不在白名单中" in unlisted
    assert "comfy_moss_t2i" not in unlisted

    locked_plugin, _ = setup(
        tmp_path / "locked",
        monkeypatch,
        control={"admin_ids": ["9"], "whitelist_ids": ["2"], "lockdown": True},
    )
    locked = run_tool(locked_plugin, "comfy_list", FakeEvent(sender="5", group="2"))
    assert "全局锁定" in locked


def test_terminate_cancels_pending_delivery(tmp_path, monkeypatch):
    """插件卸载时取消挂起的后台交付并归还并发名额。"""
    plugin, server = setup(tmp_path, monkeypatch, execution={"max_concurrency": 1})
    server.history_reply = {}
    event = FakeEvent(sender="9", group="2")

    async def scenario() -> tuple[str, str]:
        tool = tool_of(plugin, "comfy_execute")
        first = await tool.handler(
            event,
            workflow="comfy_moss_t2i",
            arguments={"prompt": "一只猫"},
        )
        await plugin.terminate()
        second = await tool.handler(
            event,
            workflow="comfy_moss_t2i",
            arguments={"prompt": "一只狗"},
        )
        await plugin.terminate()
        return first, second

    first, second = asyncio.run(scenario())

    assert "已提交" in first
    assert "已提交" in second
    assert event.sent == []
