
> **本步原则**：唯一依据是前缀与前缀后一律不解析的图层名（源 §8）——帧名塌陷/重复不可靠，禁用帧名直接交付；交付名 = `qb_` 去前缀，同大仓内重名加 `_2`，无「<域NN>-<屏NN>」编号进文件名（域号/屏号降为内部标识，只做溯源）。取号只用**紧邻本屏**（≤ near_px）的可解析备注，超出阈值即掉进「按出现序自动编号」→ 该屏按 fallback 命名并向用户复述待人工确认（含原始帧名与备注），禁止静默。屏/域/元素数一律由本轮元素树实际枚举得出，**不写死**（实测形态 16 域 / 99 屏仅供对齐参考）。本步只读 MasterGo，产物全在 `project/traceability/` 运行态根内（中间件，不进最终产物根：`_meta/name_map.json` 属语料/工作区，源 node-flow §四.2）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node scan-screens \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/uiue-parse/credentials.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**本步**：先枚举容器树（`**策略：prefix-tree（A3 屏/域识别 · 枚举，脚本）** —— CDP 直连枚举容器树，产物是后续所有步的唯一拉取事实源。

```bash
node project/traceability/mounts/scripts/mg_enum_prefix_tree.js --out project/traceability/uiue-parse/corpus --cdp 9334 [--file-id <credential_ctx 里的 file_id>]
```

- 枚举口径（脚本内固定，勿改）：`qa_` 大容器 / `qb_` 小容器 / `qt_` 元素；**前缀之后一律不解析**；`qb_` 套 `qb_` 时继续下钻（外层废名外壳不算屏，实测踩过：外壳当屏会丢掉内层真屏及其 85 个元素）；**例外**：内层 `qb_` 为整页 INSTANCE 时，外层有自己的 `qt_` → 内层作「弹窗背景参考」元素（`qt_<页名>`，`bgRef: true`），外层无 `qt_` → 内层透明（状态屏），两种情况外层都是交付屏（规约见 `references/uiue-output-contract.md` §一·A）；坐标沿祖先链累加至页面绝对坐标。
- 屏旁备注一并落进 `prefix_tree.json` 的 `annotations`（`host`/`hostNodeId`/`hostLevel`/几何），供定名步取号。
- `--file-id` 是**可省参数**（出厂默认空 = 由脚本从 `/file/` 页 URL 解析）；要显式绑定时用 `project/traceability/uiue-parse/credentials.json` 里的 `file_id`。
- rc 语义：`2` 参数缺 / `3` 无 `/file/` 页（未登录或未打开文件页）/ `4` CDP 错误 / `5` 无返回值 / `6` 枚举失败 → 任一非 0 即停步报错，**不得**用手写 JSON 顶替。

> 幂等：只读 MasterGo、产物覆盖写。**本步不解析屏名语义**（那是定名步的事）：枚举只管「树长什么样」。
`），再定交付名并落基准与下游胶水（`**策略：nn-name（A3 交付名 + A3.5 节点数基准，脚本）** —— 定名、落基准、产下游胶水，一趟完成。

```bash
python3 project/traceability/mounts/scripts/naming-nn-name.py --tree project/traceability/uiue-parse/corpus/prefix_tree.json --corpus project/traceability/uiue-parse/corpus \
  --near-px 200 --glue-dir project/traceability/uiue-parse --json
```

定名口径（脚本内固定，源 V4.4.5 起）：**名一律取 `qb_` 层名去前缀**（设计侧已把 `qb_` 名改成有意义的名字，不再从备注猜名）；**号取本屏最近的、几何距离 ≤ `200` 的可解析备注** `【NN-NN】`；取不到可解析备注则域号取本域任一 `【NN-` 备注、屏号按域内出现序（fallback）。域号/屏号只作内部标识（`UE_P<域>_<屏>` 与 `name_map.json` 溯源），**不进文件名**。

产出与判定：

| 产物 | 用途 |
|---|---|
| `project/traceability/uiue-parse/corpus/_meta/name_map.json` | 溯源单源：原始 id/名 → 域号/屏号/交付名 + 备注原文 + `elem_count` |
| `project/traceability/uiue-parse/corpus/name_report.json` | 每屏节点数**基准**（A4 复核的「应有清单」）+ fallback/重名清单（`needs_clarify`） |
| `project/traceability/uiue-parse/screens.json` | 供导出步：`{screens:[{id,name,domain}]}` |
| `project/traceability/uiue-parse/full_frames.json` | 供语料步：`{frames:[{id,name}]}` |
| `project/traceability/uiue-parse/anno_map.json` | 供语料步：`[{screenId,screenName,annoText,board}]` |

- fallback 或重名（`_2`/`_3`）的屏，一律记入 `project/traceability/uiue-parse/corpus/name_report.json` 的 `needs_clarify`——**这些屏必须向用户复述并由人工确认定名**（带原始帧名/备注），禁止用塌陷原始屏名直接交付（源 §0.5）。
- 重名去重按**大仓内**（源 V4.4.6：产物目录是 `<大仓>/<小仓>`，跨大仓可同名）。
- rc 语义：`2` 枚举产物缺失或定名失败 → 停步（**不得**手写 name_map 顶替）。
- 域/屏/元素数一律以本轮实测为准，**不写死**：向用户复述 `<域数>/<屏数>/<元素数>` 与 `needs_clarify` 条数。

> 幂等：只读 `prefix_tree.json`、产物覆盖写；重跑同输入同交付名（内部标识稳定是 UE_P 锚不被冲掉的前提）。
`）。

