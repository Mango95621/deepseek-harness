
> **本步原则**：功能域清单唯一来源 = 扫描 project/specs/sqt-tr/sqt-tr-func-*.md 得到的功能域集（提取 fd 短码与 tr_id_range），严禁从 SYS-REQ §3 / PRD / 其他来源引入额外功能域；无对应 SQT-TR 的需求域不进 func_domains、不派 Worker；缺 TR 的域报「功能域缺 TR，需先补 sqt-tr-analysis」并跳过，禁止退化用 SYS-REQ 的 SR 生成简版 TC。验证点描述逐字照搬铁律：brief §1「验证点描述」列必须逐字照搬 SQT-TR §4 对应 TR 行该列全文（含①②③⑤，④语义维度由 §4 独立列承载），严禁缩写/改写/提炼/杜撰——brief 一旦缩写，断裂传染到全部 TC 的 Feature 描述行（历史 TSP/IF 域已踩）。Gherkin step 唯一合法来源 = project/specs/sqt-tp/step_capability.md；激励-观测映射表 stimulus_observation_map.md 是观测点非平凡协议接口的 oracle 权威，必须加载；SQT-TP 整体通读（重点章节为消费指引非排他清单）；IF 测试需求仅用于统计追溯，禁把 SQT-TR §3.4 内嵌 cmd_id 表当数据源。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node load-context \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/gate-status.json project/specs/sqt-tr project/specs/sys project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：tr-classify（SQT-TR 三分法分组 + 功能域清单 + 照搬铁律登记）** —— 分组规则权威 `project/traceability/mounts/rules/tr-rules.md`（旧 Step 2 逐字收编），机械提取由本步 arch 槽的 run.py 同轮完成（同一批 SQT-TR 文件只扫一次）。本策略承载分组口径与两条铁律的执行判定：

**① 三分法分组**（常量权威 §0.1/§0.2——常量单源 = `project/traceability/mounts/rules/sqt-constants.md`，本命令 vendor 引用不另立）：

- **FUNC**：扫 `sqt-tr-func-*.md`——每个功能域分文件提取 `fd 短码`（文件名 `{fd}` 段，格式权威 §0.3）与 `tr_id_range`（§4 表内 TR-FUNC ID 首尾），登记 `func_domains: [{name, tr_anchor, tr_id_range, tc_section_anchor, fd_code}]`；`name` 取自分文件功能域标题（业务侧命名，AI 动态推导禁止硬编码）。
- **NFR ×8 子类**：扫 `sqt-tr-nfr-*.md` 按 `PERF,ENV,COMPAT,SAFE,REL,USAB,REG,OTHER`（PERF/ENV/COMPAT/SAFE/REL/USAB/REG/OTHER，顺序固定 OTHER 兜底）分组计数；每条 TR 记录 TR-ID / 对象类型（T1~T7，T7 协同/编排标识跨外设/跨协议栈触发链）/ 枚举法（含 T7 的 MSC+E2E-BVA）/ **主武器与辅助武器**（下游 Logic 结构落地依据）/ 测试方法 / 测试层级 / **逐条优先级字段**（§4，供 worker 填 Meta「优先级」，取值权威 §0.12.1）/ TR-STATUS。
- **IF**：扫 `sqt-tr-if-*.md`——仅用于统计和追溯关系（Meta 层 verifies 字段）。

**② 功能域清单唯一来源铁律（P0 防孤儿/简版根因）**：

- FUNC 功能域清单唯一来源 = 扫 `project/specs/sqt-tr/` 的 FUNC 分文件得到的**功能域集**；严禁从 SYS-REQ §3 / PRD / 其他来源引入额外功能域；无对应 SQT-TR 的「需求域」不进 func_domains、不派 Worker。
- 每个 func_domain 必须带 `tr_anchor + tr_id_range`（源自 SQT-TR）；缺 TR 的域 → 报「功能域缺 TR，需先补 sqt-tr-analysis」并跳过，**禁止退化用 SYS-REQ 的 SR 生成简版 TC**。
- FD 短码三处一致：TR 分文件 fd ↔ SQT-TP §11.3 功能域映射表 fd ↔ brief `fd_code`，逐字一致。

**③ 验证点描述逐字照搬铁律（治 TR→TC Feature 描述行追溯断裂）**：

