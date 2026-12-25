
> **本步原则**：索引是**实况投影**不是手写表格：计数与逐屏行一律按当前 `ui/`、`ue/` 实际落盘重算（源 `mg_index_rebuild.py` 口径），禁止手填数字、禁止凭记忆补行。索引以 `总览.md` 为准——`ui/_总览.html` 已由源 §6 移除且不再生成（生成器已退役，勿复活）。改名只改名、不重生成内容：批量改名走两阶段（占位符防前缀冲突 + 词边界替换 + 失败重试与跳过）后**必须**跑建索引收尾，否则会留下「目录改了、内层 md 没改」与搬空后的空域目录（源件自述的三类残留）。澄清问答历史已随澄清子系统撤销（2026-10-23），UE 正文（含〔待确认：<冲突>〕标记）在改名/重建索引过程中**原样保留**（不得因索引重建丢留痕）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node build-index \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui project/inputs/parsed_ui_ue/ue; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：rebuild（索引与改名收尾，脚本）** —— 建索引是常规动作；改名只在「交付名变更」时用。

**① 建索引（每轮必做，覆盖写）**：

```bash
python3 project/traceability/mounts/scripts/mg_index_rebuild.py --root project/inputs/parsed_ui_ue --apply
```

- 按实况重生成 `project/inputs/parsed_ui_ue/总览.md`（大仓总表 + 逐屏 `交付名 | 大仓 | UI | UE` 双向行）与 `project/inputs/parsed_ui_ue/README.md` 计数，顺带修「目录改了、内层 md 没改」与搬空后的空域目录。
- 行数/计数必须等于实况；**不手写数字**。索引读 `ue-fragments.json` / `ue-aliases.json`：组件切片帧行的 UE 列写 `部件→[宿主]`，同构屏备注 `同构→[主屏]`；`_` 前缀目录（`ue/_公共`、遗留 `ui/_common`）不计屏。`ui/_总览.html` 已退役（源 §6），不要生成、发现了就报告（属历史残留，由 gate-check 探针拦）。

**② 改名（仅当交付名变更时；两步走，先 dry-run）**：

```bash
python3 project/traceability/mounts/scripts/mg_rename_apply.py --root project/inputs/parsed_ui_ue --plan <搬迁清单.json>            # dry-run 核对
python3 project/traceability/mounts/scripts/mg_rename_apply.py --root project/inputs/parsed_ui_ue --plan <搬迁清单.json> --apply     # 执行
```

- **只改名、不重生成内容**：UE 正文（含〔待确认：<冲突>〕标记）原样保留（源 V4.4.5 明文）；两阶段占位符防前缀冲突、词边界替换、失败重试与跳过都在脚本内。
- 改名后**必须**再跑一次①，否则残留三类问题（内层 md 名、空域目录、索引计数）。
- 语料步已按 `name_map.json` 直出终名，正常轮次差集为空、本②跳过；仅产物与 name_map 不一致（如旧轮产物）时才生成清单。搬迁清单来自 `project/traceability/uiue-parse/corpus/_meta/name_map.json` 的交付名与产物的差集；清单非空时先向用户复述影响面（改哪些目录/文件、几屏），确认后再 `--apply`。
- rc 非 0 → 停步报告，**不得**手工 `mv` 补救（链接会断）。

**③ 文档机械整理与同步审计（每轮必做，收编自原 resolve-clarify 步）**：

```bash
python3 project/traceability/mounts/scripts/mg_doc_normalize.py --root project/inputs/parsed_ui_ue --apply
python3 project/traceability/mounts/scripts/mg_doc_sync.py --root project/inputs/parsed_ui_ue
```

- `mg_doc_normalize` 归一 ue/ui 文档表格与链接形态；`mg_doc_sync` 做五方对齐审计（ui md / ue md / manifest / 总览 / README），rc 非 0 即停步修复，**不静默**。
- 二者幂等，可重复执行；本步不再有澄清回填动作（澄清子系统已撤销）。

> 幂等：① 覆盖写；② 已改名的条目在新旧比对中自然为空（重跑即无操作）；③ 归一化幂等。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/总览.md project/inputs/parsed_ui_ue/README.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node build-index --outputs "project/inputs/parsed_ui_ue/总览.md project/inputs/parsed_ui_ue/README.md" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node build-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
