# SQT-DR 缺陷反馈本节点权威（三字段规范值 + 路由判定序 + 上游反馈联动）

> 【本节点唯一权威 · 收编自旧仓 yxspec:sqt-defect-feedback 命令「缺陷分类字段规范值 / 路由判定序 / 上游反馈联动」三节】
> 机器实现 = generate-dr 策略 cell `assets/ops/generate_sqt_dr.py` 的 `classify_route_rule()` / `route()`（9 条规则零改动收编）。
> 当 def-ctx 预计算值与本判定序冲突时，以 route_rule_id 命中结果为准，def-ctx 原值保留在 routing_reason 中备查。
> 状态机与 ci 状态取值域权威**不在此文件**——vendor 引用 `steps/commands/test/sqt-defect-feedback/steps/lifecycle/strategies/lifecycle/event-apply/references/rules/sqt-constants.md` §0.22 / §0.23，禁止内联重述。

---

## 一、responsibility_class（责任分类 · 中文规范值全集）

| 中文规范值 | 含义 | 处理路径 |
|-----------|------|----------|
| `测试环境` | 测试平台/网络/设备在线态问题 | 环境修复/复测 |
| `待确定` | 证据不足，无法确定责任归属 | 补证据/人工 triage |
| `测试用例` | 测试用例验收口径/判定准则问题 | 反馈 SQT-TC / sqt_case_design |
| `测试脚本` | 测试脚本字段解析/断言逻辑问题 | 修复测试脚本 / sqt-script-gen |
| `编码修复` | 应用层代码缺陷，需编码修复 | app-coding 编码修复 |
| `UF阻塞` | 被开放 UF 阻塞，上游未冻结 | 等待 UF 关闭后重新分流 |

## 二、next_action（下一步动作 · 中文规范值全集）

| 中文规范值 | 含义 |
|-----------|------|
| `已知失败挂起` | @known-fail 预期失败，不进修复 |
| `UF阻塞挂起` | 等待 UF 关闭后重新分流 |
| `环境修复后复测` | 修复测试环境后复测 |
| `测试用例评审` | 反馈 SQT-TC 评审 |
| `测试脚本修复` | 修复测试脚本 |
| `本地编码修复` | app-coding 编码修复 |
| `阻断性补证据确认` | 补证据后再分类 |
| `回归验证` | 修复后回归验证 |
| `关闭确认` | 缺陷关闭确认 |

## 三、target_root_cause（根因分类 · 中文规范值全集）

| 中文规范值 | 含义 |
|-----------|------|
| `协议/字段问题` | 协议字段映射/数值换算/格式异常 |
| `业务逻辑问题` | 应用层业务逻辑/状态机错误 |
| `测试环境问题` | 测试平台/网络/设备环境异常 |
| `需求/协议歧义` | 需求规格或协议文档歧义/缺失 |

## 四、DEF 编号规范（SQT-DR 内部主键）

- 格式：`{spec_id}-def-{seq:4}`（示例 `sqt-dr-2026-001-def-0001`）。
- DEF 编号优先**沿用** `defect-reports/<imei>_<ts>/def-{yyyy}-{nnnn}_*` 已分配的 SEQ；新增条目从历史最大 SEQ+1 起连续不跳号。
- 正文展示统一小写，读取侧兼容历史大写。

## 五、路由判定序（route_precedence · 机器可执行判定序唯一权威）

| 判定序 | route_rule_id | 进入条件 | 责任分类 | 下一步动作 |
|--------|---------------|----------|----------------------|-------------|
| 1 | `R0_KNOWN_FAIL` | 关联 TC 标 `@known-fail`（`def-ctx.expected_failure=true`） | （保持原分类，不进阻塞修复） | `已知失败挂起` |
| 2 | `R0_UF_BLOCKED` | 被 open UF 阻塞，上游需求/接口未冻结 | `UF阻塞` | `UF阻塞挂起` |
| 3 | `R0_PLATFORM_STATE_INCONSISTENT` | 设备目录在线但连接态自相矛盾 | `测试环境` | `环境修复后复测` |
| 4 | `R1_DOWNLINK_OR_EVIDENCE_BLOCKED` | `api_calls.jsonl`/`assertions.json` 缺失不可解析，或 API 证据证明下行未发出/设备未连接/平台返回 4xx-5xx | `测试环境` | `环境修复后复测` |
| 5 | `R2_NON_APP_BLOCKING_ROUTE` | 已有明确测试脚本/测试用例/测试环境责任分类 | 保持原值 | 按原值对应 |
| 6 | `R3_APP_SRC_DEFAULT_ROUTE` | 已映射 app_src module_path，且无明确阻断 | `编码修复` | `本地编码修复` |
| 7 | `R3_NO_TARGET_UPLOAD_APP_CODE` | 设备在线且下行已发出，但未收到目标响应报文 | `编码修复` | `本地编码修复` |
| 8 | `R4_TIMEOUT_NEEDS_EVIDENCE` | 无 payload timeout 且缺少 app_src 最小输入，或结构化证据自相矛盾 | `待确定` | `阻断性补证据确认` |
| 9 | `R5_FALLBACK_BY_RESPONSIBILITY` | 以上规则均不命中 | 按 def-ctx `responsibility_class` 兜底 | 对应 next_action |

