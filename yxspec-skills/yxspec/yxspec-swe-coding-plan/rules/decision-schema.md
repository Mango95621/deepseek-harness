# decision.json schema 与 mailbox 完成判定（swe-coding-plan-spawn·下沉知识）

> decision.json schema + 步骤 6 worker 完成判定。

## `project/traceability/spawn/{module_id}.decision.json` schema

worker W0~W7 完成后自落盘；步骤 8 收口消费；assemble-plan 消费。

| 字段 | 类型 | required | 说明 |
|------|------|----------|------|
| `module_id` | string | ✔ | 形如 MOD-NNN |
| `baseline_action_actual` | string | ✔ | 实际判定（可能不同于 arch baseline_action） |
| `protocol_related` | bool | ✔ | 是否协议相关 |
| `protocol_docs` | array | ✔ | 协议文档清单（可空） |
| `swrs_coimpl` | array | ✔ | co-impl SWR |
| `business_tasks` | array | ✔ | 业务任务清单 |
| `unresolved` | array | ✔ | 见下 unresolved 元素 schema |
| `protocol_topics` | array | ✘ | |
| `protocol_cmds` | array | ✘ | |
| `protocol_field_anchors` | array | ✘ | |
| `protocol_codec_notes` | object | ✘ | |
| `caller_apis_required` | array | ✘ | assemble-plan 消费 |
| `upstream_apis_exempt` | bool | ✘ | W4-X3：无跨模块业务 API 时置 true，assemble-plan 透传到 plan frontmatter 放行闸门 11（与 caller_apis_required 互斥） |
| `upstream_apis_exempt_reason` | string | ✘ | exempt 理由（一句话），写入 plan notes |
| `failure_reason` | object | ✘ | self_check=failed 时必出，见下 |

**schema 校验闸门**（步骤 8 成功分支，`yxspec_swe_collect_check { check: 'schema', decisionFile: '...' }`）：
7 必填 key 必须存在 —— `module_id` / `baseline_action_actual` / `protocol_related` /
`protocol_docs` / `swrs_coimpl` / `business_tasks` / `unresolved`。缺失 → 标 failed 重跑。

### unresolved 元素 schema（每条）
- `id` string（U-<id>）必填
- `severity` enum {blocking, blocking_for_TASK-XXX, advisory} 必填
- `status` enum {pending, resolved}（默认 pending）
- `topic` / `why` string 必填
- `source_anchors` array<string> 必填
- `proposed_default` string（允许空串）
- `followup_arch_update` bool（默认 false）

### failure_reason schema（self_check=failed 时）
- `category` enum {`upstream_contract_missing`, `protocol_unresolved`, `api_whitelist_drift`, `local_error`}
  缺失/越界回落 `local_error`
- 其余字段为人类可读原因文本

## mailbox 完成判定（步骤 6/8 协议）

Agent tool 当前为 mailbox 模型：spawn 后无回调。
- **worker 完成信号** = `project/traceability/spawn/{module_id}.decision.json` 落盘 + schema 校验通过
- 编排器通过轮询该文件存在性触发步骤 8 收口
- 轮询间隔为实现细节，协议不约束；watchdog 仅作超时兜底（见 watchdog-tiers.md）

## 收口次序硬约束

worker 必须**先落盘 decision.json，再返回摘要**。编排器步骤 8 收口时 decision.json 缺失 →
判 `decision_file_not_landed` → 标 failed（违反输出次序硬约束）。

## 跨模块 API 白名单语义（W4 / Registry）

worker 使用 Registry 作跨模块 API 契约来源，但仍须跑 `yxspec_swe_probe_interfaces` 产
`repo-interfaces-mod-{nnn}.json`（coding-worker 读 declared_symbols 作头文件/声明回退索引）。
