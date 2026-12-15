"""LoRA 契约映射、按需查询、执行写入与 Web 元数据管理的行为测试。"""

import asyncio
import json
from pathlib import Path

from astrbot.api.web import PluginRequest, bind_request_context
from helpers import FakeComfyServer, FakeEvent, make_plugin, run_tool
from starlette.requests import Request

LORAS_ROUTE = "/astrbot_plugin_comfy_runner/loras"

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


def call_web(
    plugin,
    method: str,
    route: str,
    body: dict | None = None,
) -> tuple[int, dict]:
    """经插件注册的 Web API 入口发送请求并解析响应。"""
    handler = plugin.context.web_apis[(route, method)]
    raw = json.dumps(body).encode("utf-8") if body is not None else b""
    headers = [(b"content-type", b"application/json")] if body is not None else []
    scope = {
        "type": "http",
        "method": method,
        "path": route,
        "query_string": b"",
        "headers": headers,
    }
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": raw, "more_body": False}

    plugin_req = PluginRequest(
        Request(scope, receive),
        plugin_name="astrbot_plugin_comfy_runner",
    )

    async def invoke():
        with bind_request_context(plugin_req):
            return await handler()

    response = asyncio.run(invoke())
    return response.status_code, json.loads(response.body.decode("utf-8"))


def test_inspect_summary_and_on_demand_lora_query(tmp_path, monkeypatch):
    """常规 inspect 不拉远端且只吐摘要；带 lora_query 时实时过滤并合并触发词。"""
    plugin, _, server = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )
    plugin.loras.upsert(
        "anima/si_arknights_1600.safetensors",
        description="明日方舟终末地角色 Si",
        trigger_words=["siendfield", "si (arknights: endfield)"],
        default_strength=0.85,
    )
    event = FakeEvent(sender="9", group="2")

    server.object_info_status = 500
    summary = json.loads(run_tool(plugin, "comfy_inspect", event, workflow="anima_t2i"))
    assert summary["loras"]["main"]["supports_clip"] is False
    assert summary["loras"]["main"]["default"] == [
        {"name": "anima/style_default.safetensors", "strength": 0.9}
    ]

    server.object_info_status = 200
    all_view = json.loads(
        run_tool(
            plugin,
            "comfy_inspect",
            event,
            workflow="anima_t2i",
            lora_query="*",
        )
    )
    slot = all_view["loras"]["main"]
    names = [item["name"] for item in slot["items"]]
    assert names == [
        "anima/si_arknights_1600.safetensors",
        "anima/style_default.safetensors",
    ]
    assert "flux/other.safetensors" not in names

    searched = json.loads(
        run_tool(
            plugin,
            "comfy_inspect",
            event,
            workflow="anima_t2i",
            lora_query="siendfield",
            lora_slot="main",
        )
    )
    items = searched["loras"]["main"]["items"]
    assert len(items) == 1
    assert items[0]["trigger_words"] == ["siendfield", "si (arknights: endfield)"]
    assert items[0]["default_strength"] == 0.85

    bad_slot = run_tool(
        plugin,
        "comfy_inspect",
        event,
        workflow="anima_t2i",
        lora_slot="unknown",
    )
    assert "未知的 LoRA 挂载点" in bad_slot


def test_execute_rgthree_default_clear_replace_and_validation(tmp_path, monkeypatch):
    """Power Lora Loader 支持省略保留、空列表清空、非空替换与严格校验。"""
    plugin, _, server = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )
    plugin.loras.upsert(
        "anima/si_arknights_1600.safetensors",
        default_strength=0.8,
    )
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



def test_web_api_loras_list_save_and_clear(tmp_path, monkeypatch):
    """Web API 支持读取远端与本地元数据、批量保存及三字段清空删除。"""
    plugin, _, _ = setup_plugin(
        tmp_path,
        monkeypatch,
        [("anima", RGTHREE_WORKFLOW, RGTHREE_CONTRACT)],
    )

    status, body = call_web(
        plugin,
        "POST",
        LORAS_ROUTE,
        {
            "items": [
                {
                    "name": "anima/si_arknights_1600.safetensors",
                    "description": "角色 Si",
                    "trigger_words": ["siendfield"],
                    "default_strength": 0.9,
                }
            ]
        },
    )
    assert status == 200
    assert body["saved"] == 1

    status, listed = call_web(plugin, "GET", LORAS_ROUTE)
    assert status == 200
    assert listed["remote_available"] is True
    by_name = {item["name"]: item for item in listed["items"]}
    assert by_name["anima/si_arknights_1600.safetensors"]["description"] == "角色 Si"
    assert by_name["anima/si_arknights_1600.safetensors"]["trigger_words"] == [
        "siendfield"
    ]

    status, _ = call_web(
        plugin,
        "POST",
        LORAS_ROUTE,
        {
            "items": [
                {
                    "name": "anima/si_arknights_1600.safetensors",
                    "description": "",
                    "trigger_words": [],
                    "default_strength": None,
                }
            ]
        },
    )
    assert status == 200
    assert plugin.loras.list_all() == {}
