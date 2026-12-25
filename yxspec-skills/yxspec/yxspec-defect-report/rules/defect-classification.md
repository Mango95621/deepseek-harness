# 缺陷分类权威摘要（defect-report）

> **单一权威**：本文件是**提示词级摘要**，可执行权威是 `scripts/yxspec_build_def_context::classify_failure()` /
> `classify_responsibility_class()`（外加 `derive_defect_fields()` / `compute_severity_from_tags()` 的严重度推导）。
> 若本文件与 Python 代码冲突，**以代码为准**。
> 本文件逐字收编源技能 `SKILL.md`「责任归属判定规则（单一权威）」+「严重度与优先级判定规则（两套独立字段）」
> 两节（源 L45-63 / L316-350），供 agent 判断时阅读；**不得据此另建第二套分类实现**。

---

## 一、阶段权限表

| 阶段 | 允许输出 | 禁止动作 |
|------|----------|----------|
| defect-report | 记录 `target_root_cause`、`responsibility_class`、`module_path`、证据缺口；仅在证据满足分类器条件时输出 `app_code` | 仅凭平台侧 timeout / no valid msg_type 直接派发编码修复 |
| sqt-defect-feedback | 在存在 `project/source/app_src/...` 模块路径且无 `test_env/test_script/test_case/requirement_ambiguous/trace_gap` 阻断时，将 `uncertain` 升级为 `app_code/local_fix` | 重新定义与 `yxspec_build_def_context` 相反的责任归属策略 |

## 二、五类责任归属语义（逐字）

- `test_env`：只有本 DEF 的 `api_calls.jsonl` / `assertions.json` 缺失或不可解析，或 API 证据证明下行未发出、设备未连接、HTTP 4xx/5xx、平台前置失败时，才判为测试环境/设施问题。
- `app_code`：在 defect-report 生成阶段，已证明设备收到输入或平台收到设备输出，且失败发生在设备处理或输出内容时直接判为 app_code；仅有平台侧 timeout / no valid msg_type 时可先保持 `uncertain`。
- `test_script`：当已收到目标 payload，失败集中在字段存在/取值断言，且 BDD 断言字段与 TL_MQTT/协议解析字段存在已知业务别名（如 `gps_satellites` ↔ `satellite_count`、`fw_4g_version` ↔ `sw_4gver`）时，判为 `target_root_cause=protocol` + `responsibility_class=test_script`；下一步走 `/yxspec-feedback create --to sqt_script_gen` 或脚本修复，不得因存在 app_src module_path 升级为 app_code。
- `uncertain`：平台已下发或已等待目标 msg_type，但缺少设备侧收包、分发、上报或 reply payload 证据时，defect-report 可保持 uncertain，并记录补证据建议。
- 下游 `/yxspec-sqt-defect-feedback` 是最终路由权威：若 DEF 已映射到 `project/source/app_src/...` 且无明确 `test_env` / `test_script` / `test_case` / `requirement_ambiguous` / `trace_gap` 阻断，即使仍是 no-payload timeout，也按 `sqt-defect-feedback.md` 默认路由进入 `app_code/local_fix`，由 app-coding 扫描代码、需求、协议与 DEF report 完成最终根因确认。
- `http_status=200` 只表示 MCP/API 包装成功；`/api/tl_mqtt/cmd resp.success=false` 不能一概视为 test_env。如果 `resp_data.downlink_sent=true` 或 `downlink_result.success=true`，说明平台已尝试/完成下行但未收到目标响应；defect-report 可记录 `protocol/uncertain`，但 sqt-defect-feedback 在存在 app_src module_path 且无阻断证据时应升级为 `app_code/local_fix`。

## 三、四类根因（`target_root_cause`）

`protocol`（协议/字段问题） / `logic`（业务逻辑问题） / `environment`（测试环境问题） / `requirement_ambiguous`（需求/协议歧义）。

判定原则（分类器 docstring 逐字）：**timeout 不是 environment 的充分条件**——若设备在线、下行命令已发出、
且等待的是明确 msg_type/cmd_hex 对应上报，则属于协议交互闭环失败，优先归 protocol。
分类器按「证据优先级」短路返回，判定依据（`classification_basis`）、命中信号（`root_cause_signals`）
与置信度（`high/medium/low`）随 `def-ctx.json` 一并落盘，**不得事后改写**。

## 四、严重度与优先级（两套独立字段，禁止跨域以 P 值对应）

`def-ctx.json` 的 `defects[]` 含**四个独立字段**，分属两套体系：

| 字段 | 域 | 取值 | 来源 |
|------|----|------|------|
| `tc_priority` | §0.12.1 测试用例优先级 | P0/P1/P2/P3 | SQT-TC Meta「优先级」列**透传** |
| `scope` | §0.15 L1 范围轴 | smoke/regression/full | SQT-TC Gherkin tag**透传** |
| `severity` | §0.21 缺陷严重度 | Critical/Major/Minor/Trivial | 由 tc_priority **推导** |
| `def_priority` | §0.12.2 缺陷优先级 | P1-Immediate~P4-Low | 由 severity **推导** |

### 上游数据来源

| 数据 | 来源 | 字段 |
|------|------|------|
| tc_priority P0/P1/P2/P3 | SQT-TP §10 优先级矩阵（频率×影响 2×2 双射） | SQT-TC Meta 表 "优先级" 列 |
| scope smoke/regression/full | SQT-TP §11.5.1 L1 标签全集 | SQT-TC Gherkin tags |
| TC-ID → Meta 映射 | SQT-TC func/\*.md / if/\*.md / nfr/\*.md | `parse_sqt_tc_meta()` → `tc_meta_map` |

### 推导规则（`derive_defect_fields()`：tc_priority → severity → def_priority）

优先采用 SQT-TC Meta 表解析的 tc_priority；若 SQT-TC 文档不可用，fallback 到 feature tags 抽取 tc_priority。
severity/def_priority 由 tc_priority 单向推导（**不透传、不跨域映射**）。

**@known-fail 例外（最优先）**：TC 标 `@known-fail`（预期失败/关联已知缺陷）时，直接判 Trivial / P4-Low，
route 走 `known_fail_hold`（不进编码/脚本/环境修复），KPI 不计阻塞——见 SQT-TP §11.5.6。

| tc_priority | severity | def_priority |
|-------------|----------|--------------|
| **@known-fail（最优先，覆盖一切）** | Trivial | P4-Low |
| P0 | Major | P2-High |
| P1 | Major | P2-High |
| P2 | Minor | P3-Medium |
| P3 | Trivial | P4-Low |
| 空/未知 | Minor | P3-Medium |

> 如需人工覆盖 severity/def_priority，必须在 report.md 追加说明依据。覆盖后的值通过 AI enhancement patch
> 回写 `def-ctx.json` 的 `severity` / `def_priority` 字段（**不得改 `tc_priority`**，那是透传的上游原始值）。
