# consistency-gates — 一致性校验与收尾 UF

## 三方一致性（arch-if-consistency-check，ARCH-B14）
校验 sw-arch-if-contract.json / sw-arch-modules.json / mod-swr-mapping.json 的 module_id 集合一致 + `freeze.confirmed == True`。
- 失败（rc=1 INVALID_ARGS）→ **半保留零阻塞**：UF(`consistency_freeze_drift`，evidence=三方对账差集）+ contract frontmatter 标 `consistency.status=partial` + continue（提示用户修正后重跑 swe-arch-if；保留"回冻结点"语义但不硬停）。

## sw-arch-modules.json 生成（10.5，10.6 依赖项，勿漏）
- 生成器：`yxspec_swe_scan_arch { variant: 'docgen', command: 'list-modules', archFile: '<arch_file>', mapping: '<mod-swr-mapping.json>', moduleAction: 'all', out: '<sw-arch-modules.json>', pretty: true }`。
- ⚠ 架构文档路径参数是 `archFile`（非 `swArch`，传错 rc=2）；`moduleAction: 'all'` 输出全量（默认 new,evolve 会致 module_set_modules fail）。
- `mapping` 提供 module_catalog 的 quality_decisions.C5.answer=是 协议信号，使命令码 token 正则漏判的协议模块仍标 mixed。

## 结构校验（post-arch，零阻塞·ARCH-B13）
`yxspec_swe_gen_sw_arch` 自带的机械结构校验（章节重复 / 基线泄漏 / Mermaid 语法 / 模块表格行数）：rc=0 ALL PASS；rc=2 `lenient: true` 下 partial → UF(`structure_check_partial`)；其他 rc → 包 rc + warn + UF(`post_arch_layout_fail`) + continue（pre 阶段 ARCH-B2 仍是门槛；此处仅结构/布局卫生检查，不阻塞产物）。

## 布局检查（post-arch，零阻塞·ARCH-B13）
`yxspec_swe_scan_arch { command: 'layout-check', spec: '{spec}', phase: 'post-arch', strict: true, pretty: true }`：rc≠0 → 包 rc + warn + UF(`post_arch_layout_fail`) + continue（pre 阶段 ARCH-B2 仍是门槛；post-arch 仅布局卫生检查，不阻塞产物）。

## 收尾 UF 桶（任务 11.2，零阻塞产物）
| 桶 | 含义 | 来源点 | 处置 |
|----|------|--------|------|
| auto_passed | 工具链自愈 / 占位时间戳 / retry 通过 | ARCH-B4 / ARCH-B10 / ARCH-B8 retry 通过 | task row notes，不进 UF |
| skipped_with_diag | 跳过该条/该校验项 | ARCH-B5/B6/B7/B9/B11 | 落 project/traceability/spawn/uf-arch-<bn>.json + UF 候选 |
| failed_items | retry 上限耗尽后 unknown/partial | ARCH-B8 后 unknown / ARCH-B12 partial / ARCH-B14 partial | 落产物 JSON + UF 候选 |
| uf_candidates | UF 命令清单 | skipped_with_diag + failed_items 根因在上游者 | 调上游反馈闭环能力生成反馈命令 |

UF 类别清单：`baseline_toolchain_error` / `mapping_review_deferred` / `layer_violation_skipped` / `layer_unknown_defaulted_app` / `baseline_module_code_missing` / `srs_window_empty` / `impl_judge_unknown` / `mapping_invalid_args` / `confirmed_at_missing_placeholder` / `baseline_sw_arch_missing` / `structure_check_partial` / `post_arch_layout_fail` / `consistency_freeze_drift` / `implicit_swr_srs_missing` / `implicit_requirement_unmapped` / `arch_constraints_missing`。

## 隐性需求 UF（01-mapping / 05-docgen 共用）
| UF 类别 | 触发点 | 含义 | 处置 |
|---|---|---|---|
| `implicit_swr_srs_missing` | 01-mapping gate 段 | 软件级隐性需求 `<track>-implicit-swr_srs.md` 未产出 | 零阻塞继续；本步指标台账 + preview/review 清单登记 |
| `implicit_requirement_unmapped` | 03-freeze ①（硬门）/ 05-docgen ⑦（硬门） | 台账中存在未承载（unassigned）或 stale 条目，或承载条目未在架构文档落位 | **硬停**（不记 UF 零阻塞；不得编排器自行豁免）。修复：映射 ⑩ 重新分配（`yxspec_swe_implicit_coverage { command: 'pending', ... }` → worker → `apply`）；stale 须复核承载后重新 `apply` |
| `implicit_carrier_invalid` | 01-mapping ⑩ / 03-freeze ① | 承载不是 `MOD-NNN`（且不在映射模块目录）也不是 `PROPOSAL-*`；或映射变更后承载模块失效 | 硬停；`apply` 整批拒写，须修正决定文件后重跑 |
| `implicit_proposal_pending` | 03-freeze ④ | 承载为 `PROPOSAL-*`（缺模块，需人工裁决） | 冻结点 ④ 由用户裁决：新增模块（回映射 ⑩ 重跑）或确认提案归属；未裁决不得冻结 |
| `arch_constraints_missing` | 01-mapping gate 段 | `arch-constraints-<track>.md` / `ai-friendly-arch-<track>.md` 未交付 | 零阻塞继续；同上 |

> `implicit_swr_srs_missing` / `arch_constraints_missing` 为「存在才参照、缺失降级零阻塞」——**不得因缺失停步**；文档产出后重跑对应步自动生效。
> 承载类（`implicit_requirement_unmapped` / `implicit_carrier_invalid` / `implicit_proposal_pending`）**不再零阻塞**：隐性软件需求一经存在，每条都须有承载，否则冻结与交付硬停（隐性需求台账机制，`yxspec_swe_implicit_coverage`）。

## arch-consistency（SWE.2 双轨一致性门禁 V2.19，阻塞）
host 工具：`yxspec_swe_arch_consistency_gate { track: '<mcu|mpu>', ex: '<EX>', srs: '<SRS>', arch: '<ARCH>' }`（只读）。
- C1 SRS「无需实现]」标记 ⇔ 映射 skipped；C2 skipped ⇒ primary=null 且不在契约 primary_swrs；
- C3 契约 primary_swrs == 映射 primary，swr_count 一致；C4 sw-arch-modules 模块集合与展示规则（≤10 全列 / >10 前 5 条）；
- C5 职责三方一致（映射 module_catalog.duty / 契约 duty / 架构模块表「职责」）；
- C6 架构文档模块表（父需求 ID / 待执行）、§6 明细（>10 条模块必有）、§9 追溯 MOD 列；C7 `freeze.confirmed == True`。
- 与收尾 UF 桶不同：**阻塞**（rc=1 停步）——三方不一致会让 swe-arch-if 的契约切片与架构文档互相矛盾。
- 失败分诊见 05-docgen ④b。
