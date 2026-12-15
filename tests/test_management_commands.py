"""管理命令与访问隔离的用户可见行为。"""

import asyncio
import json
from pathlib import Path

from helpers import FakeComfyServer, FakeEvent, collect, make_plugin, run_tool

WORKFLOW = {
    "1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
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
            "target": {"node": "1", "field": "text"},
        }
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "3", "field": "images"}},
    },
}


def admin_overrides() -> dict:
    """管理员在群 2 的访问配置。"""
    return {"admin_ids": ["9"], "whitelist_ids": ["2"]}


def write_workflow_dir(tmp_path: Path) -> Path:
    """写一份工作流与契约，返回工作流目录。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True)
    (workflow_dir / "moss.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "moss.tool.json").write_text(
        json.dumps(CONTRACT),
        encoding="utf-8",
    )
    return workflow_dir


def test_list_and_help_respect_role_visibility(tmp_path, monkeypatch):
    """管理员 /comfy ls 看配对与校验状态，普通用户只看可用清单，help 列工作流。"""
    workflow_dir = write_workflow_dir(tmp_path)
    (workflow_dir / "plain.json").write_text("{}", encoding="utf-8")
    (workflow_dir / "moss.steps.json").write_text("{}", encoding="utf-8")
    (workflow_dir / "cmd_only.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "cmd_only.tool.json").write_text(
        json.dumps(dict(CONTRACT, name="comfy_cmd_only", model_visible=False)),
        encoding="utf-8",
    )
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())

    orphan = dict(CONTRACT, name="comfy_orphan", model_visible=False)
    (workflow_dir / "orphan.tool.json").write_text(
        json.dumps(orphan),
        encoding="utf-8",
    )

    admin_ls = collect(plugin.cmd_comfy_list(FakeEvent("/comfy ls", sender="9")))[0][1]
    assert "✅ moss.json -> comfy_moss_t2i [模型可见]" in admin_ls
    assert "⚠️ plain.json 无配套契约" in admin_ls
    assert (
        "❌ orphan.tool.json -> comfy_orphan [仅命令] 缺少工作流 orphan.json"
        in admin_ls
    )
    assert "moss.steps.json" not in admin_ls

    user_ls = collect(plugin.cmd_comfy_list(FakeEvent("/comfy ls", sender="5")))[0][1]
    assert "1. comfy_cmd_only [仅命令]" in user_ls
    assert "2. comfy_moss_t2i [模型可见]" in user_ls
    assert "moss.json" not in user_ls
    assert "目录:" not in user_ls

    help_text = collect(plugin.cmd_comfy_help(FakeEvent("/comfy help", sender="9")))[0][
        1
    ]
    assert "可用工作流：comfy_cmd_only, comfy_moss_t2i" in help_text
    assert "/comfy run" in help_text
    assert "/comfy reload" in help_text


def test_policy_and_lock_commands_take_effect(tmp_path, monkeypatch):
    """/comfy policy 与 /comfy lock 立即生效并拒绝非法值。"""
    write_workflow_dir(tmp_path)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())

    bad = collect(
        plugin.cmd_set_policy(FakeEvent("/comfy policy max", sender="9", group="2"))
    )[0][1]
    assert "无效级别" in bad

    set_ok = collect(
        plugin.cmd_set_policy(FakeEvent("/comfy policy full", sender="9", group="2"))
    )[0][1]
    assert "已将本群违禁级别设置为：full" in set_ok
    query = collect(
        plugin.cmd_set_policy(FakeEvent("/comfy policy", sender="9", group="2"))
    )[0][1]
    assert "full" in query

    on = collect(plugin.cmd_comfy_lock(FakeEvent("/comfy lock on", sender="9")))[0][1]
    assert "已开启全局锁定" in on
    blocked = run_tool(plugin, "comfy_list", FakeEvent(sender="5", group="2"))
    assert "全局锁定" in blocked

    off = collect(plugin.cmd_comfy_lock(FakeEvent("/comfy lock off", sender="9")))[0][1]
    assert "已关闭全局锁定" in off
    restored = run_tool(plugin, "comfy_list", FakeEvent(sender="5", group="2"))
    assert "comfy_moss_t2i" in restored


def test_reload_command_lifecycle_and_rollback(tmp_path, monkeypatch):
    """/comfy reload 鉴权、新增注册、全删移除、损坏时保留原状态。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    asyncio.run(plugin.initialize())
    assert plugin.context.llm_tools == []

    denied = collect(plugin.cmd_comfy_reload(FakeEvent("/comfy reload", sender="5")))[
        0
    ][1]
    assert "权限不足" in denied

    (workflow_dir / "moss.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "moss.tool.json").write_text(
        json.dumps(CONTRACT),
        encoding="utf-8",
    )
    added = collect(plugin.cmd_comfy_reload(FakeEvent("/comfy reload", sender="9")))[
        0
    ][1]
    assert "comfy_moss_t2i" in added
    assert [tool.name for tool in plugin.context.llm_tools] == [
        "comfy_list",
        "comfy_inspect",
        "comfy_execute",
        "comfy_task",
    ]

    (workflow_dir / "moss.tool.json").write_text("{", encoding="utf-8")
    broken = collect(plugin.cmd_comfy_reload(FakeEvent("/comfy reload", sender="9")))[
        0
    ][1]
    assert "重新加载失败，保持原运行状态" in broken
    assert "comfy_moss_t2i" in run_tool(
        plugin, "comfy_list", FakeEvent(sender="9", group="2")
    )

    (workflow_dir / "moss.tool.json").unlink()
    removed = collect(plugin.cmd_comfy_reload(FakeEvent("/comfy reload", sender="9")))[
        0
    ][1]
    assert "当前可用：无" in removed
    assert plugin.context.llm_tools == []


