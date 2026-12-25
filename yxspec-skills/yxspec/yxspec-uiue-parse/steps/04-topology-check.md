
> **本步原则**：本步只为「UE 编排可读性」服务，**不是命名器的前提**（源 §8：命名器仍按备注取号，qa_ 归位后 name_map 的 domain_code 不变）。核心事实：`qa_N` 的 N 与域号没有任何关系——域号/屏号只来自屏旁备注 `【NN-NN】屏名`（源 §8 背景），所以拓扑不合规也能继续导出，本步**不阻断**下游。只读探针先行：默认 dry-run 只核对「能否找到节点、目标是否存在、改父后坐标是否会变」；真要改父必须用户明确授权后 `--apply`，且**插件须处于可写模式**——`mg.mode === 'snippetgen'`（DevMode / 代码片段插件）下上下文只读，`appendChild` 抛 `Cannot update node property in a read-only file or mode`，且去掉 URL 的 `devMode=true` 无效（插件会话仍在）；处置是让用户关掉 DevMode 面板并运行有编辑权限的插件。读操作（枚举/导出/复验）在只读模式下不受影响。搬迁必须回算 x/y（脚本内已内置并回读校验 Δ=0），否则屏会在画布上跳位。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node topology-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：qa-one-to-one（A3.6 拓扑自检 + 搬迁，脚本）** —— 一趟只读探针 + 清单派生；写操作单独授权。

```bash
python3 project/traceability/mounts/scripts/topology-qa-one-to-one.py --topology project/traceability/uiue-parse/topology.json --moves project/traceability/uiue-parse/moves.json \
  --cdp-port 9334 --json
```

五项检查（源 §8 表；`rc=0` = 探针成功，结论随 JSON 报告，**不阻断**下游）：

| 检查 | 应为 | 不满足的处置 |
|---|---|---|
| 游离 `qb_`（祖先链无 `qa_`） | 0 | 记入搬迁清单（挂到其几何宿主 `qa_` 下） |
| 位置↔祖先不一致（`qb_` 中心点落在另一个 `qa_` 框内） | 0 | 同上 |
| `qa_` 框重叠 / `qa_` 重名 | 0 | 只有报告，**无机械处置**——交设计侧改结构（重名 `qa_` 无法自动判定归属） |
| **`qa_` ↔ 域 是否 1:1** | 是 | 非 1:1 → 输出搬迁清单 `project/traceability/uiue-parse/moves.json`（哪个 `qb_` 从哪个 `qa_` 迁到哪个），交设计侧执行 |

- 搬迁清单由探针输出确定性派生（哪个 `qb_` 的几何宿主与祖先 `qa_` 不一致就迁到几何宿主）——源把生成器写成未随包的 `<生成搬迁清单>.py`，本 cell 由 `topology.json` 补上，不引入新事实（迁移报告 §2.4）。
- 设计侧规约（本步对上游的要求，只报告不改设计稿）：一个域 = 一个 `qa_` 大容器且该域全部 `qb_` 挂其下；`qa_` 不重叠不重名。

**执行搬迁（可选，需两道人工前置）**：

```bash
node project/traceability/mounts/scripts/mg_topo_fix.js --moves project/traceability/uiue-parse/moves.json --cdp 9334            # dry-run 核对（默认）
node project/traceability/mounts/scripts/mg_topo_fix.js --moves project/traceability/uiue-parse/moves.json --cdp 9334 --apply     # 真执行
```

① **先向用户展示 dry-run 结论并取得明确授权**（改的是设计稿结构，不可逆性由设计侧承担）；② **插件须处于可写模式**——`mg.mode === 'snippetgen'`（DevMode / 代码片段插件）下 `appendChild` 抛 `Cannot update node property in a read-only file or mode`，**去掉 URL 的 `devMode=true` 无效**；让用户关掉 DevMode 面板并运行有编辑权限的插件后重试。改父后脚本内置回算 x/y 并回读校验 Δ=0（不做就会在画布上跳位）。`--apply` 任一失败 → rc=3 停步报告，**不半途批量重试**。

> 幂等：探针覆盖写 `topology.json`；搬迁清单随探针重算。`--apply` 后重跑本步复验归零。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/uiue-parse/topology.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node topology-check --outputs "project/traceability/uiue-parse/topology.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node topology-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
