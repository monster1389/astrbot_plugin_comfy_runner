"""消息媒体 I/O：入站附件与引用解析、出站产物消息链发送与重试。"""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import aiohttp
from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent
from astrbot.api.message_components import (
    File,
    Image,
    Plain,
    Record,
    Reply,
    Video,
    file_uri_to_path,
    is_file_uri,
)

KIND_COMPONENTS = {
    "image": Image,
    "video": Video,
    "audio": Record,
    "file": File,
}
FILE_KIND_EXTENSIONS = {
    "image": frozenset(
        {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
    ),
    "video": frozenset({".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v"}),
    "audio": frozenset(
        {".mp3", ".wav", ".ogg", ".opus", ".flac", ".m4a", ".aac", ".amr"}
    ),
}
ATTACHMENT_PREFIX = "attachment"
TASK_PREFIX = "task:"
DOWNLOAD_TIMEOUT_SECONDS = 60.0

TaskReferenceResolver = Callable[[str, int | None, str], Awaitable["MediaPayload"]]


class MediaError(ValueError):
    """参数引用无法解析成一份可上传的文件。"""


@dataclass(frozen=True, slots=True)
class MediaPayload:
    """一份待上传到 ComfyUI 的文件。"""

    content: bytes
    suffix: str

    @property
    def filename(self) -> str:
        """按内容哈希生成的上传文件名，同样内容只落一份。"""
        digest = hashlib.sha256(self.content).hexdigest()[:16]
        return f"astrbot_{digest}{self.suffix}"


@dataclass(frozen=True, slots=True)
class Attachments:
    """本条消息与引用消息里的附件，按类型与出现顺序排列。"""

    items: dict[str, tuple[Any, ...]]

    @classmethod
    def from_event(cls, event: AstrMessageEvent) -> Attachments:
        """按本条消息优先、引用消息在后的顺序收集附件。

        Args:
            event: 触发本次调用的消息事件。

        Returns:
            文件类参数可以引用的附件集合。
        """
        ordered: list[Any] = list(event.get_messages())
        for component in list(ordered):
            if isinstance(component, Reply) and component.chain:
                ordered.extend(component.chain)
        return cls(
            items={
                kind: tuple(
                    component
                    for component in ordered
                    if _matches_kind(component, kind, component_type)
                )
                for kind, component_type in KIND_COMPONENTS.items()
            }
        )

    def pick(self, kind: str, index: int) -> Any:
        """取出某个类型的第 index 个附件。

        Args:
            kind: 参数类型。
            index: 从 1 开始的序号。

        Returns:
            对应的消息组件。

        Raises:
            MediaError: 序号超出范围。
        """
        components = self.items.get(kind, ())
        label = KIND_LABELS[kind]
        if index < 1 or index > len(components):
            raise MediaError(
                f"消息里没有第 {index} 个{label}附件（共有 {len(components)} 个）"
            )
        return components[index - 1]


KIND_LABELS = {
    "image": "图片",
    "video": "视频",
    "audio": "语音",
    "file": "文件",
}


def parse_task_reference(value: str) -> tuple[str, int | None] | None:
    """解析形如 ``task:<任务ID>`` 或 ``task:<任务ID>:<序号>`` 的产物引用。

    Args:
        value: 参数值字符串。

    Returns:
        ``(任务 ID, 从 1 开始的产物序号或 None)``；不是任务引用时返回 None。

    Raises:
        MediaError: 前缀命中但任务 ID 或产物序号格式非法。
    """
    text = value.strip()
    if text == "task":
        raise MediaError(
            "无法解析的任务引用 'task'：应写成 task:<任务ID> 或 task:<任务ID>:序号"
        )
    if not text.startswith(TASK_PREFIX):
        return None
    rest = text[len(TASK_PREFIX) :].strip()
    if not rest:
        raise MediaError("无法解析的任务引用：缺少任务 ID，应写成 task:<任务ID>")
    if ":" in rest:
        task_id, tail = rest.rsplit(":", 1)
        task_id = task_id.strip()
        tail = tail.strip()
        if not task_id:
            raise MediaError(f"无法解析的任务引用 {value!r}：缺少任务 ID")
        if not tail.isdigit() or int(tail) < 1:
            raise MediaError(
                f"无法解析的任务产物序号 {tail!r}：应写成 task:<任务ID>:1"
            )
        return task_id, int(tail)
    return rest, None


async def resolve_reference(
    value: str,
    kind: str,
    attachments: Attachments,
    task_resolver: TaskReferenceResolver | None = None,
) -> MediaPayload:
    """把模型给出的引用解析成一份待上传的文件。

    Args:
        value: 参数值，形如 ``attachment``、``attachment:2``、``task:<任务ID>``、
            ``file://`` URI、http(s) 链接或本地绝对路径。
        kind: 参数类型，决定 ``attachment`` 取哪一类附件或校验任务产物类型。
        attachments: 本次消息里的附件集合。
        task_resolver: 可选的上游任务产物解析回调。

    Returns:
        文件内容与扩展名。

    Raises:
        MediaError: 引用格式无法识别或内容取不到。
    """
    text = value.strip()
    index = _attachment_index(text)
    if index is not None:
        component = attachments.pick(kind, index)
        path = Path(await _component_path(component))
        return MediaPayload(
            content=await _read_bytes(path, value),
            suffix=_require_suffix(path.suffix, value),
        )

    task_ref = parse_task_reference(text)
    if task_ref is not None:
        if task_resolver is None:
            raise MediaError(f"当前入口不支持任务产物引用 {value!r}")
        task_id, artifact_index = task_ref
        return await task_resolver(task_id, artifact_index, kind)

    if is_file_uri(text):
        path = Path(file_uri_to_path(text))
        return MediaPayload(
            content=await _read_bytes(path, value),
            suffix=_require_suffix(path.suffix, value),
        )

    if text.startswith(("http://", "https://")):
        suffix = _require_suffix(Path(urlparse(text).path).suffix, value)
        return MediaPayload(content=await _download(text), suffix=suffix)

    path = Path(text)
    if path.is_absolute() and path.is_file():
        return MediaPayload(
            content=await _read_bytes(path, value),
            suffix=_require_suffix(path.suffix, value),
        )

    raise MediaError(
        f"无法解析的引用 {value!r}：请填 attachment、attachment:序号、"
        "task:<任务ID>、file:// URI、http(s) 链接或本地绝对路径"
    )


def _file_extension(component: File) -> str:
    for candidate in (
        getattr(component, "name", ""),
        getattr(component, "url", ""),
        getattr(component, "file_", ""),
    ):
        if not candidate:
            continue
        suffix = Path(urlparse(str(candidate)).path).suffix.lower()
        if suffix:
            return suffix
    return ""


def _matches_kind(component: Any, kind: str, component_type: type[Any]) -> bool:
    if isinstance(component, component_type):
        return True
    if not isinstance(component, File):
        return False
    extensions = FILE_KIND_EXTENSIONS.get(kind)
    return bool(extensions and _file_extension(component) in extensions)


def _attachment_index(text: str) -> int | None:
    if text == ATTACHMENT_PREFIX:
        return 1
    prefix = f"{ATTACHMENT_PREFIX}:"
    if not text.startswith(prefix):
        return None
    tail = text[len(prefix) :]
    if not tail.isdigit():
        raise MediaError(f"无法解析的附件序号 {tail!r}：应写成 attachment:2")
    return int(tail)


def _require_suffix(suffix: str, value: str) -> str:
    if not suffix:
        raise MediaError(f"无法判断 {value!r} 的文件类型：引用需要带扩展名")
    return suffix


async def _component_path(component: Any) -> str:
    try:
        path = (
            await component.get_file()
            if isinstance(component, File)
            else await component.convert_to_file_path()
        )
    except (OSError, aiohttp.ClientError) as exc:
        raise MediaError(f"读取消息附件失败: {exc}") from exc
    if not path:
        raise MediaError("读取消息附件失败: 未获取到有效文件路径")
    return path


async def _read_bytes(path: Path, value: str) -> bytes:
    try:
        return await asyncio.to_thread(path.read_bytes)
    except OSError as exc:
        raise MediaError(f"读取 {value!r} 失败: {exc}") from exc


async def _download(url: str) -> bytes:
    timeout = aiohttp.ClientTimeout(total=DOWNLOAD_TIMEOUT_SECONDS)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(url) as resp:
                if resp.status != 200:
                    raise MediaError(f"下载 {url} 失败: HTTP {resp.status}")
                return await resp.read()
    except (aiohttp.ClientError, TimeoutError) as exc:
        raise MediaError(f"下载 {url} 失败: {exc}") from exc

FILE_OUTPUT_TYPES = {
    "image": Image,
    "video": Video,
    "audio": Record,
}
SEND_MAX_ATTEMPTS = 3
SEND_RETRY_DELAY_SECONDS = 1.0


def artifact_components(
    path: Path,
    output_type: str,
    filename: str,
) -> list[Any]:
    """把一个落盘产物包装成消息组件。

    Args:
        path: 产物路径。
        output_type: 契约声明的产物类型。
        filename: 产物的原始文件名。

    Returns:
        只含一个组件的列表。

    Raises:
        ValueError: 产物类型不是文件类产物。
    """
    component = FILE_OUTPUT_TYPES.get(output_type)
    if component is not None:
        return [component.fromFileSystem(str(path))]
    if output_type == "file":
        return [File(name=filename, file=str(path))]
    raise ValueError(f"产物类型 {output_type} 不是文件类产物")


async def send_chain(event: AstrMessageEvent, components: list[Any]) -> None:
    """主动发送一条组件链，失败时按配置次数重试。

    Args:
        event: 消息事件。
        components: 消息组件。
    """
    last_error: Exception | None = None
    for attempt in range(1, SEND_MAX_ATTEMPTS + 1):
        try:
            await event.send(event.chain_result(components))
            return
        except Exception as exc:
            last_error = exc
            if attempt >= SEND_MAX_ATTEMPTS:
                raise
            logger.warning(
                f"[ComfyUI] 发送消息失败（第 {attempt}/{SEND_MAX_ATTEMPTS} 次），"
                f"即将重试: {exc}"
            )
            await asyncio.sleep(SEND_RETRY_DELAY_SECONDS)
    if last_error is not None:
        raise last_error


async def send_text(event: AstrMessageEvent, text: str) -> None:
    """主动发送一段文本。

    Args:
        event: 消息事件。
        text: 要发送的文本。
    """
    await send_chain(event, [Plain(text=text)])
