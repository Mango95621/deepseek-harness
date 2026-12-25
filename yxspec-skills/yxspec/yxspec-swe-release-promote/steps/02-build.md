
> **本步原则**：必须先 --clean-all 再 --build-all（BSP 基线切换后旧预编译产物会链接期 undefined reference，全量清理保证发布产物与当前源码/SDK 一致）；BUILD_RC≠0 → 还原 APP_VERSION 宏到阶段过渡前值（write-macro 单事实源）并终止（不写 state 不提交）。--no-build 旁路 = 节点幂等跳过（假设用户已自行 clean+build，凭 _build 产物存在性核验，旁路不是免检）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release-promote --node build \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release-promote/promote.json project/source/app_src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：toolchain（全量编译 + 实际版本读取）** —— 读阶段过渡凭据 → 全量编译（BUILD_RC 分支）→ 读实际 full_version → 产物指纹。

> **依赖声明（源 Step 4 的编译前提）**：本步需交叉编译工具链（`build.py` 及其依赖的工具链在 PATH）。工具链不可用属环境问题——rc≠0 停步上报，宏还原由本步回滚链负责，命令终止后人工恢复环境重跑。

**① 取版本 + 旁路判定 + platform/customer**——读 `project/traceability/invocations/swe-release-promote/promote.json` 的 `to` 作 `APP_VERSION_NEW`。
运行时携带 `--no-build`（→ config `skip_build` 置 true）时跳过 ② 编译，直接进 ③（**仍要求** `_build/` 有新版本号产物，缺失即停步——旁路不是免检）。
`--platform` / `--customer` 缺省（config 空）时按序推断：当前分支名（`develop/customer/<platform>/<name>` 取第 3 段作 platform、第 4 段作 customer；`develop/platform/<platform>` 只取 platform，customer 留空）→ 上一步 `project/traceability/invocations/swe-release-promote/promote.json` 的 `parsed.platform` / `parsed.customer`；两者都取不到就留空并在 ③ 的 `build_record` 记 `null`（报告侧如实标注"未取到"）。

**② 全量编译**（BUILD_RC 分支，回滚链见下方第二条 bash）：

```bash
cd project/source/app_src
python3 build.py --clean-all || { echo "BUILD_RC=$? clean 失败，停步"; exit 1; }
python3 build.py --build-all || { echo "BUILD_RC=$? 编译失败，还原宏"; exit 1; }
```

编译失败后**还原宏到阶段过渡前值**（`project/traceability/invocations/swe-release-promote/promote.json` 的 `from`）——用 promote-macro 同一单事实源写回，不手改头文件：

```bash
YXSPEC_PROJECT_ROOT=. python3 project/traceability/mounts/scripts/version_state.py \
  write-macro --key APP_VERSION --value "<promote_record.from>"
```

顺序铁律：**先 `--clean-all` 再 `--build-all`**。BSP/SDK 基线切换后旧预编译产物（`prebuild/libs/*.a`）会与新 SDK 核心符号（`core_*`/`dsc_*`/`fs_*`）不匹配，增量编译在链接期报大量 `undefined reference`；全量清理消除陈旧产物干扰。编译失败 = **不写 state、不提交**，终止等人工修复后重跑。

**③ 实际 full_version**（build.py 自产 `project/source/app_src/_build/*.zip` zip，文件名含真实 FULL_VERSION；读不到再从 `project/source/app_src/Release_Notes.md` 头部取），连同产物清单（zip/bin/elf 的 sha256）写 `project/traceability/invocations/swe-release-promote/build.json`：

```json
{"full_version": "<APP_VER>-<PLAT_VAR>-<PLAT_FIRMWARE>", "build_rc": 0,
 "artifacts": [{"path": "...", "sha256": "..."}], "platform": "<name|null>", "customer": "<name|null>"}
```

下游（报告 / changelog / 打包 / 交付 zip 名）一律从本产物取 `full_version` 与 sha256，不自行拼版本串。

> 幂等：`_build/` 已有同 `full_version` 产物且 `build_record` 在 → 本步自跳（重入续跑）；强制重编需删 `_build/<FULL>*` 后重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release-promote/build.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release-promote \
  --node build --outputs "project/traceability/invocations/swe-release-promote/build.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release-promote \
  --node build --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
