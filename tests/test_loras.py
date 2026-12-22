"""LoRA 契约映射、按需查询、执行写入与 Web 元数据管理的行为测试。"""

import json
from pathlib import Path

from helpers import (
    FakeComfyServer,
    FakeEvent,
    call_web_api,
    collect,
    make_plugin,
    run_tool,
)

LORAS_ROUTE = "/astrbot_plugin_comfy_runner/loras"
LORAS_DELETE_ROUTE = "/astrbot_plugin_comfy_runner/loras/delete"

RGTHREE_WORKFLOW = {
    "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "anima.safetensors"}},
    "2": {
        "class_type": "Power Lora Loader (rgthree)",
        "inputs": {
            "PowerLoraLoaderHeaderWidget": {"type": "PowerLoraLoaderHeaderWidget"},
            "lora_1": {
                "on": True,
                "lora": "anima/style_default.safetensors",
                "strength": 0.9,
            },
            "model": ["1", 0],
        },
    },
    "3": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
    "4": {
        "class_type": "KSampler",
        "inputs": {"model": ["2", 0], "positive": ["3", 0]},
    },
    "5": {"class_type": "SaveImage", "inputs": {"images": ["4", 0]}},
}

RGTHREE_CONTRACT = {
    "version": 1,
    "name": "anima_t2i",
    "description": "Anima 画图",
    "model_visible": True,
    "inputs": {
        "prompt": {
            "type": "string",
            "description": "正向提示词",
            "required": True,
            "target": {"node": "3", "field": "text"},
        }
    },
    "loras": {
        "main": {
            "description": "主模型 LoRA（角色与画风）",
            "target": {"node": "2"},
            "allow": ["anima/*"],
        }
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "5", "field": "images"}},
    },
}

CHAIN_WORKFLOW = {
    "1": {
        "class_type": "CheckpointLoaderSimple",
        "inputs": {"ckpt_name": "base.safetensors"},
    },
    "2": {
        "class_type": "LoraLoader",
        "inputs": {
            "model": ["1", 0],
            "clip": ["1", 1],
            "lora_name": "sd/old.safetensors",
            "strength_model": 1.0,
            "strength_clip": 1.0,
        },
    },
    "3": {
        "class_type": "CLIPTextEncode",
        "inputs": {"text": "", "clip": ["2", 1]},
    },
    "4": {
        "class_type": "KSampler",
        "inputs": {"model": ["2", 0], "positive": ["3", 0]},
    },
    "5": {"class_type": "SaveImage", "inputs": {"images": ["4", 0]}},
}

CHAIN_CONTRACT = {
    "version": 1,
    "name": "chain_t2i",
    "description": "原生 LoraLoader 画图",
    "model_visible": True,
    "inputs": {
        "prompt": {
            "type": "string",
            "description": "正向提示词",
            "required": True,
            "target": {"node": "3", "field": "text"},
        }
    },
    "loras": {
        "base": {
            "description": "基础阶段 LoRA",
            "target": {"node": "2"},
        }
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "5", "field": "images"}},
    },
}

REMOTE_LORA_INFO = {
    "LoraLoader": {
        "input": {
            "required": {
                "lora_name": [
                    [
                        "anima/si_arknights_1600.safetensors",
                        "anima/style_default.safetensors",
                        "flux/other.safetensors",
                        "sd/a.safetensors",
                        "sd/b.safetensors",
                    ]
                ]
            }
        }
    }
}


