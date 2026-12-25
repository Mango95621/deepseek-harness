
> **本步原则**：门控是唯一验收入口——散在各节的校验器（健康检查/白名单/逐元素/冗余）各自为政时，靠人记得逐个跑，而「均值盲区（局部丢元素）」与「自证底图」恰恰是「把主检查跑绿了也照样放行」的失效模式，故必须收口成一道可挂提交前置的门。排除区优先于抬高线——超差若只来自设计稿自身的批注/冗余区，用 gate.exclude / annotation_layer[].mask 把那几块**挖掉**（有界、可复核）；只有超差**弥散在全图**才用 struct_max + waiver 抬线。禁用无理由的宽值掩盖真实文档缺陷。全库体检必须 `--out` 到独立目录（不改各屏 _verify/，否则污染并发会话工作树）；动手前先看目标文件 mtime，分钟内被改 = 别人正在写，不碰他人正在改的域。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node doc-gate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui-v4 project/inputs/mastergo-lvgl/audit/audit-report.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：hard-gates（收工门控，一条命令一个退出码）** —— 单屏 + 全库两个子命令。8 项判定表、排除区口径、结构区硬线取值理由、体检读数判读与并发纪律见 `project/traceability/mounts/references/gate-spec.md`。

**① 单屏门控**：

```bash
python3 project/traceability/mounts/scripts/docgate-hard-gates.py screen --page project/inputs/parsed_ui_ue/ui-v4/<域>/<屏> \
  --ui-root project/inputs/parsed_ui_ue/ui-v4 --expect "效果图" \
  --font "" --out "" \
  --struct-max "" --all-max "" \
  --index project/inputs/mastergo-lvgl/gate/gate-index.json --json
```

**② 全库体检 / 提交前置**：

```bash
python3 project/traceability/mounts/scripts/docgate-hard-gates.py library --ui-root project/inputs/parsed_ui_ue/ui-v4 \
  --out project/inputs/mastergo-lvgl/gate --jobs 4 \
  --only "" --exclude "" \
  --timeout 600 --index project/inputs/mastergo-lvgl/gate/gate-index.json --json
```

加 `--staged` 即「只门控本次 staged 变更涉及的屏」（提交前置档；默认带 `--skip-geometry`，因为逐元素扫 ~20s/屏属「收工」粒度）。**批量扫描必须给 `--out`**——不给就会写各屏自己的 `_verify/`，其中一部分是已跟踪文件，会污染并发会话的工作树。

**8 项判定（`project/traceability/mounts/references/gate-spec.md` 有逐项依据）**：① 文档健康检查（断链/重名/尺寸 1x↔2x/越界/z 序）**硬门 0 项**；② 拼装缺失（切片断链/打不开）**硬门 0 个**；③ **结构区残差**（非文字区均值，已扣排除区）**硬门 ≤ `--struct-max`**；④ 全图残差 **硬门 ≤ `--all-max`**；⑤ 状态白名单（`visible[].z ⊆ manifest.z`）**硬门 非 BROKEN**；⑥ 逐元素坐标 **硬门 rc=0**；⑦ **验证独立性**（整屏 + 全不透明 + 与效果图逐像素相同的自证底图）**硬门 无**；⑧ 冗余粗筛**提示**（需人判）。

**屏级放宽 = 显式数值 + 留痕，不是跳过检查**：设计帧与基线真实内容本就不同的屏，在 `manifest.json` 顶层写 `gate: {struct_max, all_max, waiver: "<理由>"}`；门控会把放宽后的线与理由一并打印并写入 `gate.json`。**禁用无理由的宽值掩盖真实文档缺陷**。**优先级：排除区 > 抬高线**——超差只来自设计稿自身批注/冗余区时用 `gate.exclude` 或既有 `annotation_layer[].mask` 把那几块挖掉（有界、可复核），而不是抬高整屏的线（全局、会掩盖别处缺陷）。

**退出码**：`rc=0` 无硬门失败（提示项可存在）；`rc=1` 至少一项硬门失败；`rc=2` 输入不可读。产物：`_verify/gate.json`（机读汇总，含每项判定与证据）+ `geometry_audit.md` / `redundancy_audit.md`（子检查原始输出，便于回溯为什么判负）。

**提交前置钩子**：`project/traceability/mounts/templates/pre-commit` —— 装法是 `cp` 到目标仓 `.git/hooks/pre-commit && chmod +x`，临时跳过 `UIUE_GATE_SKIP=1`。**本命令不代装**：钩子作用于**该仓所有协作者与并发会话**，一个会话装上去会拦住别人的中间态提交——装之前先确认"谁在这个仓提交、能否接受被拦"。另注：若库内存在大量「未重建」屏（首版形态的 manifest：顶层只有 `screen`/`source`、`file` 混用 `text:` 与外部 `_shared/`·`_common/` 路径、没有页面自包含的 `<屏>/assets/design/`），钩子会持续拦住触及这些屏的提交——这**是它该做的**（那些提交确实会把错误文档带进下游），但要有心理预期，别靠 `UIUE_GATE_SKIP` 长期绕过。

**关键判读（全库体检）**：某库首跑 87 屏只有 12 屏通过，失败项分布为健康检查 71 / 结构区 70 / 全图 61 / 自证 17 / 拼装缺失 8，残差中位 16.9（结构区）而通过屏 ≤1.4——差一个数量级。🔑 **这类失败通常不是「72 个文档缺陷」，而是「尚未做 v4 重建」**（判据：manifest 仍是解析初版形态）。推论：门控的结论是**「未重建」而非「文档有缺陷」**；**不要**为了刷绿门控去机械补 v2 manifest 的路径/重名/z 序，**正解**是回 build-doc 步做规模化 v4 转化，再回跑本门控验收。

**报告口径（提交/交付时必带）**：给结论必须带数字与工具名（如「拼装 vs 效果图 mean_abs_diff 1.286/255，结构区 1.286/255，门控 PASS，`opaque_match_frac` 0.0%」）；修复类提交用「before→after 找回 N 个元素」说话，不要只报 diff 收敛（素材源自效果图时 diff 从 3.376→0.001 说明不了问题）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/gate/gate-index.json project/inputs/mastergo-lvgl/gate/体检表.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node doc-gate --outputs "project/inputs/mastergo-lvgl/gate/gate-index.json project/inputs/mastergo-lvgl/gate/体检表.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node doc-gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
