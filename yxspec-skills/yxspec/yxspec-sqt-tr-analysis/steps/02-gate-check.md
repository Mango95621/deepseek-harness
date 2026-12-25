
> **本步原则**：spec_id 只取自 project/config/yxspec.json（禁止硬编码字面量、禁止从文件名 glob 反推），取到的值绑定全流程产物命名与编号前缀。PRD 缺失 = 全局阻塞停步（「PRD 文档缺失，测试需求分析阶段阻塞，请先完成需求阶段产出 PRD」）；IF 判定口径 = PRD 中含协议帧/cmd_id/字段编码/帧格式/CRC/报文周期等接口语义（口径首定义在上游 sqt-strategy Gate 3，本门与之同口径对齐），IF 需求存在而协议源全缺 → 仅 IF 类 blocked（FUNC/NFR 不受影响可独立生成）；SQT-TP 缺失 = 标注 WARNING 继续不阻塞（测试层级/域划分/FD 短码由本命令独立生成，待 TP 补齐后经 review 的 TP 对齐检查回溯校验）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tr-analysis --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json project/specs/prd project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：gate-load（Gate 0~3 判定 + 输入盘点）** —— 门禁与盘点是同一动作两半（共享一次扫描，无独立产物各拆），判定留痕 + 输入摘要是本步唯一落盘产物。幂等：`project/inputs/extracted/sqt-tr-analysis/gate-status.json` 已存在且 rc≠1 时本步自跳（重入即续）；上游 PRD/协议文档更新后删除重跑。

**① Gate 0~3 机械判定**（rc≠0 且非 IF 类阻塞 → 停步——issues 即停步原因，不得带病进入 TR 拆解）：

```bash
python3 project/traceability/mounts/scripts/load_gate_load_gate.py --mode gate \
  --spec-config project/config/yxspec.json --prd-dir project/specs/prd \
  --parsed-dir project/inputs/parsed --protocols-glob "project/specs/protocols/*.json" \
  --parser-skills-glob "steps/*/*-parser/references/*.md" \
  --tp-glob "project/specs/sqt-tp/sqt-tp-*.md" \
  --prd-globs "prd-*.md,PRD-*.md" --if-keywords "协议帧,cmd_id,字段编码,帧格式,CRC,报文周期" \
  --naming project/traceability/mounts/scripts/yxspec_naming.py --out project/inputs/extracted/sqt-tr-analysis/gate-status.json --json
```

rc 语义：

| rc | 语义 | 处置 |
|---|---|---|
| 0 | Gate 0~3 全过 | 继续 ② |
| 2 | 带 WARNING 过（SQT-TP 缺失 / IF 协议源缺失仅 IF 类 blocked / 协议源降级 parsed） | 记录警告继续；IF blocked 项随步携带，tri-classify 跳过 IF 分支并最终写入阶段状态 |
| 1 | 硬阻塞（PRD 缺失 / spec_id 不可得） | 停步上报，不得 `--next` |

四项 gate（旧 Gate 0~3 逐字口径）：