def setup_plugin(tmp_path: Path, monkeypatch, pairs: list[tuple[str, dict, dict]]):
    """写入工作流与契约并装配插件与假 ComfyUI 服务。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True, exist_ok=True)
    for stem, workflow, contract in pairs:
        (workflow_dir / f"{stem}.json").write_text(
            json.dumps(workflow),
            encoding="utf-8",
        )
        (workflow_dir / f"{stem}.tool.json").write_text(
            json.dumps(contract),
            encoding="utf-8",
        )
    plugin, context = make_plugin(
        tmp_path,
        monkeypatch,
        control={"admin_ids": ["9"], "whitelist_ids": ["2"], "cooldown_seconds": 0},
        execution={"poll_interval_seconds": 0.01, "timeout_seconds": 2},
    )
    server = FakeComfyServer().install(monkeypatch)
    server.object_info = REMOTE_LORA_INFO
    server.history_reply = {
        "p1": {
            "status": {"status_str": "success", "completed": True},
            "outputs": {
                "5": {
                    "images": [
                        {"filename": "out.png", "subfolder": "", "type": "output"}
                    ]
                }
            },
        }
    }
    return plugin, context, server


def save_lora_metadata(plugin, items: list[dict]) -> tuple[int, dict]:
    """经由 /loras 入口写入全局 LoRA 元数据。"""
    return call_web_api(plugin, "POST", LORAS_ROUTE, payload={"items": items})


def test_inspect_lists_available_loras_and_fetches_details_in_batch(
    tmp_path,
    monkeypatch,
):
    """Inspect 顺手带出不含触发词的可用清单；传 lora_names 时批量返回多行触发词。"""
    plugin, _, _ = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )
    multiline_triggers = "Default: siendfield, green hair\n\nAlt: si_alt, white dress"
    status, _ = save_lora_metadata(
        plugin,
        [
            {
                "name": "anima/si_arknights_1600.safetensors",
                "description": "明日方舟终末地角色 Si",
                "trigger_words": multiline_triggers,
                "default_strength": 0.85,
            },
            {
                "name": "anima/style_default.safetensors",
                "description": "默认照片画风",
                "trigger_words": "@anifr",
                "default_strength": 0.9,
            },
        ],
    )
    assert status == 200
    event = FakeEvent(sender="9", group="2")

    summary = json.loads(run_tool(plugin, "comfy_inspect", event, workflow="anima_t2i"))
    slot = summary["loras"]["main"]
    assert slot["supports_clip"] is False
    assert slot["default"] == [
        {"name": "anima/style_default.safetensors", "strength": 0.9}
    ]
    assert slot["available"] == [
        {
            "name": "anima/si_arknights_1600.safetensors",
            "description": "明日方舟终末地角色 Si",
        },
        {
            "name": "anima/style_default.safetensors",
            "description": "默认照片画风",
        },
    ]
    for item in slot["available"]:
        assert "trigger_words" not in item
        assert "default_strength" not in item

    details = json.loads(
        run_tool(
            plugin,
            "comfy_inspect",
            event,
            workflow="anima_t2i",
            lora_names=[
                "anima/si_arknights_1600.safetensors",
                "anima/style_default.safetensors",
            ],
        )
    )
    assert details["loras"] == [
        {
            "name": "anima/si_arknights_1600.safetensors",
            "description": "明日方舟终末地角色 Si",
            "trigger_words": multiline_triggers,
            "default_strength": 0.85,
        },
        {
            "name": "anima/style_default.safetensors",
            "description": "默认照片画风",
            "trigger_words": "@anifr",
            "default_strength": 0.9,
        },
    ]

    disallowed = run_tool(
        plugin,
        "comfy_inspect",
        event,
        workflow="anima_t2i",
        lora_names=["flux/other.safetensors"],
    )
    assert "不在工作流 anima_t2i 的允许范围内" in disallowed


def test_execute_rgthree_default_clear_replace_and_validation(tmp_path, monkeypatch):
    """Power Lora Loader 支持省略保留、空列表清空、非空替换与严格校验。"""
    plugin, _, server = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )
    status, _ = save_lora_metadata(
        plugin,
        [
            {
                "name": "anima/si_arknights_1600.safetensors",
                "default_strength": 0.8,
            }
        ],
    )
    assert status == 200
    event = FakeEvent(sender="9", group="2")

    server.object_info_status = 500
    run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="anima_t2i",
        arguments={"prompt": "hi"},
        deliver=False,
    )
    assert server.submissions[-1]["2"]["inputs"]["lora_1"]["lora"] == (
        "anima/style_default.safetensors"
    )

    run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="anima_t2i",
        arguments={"prompt": "hi"},
        loras={"main": []},
        deliver=False,
    )
    assert "lora_1" not in server.submissions[-1]["2"]["inputs"]

    server.object_info_status = 200
    run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="anima_t2i",
        arguments={"prompt": "hi"},
        loras={
            "main": [
                {"name": "anima/si_arknights_1600.safetensors"},
                {"name": "anima/style_default.safetensors", "strength": 0.6},
            ]
        },
        deliver=False,
    )
    node_inputs = server.submissions[-1]["2"]["inputs"]
    assert node_inputs["lora_1"] == {
        "on": True,
        "lora": "anima/si_arknights_1600.safetensors",
        "strength": 0.8,
    }
    assert node_inputs["lora_2"] == {
        "on": True,
        "lora": "anima/style_default.safetensors",
        "strength": 0.6,
    }

    disallowed = run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="anima_t2i",
        arguments={"prompt": "hi"},
        loras={"main": [{"name": "flux/other.safetensors"}]},
        deliver=False,
    )
    assert "不在挂载点 main 的允许范围内" in disallowed

    bad_clip = run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="anima_t2i",
        arguments={"prompt": "hi"},
        loras={
            "main": [
                {"name": "anima/si_arknights_1600.safetensors", "strength_clip": 0.5}
            ]
        },
        deliver=False,
    )
    assert "不支持 strength_clip" in bad_clip



def test_execute_chain_loader_bypass_and_multi_clone(tmp_path, monkeypatch):
    """原生 LoraLoader 支持空列表旁路与多 LoRA 自动串行克隆。"""
    plugin, _, server = setup_plugin(
        tmp_path,
        monkeypatch,
        [("chain", CHAIN_WORKFLOW, CHAIN_CONTRACT)],
    )
    event = FakeEvent(sender="9", group="2")

    run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="chain_t2i",
        arguments={"prompt": "hi"},
        loras={"base": []},
        deliver=False,
    )
    bypassed = server.submissions[-1]
    assert "2" not in bypassed
    assert bypassed["4"]["inputs"]["model"] == ["1", 0]
    assert bypassed["3"]["inputs"]["clip"] == ["1", 1]

    run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="chain_t2i",
        arguments={"prompt": "hi"},
        loras={
            "base": [
                {"name": "sd/a.safetensors", "strength": 0.9, "strength_clip": 0.7},
                {"name": "sd/b.safetensors", "strength": 0.5},
            ]
        },
        deliver=False,
    )
    chained = server.submissions[-1]
    assert chained["2"]["inputs"]["lora_name"] == "sd/a.safetensors"
    assert chained["2"]["inputs"]["strength_clip"] == 0.7
    clone_id = chained["4"]["inputs"]["model"][0]
    assert clone_id != "2"
    assert chained[clone_id]["inputs"]["model"] == ["2", 0]
    assert chained[clone_id]["inputs"]["clip"] == ["2", 1]
    assert chained[clone_id]["inputs"]["lora_name"] == "sd/b.safetensors"
    assert chained[clone_id]["inputs"]["strength_clip"] == 0.5
    assert chained["3"]["inputs"]["clip"] == [clone_id, 1]



def test_web_api_loras_multiline_triggers_legacy_compat_and_delete(
    tmp_path,
    monkeypatch,
):
    """Web API 保留多行触发词、兼容读取旧数组格式，并支持批量删除元数据。"""
    import sqlite3

    plugin, _, _ = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )

    multiline = "Uniform: marian, blue hat\nQueen: marian_queen, black crown"
    status, body = save_lora_metadata(
        plugin,
        [
            {
                "name": "anima/si_arknights_1600.safetensors",
                "description": "角色 Si",
                "trigger_words": multiline,
                "default_strength": 0.9,
            },
            {
                "name": "orphan/old.safetensors",
                "description": "孤立记录",
                "trigger_words": "",
                "default_strength": None,
            },
        ],
    )
    assert status == 200
    assert body["saved"] == 2

    db_path = tmp_path / "plugin_data" / "tasks.db"
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO lora_metadata ("
            "name, description, trigger_words_json, default_strength, updated_at"
            ") VALUES (?, ?, ?, ?, ?)",
            (
                "orphan/legacy.safetensors",
                "旧格式",
                json.dumps(["tag1", "tag2"]),
                None,
                1.0,
            ),
        )

    status, local_only = call_web_api(
        plugin,
        "GET",
        LORAS_ROUTE,
        query={"remote": "false"},
    )
    assert status == 200
    assert local_only["remote_available"] is False
    assert local_only["remote_error"] == ""
    assert len(local_only["items"]) == 3

    status, listed = call_web_api(plugin, "GET", LORAS_ROUTE)
    assert status == 200
    assert listed["remote_available"] is True
    by_name = {item["name"]: item for item in listed["items"]}
    assert by_name["anima/si_arknights_1600.safetensors"]["trigger_words"] == multiline
    assert by_name["orphan/legacy.safetensors"]["trigger_words"] == "tag1, tag2"
    assert by_name["orphan/old.safetensors"]["exists_remote"] is False

    status, deleted = call_web_api(
        plugin,
        "POST",
        LORAS_DELETE_ROUTE,
        payload={"names": ["orphan/old.safetensors", "orphan/legacy.safetensors"]},
    )
    assert status == 200
    assert deleted["deleted"] == 2

    status, after_delete = call_web_api(plugin, "GET", LORAS_ROUTE)
    assert status == 200
    remaining = {item["name"] for item in after_delete["items"]}
    assert "orphan/old.safetensors" not in remaining
    assert "orphan/legacy.safetensors" not in remaining


def test_interactive_run_rejects_broken_lora_target(tmp_path, monkeypatch):
    """手动 /comfy run 在工作流 LoRA 节点被破坏时应直接拒绝，不进入收集。"""
    plugin, _, _ = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )
    broken = {k: v for k, v in RGTHREE_WORKFLOW.items() if k != "2"}
    workflow_path = tmp_path / "plugin_data" / "workflow" / "anima.json"
    workflow_path.write_text(json.dumps(broken), encoding="utf-8")

    event = FakeEvent(text="/comfy run anima_t2i", sender="9", group="2")
    outputs = collect(plugin.cmd_comfy_run(event))
    assert len(outputs) == 1
    assert "❌" in outputs[0][1]
    assert "节点 2" in outputs[0][1]


def test_inspect_lora_query_uses_short_object_info_timeout(tmp_path, monkeypatch):
    """按需查询远端 LoRA 应使用短超时，而非继承生图执行超时。"""
    from astrbot_plugin_comfy_runner.comfy_runner.core import loras as loras_mod

    monkeypatch.setattr(loras_mod, "OBJECT_INFO_TIMEOUT_SECONDS", 0.05, raising=False)
    plugin, _, server = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )
    server.object_info_delay = 0.25
    event = FakeEvent(sender="9", group="2")

    reply = run_tool(
        plugin,
        "comfy_inspect",
        event,
        workflow="anima_t2i",
    )
    assert "超时" in reply