- 盘点摘要按 TR 行登记「验证点描述」**原文指针**（`tr_file + §4 表行`），brief-pack 组装 §1 时按指针**逐字照搬**该列全文（已按 SQT-TR §3.2.1 规范撰写、承载①检查项②输入条件③期望行为⑤观测方式四要素；**④语义维度由 §4「语义维度」列独立承载，不在验证点描述中**）；严禁缩写/改写/提炼/杜撰/丢弃①②③⑤任一。
- 理由：下游 TC 的 Gherkin Feature 描述行由分类模板规定**逐字照搬本字段**（worker 自检 [N4]）；brief 一旦缩写，断裂传染到全部 TC 的 Feature 描述行（同型缺陷，历史 TSP/IF 域已踩）。
- 量词：原句多长照搬多长，不追求行宽美观；量化数值不丢精度。

**④ IF 输入源纪律（登记进盘点摘要）**：

- SQT-TR IF 测试需求**仅用于统计和追溯**（Meta 层 verifies）；**禁止把 SQT-TR §3.4 内嵌 cmd_id 表当数据源**（派生快照会绕过 references 主源、丢失协议最新口径）。
- 接口用例生成主输入源 = 协议解析能力 references 目录（`*-parser/references/*.md`，路径以当轮 SQT-TP §7.4.1 输入源清单 / Gate 6 登记为准），以其 **cmd_id 全集**为用例数下界基线（计数口径 §0.26：只计已定义指令行，预留/管理帧/非 cmd_id 下行通道不计）；`project/inputs/parsed/` 为辅助/降级源。
- `SKILL.md` 是运行期解析器、`references/*.md` 是设计期目录——本阶段消费后者。

> 幂等：SQT-TR 分文件变更 → 删盘点摘要重跑本步。分组结论（func_domains 数 / NFR 各子类条目数 / IF cmd_id 基线数）由 arch 槽 run.py `--json` 复述。

**策略：ctx-load（架构/策略/能力上下文装载 + TR 机械盘点）** —— ① 机械盘点（run.py，同轮完成 tr 槽的提取半）→ ② 语义精读（主 agent，指针登记不复制内容）→ ③ 复述结论。幂等：`project/inputs/extracted/sqt-case-design/context-inventory.json` 已存在且 rc=0 → 本步自跳；SQT-TR/SQT-TP 变更 → 删摘要重跑。

**① 机械盘点**（rc≠0 停步；`--json` stats：`func_domains / nfr_subtotal / if_tr_count / if_blocked / tr_total / non_testable_count / tp_sections_hit / sys_sections_hit / step_domains / stim_rows`）：

```bash
python3 project/traceability/mounts/scripts/arch-ctx-load.py --tr-dir project/specs/sqt-tr --sys-dir project/specs/sys \
  --tp-dir project/specs/sqt-tp \
  --tr-func-glob "sqt-tr-func-*.md" --tr-nfr-glob "sqt-tr-nfr-*.md" \
  --tr-if-glob "sqt-tr-if-*.md" --nfr-subtypes "PERF,ENV,COMPAT,SAFE,REL,USAB,REG,OTHER" \
  --sys-arch-glob "project/specs/sys/sys-arch-*.md" --tp-glob "project/specs/sqt-tp/sqt-tp-*.md" \
  --step-cap project/specs/sqt-tp/step_capability.md --stim-map project/specs/sqt-tp/stimulus_observation_map.md \
  --tr-id-pattern "TR-(FUNC|NFR|IF)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{3}" --cmd-id-pattern "0x[0-9A-Fa-f]{2,4}" \
  --sys-sections "子系统,硬件架构,接口设计,接口定义,状态机,安全机制,时序" --tp-sections "4.2,4.4,5.2,6.2,6.3,8,8.7,10,11.2,11.3,11.4,11.5,12,7.4.1" \
  --gate-status project/inputs/extracted/sqt-case-design/gate-status.json \
  --out project/inputs/extracted/sqt-case-design/context-inventory.json --json
```

盘点内容（结构化摘要落 `project/inputs/extracted/sqt-case-design/context-inventory.json`，brief-pack 组装的数据面唯一来源）：