**策略：prefix-tree（A3 屏/域识别 · 枚举，脚本）** —— CDP 直连枚举容器树，产物是后续所有步的唯一拉取事实源。

```bash
node project/traceability/mounts/scripts/mg_enum_prefix_tree.js --out project/traceability/uiue-parse/corpus --cdp 9334 [--file-id <credential_ctx 里的 file_id>]
```

- 枚举口径（脚本内固定，勿改）：`qa_` 大容器 / `qb_` 小容器 / `qt_` 元素；**前缀之后一律不解析**；`qb_` 套 `qb_` 时继续下钻（外层废名外壳不算屏，实测踩过：外壳当屏会丢掉内层真屏及其 85 个元素）；**例外**：内层 `qb_` 为整页 INSTANCE 时，外层有自己的 `qt_` → 内层作「弹窗背景参考」元素（`qt_<页名>`，`bgRef: true`），外层无 `qt_` → 内层透明（状态屏），两种情况外层都是交付屏（规约见 `references/uiue-output-contract.md` §一·A）；坐标沿祖先链累加至页面绝对坐标。
- 屏旁备注一并落进 `prefix_tree.json` 的 `annotations`（`host`/`hostNodeId`/`hostLevel`/几何），供定名步取号。
- `--file-id` 是**可省参数**（出厂默认空 = 由脚本从 `/file/` 页 URL 解析）；要显式绑定时用 `project/traceability/uiue-parse/credentials.json` 里的 `file_id`。
- rc 语义：`2` 参数缺 / `3` 无 `/file/` 页（未登录或未打开文件页）/ `4` CDP 错误 / `5` 无返回值 / `6` 枚举失败 → 任一非 0 即停步报错，**不得**用手写 JSON 顶替。

> 幂等：只读 MasterGo、产物覆盖写。**本步不解析屏名语义**（那是定名步的事）：枚举只管「树长什么样」。

**策略：nn-name（A3 交付名 + A3.5 节点数基准，脚本）** —— 定名、落基准、产下游胶水，一趟完成。

```bash
python3 project/traceability/mounts/scripts/naming-nn-name.py --tree project/traceability/uiue-parse/corpus/prefix_tree.json --corpus project/traceability/uiue-parse/corpus \
  --near-px 200 --glue-dir project/traceability/uiue-parse --json
```

定名口径（脚本内固定，源 V4.4.5 起）：**名一律取 `qb_` 层名去前缀**（设计侧已把 `qb_` 名改成有意义的名字，不再从备注猜名）；**号取本屏最近的、几何距离 ≤ `200` 的可解析备注** `【NN-NN】`；取不到可解析备注则域号取本域任一 `【NN-` 备注、屏号按域内出现序（fallback）。域号/屏号只作内部标识（`UE_P<域>_<屏>` 与 `name_map.json` 溯源），**不进文件名**。

产出与判定：

| 产物 | 用途 |
|---|---|
| `project/traceability/uiue-parse/corpus/_meta/name_map.json` | 溯源单源：原始 id/名 → 域号/屏号/交付名 + 备注原文 + `elem_count` |
| `project/traceability/uiue-parse/corpus/name_report.json` | 每屏节点数**基准**（A4 复核的「应有清单」）+ fallback/重名清单（`needs_clarify`） |
| `project/traceability/uiue-parse/screens.json` | 供导出步：`{screens:[{id,name,domain}]}` |
| `project/traceability/uiue-parse/full_frames.json` | 供语料步：`{frames:[{id,name}]}` |
| `project/traceability/uiue-parse/anno_map.json` | 供语料步：`[{screenId,screenName,annoText,board}]` |

- fallback 或重名（`_2`/`_3`）的屏，一律记入 `project/traceability/uiue-parse/corpus/name_report.json` 的 `needs_clarify`——**这些屏必须向用户复述并由人工确认定名**（带原始帧名/备注），禁止用塌陷原始屏名直接交付（源 §0.5）。
- 重名去重按**大仓内**（源 V4.4.6：产物目录是 `<大仓>/<小仓>`，跨大仓可同名）。
- rc 语义：`2` 枚举产物缺失或定名失败 → 停步（**不得**手写 name_map 顶替）。
- 域/屏/元素数一律以本轮实测为准，**不写死**：向用户复述 `<域数>/<屏数>/<元素数>` 与 `needs_clarify` 条数。

> 幂等：只读 `prefix_tree.json`、产物覆盖写；重跑同输入同交付名（内部标识稳定是 UE_P 锚不被冲掉的前提）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/uiue-parse/corpus/_meta/name_map.json project/traceability/uiue-parse/corpus/name_report.json project/traceability/uiue-parse/screens.json project/traceability/uiue-parse/full_frames.json project/traceability/uiue-parse/anno_map.json project/traceability/uiue-parse/corpus/prefix_tree.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（6 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node scan-screens --outputs "project/traceability/uiue-parse/corpus/_meta/name_map.json project/traceability/uiue-parse/corpus/name_report.json project/traceability/uiue-parse/screens.json project/traceability/uiue-parse/full_frames.json project/traceability/uiue-parse/anno_map.json project/traceability/uiue-parse/corpus/prefix_tree.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node scan-screens --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
