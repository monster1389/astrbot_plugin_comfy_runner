"""文件类参数引用：附件选取、引用回退、本地/URL 上传与报错提示。"""

import json
import wave
from pathlib import Path

from astrbot.api.message_components import File, Image, Record, Reply, Video
from helpers import (
    EXTERNAL_URL_PREFIX,
    FakeComfyServer,
    FakeEvent,
    make_plugin,
    run_tool,
)

WORKFLOW = {
    "1": {"class_type": "LoadImage", "inputs": {"image": "orig.png"}},
    "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
}

CONTRACT = {
    "version": 1,
    "name": "comfy_i2i",
    "description": "图生图",
    "model_visible": True,
    "inputs": {
        "image": {
            "type": "image",
            "description": "输入图片",
            "required": True,
            "target": {"node": "1", "field": "image"},
        }
    },
    "outputs": {
        "image": {"type": "image", "target": {"node": "2", "field": "images"}},
    },
}

SUCCESS = {
    "p1": {
        "status": {"status_str": "success", "completed": True},
        "outputs": {
            "2": {
                "images": [{"filename": "out.png", "subfolder": "", "type": "output"}]
            }
        },
    }
}


def setup(tmp_path: Path, monkeypatch, contract: dict | None = None):
    """写图生图工作流与契约，装配插件并接管 HTTP。"""
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True, exist_ok=True)
    (workflow_dir / "i2i.json").write_text(json.dumps(WORKFLOW), encoding="utf-8")
    (workflow_dir / "i2i.tool.json").write_text(
        json.dumps(CONTRACT if contract is None else contract),
        encoding="utf-8",
    )
    plugin, _ = make_plugin(
        tmp_path,
        monkeypatch,
        control={"admin_ids": ["9"], "whitelist_ids": ["2"], "cooldown_seconds": 0},
    )
    server = FakeComfyServer().install(monkeypatch)
    server.history_reply = SUCCESS
    return plugin, server


def test_attachment_indexing_and_quoted_fallback(tmp_path, monkeypatch):
    """支持默认附件、序号附件，本条优先于引用消息，本条无图时回退引用消息。"""
    plugin, server = setup(tmp_path, monkeypatch)
    a = tmp_path / "a.png"
    b = tmp_path / "b.png"
    q = tmp_path / "q.png"
    a.write_bytes(b"A")
    b.write_bytes(b"B")
    q.write_bytes(b"Q")

    ev_multi = FakeEvent(
        sender="5",
        group="2",
        components=[
            Reply(id="1", chain=[Image.fromFileSystem(str(q))]),
            Image.fromFileSystem(str(a)),
            Image.fromFileSystem(str(b)),
        ],
    )
    run_tool(
        plugin,
        "comfy_execute",
        ev_multi,
        workflow="comfy_i2i",
        arguments={"image": "attachment"},
    )
    run_tool(
        plugin,
        "comfy_execute",
        ev_multi,
        workflow="comfy_i2i",
        arguments={"image": "attachment:2"},
    )
    assert server.uploads[0][1] == b"A"
    assert server.uploads[1][1] == b"B"
    assert server.submissions[0]["1"]["inputs"]["image"] == server.uploads[0][0]

    ev_quoted = FakeEvent(
        sender="5",
        group="2",
        components=[Reply(id="2", chain=[Image.fromFileSystem(str(q))])],
    )
    run_tool(
        plugin,
        "comfy_execute",
        ev_quoted,
        workflow="comfy_i2i",
        arguments={"image": "attachment"},
    )
    assert server.uploads[2][1] == b"Q"


def test_local_file_uri_and_http_references_are_uploaded(tmp_path, monkeypatch):
    """本地路径、file:// URI 与 http 链接均可解析并上传到 ComfyUI。"""
    plugin, server = setup(tmp_path, monkeypatch)
    local = tmp_path / "pic.png"
    local.write_bytes(b"LOCAL")
    server.external_response = (200, b"NET")
    event = FakeEvent(sender="5", group="2")

    for ref in (str(local), local.as_uri(), f"{EXTERNAL_URL_PREFIX}/net.png"):
        res = run_tool(
            plugin,
            "comfy_execute",
            event,
            workflow="comfy_i2i",
            arguments={"image": ref},
        )
        assert res.startswith("已提交")

    assert [u[1] for u in server.uploads] == [b"LOCAL", b"LOCAL", b"NET"]


