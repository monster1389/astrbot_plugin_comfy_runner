"""配置解析与数据目录管理：只读配置快照、目录初始化与临时产物清理。"""

from __future__ import annotations

import shutil
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from astrbot.api import logger

POLICIES = frozenset({"none", "lite", "full"})


class ConfigError(ValueError):
    """配置项缺失、类型不符或取值非法。"""


def _section(raw: Mapping[str, Any], key: str) -> Mapping[str, Any]:
    value = raw.get(key)
    if not isinstance(value, Mapping):
        raise ConfigError(f"配置项 {key} 必须是对象，实际为 {type(value).__name__}")
    return value


def _text(section: Mapping[str, Any], key: str) -> str:
    value = section.get(key)
    if not isinstance(value, str):
        raise ConfigError(f"配置项 {key} 必须是字符串，实际为 {type(value).__name__}")
    return value


def _integer(section: Mapping[str, Any], key: str) -> int:
    value = section.get(key)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(f"配置项 {key} 必须是整数，实际为 {type(value).__name__}")
    return value


def _number(section: Mapping[str, Any], key: str) -> float:
    value = section.get(key)
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ConfigError(f"配置项 {key} 必须是数字，实际为 {type(value).__name__}")
    return float(value)


def _boolean(section: Mapping[str, Any], key: str) -> bool:
    value = section.get(key)
    if not isinstance(value, bool):
        raise ConfigError(f"配置项 {key} 必须是布尔值，实际为 {type(value).__name__}")
    return value


def _id_set(section: Mapping[str, Any], key: str) -> frozenset[str]:
    value = section.get(key)
    if not isinstance(value, list):
        raise ConfigError(f"配置项 {key} 必须是列表，实际为 {type(value).__name__}")
    return frozenset(str(item) for item in value)


def _policy(section: Mapping[str, Any], key: str) -> str:
    value = _text(section, key).lower()
    if value not in POLICIES:
        allowed = "/".join(sorted(POLICIES))
        raise ConfigError(f"配置项 {key} 只能是 {allowed}，实际为 {value}")
    return value


@dataclass(frozen=True, slots=True)
class ExecutionSettings:
    """单次执行与交互收集的边界配置。"""

    max_concurrency: int
    timeout_seconds: int
    poll_interval_seconds: float
    interactive_timeout_seconds: int


@dataclass(frozen=True, slots=True)
class AdminBypass:
    """管理员特权设置。"""

    whitelist: bool
    cooldown: bool
    sensitive_words: bool


@dataclass(frozen=True, slots=True)
class ControlSettings:
    """访问与安全控制配置。"""

    cooldown_seconds: int
    admin_ids: frozenset[str]
    whitelist_ids: frozenset[str]
    default_group_policy: str
    default_private_policy: str
    lockdown: bool
    lockdown_command_enabled: bool
    admin_bypass: AdminBypass


@dataclass(frozen=True, slots=True)
class Config:
    """插件配置的只读快照。"""

    server_address: str
    execution: ExecutionSettings
    control: ControlSettings
    data_dir: Path

    @property
    def workflow_dir(self) -> Path:
        """工作流文件目录。"""
        return self.data_dir / "workflow"

    @property
    def temp_dir(self) -> Path:
        """产物临时目录。"""
        return self.data_dir / "temp"

    @property
    def tasks_db_path(self) -> Path:
        """任务账本数据库文件。"""
        return self.data_dir / "tasks.db"

    @property
    def sensitive_words_path(self) -> Path:
        """敏感词库文件。"""
        return self.data_dir / "sensitive_words.json"

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any], data_dir: Path) -> Config:
        """从 AstrBot 合并后的配置字典构建配置。

        Args:
            raw: AstrBot 传入的配置字典，已合并 ``_conf_schema.json`` 的默认值。
            data_dir: 插件的持久化数据目录。

        Returns:
            只读配置对象。

        Raises:
            ConfigError: 配置项缺失、类型不符或取值非法。
        """
        execution = _section(raw, "execution")
        control = _section(raw, "control")
        bypass = _section(control, "admin_bypass")

        max_concurrency = _integer(execution, "max_concurrency")
        if max_concurrency < 1:
            raise ConfigError(
                f"配置项 max_concurrency 必须大于 0，实际为 {max_concurrency}",
            )
        timeout_seconds = _integer(execution, "timeout_seconds")
        if timeout_seconds < 1:
            raise ConfigError(
                f"配置项 timeout_seconds 必须大于 0，实际为 {timeout_seconds}",
            )
        poll_interval_seconds = _number(execution, "poll_interval_seconds")
        if poll_interval_seconds <= 0:
            raise ConfigError(
                "配置项 poll_interval_seconds 必须大于 0，"
                f"实际为 {poll_interval_seconds}",
            )
        interactive_timeout = _integer(execution, "interactive_timeout_seconds")
        if interactive_timeout < 10:
            raise ConfigError(
                "配置项 interactive_timeout_seconds 必须大于等于 10，"
                f"实际为 {interactive_timeout}",
            )

        return cls(
            server_address=_text(raw, "server_address"),
            execution=ExecutionSettings(
                max_concurrency=max_concurrency,
                timeout_seconds=timeout_seconds,
                poll_interval_seconds=poll_interval_seconds,
                interactive_timeout_seconds=interactive_timeout,
            ),
            control=ControlSettings(
                cooldown_seconds=_integer(control, "cooldown_seconds"),
                admin_ids=_id_set(control, "admin_ids"),
                whitelist_ids=_id_set(control, "whitelist_ids"),
                default_group_policy=_policy(control, "default_group_policy"),
                default_private_policy=_policy(control, "default_private_policy"),
                lockdown=_boolean(control, "lockdown"),
                lockdown_command_enabled=_boolean(control, "lockdown_command_enabled"),
                admin_bypass=AdminBypass(
                    whitelist=_boolean(bypass, "whitelist"),
                    cooldown=_boolean(bypass, "cooldown"),
                    sensitive_words=_boolean(bypass, "sensitive_words"),
                ),
            ),
            data_dir=data_dir,
        )

