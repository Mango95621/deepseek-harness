
> **本步原则**：只探测不代启动——Designer 没跑 / bridge 不可达就停步提示用户，禁止盲试 MCP。MCP 调用一律带 aiWorkspacePath（Windows 侧可识别形态，且与 Designer 打开工程时的形态一致）；遇 NO_PROJECT_OPEN / NOT_IN_WORKSPACE / AI_WORKSPACE_PATH_REQUIRED / AI_WORKSPACE_MISMATCH 立即停下告知用户。组件引用一律用**返回的 assetName**，不许按计划名猜；同名不覆盖（Designer 自动加 _copy 后缀），已成功的那批名字与后续计划不一致时以已成功的为准回填台账。素材库是**项目级**：多页要共享去重必须放进同一个 .bkprj；MCP 无删除素材接口，冗余只能在导入前拦。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node import-assets \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/staging/import_list.json project/inputs/mastergo-lvgl/staging; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：mcp（Designer 环境预检 + 素材入库）** —— 四条子命令。MCP 配置、WSL 适配与错误对照见 `project/traceability/mounts/references/mcp-setup.md`；实测踩坑处置见 `project/traceability/mounts/references/asset-import-mcp-troubleshooting.md`。**本策略不调 MCP**：脚本做环境预检与结果落盘，MCP 握手与调用由主 agent 的 MCP 客户端完成。

**① 环境预检（每次开工先跑；只探测不代启动）**：

```bash
python3 project/traceability/mounts/scripts/asset-import-mcp.py check-env --designer-home "" \
  --bridge-port 39001 --bridge-timeout 2.0 \
  --resize-script "" \
  --snapshot project/traceability/invocations/mastergo-to-lvgl/preflight.json --json
```

逐项：Designer 安装目录（显式 → `LVGL_DESIGNER_HOME` → 常见盘位/目录名）、**bridge 端口 `39001` 是否 LISTENING**、Python + Pillow、官方 `resize-image.py`、WSL 场景下 `WSLENV`/`ELECTRON_RUN_AS_NODE`/`LVGL_DESIGNER_BRIDGE` 三个变量是否到位。`rc=3` = bridge 不可达 → **停步提示用户启动 Designer，禁止盲试 MCP**；`rc=1` = 缺 Pillow 或 resize 脚本（按 hints 处置）。

**② 入库契约（MCP 调用前读一次）**：

```bash
python3 project/traceability/mounts/scripts/asset-import-mcp.py schema --json
```

给出 7 个公开工具、`create_image_asset` 的参数与返回、**图片 `createdCount` 期望 `4`**（add + width + height + img_path；为 3 就是 `img_path` 丢到了 `tree` 层而非 `properties`——**返回 `ok:true` 但不报错，38 张无源图叠成整屏白**）、以及 errorCode → 处置对照表。

**③ 逐张入库（MCP 调用本体，由主 agent 发起）** —— 对 `project/inputs/mastergo-lvgl/staging/import_list.json` 中 `dup_of` 为空的每张图调用：

```
create_image_asset(name=<素材名，不含 .png>, imagePath=<Windows 侧可访问的绝对路径>,
                   targetWidth=<与最终 PNG 完全一致>, targetHeight=<同上>,
                   aiWorkspacePath=<Designer 打开的 .ai-workspace 的 Windows 形态>)
```

- `imagePath` 必须是 **Windows 侧可访问的绝对路径**（WSL 的 `/tmp` 不行）——用 `python3 project/traceability/mounts/scripts/asset-import-mcp.py extract-dir --windows-user ""` 取桥接临时目录。
- 后续组件引用**一律用返回的 `assetName`**（形如 `xxx.png`）。**同名不覆盖**，Designer 自动加 `_copy` 后缀。
- 把每张的调用结果（含 `createdCount`）记进 `project/traceability/invocations/mastergo-to-lvgl/mcp-import-calls.json`；**已成功的那批名字与后续计划不一致时，以已成功的名字为准**（避免同名素材建两份）。

**④ 结果对账（产台账，机械判定）**：

```bash
python3 project/traceability/mounts/scripts/asset-import-mcp.py record --calls project/traceability/invocations/mastergo-to-lvgl/mcp-import-calls.json \
  --import-list project/inputs/mastergo-lvgl/staging/import_list.json --staging project/inputs/mastergo-lvgl/staging \
  --out project/inputs/mastergo-lvgl/asset-import-log.json --json
```

逐条查：素材名 ASCII 合规（**禁中文**，只允许字母/数字/下划线且非数字起首）、`target` 尺寸与暂存 PNG **完全一致**（否则 `IMAGE_SIZE_MISMATCH`）、`createdCount == 4`、`assetName` 以 `.png` 结尾、**每条唯一素材都有入库记录**；并产 `z → assetName` 映射（去重层指向被复用素材的 assetName）供 build-page 步写 `img_path`。

**停步语义**：`check-env` rc=0 / rc=1（Pillow 或 resize 缺失）/ rc=3（bridge 不可达）；`record` rc=0 全部通过 / rc=1 有不合规条目（逐条在 issues，**逐条修完重跑**，不要带着 issues 进建页）/ rc=2 输入不可读；`extract-dir` rc=2 取不到 Windows 侧可写目录。

> 幂等：重复入库会被 Designer 加 `_copy` 后缀而**不是**覆盖——所以入过库的素材重跑前先核 `project/inputs/mastergo-lvgl/asset-import-log.json` 的 `z_to_asset`，已入库的直接复用 `assetName`，**不要重复调用 create_image_asset**。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/asset-import-log.json project/traceability/invocations/mastergo-to-lvgl/preflight.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node import-assets --outputs "project/inputs/mastergo-lvgl/asset-import-log.json project/traceability/invocations/mastergo-to-lvgl/preflight.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node import-assets --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
