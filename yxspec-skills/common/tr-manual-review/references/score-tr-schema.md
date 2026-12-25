# TR 八维加权评分框架（score-tr）

**定位**：为 tr-manual-review 提供**确定性、可复现**的 8 维加权评分，作为逐条审查（PASS/WARN/FAIL + 符号画像）之外的健康画像度量。与门控互补：**评分管画像，门控管放行**。

**关联实现**（新架构落位）：`scripts/score_tr_engine.py`（确定性引擎，无 LLM；本评分框架所在 cell = tr-manual-review 的 score-derive 步评分策略 cell）+ `scripts/run.py`（逐文件调用引擎并聚合集中评分卡）+ `project/inputs/tr-review/facts/<file-stem>.facts.json`（语义事实，审查产物，与报告一并存档）。

---

## 1. 评分参数（用户指定口径）

| 参数 | 值 | 说明 |
|---|---|---|
| 总分 | **100** | |
| 维度权重 | 每维 **0.125**（8 维等权，Σ=1.0） | 总分 = Σ(维度分 × 0.125) = 8 维平均分 |
| 维度分 | 每维 **0~100** | |
| 维度内检查项权重 | **Blocking=3 / Major=2 / Minor=1** | 来自 review-tr-common.yaml 检查项严重度 |
| 维度分公式 | Σ(检查项分 × 严重度权重) / Σ权重 | 未评分检查项（N/A）不参与 |

### 1.1 等级词汇统一表（L0~L5 ↔ 严重度 ↔ 符号 ↔ 扣分）【V2.2】

> 全维度统一等级词汇（参考 tc-review 固定扣分梯子），"冲突"在任何维度都叫 L1、都扣 50——跨维一致、跨运行一致。

| 等级 | 名称 | 严重度 | 符号 | 扣分 | 典型情形 |
|---|---|---|---|---|---|
| L0 | 无缺陷 | — | ✅ | 0 | 检查项/TR 全通过 |
| L1 | 冲突 | Blocking | 🔀 | 50 | 与上游数值/引用/CLQ 裁决冲突 |
| L2 | 无源/假追溯 | Blocking | ❌ | 60 | 核心量化值无上游原文 / 引用泛指错位 |
| L3 | 重大缺口 | Major | ⚠️ | 40 | 判据不可判定（未量化） |
| L4 | 可测性削弱 | Major | ⚠️ | 20 | 观测不可达 / 内部日志判据 / 激励不明 |
| L5 | 轻量注意 | Minor | ⚠️ | 10 | 编号/文档/pending 值/重复出条等 |

> **维度分公式（V2.2 升级）**：`维度分 = min(加权均值, 100 − 该维最严重缺陷扣分)` —— 聚合画像 + **最坏缺陷地板**（参考 tc-review 最严重优先，防集中缺陷被均值稀释）。引擎输出「均值 + 地板」双值。

## 2. 分档（门控优先）

| 总分 | 分档 | 说明 |
|---|---|---|
| ≥90 | approved（可放行） | 但任一 Blocking 门控不过 → 仍 rejected |
| 80~89 | conditional（附条件） | Major 须闭环 |
| <80 | rejected（需修正） | |

## 3. 三层架构（可复现性来源）

```
机械层（确定性，正则/结构，无 LLM）
   → 覆盖率/分布/模糊词/编号/链接/元信息/§7自洽 等
语义事实层（LLM/审查员只填二元事实，判据见 §5）
   → per-TR JSON facts，作为审查产物存档
评分引擎（Python，常数权重）
   → 机械 + 语义 → 8 维分 + 总分（同输入必同输出）
```

**可复现保证**：
1. 引擎 = 确定性函数 `score = engine(TR文件, facts.json)`，无随机、无 LLM；
2. 机械层直接正则/结构计算，与上下文彻底解耦；
3. 语义事实**二元化 + 判据显式**（§5），方差有界；
4. facts.json 作为审查产物留档，重跑引擎必得同分；
5. 收敛判据：两次独立提取的语义事实不一致率 <5% 视为一致；超过则人工复核差异项（锚到证据行号）。

## 4. 机械检查项（引擎自动计算，无需 facts）

