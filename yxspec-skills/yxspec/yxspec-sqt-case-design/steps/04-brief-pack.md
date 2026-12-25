
> **本步原则**：brief 是 worker 的唯一事实源——编排器是事实组装者不是设计者：§1 TR 条目按盘点摘要指针从 SQT-TR 原文逐字照搬（验证点描述列严禁缩写/改写，含①②③⑤）；§4 测试策略按 SQT-TP 对应章节摘录并强制展开注入（§6.2.1(a)/(b)、§6.2.2 逐域逐子类对应行，非笼统『方法策略』）；§4.5 本域最高优先约束按域特性条件注入（统一标题前缀『§4.5 本域最高优先约束—<具体>』），协议号/字段/前置关键词是项目数据，必须从 SYS-ARCH 组件接口 + SQT-TP 测试环境架构 + stimulus_observation_map 按实际域取值，不照搬任何固定示例；§6.5 capability_gap 写法铁律凡 spawn worker 的子包一律必须注入；标签体系注入 SQT-TP §11.5 摘要 + §0.15 取值域指针，worker 不得另立标签规则；模板字段缺失信息填 TBD — 待测试工程师确认，禁止自行简化/合并/省略。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node brief-pack \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/context-inventory.json project/specs/sqt-tr project/specs/sys project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：assemble（Briefing Pack 分包组装）** —— 遍历 `project/inputs/extracted/sqt-case-design/context-inventory.json` 的拆包清单逐份生成 `project/inputs/extracted/sqt-tc/sqt-tc-brief-{cat_key}.md`（`cat_key`：FUNC 按域 `func-{fd}` / NFR 按子类 `nfr-{subtype}` / IF 按协议 `if-{protocol}`）。**brief 是 worker 的唯一事实源——编排器是事实组装者不是设计者**。幂等：同名 brief 已存在且内容与盘点摘要计数一致 → 跳过；TR/TP 变更 → 删对应 brief 重跑。

**① 拆包清单**（读 `project/inputs/extracted/sqt-case-design/context-inventory.json`；scope = `--all` 默认 / `--top=FUNC|NFR|IF` / `--subtype=<SUB>` / `--domain=<fd>` / `--top=IF` 单协议——scope 外子包本轮不拆、不派发）：

- FUNC：每个 `func_domain` 一份 `sqt-tc-brief-func-{fd}.md`（域数 = SQT-TR 实际功能域数，动态推导，禁止硬编码具体数字）；单域 TR 过多时按 tr_id_range 编号段拆多 worker（共享同一 brief，分片产物 `-p{n}` 由 dispatch 决定）。
- NFR：盘点摘要 `nfr_subtotal` 有条目的子类各一份 `sqt-tc-brief-nfr-{subtype}.md`（子类全集 §0.2：PERF/ENV/COMPAT/SAFE/REL/USAB/REG/OTHER）；**OTHER 无条目仍生成空 brief**（保留追溯链锚点，不 spawn worker）。
- IF：每个协议一份 `sqt-tc-brief-if-{protocol}.md`（协议集 = 当轮 SQT-TP §7.4.1 输入源清单登记的 references 实际协议，动态推导；IF 类 blocked 时本类不拆包并显式登记原因）。
- **归类约定（源 §2.1）**：协议测试统一归**接口需求（IF）领域**，以 `TC-IF-{协议FD}-{SEQ:3}` 生成（覆盖 = references cmd_id 全集）；FUNC 承载业务功能场景（正向主武器结构 + 辅助武器边界/异常派生），**不承担 cmd_id 矩阵反推**。

**② 章节组装纪律**（FUNC/NFR 子包 §1~§9；IF 子包 §1/§1.1/§1.2/§1.5/§2~§10——章节标题语义化，worker 按标题加载不认死 §号；篇幅 ≤ `400` 行）：

