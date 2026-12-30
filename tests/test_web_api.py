"""插件视图 Web API 的用户可见行为。"""

import asyncio
import json
from pathlib import Path

from helpers import FakeComfyServer, call_web_api, make_plugin

ROOT = "/astrbot_plugin_comfy_runner"
LIST_ROUTE = f"{ROOT}/workflows"
DETAIL_ROUTE = f"{ROOT}/workflow"
UPLOAD_ROUTE = f"{ROOT}/workflow/upload"
CONTRACT_ROUTE = f"{ROOT}/workflow/contract"
PREVIEW_ROUTE = f"{ROOT}/workflow/preview"
DELETE_ROUTE = f"{ROOT}/workflow/delete"

WORKFLOW = {
    "1": {
        "class_type": "CLIPTextEncode",
        "inputs": {"text": ""},
        "_meta": {"title": "正面提示词"},
    },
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


def workflow_dir_of(tmp_path: Path) -> Path:
    """返回临时插件的数据目录里的工作流目录。"""
    return tmp_path / "plugin_data" / "workflow"


def write_pair(tmp_path: Path, contract: dict | None = None) -> Path:
    """写一份工作流与契约，返回工作流目录。"""
    workflow_dir = workflow_dir_of(tmp_path)
    workflow_dir.mkdir(parents=True)
    (workflow_dir / "moss.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "moss.tool.json").write_text(
        json.dumps(contract if contract is not None else CONTRACT),
        encoding="utf-8",
    )
    return workflow_dir


def write_workflow_only(tmp_path: Path) -> Path:
    """只写一份工作流，返回工作流目录。"""
    workflow_dir = workflow_dir_of(tmp_path)
    workflow_dir.mkdir(parents=True)
    (workflow_dir / "moss.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    return workflow_dir


call_api = call_web_api


def test_list_workflows_reports_paired_unpaired_orphan_and_remote(
    tmp_path, monkeypatch
):
    """列表接口覆盖配对工作流、无契约工作流、孤立契约以及 remote 节点核对。"""
    workflow_dir = write_pair(tmp_path)
    (workflow_dir / "plain.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    orphan = dict(CONTRACT, name="comfy_orphan")
    (workflow_dir / "orphan.tool.json").write_text(
        json.dumps(orphan),
        encoding="utf-8",
    )
    server = FakeComfyServer().install(monkeypatch)

    status, body = call_api(plugin, "GET", LIST_ROUTE)
    assert status == 200
    items = {item["stem"]: item for item in body["items"]}
    assert items["moss"]["model_visible"] is True
    assert items["moss"]["visible_input_count"] == 1
    assert items["plain"]["has_contract"] is False
    assert items["orphan"]["has_workflow"] is False
    assert items["orphan"]["errors"]

    server.object_info = {"CLIPTextEncode": {"input": {"required": {}}}}
    status_r, body_r = call_api(
        plugin, "GET", LIST_ROUTE, query={"remote": "true"}
    )
    assert status_r == 200
    moss_r = next(i for i in body_r["items"] if i["stem"] == "moss")
    assert any("1.text" in err for err in moss_r["errors"])


def test_workflow_detail_normal_errors_and_remote_cache(tmp_path, monkeypatch):
    """详情接口返回节点与预览，拦截非法/不存在 stem，并按 refresh 控制远端缓存。"""
    write_pair(tmp_path)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    server = FakeComfyServer().install(monkeypatch)

    st_bad, _ = call_api(plugin, "GET", DETAIL_ROUTE, query={"stem": "../moss"})
    assert st_bad == 400
    st_404, _ = call_api(plugin, "GET", DETAIL_ROUTE, query={"stem": "nope"})
    assert st_404 == 404

    status, body = call_api(plugin, "GET", DETAIL_ROUTE, query={"stem": "moss"})
    assert status == 200
    assert body["contract"]["name"] == "comfy_moss_t2i"
    assert body["inspect_preview"]["name"] == "comfy_moss_t2i"
    assert len(body["nodes"]) == 2

    server.object_info = {
        "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {}]}}},
        "SaveImage": {"output_node": True, "input": {"required": {}}},
    }
    st1, b1 = call_api(
        plugin, "GET", DETAIL_ROUTE, query={"stem": "moss", "remote": "true"}
    )
    assert st1 == 200 and b1["errors"] == []

    server.object_info = {
        "CLIPTextEncode": {"input": {"required": {}}},
        "SaveImage": {"output_node": True, "input": {"required": {}}},
    }
    st2, b2 = call_api(
        plugin, "GET", DETAIL_ROUTE, query={"stem": "moss", "remote": "true"}
    )
    assert st2 == 200 and b2["errors"] == []

    st3, b3 = call_api(
        plugin,
        "GET",
        DETAIL_ROUTE,
        query={"stem": "moss", "remote": "true", "refresh": "true"},
    )
    assert st3 == 200 and any("1.text" in err for err in b3["errors"])


def test_workflow_detail_does_not_cache_remote_failures(tmp_path, monkeypatch):
    """远端不可达时不写入长期缓存也不污染本地状态，恢复后再次拉取即可成功。"""
    write_pair(tmp_path)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    server = FakeComfyServer().install(monkeypatch)
    server.object_info_status = 500

    st1, b1 = call_api(
        plugin, "GET", DETAIL_ROUTE, query={"stem": "moss", "remote": "true"}
    )
    assert st1 == 200
    assert b1["remote_available"] is False
    assert b1["remote_error"]
    assert b1["ok"] is True
    assert b1["errors"] == []

    st_list, b_list = call_api(
        plugin, "GET", LIST_ROUTE, query={"remote": "true"}
    )
    assert st_list == 200
    assert b_list["remote_available"] is False
    assert b_list["remote_error"]
    moss_item = next(i for i in b_list["items"] if i["stem"] == "moss")
    assert moss_item["ok"] is True
    assert moss_item["errors"] == []

    server.object_info_status = 200
    server.object_info = {
        "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {}]}}},
        "SaveImage": {"output_node": True, "input": {"required": {}}},
    }
    st2, b2 = call_api(
        plugin, "GET", DETAIL_ROUTE, query={"stem": "moss", "remote": "true"}
    )
    assert st2 == 200
    assert b2["remote_available"] is True
    assert b2["remote_error"] == ""
    assert b2["errors"] == []


def test_upload_workflow_success_and_validation_rejections(tmp_path, monkeypatch):
    """上传合法工作流成功写盘；缺文件、画布格式、残缺节点、非法文件名一律 400。"""
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())

    status, body = call_api(
        plugin,
        "POST",
        UPLOAD_ROUTE,
        files=[("file", "demo.json", json.dumps(WORKFLOW).encode())],
    )
    assert status == 200
    assert body["stem"] == "demo"
    assert (tmp_path / "plugin_data" / "workflow" / "demo.json").exists()

    st_empty, _ = call_api(plugin, "POST", UPLOAD_ROUTE)
    assert st_empty == 400

    bad_uploads = [
        ("canvas.json", json.dumps({"nodes": [], "links": []}).encode()),
        ("broken.json", json.dumps({"1": {"inputs": {}}}).encode()),
        ("moss.tool.json", json.dumps(WORKFLOW).encode()),
        ("../evil.json", json.dumps(WORKFLOW).encode()),
        ("note.txt", json.dumps(WORKFLOW).encode()),
    ]
    for name, content in bad_uploads:
        st, _ = call_api(
            plugin, "POST", UPLOAD_ROUTE, files=[("file", name, content)]
        )
        assert st == 400


def test_upload_workflow_protects_existing_contracts(tmp_path, monkeypatch):
    """覆盖工作流会破坏现有契约（无论模型可见、仅命令或损坏契约）时拒绝覆盖。"""
    workflow_dir = write_pair(tmp_path)
    cmd_only = dict(CONTRACT, name="comfy_cmd", model_visible=False)
    (workflow_dir / "cmd.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "cmd.tool.json").write_text(json.dumps(cmd_only), encoding="utf-8")
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    (workflow_dir / "bad.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "bad.tool.json").write_text("{", encoding="utf-8")

    other_wf = {"9": {"class_type": "SaveImage", "inputs": {}}}
    for name in ("moss.json", "cmd.json", "bad.json"):
        st, _ = call_api(
            plugin,
            "POST",
            UPLOAD_ROUTE,
            files=[("file", name, json.dumps(other_wf).encode())],
        )
        assert st == 400


def test_save_contract_writes_refreshes_and_validates(tmp_path, monkeypatch):
    """保存契约同步刷新工具；仅命令不注册；缺工作流/Schema/映射/重名均拒绝。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True)
    (workflow_dir / "moss.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "other.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    asyncio.run(plugin.initialize())

    cmd_only = dict(CONTRACT, model_visible=False)
    st_cmd, _ = call_api(
        plugin, "POST", CONTRACT_ROUTE, payload={"stem": "moss", "contract": cmd_only}
    )
    assert st_cmd == 200
    assert plugin.context.llm_tools == []

    st_vis, _ = call_api(
        plugin, "POST", CONTRACT_ROUTE, payload={"stem": "moss", "contract": CONTRACT}
    )
    assert st_vis == 200
    assert [tool.name for tool in plugin.context.llm_tools] == [
        "comfy_list",
        "comfy_inspect",
        "comfy_execute",
        "comfy_task",
    ]

    bad_schema = dict(CONTRACT, version=99)
    bad_mapping = json.loads(json.dumps(CONTRACT))
    bad_mapping["inputs"]["prompt"]["target"]["node"] = "99"
    for stem, payload in (
        ("missing", CONTRACT),
        ("other", bad_schema),
        ("other", bad_mapping),
        ("other", dict(bad_mapping, model_visible=False)),
        ("other", CONTRACT),
    ):
        st, _ = call_api(
            plugin, "POST", CONTRACT_ROUTE, payload={"stem": stem, "contract": payload}
        )
        assert st in (400, 404)
    assert not (workflow_dir / "other.tool.json").exists()


def test_save_contract_rolls_back_when_reload_fails(tmp_path, monkeypatch):
    """其他损坏契约导致热刷新失败时回滚本次契约写入。"""
    workflow_dir = write_pair(tmp_path)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    (workflow_dir / "broken.tool.json").write_text("{", encoding="utf-8")
    updated = dict(CONTRACT, description="新描述")

    status, _ = call_api(
        plugin, "POST", CONTRACT_ROUTE, payload={"stem": "moss", "contract": updated}
    )
    assert status == 400
    disk = json.loads((workflow_dir / "moss.tool.json").read_text(encoding="utf-8"))
    assert disk["description"] == CONTRACT["description"]


def test_preview_contract_without_writing_covers_local_duplicate_and_remote(
    tmp_path, monkeypatch
):
    """预览不写盘，同时报告 Schema 错误、重名冲突与 remote 字段错误。"""
    workflow_dir = write_pair(tmp_path)
    (workflow_dir / "other.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    server = FakeComfyServer().install(monkeypatch)
    server.object_info = {"CLIPTextEncode": {"input": {"required": {}}}}

    st1, b1 = call_api(
        plugin,
        "POST",
        PREVIEW_ROUTE,
        payload={"stem": "other", "contract": dict(CONTRACT, name="comfy_other")},
    )
    assert st1 == 200
    assert b1["errors"] == []
    assert b1["inspect_preview"]["name"] == "comfy_other"
    assert not (workflow_dir / "other.tool.json").exists()

    st2, b2 = call_api(
        plugin,
        "POST",
        PREVIEW_ROUTE,
        payload={"stem": "other", "contract": dict(CONTRACT, version=99)},
    )
    assert st2 == 200 and b2["errors"]

    st3, b3 = call_api(
        plugin,
        "POST",
        PREVIEW_ROUTE,
        payload={"stem": "other", "contract": CONTRACT},
    )
    assert st3 == 200 and any("重复" in err for err in b3["errors"])

    st4, b4 = call_api(
        plugin,
        "POST",
        PREVIEW_ROUTE,
        payload={
            "stem": "moss",
            "contract": CONTRACT,
            "remote": True,
        },
    )
    assert st4 == 200 and any("1.text" in err for err in b4["errors"])


def test_delete_workflow_scopes_and_errors(tmp_path, monkeypatch):
    """scope=contract 仅删契约并移除工具；scope=all 连损坏契约一并删；未知/缺失报错。"""
    workflow_dir = write_pair(tmp_path)
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    asyncio.run(plugin.initialize())

    st_bad_scope, _ = call_api(
        plugin, "POST", DELETE_ROUTE, payload={"stem": "moss", "scope": "weird"}
    )
    assert st_bad_scope == 400

    st_c, _ = call_api(
        plugin, "POST", DELETE_ROUTE, payload={"stem": "moss", "scope": "contract"}
    )
    assert st_c == 200
    assert (workflow_dir / "moss.json").exists()
    assert not (workflow_dir / "moss.tool.json").exists()
    assert plugin.context.llm_tools == []

    st_c404, _ = call_api(
        plugin, "POST", DELETE_ROUTE, payload={"stem": "moss", "scope": "contract"}
    )
    assert st_c404 == 404

    (workflow_dir / "bad.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "bad.tool.json").write_text("{", encoding="utf-8")
    st_all, _ = call_api(
        plugin, "POST", DELETE_ROUTE, payload={"stem": "bad", "scope": "all"}
    )
    assert st_all == 200
    assert not (workflow_dir / "bad.json").exists()
    assert not (workflow_dir / "bad.tool.json").exists()

    st_a404, _ = call_api(
        plugin, "POST", DELETE_ROUTE, payload={"stem": "bad", "scope": "all"}
    )
    assert st_a404 == 404

def test_upload_workflow_rejects_oversized_payload(tmp_path, monkeypatch):
    """超过 10 MB 的工作流上传直接返回 400，避免无上限读入解析。"""
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    oversized = b" " * (10 * 1024 * 1024 + 1)
    status, _ = call_api(
        plugin,
        "POST",
        UPLOAD_ROUTE,
        files=[("file", "huge.json", oversized)],
    )
    assert status == 400

def test_partial_cache_hit_followed_by_outage_marks_remote_unreachable(
    tmp_path, monkeypatch
):
    """部分节点已命中进程缓存后 ComfyUI 断网时，仍判定远端不可达且不污染本地状态。"""
    workflow_dir = write_pair(tmp_path)
    extra_wf = {
        "1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
        "2": {"class_type": "CustomSamplerX", "inputs": {"steps": 20}},
        "3": {"class_type": "SaveImage", "inputs": {"images": ["2", 0]}},
    }
    extra_contract = {
        "version": 1,
        "name": "comfy_extra",
        "description": "含新节点的工作流",
        "model_visible": True,
        "inputs": {
            "steps": {
                "type": "integer",
                "description": "步数",
                "target": {"node": "2", "field": "steps"},
            }
        },
        "outputs": {
            "image": {"type": "image", "target": {"node": "3", "field": "images"}},
        },
    }
    (workflow_dir / "extra.json").write_text(json.dumps(extra_wf), encoding="utf-8")
    (workflow_dir / "extra.tool.json").write_text(
        json.dumps(extra_contract), encoding="utf-8"
    )
    plugin, _ = make_plugin(tmp_path, monkeypatch, control=admin_overrides())
    server = FakeComfyServer().install(monkeypatch)
    server.object_info = {
        "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {}]}}},
        "SaveImage": {"output_node": True, "input": {"required": {}}},
    }

    st_warm, b_warm = call_api(
        plugin, "GET", DETAIL_ROUTE, query={"stem": "moss", "remote": "true"}
    )
    assert st_warm == 200 and b_warm["remote_available"] is True

    server.object_info_status = 500
    st_list, b_list = call_api(
        plugin, "GET", LIST_ROUTE, query={"remote": "true"}
    )
    assert st_list == 200
    assert b_list["remote_available"] is False
    assert b_list["remote_error"]
    extra_item = next(i for i in b_list["items"] if i["stem"] == "extra")
    assert extra_item["ok"] is True
    assert extra_item["errors"] == []

    st_det, b_det = call_api(
        plugin, "GET", DETAIL_ROUTE, query={"stem": "extra", "remote": "true"}
    )
    assert st_det == 200
    assert b_det["remote_available"] is False
    assert b_det["remote_error"]
    assert b_det["ok"] is True
    assert b_det["errors"] == []
