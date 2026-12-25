# step_capability（AI 半）—— 验收清单（旧单体「验收清单 · step-capability（AI 半）」逐条迁移）

收口前逐项核对，未过项不得自报完成：

- [ ] AUTOGEN 两行 marker **原样保留**且区间**无预填**
- [ ] 统计行为**初值** + 「待 sync-capability 渲染后自动刷新」注记
- [ ] 域划分表与本项目能力手册 §1.2 **逐行一致**（服务名 / capability_name 以手册为准）
- [ ] sidecar 预适配边界合规（`domain_rules.yaml` 的 `by_service` 必登；`step_descriptions.yaml` 默认不动）
- [ ] **机器半前置条件核查结论已输出**（steps 代码就绪性 + render 目标可写性）
- [ ] 输出报告三项齐备（新文件路径与行数 / 域划分表内容 / 前置条件核查）
- [ ] 未越界：没有手写或预填 AUTOGEN 区段任何 step 条目

## 机器半（不在本流程内，仅提示）

AI 半收口后由人工/编排器执行 `/yxspec-sqt-script-gen --mode=sync-capability`（或裸脚本
`python3 -m gen_code.extract_catalogue` → `render_step_capability --dry` → `render_step_capability`）渲染 AUTOGEN 区段。
本流程**不自动链入**（该流程 user-only），只给建议文本。