**路由补充约束：**

- **默认路由原则**：只要缺陷已映射到 app_src 模块，且无明确证据证明属测试环境/测试脚本/测试用例/需求/协议歧义/trace_gap，即使设备侧日志不足也应归 `编码修复 / 本地编码修复`。**禁止**仅因「缺少更多证据日志」把该类 DEF 停在 `待确定`。
- **主证据优先级**：分类主证据必须优先消费 `api_calls.jsonl` 与 `assertions.json`；设备侧日志、控制台日志、defect-summary 只作辅助定位。
- **平台返回码语义**：平台 API 包装成功（HTTP 200）不等于业务成功；下行 API 返回 `resp.success=false` 不能一概视为测试环境——若证据显示下行已发出但未收到目标响应，应优先 `编码修复`。
- **`待确定` 收窄**：只允许用于真正阻断路由的证据缺口（无法定位 app_src 模块/证据自相矛盾/TC 需求口径冲突需上游裁决/缺关键结构化文件）。
- **timeout 无 payload 语义**：目标响应报文为空、`data_null_reason=timeout` 时，只能归为「timeout 无目标报文」，按默认原则进入 `编码修复 / 本地编码修复`。
- **协议字段类判定前提**：只有已收到目标报文且字段存在性、枚举范围、单位换算断言失败时，才允许归为「协议字段映射/数值换算异常」类 `编码修复`。
- **辅助日志缺失不阻断**：协议检查日志/设备侧日志不可用时，关键证据标「辅助证据待补」，不得仅凭其缺失推断测试环境问题。
- **职责边界**：本命令是**缺陷汇总、证据归类与下游路由**命令，不是源码/需求再分析命令；**禁止**为确认 app 责任重复扫描源码、协议全文或需求全文。
  > **禁令边界（重要）**：上述「禁止扫描协议/需求全文」**仅限本命令的分类/路由阶段**——分类只须用 def-ctx 预计算值 + 路由判定序定性。**但该禁令不得外溢到下游修复链**：app-coding 修复计划/执行步骤**允许且鼓励**经 wiki（`project/knowledge/index.md` → concept 页）检索协议/需求契约出处，用于定位「应有行为」、区分「app 没组包」与「字段错」。

## 六、上游反馈联动（SQT-DR §8.1 候选 stage/issue-type 映射）

| 触发条件 | 推荐 upstream_stage | issue-type |
|----------|--------------------|-----------|
| `需求/协议歧义`（需求漏写/歧义） | sys_analysis / swe_analysis | ambiguous / missing |
| 协议依据缺失/冲突（protocol_gap） | swe_arch / swe_detail | protocol_gap |
| 测试用例验收口径问题 | sqt_case_design | contract_gap |
| 测试脚本字段/解析口径问题 | sqt_script_gen | other |
| 测试环境/工具链/退出准则 | sqt_strategy | contract_gap |
| 追溯断裂（trace_gap） | 视断裂位置定位 | trace_gap |

- 本命令**只生成 UF 候选**（写入 SQT-DR §8.1），不直接落盘 `UF-*.md`——`UF-*.md` 与 `feedback-index.json` 由 feedback 命令维护；参数格式（--issue-type 枚举 / --severity 取值 / --to stage）以该命令为权威。
- **互斥**：`responsibility_class=编码修复` 的 DEF **不进入 §8.1**，即使 §4 存在 review_required——上下游深挖交由 app-coding 闭环。其余章节涉及此约束时引用本处，不重述。
