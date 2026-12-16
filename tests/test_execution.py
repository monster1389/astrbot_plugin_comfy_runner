"""工作流执行：提交隔离、参数校验、产物交付、失败通知与并发边界。"""

import asyncio
import json
from datetime import datetime
from pathlib import Path

from astrbot.api.message_components import File, Image, Plain, Record, Video
from helpers import (
    FakeComfyServer,
    FakeEvent,
    make_plugin,
    run_tool,
    sent_texts,
    tool_of,
    wait_background,
)

WORKFLOW = {
    "1": {"class_type": "CLIPTextEncode", "inputs": {"text": "默认提示词"}},
    "2": {
        "class_type": "KSampler",
        "inputs": {"seed": 111, "steps": 20, "noise_seed": 999},
    },
    "3": {"class_type": "SaveImage", "inputs": {"images": ["2", 0]}},
}

CONTRACT = {
    "version": 1,
    "name": "comfy_test_t2i",
    "description": "测试文生图",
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
            "minimum": 0,
            "target": {"node": "2", "field": "seed"},
        },
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "3", "field": "images"}},
    },
}

SUCCESS = {
    "p1": {
        "status": {"status_str": "success", "completed": True},
        "outputs": {
            "3": {
                "images": [{"filename": "out.png", "subfolder": "", "type": "output"}]
            }
        },
    }
}


