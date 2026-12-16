---
status: accepted
---

# 契约参数支持默认值覆盖与日期占位符展开

ComfyUI 官方前端在导出 API 格式工作流时，会把 `SaveImage.filename_prefix` 中的 `%date:...%` 固化为导出当天的静态字符串，且 ComfyUI 后端 `/prompt` 接口本身不解析 `%date:...%`；同时用户也经常希望在不修改原工作流 `.json` 文件的前提下微调工作流参数默认值（这样重新导出覆盖 `.json` 时配置不丢失）。

因此允许在工具契约（`.tool.json`）的非文件类参数上声明可选的 `default` 字段，统一遵循 **`传参 > default > workflow.json 原值`** 的生效优先级（隐藏参数不可传参，自然落到 `default > 原值`）。当命中的字符串型 `default` 包含 `%date%` 或 `%date:<format>%` 时，由插件按容器本地时间展开后写入内存副本的目标字段。

## 后果

- 延伸 [0018-visibility-and-requirement.md](0018-visibility-and-requirement.md)：不再单独维护仅限隐藏字符串参数的 `value_template`，由统一的 `default` 字段承担覆盖与日期展开。
- `default` 在契约加载阶段按参数自身的约束与日期占位符语法严格校验，不合法时直接拒绝加载。
- `comfy_inspect` 与 `/comfy run` 在展示可省略参数默认值时，优先显示契约 `default`，未声明时回退工作流原值。
