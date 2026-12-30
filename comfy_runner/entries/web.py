"""插件视图的 Web API：浏览工作流、编辑契约、上传与删除文件。"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

from astrbot.api.star import Context
from astrbot.api.web import (
    JSONResponse,
    PluginUploadFile,
    error_response,
    json_response,
    request,
)

from ..core.loras import LoraCatalog
from ..core.workflows import (
    WORKFLOW_SUFFIX,
    ContractError,
    WorkflowCatalog,
    is_aux_file,
    is_safe_stem,
)

PLUGIN_NAME = "astrbot_plugin_comfy_runner"
BASE_ROUTE = f"/{PLUGIN_NAME}"
MAX_WORKFLOW_BYTES = 10 * 1024 * 1024


class WebController:
    """插件视图的 Web API 入口。"""

    def __init__(
        self,
        catalog: WorkflowCatalog,
        active_tools_fn: Callable[[], list[str]],
        reload_fn: Callable[[], tuple[str, ...]],
        loras: LoraCatalog,
    ) -> None:
        """记录 Web API 需要的窄依赖。

        Args:
            catalog: 工作流目录管理器。
            active_tools_fn: 返回当前对模型可见工具名列表的回调。
            reload_fn: 热刷新工具契约的回调。
            loras: LoRA 目录与元数据协调器。
        """
        self.catalog = catalog
        self._active_tools = active_tools_fn
        self._reload = reload_fn
        self.loras = loras

    def register(self, context: Context) -> None:
        """把固定路由注册到 AstrBot 的插件 Web API。

        Args:
            context: 插件上下文。
        """
        routes = (
            (
                f"{BASE_ROUTE}/workflows",
                self.list_workflows,
                ["GET"],
                "列出工作流与工具契约",
            ),
            (
                f"{BASE_ROUTE}/workflow",
                self.workflow_detail,
                ["GET"],
                "读取一个工作流的节点与契约",
            ),
            (
                f"{BASE_ROUTE}/workflow/upload",
                self.upload_workflow,
                ["POST"],
                "上传工作流文件",
            ),
            (
                f"{BASE_ROUTE}/workflow/contract",
                self.save_contract,
                ["POST"],
                "保存工具契约",
            ),
            (
                f"{BASE_ROUTE}/workflow/preview",
                self.preview_contract,
                ["POST"],
                "预览工具契约",
            ),
            (
                f"{BASE_ROUTE}/workflow/delete",
                self.delete_workflow,
                ["POST"],
                "删除工作流或工具契约",
            ),
            (
                f"{BASE_ROUTE}/loras",
                self.list_loras,
                ["GET"],
                "读取远端 LoRA 列表与全局元数据",
            ),
            (
                f"{BASE_ROUTE}/loras",
                self.save_loras,
                ["POST"],
                "保存全局 LoRA 元数据",
            ),
            (
                f"{BASE_ROUTE}/loras/delete",
                self.delete_loras,
                ["POST"],
                "批量删除全局 LoRA 元数据",
            ),
        )
        for route, handler, methods, desc in routes:
            context.register_web_api(route, handler, methods, desc)

    async def list_workflows(self) -> JSONResponse:
        """列出工作流目录里的全部工作流与契约。

        Returns:
            含目录、启用工具与每个工作流状态的响应。
        """
        remote = _remote_flag(request.query.get("remote"))
        refresh = _remote_flag(request.query.get("refresh"))
        catalog = await self.catalog.list_catalog(remote=remote, refresh=refresh)
        return json_response(
            {
                "workflow_dir": str(self.catalog.workflow_dir),
                "active_tools": self._active_tools(),
                "remote_available": catalog["remote_available"],
                "remote_error": catalog["remote_error"],
                "items": catalog["items"],
            }
        )

    async def workflow_detail(self) -> JSONResponse:
        """读取一个工作流的节点、契约与模型视图。

        Returns:
            工作流详情；名称非法时 400，文件都不存在时 404。
        """
        stem = request.query.get("stem", "").strip()
        if not is_safe_stem(stem):
            return error_response("工作流名称不合法", status_code=400)
        remote = _remote_flag(request.query.get("remote"))
        refresh = _remote_flag(request.query.get("refresh"))
        detail = await self.catalog.detail(stem, remote=remote, refresh=refresh)
        if detail is None:
            return error_response(f"工作流 {stem} 不存在", status_code=404)
        return json_response(self._with_active_tools(detail))

    async def upload_workflow(self) -> JSONResponse:
        """上传一份工作流文件，校验通过后写入并热刷新契约。

        Returns:
            写入后的工作流详情；文件缺失、格式不符或会破坏已启用契约时返回 400。
        """
        upload = (await request.files()).get("file")
        if not isinstance(upload, PluginUploadFile):
            return error_response("未收到上传的工作流文件", status_code=400)
        filename = upload.filename or ""
        if not filename.endswith(WORKFLOW_SUFFIX):
            return error_response("工作流文件必须以 .json 结尾", status_code=400)
        if is_aux_file(filename):
            return error_response("不能上传工具契约等附属文件", status_code=400)
        stem = filename[: -len(WORKFLOW_SUFFIX)]
        if not is_safe_stem(stem):
            return error_response("工作流名称不合法", status_code=400)

        content = await upload.read()
        if len(content) > MAX_WORKFLOW_BYTES:
            return error_response("工作流文件过大，不能超过 10 MB", status_code=400)
        try:
            data = json.loads(content.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            return error_response(f"工作流不是合法 UTF-8 JSON: {exc}", status_code=400)
        try:
            self.catalog.save_workflow(stem, data, filename, self._reload)
        except ContractError as exc:
            return error_response(str(exc), status_code=400)
        detail = await self.catalog.detail(stem, remote=False)
        if detail is None:
            return error_response(f"工作流 {stem} 不存在", status_code=404)
        return json_response(self._with_active_tools(detail))

    async def save_contract(self) -> JSONResponse:
        """保存一份工具契约，热刷新成功后返回该工作流的最新详情。

        Returns:
            保存后的工作流详情；校验失败时 400 且不写盘、不改内存。
        """
        payload = await request.json(default={})
        if not isinstance(payload, dict):
            return error_response("请求体必须是 JSON 对象", status_code=400)
        stem = payload.get("stem")
        contract_data = payload.get("contract")
        if not isinstance(stem, str) or not is_safe_stem(stem):
            return error_response("工作流名称不合法", status_code=400)
        if not isinstance(contract_data, dict):
            return error_response("工具契约必须是 JSON 对象", status_code=400)

        try:
            self.catalog.save_contract(stem, contract_data, self._reload)
        except FileNotFoundError as exc:
            return error_response(str(exc), status_code=404)
        except ContractError as exc:
            return error_response(str(exc), status_code=400)
        detail = await self.catalog.detail(stem, remote=False)
        if detail is None:
            return error_response(f"工作流 {stem} 不存在", status_code=404)
        return json_response(self._with_active_tools(detail))

    async def preview_contract(self) -> JSONResponse:
        """在不写盘的情况下校验一份契约并生成模型视图。

        Returns:
            含校验结果与模型视图的响应。
        """
        payload = await request.json(default={})
        if not isinstance(payload, dict):
            return error_response("请求体必须是 JSON 对象", status_code=400)
        stem = payload.get("stem")
        contract_data = payload.get("contract")
        if not isinstance(stem, str) or not is_safe_stem(stem):
            return error_response("工作流名称不合法", status_code=400)
        if not isinstance(contract_data, dict):
            return error_response("工具契约必须是 JSON 对象", status_code=400)

        result = await self.catalog.preview_contract(
            stem,
            contract_data,
            remote=bool(payload.get("remote")),
            refresh=bool(payload.get("refresh")),
        )
        return json_response(result)

    async def delete_workflow(self) -> JSONResponse:
        """删除工具契约，或连同工作流文件一起删除。

        Returns:
            含删除范围、工作流与启用工具的响应。
        """
        payload = await request.json(default={})
        if not isinstance(payload, dict):
            return error_response("请求体必须是 JSON 对象", status_code=400)
        stem = payload.get("stem")
        scope = payload.get("scope")
        if not isinstance(stem, str) or not is_safe_stem(stem):
            return error_response("工作流名称不合法", status_code=400)
        if not isinstance(scope, str):
            return error_response("删除范围只能是 contract 或 all", status_code=400)

        try:
            self.catalog.delete_entry(stem, scope, self._reload)
        except FileNotFoundError as exc:
            return error_response(str(exc), status_code=404)
        except ContractError as exc:
            return error_response(str(exc), status_code=400)
        return json_response(
            {
                "deleted": scope,
                "stem": stem,
                "active_tools": self._active_tools(),
            }
        )

    async def list_loras(self) -> JSONResponse:
        """读取本地全局 LoRA 元数据，并按 ``remote`` 参数决定是否拉取远端列表。

        Returns:
            包含远端状态与合并后 LoRA 条目的响应。
        """
        raw_remote = request.query.get("remote")
        remote = True if raw_remote is None else _remote_flag(raw_remote)
        return json_response(await self.loras.list_with_metadata(remote=remote))

    async def save_loras(self) -> JSONResponse:
        """批量保存或清理全局 LoRA 元数据。

        Returns:
            保存后的元数据总数响应；参数非法时返回 400。
        """
        payload = await request.json(default={})
        if not isinstance(payload, dict):
            return error_response("请求体必须是 JSON 对象", status_code=400)
        try:
            saved = self.loras.save_metadata(payload.get("items"))
        except ValueError as exc:
            return error_response(str(exc), status_code=400)
        return json_response({"saved": saved})

    async def delete_loras(self) -> JSONResponse:
        """按名称批量删除全局 LoRA 元数据记录。

        Returns:
            实际删除的记录数响应；参数非法时返回 400。
        """
        payload = await request.json(default={})
        if not isinstance(payload, dict):
            return error_response("请求体必须是 JSON 对象", status_code=400)
        try:
            deleted = self.loras.delete_metadata(payload.get("names"))
        except ValueError as exc:
            return error_response(str(exc), status_code=400)
        return json_response({"deleted": deleted})

    def _with_active_tools(self, detail: dict[str, Any]) -> dict[str, Any]:
        return {**detail, "active_tools": self._active_tools()}


def _remote_flag(value: str | None) -> bool:
    return value is not None and value.lower() in ("true", "1")