- **FUNC 功能域清单**：`func_domains[]`（fd_code / name / tr_anchor / tr_id_range / tc_section_anchor / TR 行指针）——**功能域清单唯一来源铁律**（tr 槽 ②）由本脚本机械保证：清单只来自 `sqt-tr-func-*.md` 命中集，脚本不读其他来源，越界域在源头就不进摘要。
- **NFR 八子类分组**：各子类条目数与 TR 行指针（`PERF,ENV,COMPAT,SAFE,REL,USAB,REG,OTHER` 顺序固定，OTHER 兜底行无条目保留空锚点）。
- **IF 基线**：TR-IF 条目数（仅追溯用）+ references/parsed 源登记（取自 `project/inputs/extracted/sqt-case-design/gate-status.json`，本脚本不重扫）+ **if_blocked 透传**（Gate 6 软门结论进数据面——master-index 跳过 IF 预期 / coverage-gate 剔除 IF 分母）+ cmd_id 基线计数口径登记（§0.26，精计在 brief §4 落表时完成）。
- **non-testable 预收集**：扫全部 TR 分文件收集 TR-STATUS=non-testable 行（TR-ID / 替代验证方式 G5 字段），供 master-index §11 登记表与 coverage-gate 分母排除。
- **SQT-TP / SYS-ARCH / step_capability / stim_map**：章节命中行数、step 域清单、映射表行数登记。

**② 语义精读**（主 agent；只登记指针与结论进摘要 notes，原文仍是唯一权威）：

- **SQT-TP 整体通读**（旧 Step 4 逐字口径）：全部章节作为设计参考上下文（含未单列的 §12），重点消费 = `4.2,4.4,5.2,6.2,6.3,8,8.7,10,11.2,11.3,11.4,11.5,12,7.4.1` 清单（§4.2 三分法 / §4.4 排除范围 / §5.2 层级 / §6.2 方法论（**§6.2.1(a) 主武器→Logic 结构落地映射** 决定 FUNC Examples 行结构、**§6.2.1(b) 逐功能域 oracle 来源** 是 worker 分支 A 判据归属首选查表、**§6.2.2 NFR 采样/容差/标准依据/台架可行性** 是分支 B 判据强度与裁剪依据）/ §6.3 PCT 八原则 + §6.3.3 方向矩阵 + §6.3.8 oracle 锚 DUT / §8 环境架构 + §8.2 观察者视角 + §8.7 外设依赖矩阵 / §10 优先级框架 / §11.2~§11.5 用例生成模型·功能域映射·AI 可执行性·标签体系 / §7.4.1 IF 输入源清单）。
- **SYS-ARCH**（若存在；缺失按 Gate 3 WARNING 走 SQT-TR 推导）：组件定义 / 接口规范 / 时序约束 / 安全架构提取，建立需求→架构组件映射（组件交互→接口协议细节 / 时序约束→性能阈值 / 安全架构→故障注入点 / 功能分配→系统级验证点）。
- **`project/specs/sqt-tp/step_capability.md`（Gherkin step 唯一合法来源）**：提取全部 step 的域分布与表达式清单——生成的 Given/When/Then/And 必须直接使用本清单中的 step 表达式，仅参数槽替换具体值；禁抽象 DSL 动词（PUBLISH_MSG / ASSERT_EQUAL / INJECT_FAULT）、禁发明清单外 step；无对应 step → `@untested-by-design` + `capability_gap` 登记。
- **`project/specs/sqt-tp/stimulus_observation_map.md`（激励-观测映射表）**：登记「激励 step → observe_msg_type + observe_field（规范名）+ trigger_cmd + verified 状态」；观测点非平凡的协议接口生成时强制查表按 verified 分流（passed→DUT-anchored 判据 / blocked→@manual+blocked_by_capability_gap+gap_id / untested→@needs-onsite-verify / 无行→登记 capability_gap）；严禁以激励源/工装自身动作做 PASS 判据（SQT-TP §6.3.8 / 阶段约束 15-D）。
- 构建「测试需求 TR-ID → 测试方法 + 测试层级 + Step 域 + 优先级」联合索引（登记进摘要 notes）。

**②.5 读取纪律（执行纪律 5/6，源「Authority · 执行纪律」落位）**：

- **溯源检索先走知识库索引**：需检索 `project/inputs/raw` 或 `project/inputs/baselines` 范围内源资料时，先读 `project/knowledge/index.md` 定位候选源行，再按出处跳源文件；该文件不存在或对应条目为空则回退直接检索。
- **大文件 I/O**：≥2000 行输入按章节分片读取；≥3 个文件可并行读取（同一批次发出）；禁一次性整读超大文件灌入上下文。

**③ 复述结论**：func_domains 数 / NFR 各子类条目数 / IF 基线 / non-testable 预收集数 / step 域清单 / 警告（SYS-ARCH 缺失推导口径）。

> 验证点描述**不复制**进摘要——只登记 `tr_file + §4 行` 指针（brief-pack 组装 §1 时按指针逐字照搬原文，防摘要层二次失真）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/context-inventory.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node load-context --outputs "project/inputs/extracted/sqt-case-design/context-inventory.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node load-context --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