def test_private_chat_whitelist_and_platform_isolation(tmp_path, monkeypatch):
    """私聊白名单、平台隔离管理员与平台隔离冷却互不串扰。"""
    write_workflow_dir(tmp_path)
    plugin, _ = make_plugin(
        tmp_path,
        monkeypatch,
        control={
            "admin_ids": ["telegram:9"],
            "whitelist_ids": ["group:100", "telegram:user:200", "2"],
            "cooldown_seconds": 60,
        },
    )
    server = FakeComfyServer().install(monkeypatch)
    server.history_reply = {
        "p1": {
            "status": {"status_str": "success", "completed": True},
            "outputs": {
                "3": {
                    "images": [{"filename": "a.png", "subfolder": "", "type": "output"}]
                }
            },
        }
    }

    denied = collect(
        plugin.cmd_comfy_help(
            FakeEvent("/comfy help", sender="100", group="", platform="aiocqhttp")
        )
    )[0][1]
    assert "不在白名单中" in denied
    assert "aiocqhttp:100" in denied

    allowed = collect(
        plugin.cmd_comfy_help(
            FakeEvent("/comfy help", sender="200", group="", platform="telegram")
        )
    )[0][1]
    assert "当前位置：私聊 telegram:200" in allowed

    qq_lock = collect(
        plugin.cmd_comfy_lock(
            FakeEvent("/comfy lock on", sender="9", group="2", platform="aiocqhttp")
        )
    )[0][1]
    assert "权限不足" in qq_lock

    tg_exec = run_tool(
        plugin,
        "comfy_execute",
        FakeEvent(sender="10", group="2", platform="telegram"),
        workflow="comfy_moss_t2i",
        arguments={"prompt": "cat"},
    )
    qq_exec = run_tool(
        plugin,
        "comfy_execute",
        FakeEvent(sender="10", group="2", platform="aiocqhttp"),
        workflow="comfy_moss_t2i",
        arguments={"prompt": "dog"},
    )
    tg_again = run_tool(
        plugin,
        "comfy_execute",
        FakeEvent(sender="10", group="2", platform="telegram"),
        workflow="comfy_moss_t2i",
        arguments={"prompt": "bird"},
    )
    assert "已提交" in tg_exec
    assert "已提交" in qq_exec
    assert "冷却中" in tg_again


def test_telegram_topic_whitelist_and_policy_isolation(tmp_path, monkeypatch):
    """Telegram 话题群继承整群白名单，/comfy policy 仅作用于当前话题。"""
    write_workflow_dir(tmp_path)
    plugin, _ = make_plugin(
        tmp_path,
        monkeypatch,
        control={
            "admin_ids": ["telegram:9"],
            "whitelist_ids": ["telegram:group:-1001"],
            "default_group_policy": "lite",
        },
    )

    help_res = collect(
        plugin.cmd_comfy_help(
            FakeEvent("/comfy help", sender="7", group="-1001#42", platform="telegram")
        )
    )[0][1]
    assert "当前位置：群聊 telegram:-1001#42" in help_res

    collect(
        plugin.cmd_set_policy(
            FakeEvent(
                "/comfy policy full",
                sender="9",
                group="-1001#42",
                platform="telegram",
            )
        )
    )
    topic_42 = collect(
        plugin.cmd_set_policy(
            FakeEvent(
                "/comfy policy", sender="9", group="-1001#42", platform="telegram"
            )
        )
    )[0][1]
    topic_99 = collect(
        plugin.cmd_set_policy(
            FakeEvent(
                "/comfy policy", sender="9", group="-1001#99", platform="telegram"
            )
        )
    )[0][1]
    assert "full" in topic_42
    assert "lite" in topic_99