| 维度 | 检查项 | 计算 |
|---|---|---|
| A | 001 显式全覆盖 | §4 去重 REQ-ID / 文本内 PRD 范围 × 100% |
| A | 003 负向覆盖 | 语义维度 V3/异常 TR 占比 / 10% 阈值 |
| A | 005 分布健康 | min(BVA, 异常, 状态占比 / 阈值) × 100 |
| B | 011 non-testable 替代 | 全部 non-testable 均带替代验证=100，每条缺失 -20 |
| C | 012 量化覆盖率 | 验证点含数字 TR / testable TR × 100 |
| C | 013 零模糊词 | 100 − 20×命中模糊词 TR 数（正常/正确/及时/适当/若干/一段时间/合理） |
| E | 019 来源真实 | 100 − 20×PRD-ID 缺 REQ/泛指 TR 数 |
| E | 022 TR→TC 预留 | 矩阵列存在=100 |
| F | 026 编号规范 | 100 − 15×跳号 |
| G | 027 风险分级 | 优先级 ≥2 档=100，单档=50 |
| G | 029 安全法规标注 | 含 ASIL/GB 标准/SAFE/REG=100 |
| H | 030 元信息 | 文档编号/版本/日期/状态 字段齐全率 |
| H | 031 诊断自洽 | §5 量化覆盖率声称 vs C-012 实测 ≤1.5pp=100 |
| H | 032 待澄清项 | §8 存在=100 |
| H | 033 变更履历 | §2 存在=100 |

## 5. 语义事实 schema（facts.json，审查产物必填）

> LLM/审查员在审查中对**每条 TR** 填以下二元事实（true/false），判据为权威裁决口径；facts.json 与审查报告一并存档。未填事实 = 该检查项 N/A（不参与维度均分，维度可能显示 N/A）。

```json
{
  "facts_version": "1.0",
  "produced_by": "<审查人/审查产物标识>",
  "per_tr": {
    "TR-FUNC-GPS-001": {
      "A": { "implicit_covered": true,  "no_over_scope": true,  "mandatory_scenario": true },
      "B": { "has_stimulus": true,       "observation_external": true, "has_judgment": true, "reachable": true },
      "C": { "quant_matches_upstream": true },
      "D": { "is_single_assertion": true, "composite_split": true, "no_over_split": true, "granularity_consistent": true },
      "E": { "semantic_match": true,     "bidirectional": true },
      "F": { "no_conflict": true,        "upstream_compliant": true, "no_duplicate": true },
      "G": { "high_risk_intensity": true }
    }
  }
}
```

| 事实 | 维度检查项 | 判据（权威） |
|---|---|---|
| `implicit_covered` | A-002 | 该 REQ 的隐含行为（降级/回退/边界/资源/幂等/一致性）有 ≥1 TR 承接且标注推导来源 |
| `no_over_scope` | A-004 | TR 内容均可在上游 PRD/协议/约束找到依据，无"拍脑袋"补充 |
| `mandatory_scenario` | A-006 | 领域强制场景（首次上电/重启/升级/离线补传/主备切换等）对应 TR 存在 |
| `has_stimulus` | B-007 | 验证点指明前置状态 + 输入值（具体条件），非"在合适条件下"式空泛 |
| `observation_external` | B-008 | 观测点为外部可观测产物（平台帧/外设/物理输出/抓包），**不以 DUT 内部日志为唯一判据**（反模式3） |
| `has_judgment` | B-009 | 有明确 PASS/FAIL 判定方式（量化阈值或可判定行为断言），非"是否正确/是否正常" |
| `reachable` | B-010 | 测试层级/环境与现有台架/工具/通道匹配，或不可达已给替代验证 |
| `quant_matches_upstream` | C-014 | 量化值（数值+单位）与 PRD/协议原文逐字一致，不捏造、不丢精度；上游未量化已标注 |
| `is_single_assertion` | D-015 | 1 条 TR = 1 个独立可验证行为（单断言），无多断言混装 |
| `composite_split` | D-016 | 复合准则已按独立断言拆分（N:1），非整条堆叠 |
| `no_over_split` | D-017 | 拆分 TR 不可用"且/和"拼回；无碎条 |
| `granularity_consistent` | D-018 | 同类需求拆解粒度口径一致，无一处 1:1、另一处拆 10 条 |
| `semantic_match` | E-020 | TR 内容与所挂 PRD-ID 语义对应，不张冠李戴 |
| `bidirectional` | E-021 | 需求→TR 全覆盖、TR→需求可回溯，双向无悬空 |
| `no_conflict` | F-023 | 对同一行为/参数，不同 TR 期望一致，无互相矛盾 |
| `upstream_compliant` | F-024 | 不违背上游硬约束（范围/阈值/时序/禁止项）；与既定框架对齐 |
| `no_duplicate` | F-025 | 同一行为不重复出条（根因上游重复声明时记 false 并建议反馈 PRD） |
| `high_risk_intensity` | G-028 | 安全/法规/核心链路/高频功能测试强度（TR 密度/优先级）显著高于低风险 |

### 5.1 一锤定音表（10 种二义情形 → 固定裁决）【V2.2】

