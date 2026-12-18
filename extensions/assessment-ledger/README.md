# assessment-ledger

Pi Coding Agent 的本地评估插件，用于技术评估、边界核对与代码审查。插件在项目内维护追加式评估工作区，统一管理范围、观察、假设、问题项、复测与按 SHA-256 保存的证据文件，并附带随扩展加载的方法论 Skills。

## 安装与位置

插件位于 Pi 的全局扩展目录，无需额外安装：

```text
~/.pi/agent/extensions/assessment-ledger/
├── index.ts          # 工具、命令、范围提示与文档注册
├── ledger.ts         # 工作区读写、证据保存、校验与报告
├── scope.ts          # 范围解析、CIDR 匹配、命令目标提取
├── package.json      # Pi 插件清单
├── README.md
└── skills/           # 附带文档，通过 resources_discover 作为 Skills 加载
    ├── assessment-workflow/SKILL.md
    ├── web-api-review/SKILL.md
    ├── source-review/SKILL.md
    └── ai-boundary-review/SKILL.md
```

## 基本用法

在项目目录中建立工作区并约定范围：

```text
/assessment init 示例评估
/assessment scope allow example.com
/assessment scope allow 10.0.0.0/8
/assessment scope deny internal.example.com
/assessment scope note 仅在工作日进行低频核对
```

工作区保存在项目内：

```text
.pi/assessment/
├── case.json       # 名称、时间与评估范围
├── ledger.jsonl    # 追加式记录
├── evidence/       # 按 SHA-256 命名的证据文件
└── report.md       # /assessment export 默认输出
```

导出与校验：

```text
/assessment export
/assessment export reports/case.md
/assessment verify
```

## 工具与命令

| 名称 | 作用 |
|---|---|
| `assessment_status` | 查看工作区范围、记录统计、问题项与最近记录，或按 `id` 查看单条详情 |
| `assessment_check` | 检查 URL、主机名或 IP 是否在约定范围内 |
| `assessment_record` | 追加观察、假设、备注、问题项、更新或复测，保存证据 |
| `assessment_export` | 导出 Markdown 或 JSON 报告 |
| `assessment_verify` | 检查记录引用关系，并重新计算证据文件的 SHA-256 |
| `/assessment` | 用户命令：`init`、`scope`、`status`、`export`、`verify`、`help` |

## 附带文档

| 文档 | 内容 |
|---|---|
| `assessment-workflow` | 范围约定、工作方式、问题项门槛、证据与记录规则、校验与导出、外部代码基本要求 |
| `web-api-review` | Web/API 暴露面盘点与边界核对：接口清单、参数推断、认证、权限、输入、业务逻辑、WebSocket、数据展示 |
| `source-review` | 第一方生产源码审查：输入清单、前向追踪、候选门槛、反向复核、复现与全量扫描 |
| `ai-boundary-review` | LLM、RAG、Agent 工具与 MCP 的认证、租户隔离、外部输入影响与工具权限边界 |

## 范围提示与确认

建立工作区后，插件会检查以下调用中的目标：

- `bash` 中常见网络命令（`curl`、`wget`、`nmap`、`httpx`、`nuclei`、`ffuf`、`websocat`、`ssh`、`dig`、`ping` 等）参数中的 HTTP/WebSocket URL、主机与 IP；
- `web_fetch`、`smart_fetch`、`smart_batch_fetch` 的 URL。

目标未列入范围时，交互模式请求用户确认，确认后记录一条 `scope_event` 并继续本次调用；非交互模式或用户暂不执行时，暂停本次调用并记录一条 `scope_event`。

范围提取依据命令文本与显式 URL，不解析 DNS，也不覆盖脚本内部发起的请求或其他未列出的工具。实际范围以用户约定为准。

## 记录校验

`assessment_record` 在写入时校验以下字段：

- `finding` 需要 `title`、`detail`、`category`、`severity`、`proof_basis`（`executed-live` 或 `executed-lab`）、`impact` 与至少一个证据片段；
- `proof_basis` 为 `static-analysis-unexecuted` 时不能记录为 `finding`，应记录为 `hypothesis` 或 `note`；
- `finding_update` 与 `retest` 需要引用已存在的问题项；
- `retest` 需要 `reproduced`、`fixed` 或 `inconclusive` 结论；
- 证据文件上限 25 MiB，内联文本上限 1 MiB，单条记录最多 20 个证据片段。

## 数据与边界

- 所有数据保存在当前项目的 `.pi/assessment/` 中，不访问网络。
- `assessment_verify` 检查工作区配置、记录引用关系以及证据文件的 SHA-256 与大小，不判断证据真实性、问题项成立与否或目标当前状态。
- 已有证据文件不被删除或覆盖；记录采用追加方式，相同内容按内容哈希去重。
