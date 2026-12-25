
> **本步原则**：spec_id 只取自 project/config/yxspec.json（禁止硬编码字面量、禁止从文件名 glob 反推），取到的值绑定全流程产物命名与编号前缀。PRD 缺失 = 全局阻塞停步；SYS-ARCH 缺失 = 标注 WARNING 继续（被测对象/接口范围/环境架构章节基于 PRD 推导）；IF 判定口径 = PRD 中含协议帧/cmd_id/字段编码/帧格式/CRC/报文周期等接口语义，IF 需求存在而协议源全缺 → 仅 IF 类 blocked（阶段状态带阻塞项），协议源清单/计数口径记录留痕；本门是 IF 协议输入源检查的口径首定义，下游同口径对齐。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-strategy --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json project/specs/prd project/specs/sys project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：gate-load（Gate 0~3 判定 + 输入盘点）** —— 门禁与盘点是同一动作两半（共享一次扫描，无独立产物各拆），判定留痕 + 输入摘要是本步唯一落盘产物。幂等：`project/inputs/extracted/sqt-strategy/gate-status.json` 已存在且 rc≠1 时本步自跳（重入即续）；上游 PRD/SYS-ARCH 更新后删除重跑。

**① Gate 0~3 机械判定**（rc≠0 且非 IF 类阻塞 → 停步——issues 即停步原因，不得带病进入章节生成）：

```bash
python3 project/traceability/mounts/scripts/gate.py --mode gate \
  --spec-config project/config/yxspec.json --prd-dir project/specs/prd \
  --sys-dir project/specs/sys --parsed-dir project/inputs/parsed \
  --protocols-glob "project/specs/protocols/*.json" \
  --prd-globs "prd-*.md,PRD-*.md" --sys-arch-glob sys-arch-*.md \
  --if-keywords "协议帧,cmd_id,字段编码,帧格式,CRC,报文周期" --naming project/traceability/mounts/scripts/yxspec_naming.py \
  --out project/inputs/extracted/sqt-strategy/gate-status.json --json
```

rc 语义：

| rc | 语义 | 处置 |
|---|---|---|
| 0 | Gate 0~3 全过 | 继续 ② |
| 2 | 带 WARNING 过（SYS-ARCH 缺失 / IF 协议源缺失仅 IF 类 blocked / protocols 降级 parsed） | 记录警告继续；IF 阻塞项随步携带，最终写入 SQT-TP §7.4.1 与阶段状态 |
| 1 | 硬阻塞（PRD 缺失 / spec_id 不可得） | 停步上报，不得 `--next` |

四项 gate（旧 Gate 0~3 逐字口径）：

- **Gate 0 spec_id**：只取自 `project/config/yxspec.json`，禁止硬编码字面量、禁止从文件名 glob 反推；配置缺失时先执行 `python3 project/traceability/mounts/scripts/yxspec_naming.py ensure-config`（vendor 副本，创建默认配置后仍以磁盘现值为准）；取到的值以 `{spec_id}` 绑定全流程产物命名与编号前缀。
- **Gate 1 PRD 存在**：`project/specs/prd` 下按 `prd-*.md,PRD-*.md` 双口径 `ls` 磁盘实际命中 ≥1（文件名大小写不敏感）；缺失 → rc=1 阻塞：「PRD 文档缺失，测试策略方案阶段阻塞，请先完成需求阶段产出 PRD」。
- **Gate 2 SYS-ARCH（推荐）**：`sys-arch-*.md` 命中即登记路径；缺失 → rc=2 + 标注 `[WARNING: 无独立架构文档，被测对象/接口范围/环境架构基于 PRD 推导]`。
- **Gate 3 IF 协议输入源**（本门为口径首定义，下游同口径对齐）：判定「存在 IF 需求」= PRD 含 `协议帧,cmd_id,字段编码,帧格式,CRC,报文周期` 之一。存在时按三优先级检查：① `project/specs/protocols/*.json` 协议元数据（设计期 cmd_id 全集·主输入源）；② `project/inputs/parsed` 客户原始协议文档解析结果（备用/降级源，生效时标 `[WARNING: 协议元数据缺失，降级 parsed 原始文档]`）；①②全缺 → rc=2 IF 类 blocked（不整令牌停）：「IF 接口测试缺少协议文档输入源：{协议类型列表}，请提供协议文档输入源后再执行」。不存在 IF 需求 → 跳过本检查。

**② 输入盘点（PRD 三列三源 + SYS-ARCH + IF 基线，旧 Step 2 同轮收编）**：

```bash
python3 project/traceability/mounts/scripts/gate.py --mode scan \
  --spec-config project/config/yxspec.json --prd-dir project/specs/prd \
  --sys-dir project/specs/sys --parsed-dir project/inputs/parsed \
  --protocols-glob "project/specs/protocols/*.json" \
  --prd-globs "prd-*.md,PRD-*.md" --sys-arch-glob sys-arch-*.md \
  --if-keywords "协议帧,cmd_id,字段编码,帧格式,CRC,报文周期" --naming project/traceability/mounts/scripts/yxspec_naming.py \
  --out project/inputs/extracted/sqt-strategy/gate-status.json --json
```

盘点内容（结构化摘要落 `project/inputs/extracted/sqt-strategy/gate-status.json`，供 tp-render 章节生成消费；语义提取仍由 tp-render 精读原文完成，本步只登记清单与计数）：

- **PRD**：主文件路径清单 + 需求 ID（REQ-F-NNNNNN）计数 + 功能域归属清单（业务侧命名，AI 动态推导，禁止硬编码）+ 验收准则计数（§4.2 预估基线分子来源）。
- **SYS-ARCH**（若存在）：子系统分解表 / 硬件架构组件 / 系统接口设计 / 系统状态机各节命中行数。
- **IF 基线**：协议源路径（skill 元数据或 parsed 原始文档）+ 协议合法 cmd_id 总数（§4.2/§11.2 预估基线分母来源，独立于 PRD/TR；**计数口径 = 只计已定义指令行，预留/管理帧/非 cmd_id 下行通道不计——口径权威 `project/traceability/mounts/rules/sqt-constants.md` §0.26**，精细计数在 tp-render §4.2 落表时完成，本步登记来源与口径节号）。

**③ 复述结论**：向用户复述 `--json` stats——四项 gate 逐项结论（WARNING/IF blocked 要显式说）、PRD/SYS-ARCH/IF 源清单、`{spec_id}` 绑定值。rc=1 按上表停步；rc=2 带警告进 tp-render，警告文本随步携带不得静默。

> 门禁纪律：四项判定全部沉在 run.py rc 语义里，不设独立「gate 步」之外的重复检查；判定留痕落 `project/inputs/extracted/sqt-strategy/gate-status.json`，post 门控可检。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-strategy/gate-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-strategy \
  --node gate-check --outputs "project/inputs/extracted/sqt-strategy/gate-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-strategy \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