def setup(
    tmp_path: Path,
    monkeypatch,
    contract: dict | None = None,
    workflow: dict | None = None,
    execution: dict | None = None,
    control: dict | None = None,
):
    """写工作流与契约，装配插件并接管 HTTP。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True, exist_ok=True)
    (workflow_dir / "test.json").write_text(
        json.dumps(WORKFLOW if workflow is None else workflow),
        encoding="utf-8",
    )
    (workflow_dir / "test.tool.json").write_text(
        json.dumps(CONTRACT if contract is None else contract),
        encoding="utf-8",
    )
    kwargs: dict = {
        "control": control
        or {
            "admin_ids": ["9"],
            "whitelist_ids": ["2"],
            "cooldown_seconds": 0,
            "default_group_policy": "full",
        }
    }
    if execution is not None:
        kwargs["execution"] = execution
    plugin, _ = make_plugin(tmp_path, monkeypatch, **kwargs)
    server = FakeComfyServer().install(monkeypatch)
    server.history_reply = SUCCESS
    return plugin, server


def execute(plugin, event: FakeEvent | None = None, params=None) -> str:
    """调用执行工具并等待后台交付。"""
    return run_tool(
        plugin,
        "comfy_execute",
        event or FakeEvent(sender="5", group="2"),
        workflow="comfy_test_t2i",
        arguments={"prompt": "一只猫"} if params is None else params,
    )


def test_async_submit_and_isolated_workflow_arguments(tmp_path, monkeypatch):
    """提交立即返回且隐藏内部路径；省略参数恢复原值，未映射字段与原文件不被修改。"""
    plugin, server = setup(tmp_path, monkeypatch)
    workflow_path = tmp_path / "plugin_data" / "workflow" / "test.json"
    original_raw = workflow_path.read_text(encoding="utf-8")
    event = FakeEvent(sender="5", group="2")

    async def scenario() -> tuple[str, int]:
        summary = await tool_of(plugin, "comfy_execute").handler(
            event,
            workflow="comfy_test_t2i",
            arguments={"prompt": "一次", "seed": 77},
        )
        sent_before = len(event.sent)
        await wait_background(plugin)
        return summary, sent_before

    summary, sent_before = asyncio.run(scenario())
    assert summary.startswith("已提交")
    assert sent_before == 0
    assert len(event.sent) == 1
    assert isinstance(event.sent[0][1][0], Image)
    assert "127.0.0.1" not in summary
    assert str(tmp_path) not in summary

    execute(plugin, params={"prompt": "二次"})
    assert server.submissions[0]["2"]["inputs"]["seed"] == 77
    assert server.submissions[1]["2"]["inputs"]["seed"] == 111
    assert server.submissions[1]["2"]["inputs"]["noise_seed"] == 999
    assert workflow_path.read_text(encoding="utf-8") == original_raw


def test_argument_and_access_validation_block_submission(tmp_path, monkeypatch):
    """缺必填、未知参数、非对象参数、未知工作流与敏感词均拦截且不提交。"""
    plugin, server = setup(tmp_path, monkeypatch)

    assert "缺少必填参数" in execute(plugin, params={})
    assert "未声明参数" in execute(plugin, params={"prompt": "ok", "extra": 1})
    assert execute(plugin, params="not-an-object").startswith("❌")
    unknown = run_tool(
        plugin,
        "comfy_execute",
        FakeEvent(sender="5", group="2"),
        workflow="comfy_nope",
        arguments={"prompt": "ok"},
    )
    assert "未知的工作流" in unknown
    assert "comfy_test_t2i" in unknown

    rejected = execute(plugin, params={"prompt": "blood gore scene"})
    assert "敏感词" in rejected
    assert server.submissions == []


def test_submit_errors_reported_to_model(tmp_path, monkeypatch):
    """ComfyUI 提交报错（error/node_errors/非 200）均直接返回给模型。"""
    plugin, server = setup(tmp_path, monkeypatch)

    server.prompt_response = (200, {"error": {"message": "bad prompt"}})
    assert "bad prompt" in execute(plugin)

    server.prompt_response = (
        200,
        {"node_errors": {"1": {"errors": [{"message": "value invalid"}]}}},
    )
    res_node = execute(plugin)
    assert "1" in res_node and "value invalid" in res_node

    server.prompt_response = (500, {"error": "server boom"})
    assert execute(plugin).startswith("❌")


def test_background_failure_missing_output_download_error_and_timeout(
    tmp_path, monkeypatch
):
    """执行失败、声明产物缺失、下载失败与超时均在后台向会话发送对应通知。"""
    plugin, server = setup(
        tmp_path,
        monkeypatch,
        execution={"timeout_seconds": 1, "poll_interval_seconds": 0.1},
    )

    server.history_reply = {
        "p1": {
            "status": {
                "status_str": "error",
                "completed": True,
                "messages": [
                    ["execution_error", {"node_id": "2", "exception_message": "OOM"}]
                ],
            },
            "outputs": {},
        }
    }
    e1 = FakeEvent(sender="5", group="2")
    execute(plugin, e1)
    assert any("OOM" in t for t in sent_texts(e1))

    server.history_reply = {
        "p1": {"status": {"status_str": "success", "completed": True}, "outputs": {}}
    }
    e2 = FakeEvent(sender="5", group="2")
    execute(plugin, e2)
    assert any("缺少" in t or "产物" in t for t in sent_texts(e2))

    server.history_reply = SUCCESS
    server.view_response = (500, b"")
    e3 = FakeEvent(sender="5", group="2")
    execute(plugin, e3)
    assert any("下载" in t or "失败" in t for t in sent_texts(e3))

    server.view_response = (200, b"png")
    server.history_reply = {}
    server.submissions.clear()
    e4 = FakeEvent(sender="5", group="2")
    execute(plugin, e4)
    assert any("超时" in t or "未知" in t for t in sent_texts(e4))
    assert len(server.submissions) == 1


def test_multi_type_artifacts_delivered_individually(tmp_path, monkeypatch):
    """视频、音频、普通文件与文本产物分别按对应组件独立发送，文本不触发下载。"""
    contract = json.loads(json.dumps(CONTRACT))
    contract["outputs"] = {
        "video": {"type": "video", "target": {"node": "3", "field": "gifs"}},
        "audio": {"type": "audio", "target": {"node": "4", "field": "audio"}},
        "doc": {"type": "file", "target": {"node": "5", "field": "files"}},
        "caption": {"type": "text", "target": {"node": "6", "field": "text"}},
    }
    workflow = dict(WORKFLOW)
    workflow["4"] = {"class_type": "SaveAudio", "inputs": {}}
    workflow["5"] = {"class_type": "SaveFile", "inputs": {}}
    workflow["6"] = {"class_type": "ShowText", "inputs": {}}
    plugin, server = setup(tmp_path, monkeypatch, contract=contract, workflow=workflow)
    server.history_reply = {
        "p1": {
            "status": {"status_str": "success", "completed": True},
            "outputs": {
                "3": {
                    "gifs": [{"filename": "a.mp4", "subfolder": "", "type": "output"}]
                },
                "4": {
                    "audio": [{"filename": "b.wav", "subfolder": "", "type": "output"}]
                },
                "5": {
                    "files": [
                        {"filename": "report.txt", "subfolder": "", "type": "output"}
                    ]
                },
                "6": {"text": ["生成说明"]},
            },
        }
    }
    event = FakeEvent(sender="5", group="2")

    execute(plugin, event)

    components = [chain[0] for _, chain in event.sent]
    assert len(components) == 4
    assert {type(c) for c in components} == {Video, Record, File, Plain}
    file_comp = next(c for c in components if isinstance(c, File))
    plain_comp = next(c for c in components if isinstance(c, Plain))
    assert file_comp.name == "report.txt"
    assert plain_comp.text == "生成说明"
    assert len(server.downloads) == 3


def test_text_artifact_rejects_non_string_entry(tmp_path, monkeypatch):
    """文本产物含非字符串条目时向会话报错。"""
    contract = json.loads(json.dumps(CONTRACT))
    contract["outputs"] = {
        "caption": {"type": "text", "target": {"node": "3", "field": "text"}}
    }
    plugin, server = setup(tmp_path, monkeypatch, contract=contract)
    server.history_reply = {
        "p1": {
            "status": {"status_str": "success", "completed": True},
            "outputs": {"3": {"text": [123]}},
        }
    }
    event = FakeEvent(sender="5", group="2")

    execute(plugin, event)
    assert sent_texts(event) == [
        "❌ 工作流 comfy_test_t2i 执行失败：产物 caption 的第 1 项不是文本"
    ]


def test_concurrency_limit_rejects_and_releases_after_timeout(tmp_path, monkeypatch):
    """并发已满时直接拒绝不提交；超时结束后归还名额，下次可正常提交。"""
    plugin, server = setup(
        tmp_path,
        monkeypatch,
        execution={
            "max_concurrency": 1,
            "timeout_seconds": 1,
            "poll_interval_seconds": 0.1,
        },
    )
    server.history_reply = {}
    event = FakeEvent(sender="5", group="2")

    async def scenario() -> tuple[str, str, str]:
        tool = tool_of(plugin, "comfy_execute")
        first = await tool.handler(
            event, workflow="comfy_test_t2i", arguments={"prompt": "一次"}
        )
        second = await tool.handler(
            event, workflow="comfy_test_t2i", arguments={"prompt": "二次"}
        )
        await wait_background(plugin)
        server.history_reply = SUCCESS
        third = await tool.handler(
            event, workflow="comfy_test_t2i", arguments={"prompt": "三次"}
        )
        await wait_background(plugin)
        return first, second, third

    first, second, third = asyncio.run(scenario())
    assert first.startswith("已提交")
    assert second == "⚠️ 并发已满（上限 1），请稍后重试"
    assert third.startswith("已提交")
    assert len(server.submissions) == 2


def test_default_override_precedence_and_date_expansion(tmp_path, monkeypatch):
    """参数取值遵循 传参 > default > 工作流原值，且字符串 default 展开日期。"""
    contract = json.loads(json.dumps(CONTRACT))
    contract["inputs"]["seed"]["default"] = 42
    contract["inputs"]["prefix"] = {
        "type": "string",
        "description": "文件前缀",
        "visible": False,
        "default": "comfy/%date:yyyy-MM-dd%/out",
        "target": {"node": "3", "field": "filename_prefix"},
    }
    workflow = json.loads(json.dumps(WORKFLOW))
    workflow["3"]["inputs"]["filename_prefix"] = "orig"
    plugin, server = setup(tmp_path, monkeypatch, contract=contract, workflow=workflow)

    execute(plugin, params={"prompt": "猫"})
    execute(plugin, params={"prompt": "狗", "seed": 99})

    today = datetime.now().strftime("%Y-%m-%d")
    assert server.submissions[0]["2"]["inputs"]["seed"] == 42
    assert server.submissions[1]["2"]["inputs"]["seed"] == 99
    assert server.submissions[0]["3"]["inputs"]["filename_prefix"] == (
        f"comfy/{today}/out"
    )
    saved = json.loads(
        (tmp_path / "plugin_data" / "workflow" / "test.json").read_text(
            encoding="utf-8"
        )
    )
    assert saved["3"]["inputs"]["filename_prefix"] == "orig"