- **Gate 0 spec_id**：只取自 `project/config/yxspec.json`，禁止硬编码字面量、禁止从文件名 glob 反推；配置缺失时先执行 `python3 project/traceability/mounts/scripts/yxspec_naming.py ensure-config`（vendor 副本，创建默认配置后仍以磁盘现值为准）；取到的值以 `{spec_id}` 绑定全流程产物命名与编号前缀（如派发 worker 则显式注入，worker 不二次读配置）。
- **Gate 1 PRD 存在（FUNC/NFR 主输入，必须）**：`project/specs/prd` 下按 `prd-*.md,PRD-*.md` 双口径 `ls` 磁盘实际命中 ≥1（文件名大小写不敏感）；缺失 → rc=1 阻塞：「PRD 文档缺失，测试需求分析阶段阻塞，请先完成需求阶段产出 PRD」。
- **Gate 2 IF 协议输入源**（存在 IF 需求时强制；口径首定义在上游 sqt-strategy Gate 3，本门与之同口径对齐，下游 case-design Gate 6 与本判定同口径）：判定「存在 IF 需求」= PRD 含 `协议帧,cmd_id,字段编码,帧格式,CRC,报文周期` 之一（协议/帧类 ≈ T5）。存在时按三优先级检查：① `steps/*/*-parser/references/*.md` 协议解析 skill `references/` 设计期目录**存在且可读到内容**（cmd_id 全集·IF 测试主输入源；运行期解析器 SKILL.md 不作本门判定对象）——**「目录存在」不等于「已消费」**：本步只做存在性与可读性登记，逐条 cmd_id 精读在 tri-classify IF 分支 §3.4 落表时完成，门控判据以「能读到 references 内容」为准；② `project/inputs/parsed` 下协议文档解析结果（Markdown）；①②均不存在 → rc=2 IF 类 blocked（不整令牌停，FUNC/NFR 可独立生成）：「IF 接口测试缺少协议文档输入源：{协议类型列表}。请 方案1（推荐）：接入项目协议解析能力（命名 `*-parser`，内含 `references/*.md` 存放结构化协议字段定义）；方案2：提供原始协议文档至 project/inputs/raw/ 并执行 SOR 文档解析转换，后重试 IF 生成」。不存在 IF 需求 → 跳过本检查。
- **Gate 3 SQT-TP 软依赖（WARN 不阻塞）**：`project/specs/sqt-tp/sqt-tp-*.md` 命中即登记路径（tri-classify 按 `C1:§5.2 层级分配,C2:§6.2.1(a) 武器→结构映射,C3:§8 环境架构,C4:§7.4.1 协议输入源登记,C5:§11.3 域划分与 FD 短码` 清单消费：C1 §5.2 层级分配 / C2 §6.2.1(a) 武器→结构映射 / C3 §8 环境架构 / C4 §7.4.1 协议输入源登记 / C5 §11.3 域划分与 FD 短码）；缺失 → rc=2 + 标注 `[WARNING: 未找到 SQT-TP，测试层级/域划分/FD 短码由本命令独立生成，待 SQT-TP 补齐后经 review 的 TP 对齐检查项回溯校验]`。

**② 输入盘点（PRD 三源清单 + IF cmd_id 基线 + TP 消费点登记，旧 Step 2 同轮收编）**：

```bash
python3 project/traceability/mounts/scripts/load_gate_load_gate.py --mode scan \
  --spec-config project/config/yxspec.json --prd-dir project/specs/prd \
  --parsed-dir project/inputs/parsed --protocols-glob "project/specs/protocols/*.json" \
  --parser-skills-glob "steps/*/*-parser/references/*.md" \
  --tp-glob "project/specs/sqt-tp/sqt-tp-*.md" \
  --prd-globs "prd-*.md,PRD-*.md" --if-keywords "协议帧,cmd_id,字段编码,帧格式,CRC,报文周期" \
  --naming project/traceability/mounts/scripts/yxspec_naming.py --out project/inputs/extracted/sqt-tr-analysis/gate-status.json --json
```

盘点内容（结构化摘要落 `project/inputs/extracted/sqt-tr-analysis/gate-status.json`，供 tri-classify 精读原文时消费；语义提取仍由 tri-classify 完成，本步只登记清单与计数）：

- **PRD 三源**：主文件路径清单 + 需求 ID（REQ-F-NNNNNN）计数 + 功能域归属清单（业务侧命名，AI 动态推导，禁止硬编码）+ 验收准则计数。三源 = 「描述」列（业务意图全貌，G8 隐含推导主输入）+「来源」列（指向 project/inputs/parsed|raw 原始文档锚点）+「验收准则」列（可测判据主锚点）。
- **IF 基线**：协议源路径（parser references 优先级 1 / parsed 优先级 2）+ 覆盖完备性基线来源登记（IF 完备性 = 协议合法 cmd_id 总数而非 PRD 接口需求条数；**计数口径权威 `project/traceability/mounts/rules/sqt-constants.md` §0.26**，精细计数在 tri-classify IF 分支 §3.4 落表时完成，本步登记来源与口径节号）。
- **TP 框架消费点**：`C1:§5.2 层级分配,C2:§6.2.1(a) 武器→结构映射,C3:§8 环境架构,C4:§7.4.1 协议输入源登记,C5:§11.3 域划分与 FD 短码` C1~C5 清单与命中状态（TP 缺失时登记为独立生成模式，待 review 回溯）。

**③ 复述结论**：向用户复述 `--json` stats——四项 gate 逐项结论（WARNING/IF blocked 要显式说）、PRD/IF 源清单、TP 消费模式（框架内 / 独立生成）、`{spec_id}` 绑定值。rc=1 按上表停步；rc=2 带警告进 tri-classify，警告文本随步携带不得静默。

> 门禁纪律：四项判定全部沉在 run.py rc 语义里；判定留痕落 `project/inputs/extracted/sqt-tr-analysis/gate-status.json`，post 门控可检。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-tr-analysis/gate-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tr-analysis \
  --node gate-check --outputs "project/inputs/extracted/sqt-tr-analysis/gate-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tr-analysis \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
