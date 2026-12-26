# quality-gates — IG1~IG7 质量门

| 门控 | 检查项 | 失败处置 | fail_action（编排器按字面执行） |
|------|--------|---------|----------------------------|
| IG1 IF-PLAN 完整性 | sw-if-plan.json schema 合法 + 模块覆盖全 | 修正 plan 后重 validate | `yxspec_swe_scan_arch { variant: 'arch-if', command: 'sw-if-plan-validate', plan: '$SW_IF_PLAN', pretty: true }` |
| IG2 IF-MOD 完整 | 关键章节齐全、无占位符 | Worker 重生成 | 若 IF-MOD 文件级不达标，直接重 spawn Worker（不复用 sw-if-plan-validate） |
| IG3 追溯完整 | derived_from 非空且格式合法 | 补充追溯；根因上游→upstream-feedback | 缺 derived_from 的接口行 → re-spawn 该模块 Worker（限 1 轮 fix-once，IF-B9）；1 轮后仍缺 → derived_from=unresolved + 接口降级 call_permission=provider_only（不入 allowed 白名单）+ UF(traceability_broken) + continue（IF-INDEX 仍定版，registry 仍生成） |
| IG4 共享类型分类 | sw-shared-types 三区与 classify JSON 一致：第一区覆盖所有 definition_status=new（含 DSC 数据块）；第二区 existing 仅索引记定义位置；message_bus 无源时记第三区 upstream_gaps | 重跑 shared-types-classify；DSC/message_bus 根因上游→upstream-feedback | `yxspec_swe_scan_arch { variant: 'arch-if', command: 'shared-types-classify', ... }` 重跑；message_bus 空 → 上游反馈创建(stage swe_arch) |
| IG5 public API 质量 | 接口函数名全局唯一，且正式 IF-MOD 中无 *_api/*_api_N/const void *request | Worker 重做 public API 规划 | `yxspec_swe_scan_arch { variant: 'arch-if', command: 'api-id-validate', fix: true, ... }`；占位式 API 强制标 provider_only / needs_review |
| IG6 新增 API 证明 | 每个 decision=new 有 no_existing_api_reason | 补复用失败理由或取消新增 API | 补 no_existing_api_reason；超 1 轮仍未补 → 取消该 decision=new |
| IG7 接口动作一致性 | 同一 API 的 IF-INDEX interface_action、IF-MOD interface_action、sw-if-plan decision 一致，仅允许 retain/evolve/new | 修正接口级动作来源，禁用模块级 module_action 填充 | 同步 sw-if-plan.decision / IF-INDEX.interface_action / IF-MOD.interface_action 三处；jq diff 集合 |

## 并发部分失败两段式（fix-once，零阻塞·IF-B10）
当 7 个 IG 门部分通过 / 部分失败（N 失败、M 通过，M≥1 且 N≥1），**禁止整体回滚**：
1. 第一段：成功子集 → 立即写 sw-if-plan.decision=frozen 并冻结对应 IF-INDEX 行；task row evidence=`ig_pass`。
2. 第二段：失败子集 → 走 fail_action（限 1 轮）；超 1 轮仍未通过 → 失败子集标 ig_persistent_fail=true + UF(`ig_persistent_fail`) + continue 到 registry（registry 仍按 IF-B11 降级处理）。

## host 工具退出码边界
门槛点（Step 1 Gate Check + IF-B1 contract.freeze.confirmed）rc≠0 由 set +e / rc=$? / set -e / exit $rc 链式兜底；执行期点（Step 2~5 validate/classify/render/freeze/registry）rc≠0 走降级分支（标 partial + UF + continue）。
