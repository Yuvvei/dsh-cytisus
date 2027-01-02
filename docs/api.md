# Cytisus API 接口说明

[返回首页](../README.md) · [安装与更新](installation.md) · [数据与费用](privacy.md)

适用版本为 DSH 插件 **0.7.0**、工作台 **1.5.0**。本文供开发者和验收人员核对插件行为。接口随插件版本演进，未承诺跨版本兼容。

| 调用方 | 接口 | 使用条件 |
| --- | --- | --- |
| DSH 中的助手 | [62 个工具](#工具清单) | 插件已启用、工作台服务已启动、宿主已注册工具 |
| DSH 侧栏和工作台服务 | [宿主 HTTP 接口](#宿主-http-接口) | 由宿主提供地址和运行时凭据 |
| 工作台界面和工具适配层 | [本机 HTTP 接口](#本机-http-接口) | 仅限当前实例，界面和 Agent 权限分离 |

普通用户可直接按[上手练习](usage.md)操作。开发者优先通过 DSH 工具调用。请勿将内部端口暴露到公网，或把令牌、运行信息和真实访谈原文放进验收截图。

## 侧栏研究助手

访谈与文献助手共用工作台界面的 `POST /api/research-assistant/chat`。该接口需要当前任务和界面授权，使用现有的进度响应机制。它与 DSH Agent 工具分开，聊天模型不能通过回答调用工作台工具。

- 历史最多 10 条，用户和助手合计，每条取开头 240 个 UTF-16 单元。请求体上限保持 24 KiB。
- `threadId` 标识会话。上次响应如有 `followUp`，可随同一会话的下一次提问传回。它只用于临时定位，不能代替原文或作为持久引用。
- `coverage` 说明读取范围。`citations` 可用于定位，分析另有原词命中时见 `hits`。回看时须核对当前任务、资料版本、UTF-16 半开区间和原文。

## 新建研究任务

新建任务的 `protocol.approach` 只接受 `inductive`（归纳）或 `deductive`（演绎）。演绎须提供 `protocol.theoryFramework`，去除首尾空白后为 1 至 4000 字符。归纳不得传入此字段。文献综述只支持归纳。已有任务仍可读取原路径。

## 从原文到编码建议

以下为模拟数据。每个工具名对应一次 DSH 调用，代码块是传入的 JSON 参数。实际使用时从上一步结果取 ID 和版本号。写入示例只在测试项目中执行。

1. 调用 `cytisus_list_documents` 获取资料列表。分页从 0 开始，默认每页 30 条，最多 100 条。

```json
{"offset":0,"limit":1}
```

若项目没有资料，成功结果示例如下。可以在界面导入内容为「晚上座位不足。」的模拟文档后重试。

```json
{
  "data": {"items":[],"total":0,"offset":0,"limit":1,"hasMore":false,"nextOffset":null},
  "revision": 3,
  "offsetUnit": "utf16-code-unit"
}
```

2. 将 `data.items` 中文档的 `id` 传给 `cytisus_read_document`。可选的 `expectedSha256` 用于核对正文版本。`start` 默认 0，`length` 默认 10000，范围为 1 至 100000。

```json
{"documentId":"doc-1","start":2,"length":4}
```

返回的 `data.text` 为「座位不足」，`data.start` 为 2，`data.end` 为 6。其余字段包括文档元数据 `document`、是否还有正文 `hasMore` 和下一页起点 `nextStart`。范围含起点、不含终点，按 JavaScript 字符串的 UTF-16 单元计数。例如「甲😀乙」中的 😀 占两个单元，范围为 [1, 3)。

3. 用 `cytisus_list_codes` 传入 `{}` 查询已有代码。假设「座位不足」的 ID 为 `code-1`，当前版本为 4。调用 `cytisus_propose_coding` 创建待确认建议。引文必须与原文区间完全一致，启用两阶段确认时须使用已批准的码本。

```json
{
  "documentId":"doc-1","codeId":"code-1",
  "start":2,"end":6,"quote":"座位不足",
  "rationale":"受访者直接指出座位供给不足。",
  "expectedRevision":4,"requestId":"demo-proposal-001"
}
```

4. 调用 `cytisus_list_suggestions`，传入 `{"status":"pending"}` 核对待审记录。由研究者在工作台「待确认」中采纳后，再用 `cytisus_list_codings` 传入 `{"documentId":"doc-1"}` 核对正式编码。拒绝的建议不会进入正式编码列表。

### 返回值与重试

工具成功时返回 `{data, revision, offsetUnit}`，分别表示业务结果、项目版本和文本偏移单位。失败时工具实现抛出异常，异常的 `message` 是包含 `code` 和 `message` 的 JSON 字符串。宿主可能重新排版错误信息。

| 错误码 | 处理方法 |
| --- | --- |
| `INVALID_ARGUMENT` | 对照参数定义检查必填项、类型和多余字段 |
| `APP_NOT_RUNNING` / `APP_UNREACHABLE` | 打开工作台并确认本机服务可用 |
| `DOCUMENT_CHANGED` / `INVALID_RANGE` | 重新读取原文，检查区间和 UTF-16 边界 |
| `REVISION_CONFLICT` | 刷新状态并重新核对变更，再决定是否提交 |

支持 `expectedRevision` 的写操作可用它防止覆盖新版本。支持 `requestId` 的操作在重试同一请求时复用原 ID，新操作使用新 ID。删除案例、合并或删除代码、移除编码和撤销均先申请审批。研究者在界面批准后，使用 `cytisus_execute_approved` 传入 `approvalId` 执行已批准的内容。

## 工具清单

下表按注册顺序列出顶层必填字段。“无”表示可传空对象，部分操作还会检查项目状态和字段组合。可选参数、嵌套结构、枚举和限制见[工具定义](../src/server/dsh-tools.mjs)。安装依赖后，在仓库根目录运行以下命令可查看任一工具的完整输入定义，无需启动 DSH 或调用模型。

```sh
node --input-type=module <<'JS'
import { createDshTools } from './src/server/dsh-tools.mjs'
const tools = createDshTools('.')
const tool = tools.find(t => t.name === 'cytisus_propose_coding')
console.log(JSON.stringify(tool.parameters, null, 2))
JS
```

| DSH 工具 | 用途 | 必填字段 |
| --- | --- | --- |
| `cytisus_prepare_research_coding` | 为当前研究任务拟定编码主题 | `researchRunId`、`expectedRevision` |
| `cytisus_import_file` | 暂存聊天研究资料 | `path`、`projectName`、`question`、`analysisUnit`、`maxCodes` |
| `cytisus_chat_workflow` | 读取内容分析操作手册 | 无 |
| `cytisus_chat_read_source` | 读取已暂存资料 | `chatId` |
| `cytisus_chat_status` | 查看聊天审批状态 | `chatId` |
| `cytisus_chat_propose_batch` | 批量提交编码建议 | `chatId`、`expectedRevision`、`proposals` |
| `cytisus_chat_submit_codings` | 提交本任务全部建议供研究者审核 | `chatId`、`expectedRevision` |
| `cytisus_deliver_desktop` | 重试已确认的桌面交付 | `chatId`、`expectedRevision` |
| `cytisus_get_state` | 获取工作台状态 | 无 |
| `cytisus_get_project_identity` | 核对当前工作台来源 | 无 |
| `cytisus_list_documents` | 列出导入文件 | 无 |
| `cytisus_read_document` | 读取文档原文 | `documentId` |
| `cytisus_list_codes` | 列出代码 | 无 |
| `cytisus_submit_codebook_review` | 提交第一阶段的编码主题 | `title`、`items`、`expectedRevision` |
| `cytisus_get_codebook_review` | 读取编码主题确认状态 | 无 |
| `cytisus_create_code` | 创建代码 | `name` |
| `cytisus_import_document` | 导入提供的文本 | `name`、`text` |
| `cytisus_import_source_file` | 导入上传的原始资料 | `name`、`base64` |
| `cytisus_update_code` | 整理代码 | `id` |
| `cytisus_select_document` | 打开文档 | `documentId` |
| `cytisus_select_range` | 选择文本范围 | `documentId`、`start`、`end` |
| `cytisus_propose_coding` | 建议编码 | `documentId`、`codeId`、`start`、`end`、`quote`、`rationale` |
| `cytisus_list_codings` | 列出正式编码 | 无 |
| `cytisus_list_suggestions` | 列出编码建议 | 无 |
| `cytisus_export_project` | 导出本机项目 | 无 |
| `cytisus_analyze_project` | 运行确定性编码统计 | 无 |
| `cytisus_get_matrix` | 读取编码矩阵 | 无 |
| `cytisus_list_scenes` | 列出访谈场景 | 无 |
| `cytisus_read_scene_context` | 读取场景上下文 | `sceneId` |
| `cytisus_get_scene_matrix` | 运行场景交叉分析 | 无 |
| `cytisus_get_scene_cell_evidence` | 回读场景矩阵证据 | `query`、`rowId`、`codeId`、`snapshotSha256`、`querySha256` |
| `cytisus_export_scene_matrix_csv` | 导出场景矩阵 CSV | 无 |
| `cytisus_render_visualization` | 生成并保存项目图示 | `kind` |
| `cytisus_search_text` | 全文检索原文 | `text` |
| `cytisus_get_code_context` | 读取编码上下文 | `codeId` |
| `cytisus_export_analysis_csv` | 导出分析表 CSV | 无 |
| `cytisus_render_chart` | 生成统计图 SVG | 无 |
| `cytisus_list_cases` | 列出案例 | 无 |
| `cytisus_create_case` | 创建案例 | `name` |
| `cytisus_update_case` | 修改案例 | `id` |
| `cytisus_assign_case_sources` | 设置案例资料 | `id`、`sourceIds` |
| `cytisus_delete_case` | 申请删除案例 | `id`、`confirmName` |
| `cytisus_merge_codes` | 申请合并编码 | `id`、`intoId` |
| `cytisus_delete_code` | 申请删除编码 | `id`、`confirmName` |
| `cytisus_remove_codings` | 申请批量移除编码引用 | `ids`、`confirmCount` |
| `cytisus_request_actions` | 请求用户批准精确操作批次 | `title`、`operations` |
| `cytisus_list_approvals` | 查询操作授权状态 | 无 |
| `cytisus_get_approval` | 查询指定审批摘要 | `approvalId` |
| `cytisus_renew_approval` | 重新申请已过期的编码审批 | `approvalId`、`expectedRevision` |
| `cytisus_execute_approved` | 执行用户已批准的批次 | `approvalId` |
| `cytisus_get_undo_info` | 读取可撤销批次 | 无 |
| `cytisus_undo` | 申请撤销上一批内容修改 | 无 |
| `cytisus_get_audit` | 读取操作审计 | 无 |
| `cytisus_get_evidence` | 读取可引用的精确原文证据 | `documentId`、`start`、`end` |
| `cytisus_list_memos` | 列出分析备忘录 | 无 |
| `cytisus_read_memo` | 读取备忘录及证据 | `id` |
| `cytisus_create_research_run` | 创建研究工具包任务 | `title`、`protocol` |
| `cytisus_list_research_runs` | 列出可继续的研究任务 | 无 |
| `cytisus_get_code_coverage` | 逐码核对研究范围内的正式引用覆盖 | `runId` |
| `cytisus_read_research_run` | 读取研究任务与分析内容 | `id` |
| `cytisus_update_research_run` | 保存进度与工具包内容 | `id` |
| `cytisus_export_toolkit` | 导出研究工具包文件夹 | `runId`、`expectedRevision` |

## 宿主 HTTP 接口

路径相对于 DSH 宿主地址。由[插件入口](../index.js)注册。两个 AI 接口使用请求头 `x-cytisus-ai-token`，可通过 `x-cytisus-dsh-session` 关联当前会话。AI 令牌与工作台令牌不可混用。

| 方法和路径 | 输入 | 成功结果 |
| --- | --- | --- |
| `GET /plugins/cytisus/runtime` | 无请求体。若有 Origin，必须与宿主一致。也支持 HEAD | GET 返回工作台的 url、port、token、dataDir、version、product，可能含 researchAssistants |
| `GET /plugins/cytisus/ai/status` | 无请求体 | available 为 true 及当前模型选择信息 |
| `POST /plugins/cytisus/ai/complete` | JSON 请求体，最多 262144 字节 | text 为模型回答，另含 usage 和诊断信息 |

模型请求示例（实际发送可能产生费用）：

```json
{"prompt":"概括这段模拟材料：晚上座位不足。","system":"仅根据原文回答。","maxTokens":768,"temperature":0.2}
```

`prompt` 必须为非空白字符串。`system` 可省略。`maxTokens` 使用正整数，默认 768，设置 `providerOutputBudget: true` 时由提供方决定输出预算。`temperature` 范围为 0 至 2，默认 0.2。

失败响应包含 `error` 字符串。例如模型未就绪时，状态查询返回 HTTP 503 和 `available: false`。其他常见情况包括参数错误 400、未授权或来源不受信任 403、请求体过大 413 和模型调用失败 502。

## 本机 HTTP 接口

[工作台服务](../src/server/server.mjs)监听 `http://127.0.0.1:<动态端口>`。以下为主要内部路由，供联调排查。请求头为 `Authorization: Bearer <当前通道令牌>`，写入时使用 `Content-Type: application/json`。界面使用运行时返回的 UI 令牌，工具适配层自行加载 Agent 令牌。

| 方法和路径 | 输入 | 业务结果 result |
| --- | --- | --- |
| `GET /api/workbench-files` | 仅 UI | 实际数据路径 directory 和用量 usage。research、exports、temporary 以字节为单位，cleanable 为可清理文件数，partial 表示统计可能不完整 |
| `POST /api/workbench-files` | 仅 UI，空对象 | 打开插件数据目录 |
| `POST /api/workbench-files/exports` | 仅 UI，空对象 | 打开固定的 exports 目录 |
| `POST /api/workbench-files/clean` | 仅 UI，空对象 | 只清理超过 24 小时的导入临时 PDF，返回清理后的用量、删除数量 removed 和大小 removedBytes |
| `GET /api/state` | 无 | 项目、文档、代码、正式编码和建议等状态 |
| `GET /api/project-identity` | 无 | 当前项目身份和文件来源信息 |
| `GET /api/documents/{id}` | 路径中的文档 ID | 元数据及正文 text，Agent 响应不含排版字段 |
| `GET /api/analysis-snapshot` | 可选查询参数 researchRunId | 用于统计的项目快照 |
| `GET /api/export` | 无 | 项目对象，可能包含敏感资料 |
| `POST /api/action` | 仅 UI。必填 action，可选 payload、expectedRevision、requestId | 对应界面动作的执行结果 |
| `POST /api/agent-action` | 仅 Agent。字段同上，按 Agent 权限校验动作 | 对应工具动作的执行结果 |

例如前面的编码建议在普通项目中由工具层转为以下请求，聊天任务另走专用路由。

```http
POST /api/agent-action HTTP/1.1
Host: 127.0.0.1:<动态端口>
Authorization: Bearer <Agent 令牌>
Content-Type: application/json

{"action":"propose_coding","payload":{"documentId":"doc-1","codeId":"code-1","start":2,"end":6,"quote":"座位不足","rationale":"受访者直接指出座位供给不足。"},"expectedRevision":4,"requestId":"demo-proposal-001"}
```

这些本机路由成功时返回 `{ok: true, result, revision}`。令牌缺失或无效时返回 HTTP 401，通道不匹配时返回 HTTP 403。以下为错误响应示例：

```json
{"ok":false,"error":{"code":"UNAUTHORIZED","message":"需要当前应用的本机访问令牌。"}}
```

## 验收方法

在[安装依赖](installation.md)后运行 `node --test test/tools.test.mjs`。[测试用例](../test/tools.test.mjs)检查工具注册数量、参数结构、会话传递和文本边界，使用模拟请求，不消耗模型额度。真实宿主验收请另按本文开头的模拟资料流程核对待审和正式编码，并记录插件版本与测试结果。
