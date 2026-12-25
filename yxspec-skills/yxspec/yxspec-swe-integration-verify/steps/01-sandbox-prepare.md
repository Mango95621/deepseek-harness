
> **本步原则**：git 分支手术必须 dry-run 预览后人工确认——沙盒操作前必须确认，禁止跳过预览直接带 --yes 执行、禁止自动重试任何改变工作区状态的分支/cherry-pick 动作（重放前必须先读 git status 评估并向用户确认）。三段交互顺序固定：a 预检（当前 app_src 分支 vs source_branch；沙盒已存在 → [继续追加/重置/取消]）→ b 预览（--dry-run --yes 先跑一遍展示拟处理 commit 表 → [确认执行/编辑模块过滤后重试/取消]）→ c 正式（最终参数无 --dry-run 带 --yes）。脚本属 project 仓资产只声明不迁；退出码逐档处置（10 污染=中止上报 / 20 取消=静默退出 / 30 工作区不干净 / 40 分支不存在 / 50 参数错误），任一非 0 且非 20 不得 --next。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node sandbox-prepare \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/app_src project/source/app_src/app/app_main.c; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：script-call（it-sandbox-prepare.sh 调用书）** —— 三段人工交互 → 正式执行 → 元信息消费。脚本本体是 project 仓资产（`project/tests/integration/scripts/it-sandbox-prepare.sh`），本策略只声明调用契约，不携带实现。

**⚠ git 分支手术纪律（本步头）**——本步触发切分支 / cherry-pick 等**改变工作区状态**的动作。任何执行前必须走完三段交互拿到用户确认；失败/中断后不得原样自动重放，先读 `git -C project/source/app_src status` 评估当前工作区，重放前必须再向用户确认（已改动文件可能丢失）。

**① 参数组装**（Command → 脚本；取值链见下，缺值即停问用户，**不得猜测默认**）：

```bash
bash project/tests/integration/scripts/it-sandbox-prepare.sh \
     --source-branch <用户 --source-branch 值；config default_source_branch 为空时必须先问明用户，不得猜测默认> \
     --modules <用户 --modules 值，未指定则省略该参数（全量白名单）> \
     [--reset]   # 仅当用户在 a) 段选择「重置」时传入
     # --yes 由 Command 根据是否处于 --auto / CI 模式自动决定；交互模式下由正式执行段携带
```

**运行参数取值链**（旧文「参数」节逐字；**不提供项目专名缺省字面量**）：

| 参数 | 取值链（前者命中即止） | 缺值行为 |
|------|----------------------|---------|
| `--source-branch` | ① 用户显式传参 → ② config `it.default_source_branch`（`project/config/yxspec.json` 同名键） | 整链为空 → **必填**，停步问用户（不得猜测） |
| `--spec-id` | ① 用户显式传参 → ② config `it.spec_id`（同一配置件） → ③ 动态兜底 `TS-IT-<当前年份>-001` | 禁止写死固定示例字面量 |

`--groups` / `--level` / `--modules` 为下游裁剪参数（分组清单生成后才可用，见 grouping 步范围过滤）；`--skip-pick` / `--skip-build` 为设计内分支（本步 / build-run 步）。多平台队列（未来扩展）：队列顶部预留 `pending_source_branches: []`（`pending_source_branches: []`），**当前流程忽略**，下一代扩展时按序消费。

**② 三段人工交互**（顺序固定；沙盒操作前必须确认，任何一段用户取消即停步——不得自行降级为非交互）：

- **a) 预检提示**：显示当前 app_src 分支与 source_branch；若沙盒已存在，询问 `[继续追加 / 重置 / 取消]`（选重置 → 正式执行带 `--reset`）。
- **b) dry-run 预览**：先以 `--dry-run --yes` 调用一次脚本，向用户展示其输出的「拟处理 commit 表」，询问 `[确认执行 / 编辑模块过滤后重试 / 取消]`（编辑过滤 → 改 `--modules` 后回到本段重新预览）。
- **c) 正式执行**：以最终决定的参数（无 `--dry-run`，带 `--yes`）调用脚本。

**③ 退出码逐档处置**（语义表 `0:成功,10:沙盒污染（黑名单文件泄漏）,20:用户取消,30:app_src 工作区不干净,40:源分支或基线分支不存在,50:参数错误`；旧文 Step 0.4 逐字）：

| rc | 含义 | 处置 |
|----|------|------|
| 0 | 成功 | 继续 ④ 元信息消费 |
| 10 | 沙盒污染（黑名单文件泄漏） | 中止并向用户报告泄漏文件清单；不继续（黑名单 `al/api/*.c,al/c/,third_party/,.gitmodules` 绝不进沙盒） |
| 20 | 用户取消 | 静默退出本命令（不报错、不 `--next`） |
| 30 | app_src 工作区不干净 | 提示用户先 commit/stash 再重试 |
| 40 | 源分支或基线分支不存在 | 要求用户检查 `--source-branch` |
| 50 | 参数错误 | 修正参数后重试（回到 ①） |

**④ 元信息消费**（脚本产物 `project/tasks/.it-sandbox-meta.json`；旧文 Step 0.3 结构逐字）：`source_branch` / `sandbox_branch` / `base_branch` / `sandbox_commit`（HEAD SHA）/ `prepared_at`（ISO8601 UTC）/ `modules_filter` / `reset_used` / `pick_log[]`（commit 短 SHA + strategy ∈ {cherry_pick, fallback_checkout, filtered_checkout, skip_aux, skip_blacklist} + subject）。下游消费：`source_branch` + `sandbox_commit` → brief-pack 的 §1 分组元信息；`pick_log` → spawn-it-workers 队列台账的 cherry-pick 日志章节。

**--skip-pick 手动模式**（旧文 Step 0.6 逐字）——用户传 `--skip-pick` 时跳过 ①~③：

- 检查 app_src 当前分支是否为 `develop/customer/linux/it-sandbox`：是 → 使用当前 HEAD 作为 sandbox_commit；否 → 提示用户切到 sandbox 后重试，或去掉 `--skip-pick`（停步，不得代切）。
- `pick_log` 记单行标记 `{commit: <sandbox_commit 短 SHA>, strategy: manual_prep, subject: "manual_prep 全量（范围 = 当前分支全量在范围；grouping 据此放行为全量）"}`，不再用空数组（空 pick_log 会被 grouping extract 判「范围过滤将无候选」拦停——手动模式与分组范围门控的跨步契约由此对齐）；`project/tasks/.it-sandbox-meta.json` 由 Command 手工按 ④ 结构补齐（含 sandbox_commit），保证下游 io 门控可过。

> 幂等：同参数重跑沙盒已就位 → 走 a) 段「继续追加」；强制重建 → a) 段选「重置」（`--reset` 由脚本处理）。本步完成判定 = `project/tasks/.it-sandbox-meta.json` 落盘且 `sandbox_commit` 非空。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks/.it-sandbox-meta.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node sandbox-prepare --outputs "project/tasks/.it-sandbox-meta.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node sandbox-prepare --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
