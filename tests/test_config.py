"""配置解析与加载前置条件。"""

import json

import pytest
from astrbot_plugin_comfy_runner.comfy_runner.infra.config import ConfigError
from helpers import FakeEvent, collect, make_plugin


@pytest.mark.parametrize(
    ("execution", "control"),
    [
        ({"max_concurrency": 0}, None),
        ({"timeout_seconds": 0}, None),
        ({"poll_interval_seconds": "1"}, None),
        ({"interactive_timeout_seconds": 9}, None),
        (None, {"cooldown_seconds": "35"}),
        (None, {"default_group_policy": "max"}),
    ],
)
def test_invalid_settings_prevent_load(tmp_path, monkeypatch, execution, control):
    """非法执行限制或访问控制配置在插件加载时直接抛错。"""
    with pytest.raises(ConfigError):
        make_plugin(tmp_path, monkeypatch, execution=execution, control=control)


def test_legacy_config_sections_do_not_block_load(tmp_path, monkeypatch):
    """升级后配置里残留旧字段也能正常加载并响应命令。"""
    make_plugin(tmp_path, monkeypatch, control={"admin_ids": ["9"]})
    config_path = tmp_path / "config.json"
    data = json.loads(config_path.read_text(encoding="utf-8-sig"))
    data["workflow_settings"] = {"json_file": "old.json", "bindings": "{}"}
    data["llm_settings"] = {"multi_image_mode": True}
    config_path.write_text(json.dumps(data), encoding="utf-8-sig")

    plugin, _ = make_plugin(tmp_path, monkeypatch, control={"admin_ids": ["9"]})
    results = collect(plugin.cmd_comfy_list(FakeEvent("/comfy ls", sender="9")))

    assert results
