
> **本步原则**：Binding 是本流程与下游（worker / SYS.2 / SYS.3 / HWE·SWE）的唯一参考入口——下游按 Binding 取参考信息，不再重复解析原始文件，仅在 Binding 信息不足时按需回退原文；头部 version/generated_at 取实时命令输出，禁推算；已知缺失如实登记 severity 不掩盖。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-clarify --node gen-binding \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：consolidate（BASELINE-BINDING 生成）** —— 澄清开始前一次性读取全部参考材料，提取五大类信息写入 `project/inputs/extracted/sys/sys-baseline-binding.md`（旧 GEN-BINDING 语义逐项保留）：

1. 探测 sys 基线材料 `project/inputs/baselines`（IN-CLQ-02 芯片 DS + 架构基线）与 `project/inputs/baselines`（核心材料），再探测可选参考 `project/inputs/parsed`（IN-CLQ-03 协议文档）与 `project/inputs/parsed`（法规标准）——四者均探测型可选（本步无门控输入）：存在才读；缺失不阻塞，sys 基线材料缺席时 Binding 照常生成、五大类按已知信息填、`known_gaps` 逐项登记缺失事实。
2. 读取核心文档，提取**五大类**：**硬件参数**（UART/GPIO/ADC/电源/Flash/RAM）、**协议索引**（协议名称/版本/消息类型/关键参数）、**SW 基线摘要**（分层/模块数/关键接口）、**HW 拓扑摘要**（供电树/外设列表）、**已知缺失**（哪些文档不存在及 severity）。
3. 写入 Binding，文件头部标注 `version` + `generated_at`。

```bash
python3 project/traceability/mounts/scripts/binding-consolidate.py --binding project/inputs/extracted/sys/sys-baseline-binding.md --json
```

- **产物 frontmatter 基线**（五大分类骨架，AI 填充实例值；与旧文方案 C.5.2 同构）：

```yaml
generated_by: "gen-binding"
generated_at: "<python3 -c 实时输出，禁推算>"
version: "1.1"
sources:
  - "project/inputs/baselines/<子目录>/<文档名>.md"   # 基线材料全缺时为空列表 []
hardware:    {…}   # 分类 1：芯片硬件参数（uart/gpio/adc/电源/flash/ram）
protocols:   […]   # 分类 2：协议文档索引（name/version/present）
sw_baseline: {…}   # 分类 3：SW 架构基线摘要（layers/modules）
hw_topology: {…}   # 分类 4：HW 拓扑摘要（power_tree/main_chip）
known_gaps:  […]   # 分类 5：已知缺失（domain/item/severity）
```

- **时间戳判据是来源而非值**：`generated_at` 必须来自 `python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))"` 实时输出，不得推算/补零/截断。
- **核验 rc 语义**：rc=0 头部 version + generated_at 齐备；rc=2 文件缺失；rc=3 `binding_header_incomplete`（缺 version 或 generated_at）——按缺失项补写头部后重跑本步。
- **幂等**：Binding 已存在且头部齐备 → 本步自跳（产物在则不重提取）；重生成属上游材料变更后的 stale 重建，整文件覆盖。
- **sys 基线材料缺失（IN-CLQ-02 ⚠️）**：非阻塞——`parsed_sys`/`raw_sys` 缺席时台账记缺失事实后继续，五大类如实填 `unknown`、`known_gaps` 登记（`domain: sys_baseline`、severity 按下游影响定级）、`sources` 为空列表，matrix-gen 侧按 [BINDING-MISSING] 降级同链处理，不停步。
- **协议材料缺失（IN-CLQ-03 ⚠️）**：非阻塞——台账记一行缺失事实后继续， protocols 段如实登记 `present: false`，不停步。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sys/sys-baseline-binding.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-clarify \
  --node gen-binding --outputs "project/inputs/extracted/sys/sys-baseline-binding.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-clarify \
  --node gen-binding --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
