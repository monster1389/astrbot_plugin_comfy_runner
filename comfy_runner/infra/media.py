"""消息媒体 I/O：入站附件与引用解析、出站产物消息链发送与重试。"""

from __future__ import annotations

import asyncio
import hashlib
import shutil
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

from .comfy import ArtifactRef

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
DOWNLOAD_TIMEOUT_SECONDS = 60.0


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


async def resolve_reference(
    value: str,
    kind: str,
    attachments: Attachments,
) -> MediaPayload:
    """把模型给出的外部引用解析成一份待上传的文件。

    Args:
        value: 参数值，形如 ``attachment``、``attachment:2``、
            ``file://`` URI、http(s) 链接或本地绝对路径。
        kind: 参数类型，决定 ``attachment`` 取哪一类附件。
        attachments: 本次消息里的附件集合。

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

_MEDIA_OUTPUT_COMPONENTS = {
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
    component = _MEDIA_OUTPUT_COMPONENTS.get(output_type)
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


class TempArtifactStore:
    """管理临时目录内的产物按需下载、缓存复用与回收。"""

    def __init__(
        self,
        temp_dir: Path,
        downloader: Callable[[ArtifactRef], Awaitable[bytes]],
    ) -> None:
        """初始化临时产物存储。

        Args:
            temp_dir: 临时目录根目录。
            downloader: 按 ``ArtifactRef`` 拉取产物字节的异步回调。
        """
        self.temp_dir = temp_dir
        self._downloader = downloader

    def clear(self) -> None:
        """清空并重建临时目录。"""
        if self.temp_dir.exists():
            shutil.rmtree(self.temp_dir)
        self.temp_dir.mkdir(parents=True, exist_ok=True)

    def resolve_path(self, ref: ArtifactRef, *, create_parent: bool = True) -> Path:
        """解析产物在临时目录内的安全路径。

        Args:
            ref: ComfyUI 产物位置。
            create_parent: 是否提前创建父目录。

        Returns:
            位于临时目录内的目标路径。

        Raises:
            ValueError: 文件名非法或路径越出临时目录。
        """
        name = ref.filename.strip()
        if not name or Path(name).name != name or name in (".", ".."):
            raise ValueError(f"非法的产物文件名: {ref.filename!r}")

        clean_sub = ref.subfolder.replace("\\", "/").strip("/")
        root = self.temp_dir.resolve()
        candidate = (root / clean_sub / name) if clean_sub else (root / name)
        resolved = candidate.resolve()
        if resolved == root or not resolved.is_relative_to(root):
            raise ValueError(f"非法的产物路径: {ref.subfolder}/{ref.filename}")

        target = (
            (self.temp_dir / clean_sub / name)
            if clean_sub
            else (self.temp_dir / name)
        )
        if create_parent:
            target.parent.mkdir(parents=True, exist_ok=True)
        return target

    async def ensure_file(self, ref: ArtifactRef) -> Path:
        """确保产物已落盘到临时目录并返回其路径。

        Args:
            ref: ComfyUI 产物位置。

        Returns:
            临时目录内的文件路径。
        """
        path = self.resolve_path(ref)
        if not path.is_file():
            content = await self._downloader(ref)
            await asyncio.to_thread(path.write_bytes, content)
        return path

    async def read_bytes(self, ref: ArtifactRef) -> bytes:
        """优先读取临时目录缓存，未命中时直接下载字节而不落盘。

        Args:
            ref: ComfyUI 产物位置。

        Returns:
            产物字节内容。
        """
        path = self.resolve_path(ref, create_parent=False)
        if path.is_file():
            return await asyncio.to_thread(path.read_bytes)
        return await self._downloader(ref)

    async def remove(self, path: Path) -> None:
        """删除临时产物文件并回收其下空子目录。

        Args:
            path: 待清理的临时文件路径。
        """
        await asyncio.to_thread(self._cleanup_sync, path)

    def _cleanup_sync(self, path: Path) -> None:
        path.unlink(missing_ok=True)
        root = self.temp_dir.resolve()
        current = path.parent
        while current.resolve() != root and current.resolve().is_relative_to(root):
            try:
                current.rmdir()
            except OSError:
                break
            current = current.parent
