"""工具契约的加载、校验、可见性与 /comfy check 行为。"""

import asyncio
import json
from pathlib import Path

import pytest
from astrbot_plugin_comfy_runner.comfy_runner.core.workflows import ContractError
from helpers import FakeComfyServer, FakeEvent, collect, make_plugin, run_tool

WORKFLOW = {
    "1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
    "2": {"class_type": "KSampler", "inputs": {"seed": 1}},
    "3": {"class_type": "SaveImage", "inputs": {"images": ["2", 0]}},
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
            "minimum": 0,
            "target": {"node": "2", "field": "seed"},
        },
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "3", "field": "images"}},
    },
}


def admin_overrides() -> dict:
    """管理员在群 2 的访问配置。"""
    return {"admin_ids": ["9"], "whitelist_ids": ["2"]}


def write_contract(
    tmp_path: Path,
    stem: str = "moss",
    workflow: dict | None = None,
    contract: dict | None = None,
) -> Path:
    """写一对工作流与契约文件。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True, exist_ok=True)
    (workflow_dir / f"{stem}.json").write_text(
        json.dumps(WORKFLOW if workflow is None else workflow),
        encoding="utf-8",
    )
    path = workflow_dir / f"{stem}.tool.json"
    path.write_text(
        json.dumps(CONTRACT if contract is None else contract),
        encoding="utf-8",
    )
    return path


def register(plugin) -> list:
    """跑一次 initialize 并返回注册进上下文的工具列表。"""
    asyncio.run(plugin.initialize())
    return plugin.context.llm_tools


def test_fixed_tool_registration_follows_model_visibility(tmp_path, monkeypatch):
    """按模型可见性注册 4 个固定工具，且工具 Schema 不耦合具体契约。"""
    empty_plugin, _ = make_plugin(
        tmp_path / "empty", monkeypatch, control=admin_overrides()
    )
    assert register(empty_plugin) == []

    cmd_only = json.loads(json.dumps(CONTRACT))
    cmd_only.update(model_visible=False, name="comfy_cmd_only")
    write_contract(tmp_path / "cmd", stem="cmd_only", contract=cmd_only)
    cmd_plugin, _ = make_plugin(
        tmp_path / "cmd", monkeypatch, control=admin_overrides()
    )
    assert register(cmd_plugin) == []
    ls_text = collect(cmd_plugin.cmd_comfy_list(FakeEvent("/comfy ls", sender="5")))[0][
        1
    ]
    assert "comfy_cmd_only" in ls_text

    write_contract(tmp_path / "visible")
    vis_plugin, _ = make_plugin(
        tmp_path / "visible", monkeypatch, control=admin_overrides()
    )
    tools = register(vis_plugin)
    assert [tool.name for tool in tools] == [
        "comfy_list",
        "comfy_inspect",
        "comfy_execute",
        "comfy_task",
    ]
    execute_tool = next(tool for tool in tools if tool.name == "comfy_execute")
    assert set(execute_tool.parameters["properties"]) == {
        "workflow",
        "arguments",
        "loras",
        "deliver",
    }


@pytest.mark.parametrize(
    "mutator",
    [
        lambda c: c["inputs"]["prompt"]["target"].update(node="99"),
        lambda c: c.update(model_visible=False)
        or c["inputs"]["prompt"]["target"].update(node="99"),
        lambda c: c["inputs"]["seed"].update(visible=False, required=True),
        lambda c: c["inputs"]["seed"].update(default=-1),
        lambda c: c["inputs"]["seed"].update(default="not_an_int"),
        lambda c: c["inputs"].update(
            prefix={
                "type": "string",
                "description": "前缀",
                "visible": False,
                "default": "%date:%",
                "target": {"node": "1", "field": "text"},
            }
        ),
        lambda c: c["inputs"].update(
            ref={
                "type": "image",
                "description": "参考图",
                "default": "a.png",
                "target": {"node": "1", "field": "text"},
            }
        ),
    ],
)
def test_invalid_contract_prevents_load(tmp_path, monkeypatch, mutator):
    """节点缺失、隐藏必填或非法 default 等契约错误阻止插件加载。"""
    contract = json.loads(json.dumps(CONTRACT))
    mutator(contract)
    write_contract(tmp_path, contract=contract)

    with pytest.raises(ContractError):
        make_plugin(tmp_path, monkeypatch, control=admin_overrides())


def test_unparsable_or_duplicate_contracts_prevent_load(tmp_path, monkeypatch):
    """损坏 JSON 或重名契约均阻止插件加载。"""
    bad_path = write_contract(tmp_path / "bad")
    bad_path.write_text("{", encoding="utf-8")
    with pytest.raises(ContractError):
        make_plugin(tmp_path / "bad", monkeypatch, control=admin_overrides())

    write_contract(tmp_path / "dup", stem="first")
    write_contract(tmp_path / "dup", stem="second")
    with pytest.raises(ContractError, match="重复"):
        make_plugin(tmp_path / "dup", monkeypatch, control=admin_overrides())


def test_optional_value_and_link_constraints(tmp_path, monkeypatch):
    """可选参数原值违背约束与必填参数落连线均拒载；可选参数落连线省略时保留连线。"""
    bad_wf = json.loads(json.dumps(WORKFLOW))
    bad_wf["2"]["inputs"]["seed"] = -5
    write_contract(tmp_path / "bad_default", workflow=bad_wf)
    with pytest.raises(ContractError, match="工作流原值不满足契约"):
        make_plugin(tmp_path / "bad_default", monkeypatch, control=admin_overrides())

    req_link_wf = json.loads(json.dumps(WORKFLOW))
    req_link_wf["1"]["inputs"]["text"] = ["0", 0]
    write_contract(tmp_path / "req_link", workflow=req_link_wf)
    with pytest.raises(ContractError, match="连线"):
        make_plugin(tmp_path / "req_link", monkeypatch, control=admin_overrides())

    opt_link_wf = json.loads(json.dumps(WORKFLOW))
    opt_link_wf["2"]["inputs"]["seed"] = ["1", 0]
    write_contract(tmp_path / "opt_link", workflow=opt_link_wf)
    plugin, _ = make_plugin(
        tmp_path / "opt_link",
        monkeypatch,
        control={"admin_ids": ["9"], "whitelist_ids": ["2"], "cooldown_seconds": 0},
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

    run_tool(
        plugin,
        "comfy_execute",
        FakeEvent(sender="9", group="2"),
        workflow="comfy_moss_t2i",
        arguments={"prompt": "一只猫"},
    )
    assert server.submissions[0]["2"]["inputs"]["seed"] == ["1", 0]


def test_hidden_parameter_is_not_exposed_and_reported_by_check(tmp_path, monkeypatch):
    """隐藏参数对模型不可见且不可传入，/comfy check 报告可见与隐藏计数。"""
    contract = json.loads(json.dumps(CONTRACT))
    contract["inputs"]["seed"]["visible"] = False
    write_contract(tmp_path, contract=contract)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    event = FakeEvent(sender="9", group="2")

    view = json.loads(
        run_tool(plugin, "comfy_inspect", event, workflow="comfy_moss_t2i")
    )
    assert "seed" not in view["parameters"]["properties"]

    rejected = run_tool(
        plugin,
        "comfy_execute",
        event,
        workflow="comfy_moss_t2i",
        arguments={"prompt": "一只猫", "seed": 7},
    )
    assert "出现未声明参数: seed" in rejected

    check_out = collect(plugin.cmd_comfy_check(FakeEvent("/comfy check", sender="9")))[
        0
    ][1]
    assert "参数 2（对外 1，隐藏 1）" in check_out
    assert "隐藏参数: seed" in check_out


def test_check_command_permissions_and_error_reporting(tmp_path, monkeypatch):
    """/comfy check 限管理员执行，并定位仅命令契约的节点错误。"""
    write_contract(tmp_path)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())

    denied = collect(plugin.cmd_comfy_check(FakeEvent("/comfy check", sender="5")))[0][
        1
    ]
    assert "权限不足" in denied

    cmd_only = json.loads(json.dumps(CONTRACT))
    cmd_only.update(model_visible=False, name="comfy_cmd_only")
    cmd_only["inputs"]["prompt"]["target"].update(node="99")
    write_contract(tmp_path, stem="cmd_only", contract=cmd_only)

    report = collect(plugin.cmd_comfy_check(FakeEvent("/comfy check", sender="9")))[0][
        1
    ]
    assert "共 2 个契约文件，模型可见 1 个" in report
    assert "参数 prompt 的目标节点 99 不存在" in report


def test_check_command_remote_validation(tmp_path, monkeypatch):
    """/comfy check remote 核对远端字段、输出节点、文件类型与不可达错误。"""
    contract = json.loads(json.dumps(CONTRACT))
    contract["inputs"]["image"] = {
        "type": "image",
        "description": "参考图",
        "target": {"node": "4", "field": "image"},
    }
    workflow = dict(WORKFLOW)
    workflow["4"] = {"class_type": "LoadImage", "inputs": {"image": "a.png"}}
    write_contract(tmp_path, workflow=workflow, contract=contract)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    server = FakeComfyServer().install(monkeypatch)

    server.object_info = {
        "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {}]}}},
        "KSampler": {"input": {"required": {"seed": ["INT", {}]}}},
        "LoadImage": {
            "input": {"required": {"image": [["a.png"], {"image_upload": True}]}}
        },
        "SaveImage": {"input": {"required": {}}, "output_node": True},
    }
    ok_text = collect(
        plugin.cmd_comfy_check(FakeEvent("/comfy check remote", sender="9"))
    )[0][1]
    assert "✅" in ok_text

    server.object_info = {
        "CLIPTextEncode": {"input": {"required": {}}},
        "KSampler": {"input": {"required": {"seed": ["INT", {}]}}},
        "LoadImage": {"input": {"required": {"image": ["INT", {}]}}},
        "SaveImage": {"input": {"required": {}}, "output_node": False},
    }
    err_text = collect(
        plugin.cmd_comfy_check(FakeEvent("/comfy check remote", sender="9"))
    )[0][1]
    assert "1.text 不在节点类型 CLIPTextEncode 的输入中" in err_text
    assert "值类型是 INT" in err_text
    assert "不是输出节点" in err_text

    server.object_info_status = 500
    unreach = collect(
        plugin.cmd_comfy_check(FakeEvent("/comfy check remote", sender="9"))
    )[0][1]
    assert "读取节点定义失败" in unreach
