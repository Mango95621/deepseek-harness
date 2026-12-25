
> **本步原则**：默认写回、不得静默跳过（用户明确「不写回」才除外）；布局铁律——标注块必须插在表格最后一行之后、下一个小节标题（或 `## 5`）之前，Edit 以「下一个小节标题行」为锚插入并在末尾保留该标题行，表格行一律不动，写回后必须回读核对小节标题与表格完好；未经验证的写回严禁直接全量执行（备份 + 最小文件试点先行）；合理✅ 与 不合理⚠️/❌/🔀 的 TR 一视同仁（全部含完整证据链），未审 TR 标「待审」，问题行固定标「待裁决」；被审 TR 文件是本步唯一写目标（报告由 report-gen 承担）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tr-manual-review --node writeback \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json project/inputs/tr-review/items.json project/inputs/tr-review/verdict.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：inline（内联标注块写回，旧 Step 5.2）** —— 把审查痕迹落到 TR 源文件本身（否则用户追溯要回查报告）。**默认执行写回**，不分粒度询问；仅当用户明确说「不写回」或要「过滤粒度」时才改口径。**被审 TR 源文件是本步唯一写目标**。

**1. 粒度三选（源 CHECKPOINT · 默认不询问）**

| 粒度 | 内容 |
|---|---|
| **全量完整（默认）** | 每个 `### 4.x` 小节表格后插一个标注块，块内含该小节**每条** TR 的完整证据链（依据来源 / 来源原文 / 位置 / 判据支撑 / 问题）——合理✅ 与 基本合理⚠️/存疑❌/冲突🔀 **一视同仁** |
| **过滤粒度**（用户指定） | 功能域小节标注块：判定统计 + PASS 汇总列 TR-ID + 存疑❌/观察⚠️ 的 TR 完整证据链 |
| **不写回**（用户明确选择） | 只出独立报告；本步如实记 `mode=none` 并说明是用户选择（**不得静默跳过**，源反模式第 9/14 条） |

标注块格式见 `project/traceability/mounts/templates/annotation-block.md.tpl`；**未审 TR 标 `待审`，问题行固定标 `待裁决`**（问题项默认不裁决，由用户统一裁决）。

**2. 写回安全机制（强制，任何粒度都适用）**

```bash
# ① 备份（全部待改 TR 文件 → 备份目录，保留相对目录结构 + 清单）
python3 project/traceability/mounts/scripts/writeback-inline.py --action backup --scope project/inputs/tr-review/scope.json \
  --backup-dir project/traceability/tr-review/backup --date <yyyy-mm-dd> --json
```

- ② **最小文件试点**：先改**最小**的一个被审文件，人工核对标注块位置与表格完整性（表格行不丢失、`### 4.x` 结构未破坏），通过后再全量；
- ③ **脚本验证**（写回后，见第 3 节）。

**3. 布局铁律与写回动作**

- 标注块**必须插在表格最后一行之后、下一个小节标题（或 `## 5`）之前**；Edit 以「下一个小节标题行」为锚插入 new_string 并在末尾**保留该标题行**；
- **表格行（`| TR-... |`）一律不动**；禁止替换/删除 `### 4.x` 标题行（实战：曾误把 `### 4.11` 标题替换成标注块，靠回读定位修复）；
- 写回后**必须回读核对**小节标题与表格完好——校验不通过即按备份还原该文件后重做。

**4. 脚本验证（源 Step 5.2 第 3 点四问）**

```bash
python3 project/traceability/mounts/scripts/writeback-inline.py --action verify --scope project/inputs/tr-review/scope.json \
  --backup-dir project/traceability/tr-review/backup --date <yyyy-mm-dd> \
  --verdict project/inputs/tr-review/verdict.json --out project/inputs/tr-review/writeback.json --json
```

- (a) §4 表格行数写回前后一致；
- (b) 标注块覆盖的 TR 集合 == §4 表格 TR 集合（全覆盖、无漏无多）；
- (c) 报告 §8 计数校验通过（取自 `project/inputs/tr-review/verdict.json` 的 `counts_check`——计数单源，不在本步重算）；
- (d) `### 4.x` 小节标题数与 §6 TR→TC 追溯矩阵行数不变。
  任一不过 → `rc=5` **停步**（按备份还原后修正重做）；全过则把粒度/备份路径/校验结果/写回的标注块数记入 `project/inputs/tr-review/writeback.json`。

**5. 幂等**：同一 TR 文件重复写回时，标注块按「同一 TR-ID 就地替换」处理（不追加第二份）；重跑前先重新备份（备份目录按日期分目录，同日覆盖旧备份）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs project/inputs/tr-review/writeback.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tr-manual-review \
  --node writeback --outputs "project/specs project/inputs/tr-review/writeback.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tr-manual-review \
  --node writeback --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
