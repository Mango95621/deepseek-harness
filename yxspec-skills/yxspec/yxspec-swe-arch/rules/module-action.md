# module-action — module_action 判定与源-码裁决

## A. module_action 三值
| module_action | 含义 | IF 处理（swe-arch-if） |
|--------------|------|------------------------|
| retain | 完全沿用基线 | 不生成新 IF-MOD，INDEX 引用基线 |
| evolve | 需功能扩展/修改 | 生成/更新 IF-MOD |
| new | 全新模块 | 从零设计，生成 IF-MOD |

**判定主体**：`module_action` 由 `scan_arch.py:auto_module_action()`（仅由 `mapping-validate --fix` 调用并就地回填）按 `layer` + MOD 身份（`id_source==baseline` 或 `code_status/code_identity==existing_mod`）+ primary 计数（business=FUN/SAF/PERF/RES，iface=IF，任一>0 即"有 primary"）自动判定。**worker 只填 `primary` + `rationale`，不手填 `module_action`**（分片 brief 的 catalog 摘要只读不写）。

> ⚠ 载体说明：`scan_arch.py`（含 `auto_module_action()` 与 `mapping-validate --fix`）随 mapping 步 `scripts/ops/` vendored 交付，`--fix` 即本字段的**唯一脚本产者**（swe-arch-if 的 index-types 策略另有独立副本）；字段齐备由 `mapping-validate` 机械门核。下游（freeze 负载/action 计数、`gen_sw_arch.py`、contract→swe-arch-if 契约 modules）对 `module_catalog[*].module_action` 是**硬取用**（`gen_sw_arch.py` 为直接下标 `m['module_action']`，缺失即 KeyError）——字段必须在 mapping 落盘前填齐。

## 灰区教训（LLM 填字段须照此，避免与脚本判定错位）
- 非 APP 层即便承载 primary，须 `primary_allowed=true` **且** `primary_allowed_rationale` 字段非空才升 `evolve`；**空 rationale 的授权视为不成立，脚本判 `retain`**。
  - ⚠ 字段名须为 `primary_allowed_rationale`（备选 `primary_allowed_reason`），**不是** `rationale`/`primary_rationale`——以 `auto_module_action()` 读取为准。
- 无 MOD 身份（UNMATCHED/CANDIDATE）+ 有 primary → `new`；无身份 + 无 primary → `retain`。
  - **无基线项目例外**：catalog 全体无 baseline 身份/源码命中（绿地，`id_source` 均为 `catalog_proposed`）时，
    「无身份」模块无基线可沿用——一律判 `new`（含无 primary 的支撑模块 SRV/HAL_DRV/BSP）。
    retain 只对基线项目有意义。
- 层级未知（UNKNOWN）→ 脚本兜底标 `layer=APP` + `layer_inferred=true` + UF（`layer_unknown_defaulted_app`）+ continue（ARCH-B6 零阻塞）。
- impl_status（关键词匹配）仅供参考，**不作为 module_action 判定依据**。

## A.1 源-码裁决矩阵（文档 vs 源码冲突时，源码优先，文档反向更新）
| 场景 | 裁决 | 依据 | 反向更新动作 |
|------|------|------|------------|
| 基线 SW-SRS vs 工程源码 | **源码优先** | 源码反映真实运行行为；SRS 可能因历史演进落后 | module_action=evolve，rationale 标 `doc_drift`，触发上游反馈闭环反向更新基线 SRS |
| 基线 SW-ARCH vs 工程源码 | **源码优先** | 模块清单/职责描述若与现状不符，以源码 code-inventory 为准 | module_action=evolve 或 split_from_parent，rationale 标 `arch_drift` |
| 基线 IF vs 工程源码 | **源码优先** | `*_if.h` 与 `.c` 实现签名/字段是契约工程真相 | 写入 cross_module_contract.dependencies.forbidden_callee_layers 与 entry_points，rationale 标 `if_drift` |

## code-inventory source 字段（任务 2.3）
每条记录追加 `source`：`baseline`（仅基线定义、源码未发现）/ `codebase`（仅源码、基线无）/ `both`（双侧一致）/ `conflict_unresolved`（双侧冲突，走 feedback）。

## 映射阶段使用规则
1. `source=conflict_unresolved` → 暂停映射，任务 8 冻结点由用户拍板。
2. `source=codebase` → 暗示新模块，按 C.4 规则分配新 MOD-ID。
3. `source=baseline` 且 primary 业务存在但源码未实现 → `module_action=new`（无基底代码可演进，不视为 evolve）。