| 章节 | 填充来源 | 纪律 |
|---|---|---|
| §1 测试需求条目 | 按 `project/inputs/extracted/sqt-case-design/context-inventory.json` 行指针回读 SQT-TR 原文 §4 表 | **验证点描述列逐字照搬全文**（含①②③⑤；④语义维度在独立列）——严禁缩写/改写/提炼/杜撰；原句多长照搬多长；主武器/辅助武器/层级/优先级照抄对应行 |
| §2 SYS-ARCH 关联 | `project/specs/sys` 组件/接口/时序/安全机制（缺失按 Gate 3 推导口径声明） | 只摘本子包相关行；IF 子包此节为降级输入源说明 |
| §3 ASIL 等级映射 | 关联 TR 的 ASIL 字段 + §0.4 量化口径 | ASIL-C/D 行必须携带 MC/DC 100% + 独立验证约束 |
| §4 测试策略 | `project/specs/sqt-tp` 主文件（§5 层级 + §6.2 + §6.3 + §8 + §8.7 + §11.2~§11.5 + §12 重点摘录） | **强制展开注入，非笼统「方法策略」**：FUNC 子包必注 §6.2.1(a) 主武器→Logic 结构映射 + §6.2.1(b) **本域对应行**（DUT 产物观测通道/台架可观测性/不可观测降级）；NFR 子包必注 §6.2.2 **本子类对应行**（采样/容差准则/标准依据/台架可行性）；IF 子包必注 §6.3 PCT 八原则 + §7.4 输入源定义 + 激励-观测映射登记 |
| §4.5 本域最高优先约束 | SYS-ARCH 组件接口 + SQT-TP 测试环境架构 + `project/specs/sqt-tp/stimulus_observation_map.md` 按域取值 | **条件注入**，统一标题前缀 `§4.5 本域 highest-priority 约束—<具体>`；五类陷阱（测试角度错位/穿透型/去重串包/周期瞬态/前置不可自动施加）按域特性命中才注入；**协议号/字段/前置关键词是项目数据——从权威源取当轮实际值，不照搬任何固定示例**；无专属陷阱的域省略本节（worker 按标题语义加载，缺则跳过） |
| §5 编号规范 | 常量权威 `project/traceability/mounts/rules/sqt-constants.md` §0.7/§0.3 | ID 格式 + FD 短码映射表；引用节号不内联复述 |
| §6 输出格式要求 | `project/traceability/mounts/templates/sqt-tc-{func,nfr,if}.md.tpl` | Meta/Logic 两层 + Logic 统一 Scenario Outline + Examples + 4 类标签 + Step 数不设硬上限 + 原子性约束 + Gherkin 语法；模板路径注入（worker 模板协议权威）；**来源引用强制项**：产物中来源引用用完整文件名 markdown 相对链接（以产物自身目录为基准，文件名含空格用 `<>` 包裹整个 URL，禁 `%20`） |
| §6.2 负向无上报断言形态（源 §1.5） | 本 cell 统一正文 | 「DUT 不应上报 `msg_type=X` 持续 Ns」类断言**禁止**用 `wait_msg timeout=False` 实现（listener race 会算 PASS）；正确形态 = `设备最近 N 秒内不应上报 msg_type="X"`（查外设协议层 `/logs` 时间窗内是否有 payload_hex）；step 清单缺该形态 → 登记 `capability_gap`，**不得退回 wait_msg 版本** |
| §6.5 capability_gap 写法铁律 | 本 cell 统一正文 | **凡 spawn worker 的子包一律必须注入**（统一标题 `§6.5 capability_gap 写法铁律`）：保留承载 intent 的真实量化 Then 断言 + `# capability_gap:` 注释 + Meta `blocked_by_capability_gap`/能力缺口ID，严禁伪 step 顶替真实断言 |
| §7 Step Capability 摘录 | `project/specs/sqt-tp/step_capability.md` 本类别 step 子集按域分组 | 仅作域分布索引、不自足；worker 必须按本节指引回读全量取逐字表达式 |
| §8 Step 域依赖 | `project/specs/sqt-tp/step_capability.md` 域清单 | 本子包涉及 step 域及其后端 |
| §9 优先级 / IF §9 映射表 | SQT-TR §4 逐条优先级直供 / `project/specs/sqt-tp/stimulus_observation_map.md` 摘录 | 门槛/矩阵框架见 SQT-TP §10.2~§10.3；IF 子包 §9 = 激励-观测映射表摘录（observe_msg_type/observe_field/trigger_cmd/verified） |

IF 子包专属补充：§1 references 清单（主输入源，含 cmd_id 列表/帧格式/字段/topic 映射、cmd_id 数量）、§1.1 原始协议文档清单（辅助/备用源）、§1.2 运行期解析器位置说明、**§1.5 报文完整性铁律（IF 强制 P0）**——报文帧必须完整合法（无省略号/占位符/奇数位 hex），据 references 或协议原文逐字段组帧；组不出完整帧标 @untested-by-design + 登记 capability_gap，禁止省略号臆造；由 msg-integrity-gate 确定性兜底。

标签体系注入（全域）：§6 附 SQT-TP §11.5 摘要（互斥矩阵 / `@needs-{cap}` 命名 / 自动化率口径 / @closed 规则）+ §0.15 取值域指针——worker/review 不得各自另立标签规则，禁产出 §0.15 全集外孤儿标签（`@semi-auto`/`@semi-automated`/`@known-defect` 禁用；下游中间态标签生成期禁产出）。

**③ 复述结论**：本轮拆包清单（cat_key × 文件名）、每份 brief 的 §1 条目数、§4.5 注入了哪类陷阱、空锚点（OTHER）清单。计数抄进步指标台账。

> 组装前备料 Read：`project/inputs/extracted/sqt-case-design/context-inventory.json`、`project/traceability/mounts/rules/sqt-constants.md`、对应分类模板——缺任一停步（不凭记忆生成结构）。落盘单次 Write ≤ `50` 行，超出用 Edit 追加。模板字段缺失信息填 `TBD — 待测试工程师确认`，禁止自行简化/合并/省略。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-tc; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node brief-pack --outputs "project/inputs/extracted/sqt-tc" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node brief-pack --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
