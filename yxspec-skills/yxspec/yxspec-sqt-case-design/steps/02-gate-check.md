
> **本步原则**：spec_id 只取自 project/config/yxspec.json（禁止硬编码字面量、禁止从文件名 glob 反推），取到的值绑定全流程产物命名与编号前缀，派发 worker 时显式注入、worker 不二次读配置。Gate 1/2 任一缺失 = 全局阻塞停步（先跑上游 sqt-strategy / sqt-tr-analysis）；Gate 3 缺失 = 标注 WARNING 继续；Gate 4/5 是双 review 硬门——verdict 判定逐字报告，rejected/缺失任一即停步，不存在跳过审查继续生成的路径；Gate 6 口径 = 读到 `*-parser/references/*.md` 内容并以其 cmd_id 全集为覆盖分母（『skill 目录存在』≠『已消费』），全链统一口径与 TR/Strategy 同标准：references 与 parsed 均缺时仅 IF 类 blocked，FUNC/NFR 可继续。六门判定全部沉 run.py rc 语义，禁止带病进入上下文装载。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json project/specs/sqt-tp project/specs/sqt-tr project/specs/sys; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：gate-load（Gate 0~6 判定）** —— 六门判定是同一动作（共享一次扫描），判定留痕是本步唯一落盘产物。幂等：`project/inputs/extracted/sqt-case-design/gate-status.json` 已存在且 rc≠1 时本步自跳（重入即续）；上游产物更新后删除重跑。

**① Gate 0~6 机械判定**（rc=1 → 停步——issues 即停步原因，不得带病进入上下文装载；rc=2 → 带警告继续，警告文本随步携带不得静默）：

```bash
python3 project/traceability/mounts/scripts/gate.py \
  --spec-config project/config/yxspec.json --tp-dir project/specs/sqt-tp \
  --tr-dir project/specs/sqt-tr --sys-dir project/specs/sys \
  --parsed-dir project/inputs/parsed \
  --tp-glob "project/specs/sqt-tp/sqt-tp-*.md" --tr-glob "project/specs/sqt-tr/sqt-tr-*.md" \
  --sys-arch-glob "sys-arch-*.md" \
  --review-tp-glob "project/specs/sqt-tp/review-sqt_strategy-*.md" --review-tr-glob "project/specs/sqt-tr/review-sqt_tr-*.md" \
  --review-verdict-pass "approved,conditional" \
  --if-keywords "协议帧,cmd_id,字段编码,QoS,CRC,离线缓存" \
  --references-glob "**/*-parser/references/*.md" --naming project/traceability/mounts/scripts/yxspec_naming.py \
  --out project/inputs/extracted/sqt-case-design/gate-status.json --json
```

rc 语义：

| rc | 语义 | 处置 |
|---|---|---|
| 0 | Gate 0~6 全过 | 继续 load-context |
| 2 | 带警告过（SYS-ARCH 缺失 / IF 协议源降级或缺失仅 IF 类 blocked） | 记录警告继续；IF blocked 项随步携带，brief-pack 仅不拆 IF 子包 |
| 1 | 硬阻塞（spec_id 不可得 / SQT-TP 缺失 / SQT-TR 缺失 / Gate 4 或 Gate 5 verdict 硬门不过） | 停步上报，不得 `--next` |

六门 gate（旧 Gate 0~6 逐字口径）：

