
> **本步原则**：版本事实以宏为单源（reconcile 先行，宏为准）；gate 四项全过才动宏，任一失败停步并逐项列出（rc 语义裁决）。`gates.bsp_synced=false` 一律阻塞（**无条件要求**，不分 stage）——其唯一置位方是 `/yxspec-swe-sdk-release`（打 BSP tag + 同步 `CHIP_VERSION` 宏 + 置 `gates.bsp_synced=true`），不在本命令，不得跳过或代写；分级口径与单源见 bump-macro 策略正文。宏更新后向用户复述 from→to 确认，确认后才可进入编译步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release --node bump-macro \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/app_src/config/app_version.h project/releases/version-state.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：bump-macro（收敛 + Gate Check 四项 + bump + 宏更新）** —— 一条 bash 收敛后判 gate（同动作两半），rc 语义裁决；通过才动宏，动前留还原点。

**① 收敛 + Gate Check 四项**（源 phase-1。确定性脚本，rc≠0 停步——`issues` 即停步原因，不得带病 bump）：

```bash
python3 project/traceability/mounts/scripts/version-bump-macro.py --app-src project/source/app_src --app-ver-if project/source/app_src/config/app_version.h \
  --state project/releases/version-state.json --protected "main,master" --json
```

脚本内部先 `version_state.py gate-scan` 刷新 UT/IT/static 结论、再 `reconcile` 收敛宏 ↔ `project/releases/version-state.json`（宏为准），随后逐项判定：

| # | 检查 | 判据 | 失败动作 |
|---|---|---|---|
| 1 | `current.app_ver_str` 合法可 parse | `version_state.py parse` rc=0 | 停步报具体项（源「宏不可解析」行） |
| 2 | `gates.bsp_synced == true`（**无条件要求**） | state 账本 `gates.bsp_synced` | **阻塞**：提示先执行 `/yxspec-swe-sdk-release`（SDK 子模块打 BSP tag + 同步 `CHIP_VERSION` 宏 + 置 `gates.bsp_synced=true`）后再来 |
| 3 | 当前分支不在保护列表 | `git -C <app_src> branch --show-current` ∉ `main,master` | 停步（不允许在 `main`/`master` 上打 release） |
| 4 | 工作区 clean | `git -C <app_src> status --porcelain` 为空 | 停步报具体项（宏 bump 与 changelog 追加即将产生的变更，此刻必须为零） |

> **gate 2（`gates.bsp_synced`）口径单源**：本命令**无条件要求** `gates.bsp_synced == true`——不分目标 stage、不看 SDK 子模块指针有无变化，缺失或 false 即阻塞（与源 `yxspec-swe-release` Gate Check 第 2 项一致）。互补口径：`/yxspec-swe-release-promote` **目标 stage ≥ rc 时要求**该项、alpha→beta 免（见其 `promote-macro/strategies/version/promote-macro/strategy.md`）。两处各写一句、互为对方单源，别处不复述。
> 置位方不在本命令内——唯一置位方是 `/yxspec-swe-sdk-release`（SDK 子模块打 BSP tag + 同步 `CHIP_VERSION` 宏 + 置 `gates.bsp_synced=true`）。故本步**只读不置位**；`bsp_synced=false` 一律阻塞，不得跳过、不得代写，阻塞文案必须实指 `/yxspec-swe-sdk-release`。

**② 版本事实落盘**（供下游各步取用，不重复计算）：把 ① 输出的 `facts.branch` / `bsp_synced` / `current` / `gates` / `parsed` 连同 ③ 的 `from`/`to` 与 config `bump_kind` 写 `project/traceability/invocations/swe-release/bump.json`：

```json
{"from": "<旧 APP_VERSION>", "to": "<新 APP_VERSION>", "kind": "<seq|upgrade，取本 cell config.bump_kind>",
 "parsed": {"customer": "...", "upgrade": "001", "seq": 4, "stage": "beta"},
 "current": {"app_ver_str": "...", "plat_var_version": "...", "plat_firmware_version": "..."},
 "branch": "...", "bsp_synced": true, "gates": {"ut_passed": true, "it_passed": true, "static_clean": true}}
```

> `kind` 是 pack-state 的 state 事件名（`seq_bump` / `upgrade_bump`）唯一取数点；`current.plat_var_version` 是 changelog 模板 `CHIP_VERSION` 占位的唯一取数点——两者均随本凭据一次落盘，下游不重算。

**③ bump 计算**（gate 四项全过后；运行时携带 `--bump upgrade` → config `bump_kind` 置 `upgrade` 后重跑本命令）：

```bash
python3 project/traceability/mounts/scripts/version_state.py bump --kind seq
```

取输出的 `to` 作 `APP_VERSION_NEW`。版本号语义（源「版本号规则」表）：`APP_VERSION = <customer><upgrade>-<product><platform><hardware>-<feat>[-<stage><seq>]`；本流程只改 **`seq` 自动 +1**（缺省）或 **`upgrade` 段 +1 且 seq 归零**（`--bump upgrade`）；customer/product/platform/hardware/feat 与 stage 过渡**不属本流程**（手工改宏 / 阶段过渡能力）。`FULL_VERSION = APP_VERSION-CHIP_VERSION-FIRMWARE_VERSION`（后两者在 `chip_version.h`，由 build 在产物命名中使用，本流程不重命名 build 产物）。**tag 只打在 app_src 子模块上，tag 名 = 新 `APP_VERSION`。**

**④ 宏更新**（写前记旧值作还原点；写后回读验证）：

```bash
python3 project/traceability/mounts/scripts/version_state.py write-macro --key APP_VERSION --value "<APP_VERSION_NEW>"
python3 project/traceability/mounts/scripts/version_state.py read-macros   # 校验 APP_VERSION == to，不等即还原宏并停步
```

> 宏由 workspace 根的 marker 定位（`project/source/app_src/config/app_version.h`）：脚本按 `--state` 所在根派生的 workspace 解析，宿主 cwd 即仓根。宏文件缺失属环境问题（脚本 rc=2），停步上报。

**⑤ 复述确认**（本步完成前置）：向用户复述 from → to、bump kind、stage/seq 变化（如 `yx001-ebra7h01-000-beta3` → `-beta4`）。**用户确认后才可 `--next`**（宏一变，后续编译/提交全部锚定新号）。

> 幂等：宏已是目标值（重入续跑）时 write-macro 不重写、④ 校验直接过；需换 bump kind 时先手工还原宏旧值再重跑。
> 回滚：编译失败时由 build 步把宏还原到 `project/traceability/invocations/swe-release/bump.json` 的 `from` 值（写前记旧值正是为此）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release/bump.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release \
  --node bump-macro --outputs "project/traceability/invocations/swe-release/bump.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release \
  --node bump-macro --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