CONTRACT_SUFFIX = ".tool.json"
WORKFLOW_SUFFIX = ".json"
PLUGIN_DIR = Path(__file__).resolve().parents[2]
LEGACY_SUFFIXES = (".steps.json", ".lora.json")


def prepare_data_dir(data_dir: Path, plugin_dir: Path) -> None:
    """创建工作流与临时目录，清理残留临时文件并在首次安装时复制默认敏感词库。

    Args:
        data_dir: 插件数据目录。
        plugin_dir: 插件源目录，用于读取默认敏感词库。

    Raises:
        OSError: 目录或文件无法创建。
    """
    (data_dir / "workflow").mkdir(parents=True, exist_ok=True)
    clear_temp_dir(data_dir / "temp")

    destination = data_dir / "sensitive_words.json"
    if destination.exists():
        return
    shutil.copy2(plugin_dir / "sensitive_words.json", destination)
    logger.info("[ComfyUI] 已复制默认敏感词文件")


def clear_temp_dir(temp_dir: Path) -> None:
    """清空并重建插件临时目录。

    Args:
        temp_dir: 临时目录路径。
    """
    if temp_dir.exists():
        shutil.rmtree(temp_dir)
    temp_dir.mkdir(parents=True, exist_ok=True)


def resolve_temp_path(temp_dir: Path, subfolder: str, filename: str) -> Path:
    """按 ComfyUI 的子目录与文件名解析临时目录内的目标路径。

    Args:
        temp_dir: 临时目录根目录。
        subfolder: ComfyUI 产物子目录。
        filename: ComfyUI 产物文件名。

    Returns:
        位于临时目录内的文件绝对路径，已确保父目录存在。

    Raises:
        ValueError: 文件名为空或路径企图越出临时目录。
    """
    name = filename.strip()
    if not name or Path(name).name != name or name in (".", ".."):
        raise ValueError(f"非法的产物文件名: {filename!r}")

    clean_sub = subfolder.replace("\\", "/").strip("/")
    root = temp_dir.resolve()
    candidate = (root / clean_sub / name) if clean_sub else (root / name)
    resolved = candidate.resolve()
    if resolved == root or not resolved.is_relative_to(root):
        raise ValueError(f"非法的产物路径: {subfolder}/{filename}")

    target = (temp_dir / clean_sub / name) if clean_sub else (temp_dir / name)
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def cleanup_temp_artifact(temp_dir: Path, path: Path) -> None:
    """删除临时产物文件并回收其下空子目录。

    Args:
        temp_dir: 临时目录根目录。
        path: 待清理的临时文件路径。
    """
    path.unlink(missing_ok=True)
    root = temp_dir.resolve()
    current = path.parent
    while current.resolve() != root and current.resolve().is_relative_to(root):
        try:
            current.rmdir()
        except OSError:
            break
        current = current.parent


def is_aux_file(filename: str) -> bool:
    """判断是否是工作流的附属文件。

    Args:
        filename: 工作流目录里的文件名。

    Returns:
        契约、步数覆盖或 LoRA 清单文件返回 True。
    """
    return filename.endswith((CONTRACT_SUFFIX, *LEGACY_SUFFIXES))
