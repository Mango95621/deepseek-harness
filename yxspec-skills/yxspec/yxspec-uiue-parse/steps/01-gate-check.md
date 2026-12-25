
> **本步原则**：门控先行且不可跳过：五项任一硬项不过即停步上报（rc=2/3/4），缺什么报什么，禁止带病进入凭证与枚举。本步只探查、不修复、不代跑上游——环境缺件（Node / CDP / 登录态）由用户按提示处置，本命令不装 Node、不启浏览器、不搬移或补救机器上已有的历史产物。CDP 可达性判定含登录态：只认 URL 命中 `/\/file\//` 的页面（`mg` 未定义即未登录/非文件页）。历史残留 = 上一轮或旧世界的产物混入本轮（源 §0.4 硬禁止），检出即停并列出命中路径，不静默忽略、不自动删除。快照只记事实与处置建议，不写任何 project/ 外路径。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：toolchain（A1 环境/工具链门禁，脚本）** —— 一趟确定性探针逐项裁决五项；任一硬项不过即停步。只探查不修复：缺 Node / CDP 未开 / 未登录 / 缺脚本一律只报告缺什么与怎么处置，本步不安装、不启动浏览器、不删历史产物。

```bash
python3 project/traceability/mounts/scripts/gatecheck-toolchain.py --work-root project/traceability/uiue-parse \
  --product-root project/inputs/parsed_ui_ue --state-dir project/inputs/extracted/uiue \
  --node-min-major 18 --cdp-port 9334 \
  --snapshot project/traceability/uiue-parse/gate.json --inventory project/traceability/mounts/assets/gatecheck-toolchain/toolchain-inventory.json --json
```

五项判定（`rc=0` = 硬项全过；`rc=2` 缺件 / `rc=3` CDP 不可达或非 /file/ 页 / `rc=4` 版本或可写性不合）：

| # | 判据 | 级别 | 不过的处置 |
|---|---|---|---|
| ① | 本包现役脚本齐全（清单 = `project/traceability/mounts/assets/gatecheck-toolchain/toolchain-inventory.json` 的 `expect_scripts`） | 硬 | 停步列出缺失路径——渲染产物缺件/装机不完整，重渲染后再跑 |
| ② | `project/inputs/parsed_ui_ue` 与 `project/traceability/uiue-parse` 可创建可写 | 硬 | 停步报告不可写路径（权限/只读盘/被占用） |
| ③ | `node -v` 可得且主版本 ≥ `18` | 硬 | 停步报告实测版本；源口径 Node ≥18（`mg_verify_live.js` 依赖 Node ≥22 的全局 WebSocket，仅复验步用） |
| ④ | CDP `9334` 的 `/json/list` 可读，且存在 `type=page` 且 URL 命中 `/\/file\//` 的页面 | 硬 | 停步：未开 CDP / 未打开文件页 / 多标签未选中文件页 |
| ④处置 | CDP 不可达或未就绪时二选一：**MasterGo 桌面客户端**（天然已登录）—— PowerShell `Stop-Process -Name MasterGo -Force -EA SilentlyContinue; Start-Process '<MasterGo.exe 路径>' -ArgumentList '--remote-debugging-port=9334'`（首次启动常丢参数，需关掉再启一次），打开示例项目设计稿；或**浏览器** —— `python3 project/traceability/mounts/scripts/cdp_browser.py --port 9334 --file-id <fileId>`（独立用户目录，首次登录一次）。两种来源都行，**导出时窗口必须在前台可见**（hidden 时渲染停摆、导出必挂；`mg_exportapi.js` 自动 bringToFront 并做导出探针，探针失败 rc=6 立即中止） |
| ⑤ | 工作区无历史产物残留（探针清单 = inventory 的 `legacy_probes`，命中即残留） | 硬 | 停步列出命中路径（源 §0.4 硬禁止：历史/旧产物不得混入本轮，也不得冒充本轮产出） |

**故障处置（源 §5 本步归属行）**：`mg` 全局未定义 → 未登录 / CDP 未打开 `/file/` 页 → 扫码登录；多标签必须选 `/\/file\//.test(url)` 的页面，否则 `mg` 未定义。

**展示（本步完成前置）**：向用户逐项复述结论（PASS/FAIL + 实测值），任一硬项 FAIL → 按上表处置停步，**不得 `--next`**。

门控快照 `project/traceability/uiue-parse/gate.json` 记逐项结论 + 实测值 + 时间戳 + 处置建议；后续步只读复述，不重复探查。

> 幂等：五项全只读（快照覆盖写）；重跑同输入同结论。**本步不代跑上游、不自动清理**：残留检出只报告——自动删除会掩盖「输入面不干净」这一事实。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/uiue-parse/gate.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node gate-check --outputs "project/traceability/uiue-parse/gate.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
