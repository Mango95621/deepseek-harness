
> **本步原则**：SDK 子模块由 团队维护：本步**只打 tag、不改代码**（SDK 源码改动先在子模块内正常开发提交，再来打 tag）。tag 名 = bsp/<platform>/v<bsp-version>；版本号由工程师人工指定，本步绝不自动递增。Gate 六项任一不过即停步并逐项列出（rc 语义裁决，不得带病打 tag）；「目标 tag 已存在」一律停步人工诊断（版本号与 git tag 漂移，用 git tag -l 对照 state.history），不静默续。分支合规按源 Gate 3 口径（platform 或 customer 分支）；严格 platform-only 时置本 cell config.allow_customer_branch=false。**push 失败必须撤掉本地 tag 后终止**——远端没有的 tag 不允许留在本地冒充完成。默认自动执行（源 --confirm 缺省语义）；动 tag 前向用户复述将要打的 tag 名与平台。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-sdk-release --node bsp-tag \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/sdk project/source/app_src/config/chip_version.h; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：bsp（Gate Check 六项 → 事实收敛 → tag 注释 → 打 tag 推送）** —— 一个确定性脚本走完；rc 语义逐项裁决，**不带病打 tag**（`issues` 即停步原因）。

**① Gate Check 六项 + 事实收敛**（源「Gate Check」六项 + Step 1 的 `reconcile`；gate 无独立落盘物 → 全部沉 run.py rc）：

```bash
python3 project/traceability/mounts/scripts/tag-bsp.py --workspace-root . \
  --sdk-submodule project/source/sdk --main-repo project/source/app_src \
  --chip-version config/chip_version.h --sdk-pointer project/source/sdk \
  --state project/releases/version-state.json --runtime-dir project/traceability/invocations/swe-sdk-release \
  --template project/traceability/mounts/templates/bsp_tag_message.md \
  --bsp-version "" --platform "" \
  --message "" --remote origin \
  --allow-customer-branch True --log-limit 50 \
  --out project/traceability/invocations/swe-sdk-release/bsp-tag.json --json
```

| # | 检查（源 Gate Check 序号） | 判据 | 失败动作 |
|---|---|---|---|
| 1 | SDK 子模块存在且是 git 仓库 | `project/source/sdk` 存在且 `git -C it rev-parse --is-inside-work-tree` rc=0 | 停步报具体项（rc=2 环境问题） |
| 2 | SDK 子模块工作区 clean | `git -C <sdk> status --porcelain` 为空 | 停步（先提交/回退子模块内改动再来打 tag） |
| 3 | 主仓分支合规 | `git -C project/source/app_src branch --show-current` 匹配 `develop/platform/<platform>`，或（`allow_customer_branch=true` 时）`develop/customer/<platform>/<name>`；`platform` 显式配置时须与分支段一致 | 停步并报当前分支与允许形态（源「注意事项」的严格口径 = 置 `allow_customer_branch=false`） |
| 4 | SDK 指针与宏干净 | 工作区根对 `project/source/sdk` 干净 **且** `main_repo` 对 `config/chip_version.h` 干净 | 停步报具体项（宏回灌与指针提交即将产生的变更，此刻必须为零） |
| 5 | `--bsp-version` 合法 | 形如 `A.BC`（`A` 为数字、`BC` 两位数字） | 停步报「未配置或格式非法」；**未配置时提示在 `strategy.yaml` 的 `bsp_version` 填目标值后重跑本步**（版本号人工决定，本命令不自动递增） |
| 6 | 目标 tag 尚不存在 | `git -C <sdk> tag -l bsp/<platform>/v<bsp-version>` 为空 | 停步人工诊断（版本号与 git tag 漂移：`git tag -l` 对照 `project/releases/version-state.json` 的 history），不静默续、不覆盖 |

gate 全过后脚本做**事实收敛**（源 Step 1）：`version_state.py reconcile`（宏为准，回写 state.current）+ 读 `CHIP_VERSION` 旧值 + 读 SDK `HEAD` 旧 SHA。两值与 `platform`/`tag` 一并落 `project/traceability/invocations/swe-sdk-release/bsp-tag.json`——**下游不重算**。

**② tag 注释**（源 Step 2。传了 `--message` 则原样用；空则按模板自动生成）：

区间 = 子模块内 `LAST_BSP_TAG..HEAD`，`LAST_BSP_TAG = git tag -l 'bsp/<platform>/v*' --sort=-v:refname | head -1`；无上一个 BSP tag（首个 BSP tag）时退化为最近 `log_limit` 条（源只写了区间形式，此处给显式上限避免全量输出）。

| 模板占位（`project/traceability/mounts/templates/bsp_tag_message.md`） | 取数 |
|---|---|
| `PLATFORM` | 解析后的 platform（config 值或分支推断） |
| `BSP_VERSION` | config `bsp_version`（= 本次 `CHIP_VERSION` 新值） |
| `CHANGES` | 区间 `git log --format='- %s (%h)'` 摘要（同时落 `project/traceability/invocations/swe-sdk-release/bsp-changes.txt` 供人复查） |
| `SDK_SHA` | 子模块 `HEAD` 全 SHA |
| `OLD_VERSION` | 收敛得到的 `CHIP_VERSION` 旧值 |

填好的注释写 `project/traceability/invocations/swe-sdk-release/bsp-tag-message.txt`（**仓库内临时件，禁 /tmp**；静态模板只读，运行上下文禁写回 `project/traceability/mounts/templates`）。

**③ 打 tag + 推送**（源 Step 3，脚本内闭环）：

```bash
git -C project/source/sdk tag -a "bsp/<platform>/v<bsp-version>" -F <bsp-tag-message.txt>
git -C project/source/sdk push origin "bsp/<platform>/v<bsp-version>"
```

push 失败（权限 / 网络 / 远端拒收）→ **立即 `git tag -d` 撤掉本地 tag**，rc=1 终止（远端与本地都不留半成品）。tag 创建成功即写凭据；`tag` 已存在走 Gate 6 停步（幂等重入以 Gate 6 的显式诊断为出口，不静默续）。

**④ 凭据**（`project/traceability/invocations/swe-sdk-release/bsp-tag.json`，供 macro-sync 与 state-writeback 取数，运行产物不入库）：

```json
{"platform": "<name>", "bsp_version": "<A.BC>", "tag": "bsp/<platform>/v<A.BC>",
 "sdk_sha": "<子模块 HEAD 全 SHA>", "plat_var_version_old": "<旧值>", "pushed": true,
 "branch": "<main_repo 当前分支>", "message_file": "<runtime_dir>/bsp-tag-message.txt"}
```

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-sdk-release/bsp-tag.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-sdk-release \
  --node bsp-tag --outputs "project/traceability/invocations/swe-sdk-release/bsp-tag.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-sdk-release \
  --node bsp-tag --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