- **Gate 0 spec_id**：只取自 `project/config/yxspec.json`，禁止硬编码字面量、禁止从文件名 glob 反推；配置缺失时先执行 `python3 project/traceability/mounts/scripts/yxspec_naming.py ensure-config`（vendor 副本，创建默认配置后仍以磁盘现值为准）；取到的值以 `{spec_id}` 绑定全流程产物命名与编号前缀。
- **Gate 1 SQT-TP 存在**：`project/specs/sqt-tp/sqt-tp-*.md` 命中 ≥1；缺失 → rc=1 阻塞：「测试策略方案未完成，请先执行 yxspec-sqt-strategy」。
- **Gate 2 SQT-TR 存在**：`project/specs/sqt-tr/sqt-tr-*.md` 命中 ≥1；缺失 → rc=1 阻塞：「测试需求未完成，请先执行 yxspec-sqt-tr-analysis」。
- **Gate 3 SYS-ARCH（推荐）**：`sys-arch-*.md` 命中即登记路径；缺失 → rc=2 + 标注 `[WARNING: 无 SYS-ARCH，测试上下文（组件交互/接口协议细节/时序约束/性能阈值/故障注入点）基于 SQT-TR 推导]`。
- **Gate 4 review-sqt_strategy 双 review 硬门**：`project/specs/sqt-tp/review-sqt_strategy-*.md` 命中的最新报告，行式解析 `verdict:`/`final_verdict:` 字段，值 ∈ `approved,conditional`（approved / conditional）才算过；报告缺失或 verdict=rejected → rc=1 阻塞：「测试策略方案审查未通过，请先执行 review sqt_strategy」。**不设「审查可跳过」豁免**——本命令消费的是上游两条已审查产物，与 sys-arch 族「审查可跳过」口径不同源不互串。
- **Gate 5 review-sqt_tr 硬门**：`project/specs/sqt-tr/review-sqt_tr-*.md` 同口径判定；不过 → rc=1 阻塞：「测试需求审查未通过，请先执行 review sqt_tr」。
- **Gate 6 IF 协议 references 强制消费检查**（验消费而非验存在 · 全链统一口径：TR Gate 2 / Strategy Gate 3 同标准）：判定「存在 IF 需求」= SQT-TR 分文件含 `协议帧,cmd_id,字段编码,QoS,CRC,离线缓存` 之一。存在时按两优先级检查：① 主输入源 `**/*-parser/references/*.md`（`*-parser/references/*.md`）——**必须能读到非空内容**并以其 cmd_id 全集作为覆盖分母（仅「skill 目录存在」不算通过）；② 辅助输入源 `project/inputs/parsed` 原始协议文档——仅 references 缺失时降级，标 `[WARNING: skill references 缺失，降级 raw doc]`。①②全缺 → rc=2 仅 IF 类 blocked（不整令牌停）：「IF 接口测试缺少协议 references 输入源，SQT-TP §7.4.1 未提供有效 `*-parser/references/*.md`。方案 1（推荐）：提供协议解析能力 references 目录；方案 2：提供原始协议文档并执行 SOR 文档解析（降级备用源）；方案 3：重新执行 sqt-strategy 更新协议文档输入源清单」。不存在 IF 需求 → 跳过本检查。

**② 复述结论**：向用户复述 `--json` stats——六门逐项结论（WARNING / IF blocked 要显式说）、双 review verdict 判定值与报告文件名、SQT-TR/SQT-TP/协议源清单、`{spec_id}` 绑定值。rc=1 按上表停步；rc=2 带警告进 load-context。

**③ 降级留痕（源运行经验 P1 · 协议 references 环境漂移）**：Gate 6 走降级（references 缺失用 parsed raw doc）或命中失效路径时，**不得静默**——把失效路径与待补项写进本步 fault 台账/遥测（`project/traceability/sqt-case-design/`），并在结论复述中显式列出；上游 SQT-TP §7.4.1 登记路径与实际解析器不符时，本命令**不臆改 SQT-TP**，交上游重登记/重建 parser 后恢复 references 主源。

> 门禁纪律：六项判定全部沉在 run.py rc 语义里；判定留痕落 `project/inputs/extracted/sqt-case-design/gate-status.json`，post 门控可检。verdict 行式解析（frontmatter/报告头 `verdict:` 或 `final_verdict:` 键，手写行扫描不 import yaml）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/gate-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node gate-check --outputs "project/inputs/extracted/sqt-case-design/gate-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
