
> **本步原则**：阶段单向不可逆——只允许 alpha→beta→rc→release 的相邻后继（不允许同级/回退/跳级）；任何回退一律拒绝，提示用 `/yxspec-swe-release --bump upgrade` 起新 ver。门控按目标 stage 分级（bsp_synced 口径单源见 promote-macro 策略正文：**目标 stage ≥ rc 时要求**，alpha→beta 免）：beta 无门控；rc 需 UT 100% pass + IT 100% pass + static 0-critical + 0 open critical defect（通过即自动放行，用于客户预验证）；release 同 rc 全部条件 + 工程师显式 `--confirm`（对外正式版必须人工最终把关）。版本事实以宏为单源（reconcile 先行，宏为准）；gate 与阶段门控全过才动宏，任一失败停步并逐项列出（rc 语义裁决）。`gates.bsp_synced` 的唯一置位方是 `/yxspec-swe-sdk-release`（打 BSP tag + 同步 `CHIP_VERSION` 宏 + 置 `gates.bsp_synced=true`）、不在本命令——在要求它的过渡上一律阻塞，不得跳过、不得代写。宏更新后向用户复述 from→to、stage 变化与 seq 归零，确认后才可进入编译步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release-promote --node promote-macro \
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

**策略：promote-macro（收敛 + Gate Check 四项 + 阶段门控 + promote + 宏更新）** —— 一条命令收编全部前置判定（同动作两半），rc 语义裁决；全过才动宏，动前留还原点、动后回读。

**① 收敛 + Gate Check 四项 + 阶段门控 + promote + 写宏**（源 Step 1/2/3/4 前半。确定性脚本，rc≠0 停步——`issues` 即停步原因，不得带病动宏）：

```bash
python3 project/traceability/mounts/scripts/version-promote-macro.py --app-src project/source/app_src --app-ver-if project/source/app_src/config/app_version.h \
  --state project/releases/version-state.json --to rc \
  --protected "main,master"  --json
```

脚本内部先 `version_state.py gate-scan` 刷新 UT/IT/static 结论、再 `reconcile` 收敛宏 ↔ `project/releases/version-state.json`（宏为准），随后逐项判定：

| # | 检查 | 判据 | 失败动作 |
|---|---|---|---|
| 1 | `current.app_ver_str` 合法可 parse | `version_state.py parse` rc=0 | 停步报具体项（源「`--to` 是合法后继」判定的前提） |
| 2 | `gates.bsp_synced == true`（**目标 stage ≥ rc 时要求**：`--to rc` / `--to release`；`--to beta` 免） | state 账本 `gates.bsp_synced` | **阻塞**：提示先执行 `/yxspec-swe-sdk-release`（SDK 子模块打 BSP tag + 同步 `CHIP_VERSION` 宏 + 置 `gates.bsp_synced=true`）后再来 |
| 3 | 当前分支不在保护列表 | `git -C <app_src> branch --show-current` ∉ `main,master` | 停步（不允许在 `main`/`master` 上做阶段过渡） |
| 4 | 工作区 clean | `git -C <app_src> status --porcelain` 为空 | 停步报具体项（宏更新与 changelog 追加即将产生的变更，此刻必须为零） |
| 5 | `--to` 是合法后继 | `version_state.py promote --to <to>` rc=0 | 停步——**同级/回退/跳级一律拒绝**（源状态机单向不可逆）；提示回退改用 `/yxspec-swe-release --bump upgrade` 起新 ver |
| 6 | 阶段门控（按目标 stage 分级） | 见下表 | 停步并输出门控不达项详情 + 拒绝 |

> **gate 2（`gates.bsp_synced`）口径单源**：本命令**目标 stage ≥ rc 时要求** `gates.bsp_synced == true`——即 beta→rc、rc→release 两个过渡一律要求；**alpha→beta 免**（源状态机表：`--to beta` 是「无（自由过渡）」——早期内部过渡、BSP 尚未落定，故不作为 beta 的前置）。互补口径：`/yxspec-swe-release`（bump-macro）**无条件要求**该项、不分 stage（见其 `bump-macro/strategies/version/bump-macro/strategy.md`）。两处各写一句、互为对方单源，别处不复述。

**阶段门控表**（源 Step 2 表 + 源错误处理表；`rc` = 本次目标 stage）：

