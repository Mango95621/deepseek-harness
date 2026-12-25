
> **本步原则**：破坏性动作授权红线（最高优先）：**用户显式授权前不得执行刷写**——runner 强制 --arg authorized=1 显式通道，未给 = rc=1 停步请求授权（本命令不自动触发刷写，设计约束 7 逐字）。刷写由宿主 OTA 固件烧录 skill 负责（HTTP 把固件 POST 到远程工装服务器由远端串口烧录）；本机串口直刷用宿主 设备烧录技能 skill——二选一由设备连接方式决定（远程工装台架 = ota-flash；直连 COM 口 = 设备烧录技能），宿主 skill 依赖**声明不搬**。修复范围仅限程序类缺陷：test_env/test_case 类不靠刷固件修复，不进本闭环；终止条件 = 剩余失败用例全部为环境类/用例类。编译产物纪律：OTA 烧录用 _build/all.mimgx（C 工程 全量镜像 ~12.5MB），.zip 禁入 DownloadShell（格式护栏）。回归 = --retest-tc 原子复测（不整跑 feature，设计约束 8），设计内 --goto run-behave 复用单进程链。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-auto-test --node fix-flash-retest \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/app_src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：ota-loop（修复 → 远程刷写 → 原子回归闭环）** —— 适用前提：失败用例经 defect-report 定性为**程序类缺陷**（responsibility_class=app_code/编码修复）且设备挂在**远程工装服务器**上。**用户未显式请求修复闭环 → 本步自跳**（零产物零写入，直接 `--next`）；环境类（test_env）/用例类（test_case）失败不靠刷固件修复，不进本闭环——剩余失败全为此两类 = 闭环终止条件。

**⇨ scope 自跳**：`modes_active` 未含本步（非 single 模式）或用户未请求 → 自跳。

> **`project/tests/defect-reports` 是声明式 io 引用（`check: false`）**：该批次目录由**下游命令 `/yxspec-defect-report`** 产出，本步**不判它存在**——缺失不停步（无批次 = 无 DEF 可修，等价于「无程序类缺陷」的自跳态，提示先跑 `/yxspec-defect-report` 即可）。

**① 授权门（机械半，rc=1 → 停步请求授权；授权前不得执行刷写）**：

```bash
python3 project/traceability/mounts/scripts/check.py --phase gate \
  --defect-reports project/tests/defect-reports --app-src project/source/app_src \
  --build-cmd "python build.py --build-all" --firmware-name all.mimgx \
  --firmware-bad-ext .zip \
  --authorized "<本轮 --arg authorized 值，未授权传 0>" \
  --flash-skill OTA 固件烧录 --flash-server  \
  --retest-flag "--retest-tc=<受影响 TC-ID> --device=<台架 profile>" --timeout 600 \
  --out project/inputs/extracted/sqt-auto-test/fix-status.json --json
```

`--arg authorized != 1` → **rc=1 停步**，向用户复述刷写动作全貌（目标台架/固件产物/宿主 skill）请求显式授权；用户授权后带 `--arg authorized=1` 重跑本步。同轮核对批次内程序类证据与 app_src 存在性。

**② 读 DEF §9 定位**（LLM 半）：Read 批次内 `def-*/report.md` §9 初步定位 + `def-ctx.json` module_path，定位 app_src 程序问题 → 修复代码（仅程序类；**禁止为确认责任重扫源码/协议全文**——分类结论以 defect-report 产出为准）。修码完成后主 agent 在 auto_test 子模块按其仓库规范提交修复（独立提交便于审计）。

**③ 编译固件**（rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/check.py --phase build \
  --app-src project/source/app_src --build-cmd "python build.py --build-all" \
  --firmware-name all.mimgx --firmware-bad-ext .zip \
  --authorized 1 --flash-skill OTA 固件烧录 --flash-server  \
  --retest-flag "--retest-tc=<受影响 TC-ID> --device=<台架 profile>" --timeout 1200 \
  --out project/inputs/extracted/sqt-auto-test/fix-status.json --json
```

产物 = `project/source/app_src/_build/all.mimgx`；`.zip`（.zip）是发布包/别的刷写路径用，**不能进 DownloadShell**（ota_flash.py 已加格式护栏，此处前置拦截）。

**④ 远程刷写（破坏性动作；宿主 skill 依赖声明不搬）**：经宿主 Skill 工具调用 `OTA 固件烧录`（HTTP 把固件 POST 到远程工装服务器，由远端串口烧录）。**工装地址不写死**：`` 留空 = 由宿主 skill 按自身优先级自解析（`--server` / `OTA_SERVER` / `profiles/devices.yaml`，其基线不内置默认 IP），台架地址与 IMEI 以 `profiles/devices.yaml` 为唯一权威；上传名随打包产物名（宿主 skill 定位打包产物后上传）。**skill 选型**：设备挂远程工装服务器 → `OTA 固件烧录`；设备直连当前主机 COM 口 → `设备烧录技能`（本机串口直刷）——二选一由用户/宿主按连接方式决定。

**⑤ 原子回归（设计内 `--goto run-behave` 循环）**：

```bash
python3 project/traceability/mounts/scripts/check.py --phase record \
  --defect-reports project/tests/defect-reports --app-src project/source/app_src \
  --build-cmd "python build.py --build-all" --firmware-name all.mimgx \
  --firmware-bad-ext .zip --authorized 1 \
  --flash-skill OTA 固件烧录 --flash-server  \
  --retest-flag "--retest-tc=<受影响 TC-ID> --device=<台架 profile>" --timeout 600 \
  --out project/inputs/extracted/sqt-auto-test/fix-status.json --json
```

登记轮次后执行设计内跳转 `run-behave`，以 `--retest-tc=<受影响 TC-ID> --device=<台架 profile>`（`--retest-tc=<受影响 TC-ID> --device=<台架 profile>`）发起**原子复测**（不整跑 feature——设计约束 8 逐字）；run-behave → gen-defect-reports → commit-run 链条复用，回到本步判定剩余失败：仍有 app_code 类 → 重复 ②~⑤；全为 test_env/test_case 类 → 闭环终止（刷固件不可修）。

**⑥ 台账**：轮次数/编译 rc/产物大小/刷写目标/回归指令抄进 step 指标台账；`--summary` 一句话结论后 `--next`（parallel-run/soak-run 非本轮模式自跳收口）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/fix-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-auto-test \
  --node fix-flash-retest --outputs "project/inputs/extracted/sqt-auto-test/fix-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-auto-test \
  --node fix-flash-retest --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