def test_invalid_missing_unreadable_and_upload_failure_references(
    tmp_path, monkeypatch
):
    """缺附件、非法引用、无后缀、不可读附件、漏必填提示与上传失败均阻止提交。"""
    plugin, server = setup(tmp_path, monkeypatch)
    empty_event = FakeEvent(sender="5", group="2")

    assert "attachment" in run_tool(
        plugin, "comfy_execute", empty_event, workflow="comfy_i2i", arguments={}
    )
    assert "没有" in run_tool(
        plugin,
        "comfy_execute",
        empty_event,
        workflow="comfy_i2i",
        arguments={"image": "attachment"},
    )
    assert "无法解析的引用" in run_tool(
        plugin,
        "comfy_execute",
        empty_event,
        workflow="comfy_i2i",
        arguments={"image": "not-a-valid-ref"},
    )

    no_ext = tmp_path / "rawfile"
    no_ext.write_bytes(b"123")
    assert "扩展名" in run_tool(
        plugin,
        "comfy_execute",
        empty_event,
        workflow="comfy_i2i",
        arguments={"image": str(no_ext)},
    )

    missing_img = Image.fromFileSystem(str(tmp_path / "gone.png"))
    ev_gone = FakeEvent(sender="5", group="2", components=[missing_img])
    assert run_tool(
        plugin,
        "comfy_execute",
        ev_gone,
        workflow="comfy_i2i",
        arguments={"image": "attachment"},
    ).startswith(("⚠️", "❌"))

    ok_img = tmp_path / "ok.png"
    ok_img.write_bytes(b"OK")
    server.upload_response = (500, {"error": "upload boom"})
    assert run_tool(
        plugin,
        "comfy_execute",
        empty_event,
        workflow="comfy_i2i",
        arguments={"image": str(ok_img)},
    ).startswith("❌")
    assert server.submissions == []


def test_all_attachment_kinds_and_telegram_file_image(tmp_path, monkeypatch):
    """四类附件及 Telegram 以文件发送的未压缩图片均能按类型上传，省略可选保持原值。"""
    contract = json.loads(json.dumps(CONTRACT))
    contract["inputs"] = {
        "img": {
            "type": "image",
            "description": "图",
            "target": {"node": "1", "field": "image"},
        },
        "vid": {
            "type": "video",
            "description": "视频",
            "target": {"node": "1", "field": "video"},
        },
        "aud": {
            "type": "audio",
            "description": "音频",
            "target": {"node": "1", "field": "audio"},
        },
        "doc": {
            "type": "file",
            "description": "文件",
            "target": {"node": "1", "field": "file"},
        },
    }
    workflow = {
        "1": {
            "class_type": "LoadAll",
            "inputs": {
                "image": "orig.png",
                "video": "orig.mp4",
                "audio": "orig.wav",
                "file": "orig.bin",
            },
        },
        "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
    }
    workflow_dir = tmp_path / "plugin_data" / "workflow"
    workflow_dir.mkdir(parents=True, exist_ok=True)
    (workflow_dir / "i2i.json").write_text(json.dumps(workflow), encoding="utf-8")
    (workflow_dir / "i2i.tool.json").write_text(json.dumps(contract), encoding="utf-8")
    plugin, _ = make_plugin(
        tmp_path,
        monkeypatch,
        control={"admin_ids": ["9"], "whitelist_ids": ["2"], "cooldown_seconds": 0},
    )
    server = FakeComfyServer().install(monkeypatch)
    server.history_reply = SUCCESS

    img_f = tmp_path / "x.png"
    vid_f = tmp_path / "x.mp4"
    aud_f = tmp_path / "x.wav"
    doc_f = tmp_path / "x.txt"
    for f, b in ((img_f, b"I"), (vid_f, b"V"), (doc_f, b"D")):
        f.write_bytes(b)
    with wave.open(str(aud_f), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(8000)
        wav.writeframes(b"\x00\x00" * 16)

    ev = FakeEvent(
        sender="5",
        group="2",
        components=[
            File(name="x.png", file=str(img_f)),
            Video.fromFileSystem(str(vid_f)),
            Record.fromFileSystem(str(aud_f)),
            File(name="x.txt", file=str(doc_f)),
        ],
    )
    res = run_tool(
        plugin,
        "comfy_execute",
        ev,
        workflow="comfy_i2i",
        arguments={
            "img": "attachment",
            "vid": "attachment",
            "aud": "attachment",
            "doc": "attachment",
        },
    )
    assert res.startswith("已提交")
    assert len(server.uploads) == 4

    omitted = run_tool(
        plugin,
        "comfy_execute",
        FakeEvent(sender="5", group="2"),
        workflow="comfy_i2i",
        arguments={},
    )
    assert omitted.startswith("已提交")
    assert server.submissions[1]["1"]["inputs"]["image"] == "orig.png"