| 目标 stage | 校验 | 是否需要 `--confirm` | 备注 |
|---|---|---|---|
| `beta` | 无（自由过渡）——**含 `bsp_synced` 亦不要求** | 否 | 早期内部过渡 |
| `rc` | `bsp_synced=true` + `ut_passed=true && it_passed=true && static_clean=true && critical_defect_count=0` | 否（门控通过即自动放行） | 用于客户预验证 |
| `release` | 同 rc 全部条件（含 `bsp_synced=true`） | **是**（缺则拒绝，输出「rc→release 需 --confirm 显式确认（对外正式版）」） | 对外正式版，必须人工最终把关 |
| 任何回退（如 release→beta） | 拒绝（第 5 项 rc≠0） | — | 必须打新 upgrade 起新 ver |

任一不通过时脚本输出的拒绝详情形如（源固定格式）：

```text
门控未通过：
  - UT: <verdict>
  - IT: <verdict>
  - static: critical=<n>
  - open critical defect: <n>

请先修复，或运行 /yxspec-swe-coding-verify、/yxspec-swe-integration-verify、/swe-static-verify 重生成报告。
```

> 置位方不在本命令内——唯一置位方是 `/yxspec-swe-sdk-release`（打 BSP tag + 同步 `CHIP_VERSION` 宏 + 置 `gates.bsp_synced=true`）。故本步**只读不置位**；在要求它的过渡（目标 stage ≥ rc）上 `bsp_synced=false` 一律阻塞，不得跳过、不得代写，阻塞文案必须实指 `/yxspec-swe-sdk-release`。

**② 新版本号语义**（源 Step 3。「stage 切换时 seq 归零，release 阶段去掉 `-<stage><seq>` 段」）：

```text
yx001-ebra7h01-000-beta3  + --to rc       → yx001-ebra7h01-000-rc0
yx001-ebra7h01-000-rc2    + --to release  → yx001-ebra7h01-000
```

只改 `stage` 段与 `seq` 段：stage 推进到相邻后继，`release` 的 `seq = null`（`format_app_ver` 因此去掉 stage 段），其余字段（customer / upgrade / product / platform / hardware / feat）不动——**调 seq 不属本命令**（归 `/yxspec-swe-release`）。

**③ 版本事实落盘**（供下游各步取用，不重复计算）：把 ① 输出的全部字段写 `project/traceability/invocations/swe-release-promote/promote.json`：

```json
{"from": "<旧 APP_VERSION>", "to": "<新 APP_VERSION>", "kind": "promote",
 "parsed": {"customer": "...", "upgrade": "001", "seq": 0, "stage": "rc", "product": "...", "platform": "...", "hardware": "...", "feat": "..."},
 "from_stage": "<旧 stage>", "new_stage": "<新 stage>", "confirmed": <bool>,
 "current": {"app_ver_str": "...", "plat_var_version": "...", "plat_firmware_version": "..."},
 "branch": "...", "bsp_synced": true,
 "gates": {"ut_passed": true, "it_passed": true, "static_clean": true, "critical_defect_count": 0}}
```

> 下游唯一取数点：`to`/`parsed.stage`/`parsed.seq` 供 changelog 与 tag message；`from_stage`/`new_stage`/`confirmed` 供 promote tag message 的 FROM_STAGE / TO_STAGE / CONFIRM_TYPE 三处占位；`current.plat_var_version`/`plat_firmware_version` 供 tag message 的 PLAT_* 占位；`gates` 供 state 事件 `--field gates`；`from` 是 build 步编译失败的还原目标。**全部随本凭据一次落盘，下游不重算。**

**④ 复述确认**（本步完成前置）：向用户复述 `from → to`、stage 变化（如 `beta → rc`）、seq 归零、本次门控结论与是否需要 `--confirm`。**用户确认后才可 `--next`**（宏一变，后续编译/提交/tag 全部锚定新号）。

> 幂等：目标 stage 已是当前 stage 时第 5 项 rc≠0（同级不允许）——重入续跑前先 `state-get current.parsed.stage` 核对；需换目标 stage 时改 config `to_stage` 后重跑本步（宏已是新号则第 5 项会拒绝，需先手工把宏还原到 `from`）。
> 回滚：编译失败时由 build 步把宏还原到 `project/traceability/invocations/swe-release-promote/promote.json` 的 `from` 值（write-macro 单事实源，不手改头文件）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release-promote/promote.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release-promote \
  --node promote-macro --outputs "project/traceability/invocations/swe-release-promote/promote.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release-promote \
  --node promote-macro --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