> 目的：消灭语义事实提取的"二义性漂移"（这是重审分数漂移的最大残留源）。提取时**命中情形即按表固定裁决**，不自由发挥；未命中则按 §5 判据逐条标 true/false。引擎侧：facts.json 中显式 `worst_deduct`（该情形扣分）优先，缺省回退 DEDUCT 映射。

| # | 二义情形 | 固定裁决（facts 值 + 等级 + 扣分） |
|---|---|---|
| 1 | PRD-ID 存在但章节/锚点指错（引源错误） | `semantic_match=false` + `trace_real=false`；L2（60） |
| 2 | 量化值与上游/CLQ 冲突（值类冲突） | `quant_matches_upstream=false` + `no_conflict=false`；L1（50） |
| 3 | 判据量化值标 pending 未确认（pending 值） | `has_judgment=false` + `reachable=false`；L5（10），转 pending 治理 |
| 4 | 判据引用文档自身 §7 自证（自证判据） | `observation_external=false`；L4（20） |
| 5 | 判据以 DUT 内部日志/内部状态为唯一依据（内部日志） | `observation_external=false`；L4（20） |
| 6 | PRD-ID 泛指（"PRD"/"需求"无 ID，假追溯） | `trace_real=false`；L2（60） |
| 7 | 同一行为重复出条 | `no_duplicate=false`；根因上游多 REQ 重复声明 → L5（10）+ 建议反馈 PRD；本文件无理由重复 → L2（60） |
| 8 | 复合准则未按独立断言拆分（多断言混装） | `is_single_assertion=false`；独立断言可判 → L5（10）；阻塞判定 → L3（40） |
| 9 | 判据用"允许范围/降至休眠值"等未量化措辞 | `has_judgment=false`；L3（40） |
| 10 | 语义维度标注与覆盖来源冲突（如 V2 边界却挂异常清单） | `semantic_match=false`；L5（10） |

## 6. 使用

```bash
# 逐文件（引擎原 CLI，行为与源一致）
python3 scripts/score_tr_engine.py <tr_file.md> <facts.json> [-o scorecard.md]
# 无 facts.json → 机械模式（语义检查项 N/A，总分仅按已评分维度，卡头显著标注）
# 有 facts.json → 完整模式（8 维全评分，总分可靠）
# 命令内标准入口（run.py：scope 内逐文件评分 + 集中评分卡，本命令实际调用；参数由策略 config 传入）
python3 scripts/run.py --scope project/inputs/tr-review/scope.json \
  --facts-dir project/inputs/tr-review/facts --facts-suffix .facts.json \
  --out project/inputs/tr-review/scorecard.md --json
```

## 7. 与逐条审查的关系

- 逐条审查（8 维符号 + 证据三元组 + verdict）→ 决定**放行**（approved/conditional/rejected）；
- 评分卡 → 决定**健康画像**（横向可比、跨版本可比、重审可复现）；
- 两者共用同一 8 维框架与 33 检查项，评分是审查结果的**确定性量化**，不替代逐条核验。

## 8. 适用性与已知限制（v1）

- **FUNC 结构为第一公民**：机械检查（A-003/005 分布、C-012/013、E-019、F-026、G-027）针对 FUNC 格式（含 语义维度/主武器/验证点 列）标定；
- **NFR**：无 语义维度/主武器 列 → A-003/005 自动 N/A；量化覆盖率（C-012）按其自身列解析，若与文档自报不符会触发 H-031 预警（可能是真实信号或列口径差异，需人工确认）；
- **IF**：TR 以 cmd_id/协议派生为主，PRD-ID 列多为 `N/A(协议派生)` → E-019 偏低是结构事实而非质量缺陷（IF 的追溯应按 cmd_id/协议引用口径单独核验）；TR 表可能存在重复结构，引擎按 TR-ID 去重；
- **计数边界**：个别文件（如 IF）因表重复/多段 ID，引擎 TR 数与文档自报可能有 ±1 偏差——评分卡以引擎数为主，差异可在人工确认时归一；
- **建议**：NFR/IF 的结构化适配（按文件类型加载对应机械检查）列入后续迭代；v1 适用于 FUNC 域评分 + 全类型做健康画像参考（机械分 + 语义 facts 补齐）。

## 9. 版本

| 版本 | 日期 | 说明 |
|---|---|---|
| V1.2 | 2026-08-25 | ①新增一锤定音表（10 种二义情形固定裁决，灭语义提取漂移）；②新增等级词汇统一表 L0~L5 ↔ 严重度/符号/扣分；③维度分 = min(加权均值, 100 − 最坏扣分) 最坏缺陷地板 |
| V1.1 | 2026-08-25 | 初版：总分 100 / 8 维等权重 0.125 / 每维 100；确定性引擎 score-tr-engine.py + 语义事实 schema |
