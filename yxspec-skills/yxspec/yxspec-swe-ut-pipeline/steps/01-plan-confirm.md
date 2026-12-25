
> **本步原则**：本步是全命令协调器侧 gate：G1（project/source 下存在 .c → 编码未完成先跑 swe-coding-do）与 G2（编码契约任一存在：历史 MDG 路线 `sw-mdg-*-index-simple.md` 或基线路线 coding-plan 批次 `plan/` 产物 → 编码契约未完成）任一不过 → run.py rc≠0 停步上报，不得带病进入清单提取。G3（multica daemon 在线）与 G4（至少 1 个 agent idle）不在本步判定——它们是远端执行面的前提，由 remote-dispatch 步在派发前同批探测。SW-ARCH 是模块清单唯一权威来源：baseline_action ∈ {new,evolve,reuse,delete,deprecated}，缺失标 unknown 且默认不进目标清单（--module 显式指定例外，且必须记 arch_metadata_gap）；status 不作过滤条件。测试范围是契约不是建议——auto 决策结果必须落队列 effective_test_scope，new 模块指定 changed-api-lite 一律自动降级 full 并记录 scope_override_reason，下游步骤只认队列字段不再自行判定。--app-branch 与 --repo-url 基线无默认值（源明文），未配置即视为 Gate 失败：本步必须先向用户取得这两个值并写入队列 run_parameters，不得凭记忆填一个分支名。模块清单向用户展示后必须确认（[Y/n]）才可 --next：确认的是待测模块集与各自测试范围，调整即改队列再确认。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node plan-confirm \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-arch project/source project/tests; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：table-extract（编码契约门 + 模块清单提取 + 测试范围决策 + 用户确认）** —— ① 协调器侧门（G1/G2/G5 + 运行参数门，确定性脚本，rc≠0 停步）→ ② 模块表提取与过滤 → ③ test-scope 决策 → ④ 队列落盘 → ⑤ 清单展示与用户确认。**编排器是事实抄录者不是设计者**——模块清单只认 SW-ARCH，编码契约只认源 §3 两条路线，零臆造。

> **本步是全命令协调器侧唯一的门**。G3（multica daemon 在线）与 G4（至少 1 个 agent idle）**不在本步**——它们是远端执行面的前提，由 remote-dispatch 步派发前同批探测（源 §3 逐字两张表，判定权随执行面归属）。

**① 协调器侧门**（源 §3 前置条件 Gate Check 逐字；任一不过 rc=1 停步上报，issues 即阻塞原因话术）：

```bash
python3 project/traceability/mounts/scripts/gate_check.py \
  --source-c-glob "project/source/**/*.c" \
  --coding-contract-globs "project/specs/sw-mdg/sw-mdg-*-index-simple.md,project/tasks/**/*-plan.json" \
  --tests-cmake project/tests/CMakeLists.txt \
  --app-branch "" --repo-url "" \
  --repo-dir "" --json
```

- **G1**（`project/source/**/*.c` 下存在 .c）缺失 → 「编码未完成，请先执行 `/yxspec:swe-coding-do`」。
- **G2**（编码契约任一存在，两路线并列、任一命中即 PASS）：
  历史 MDG 路线 `project/specs/sw-mdg/sw-mdg-*-index-simple.md` **或** 基线路线 coding-plan 批次
  `plan/` 产物（源 §3 明文「基线路线，swe-coding-plan 直接承接 swe-arch-if」；本 cell config
  `project/specs/sw-mdg/sw-mdg-*-index-simple.md,project/tasks/**/*-plan.json` 把两条 glob 并列，不做「先 MDG 再回退」的二次判定）。
  两路线皆无 → 「编码契约未完成，请先执行 `/yxspec:swe-coding-plan`」。
- **G5**（`project/tests/CMakeLists.txt` 存在）——本命令执行面在远端，框架根随远端工作区：
  缺省 `framework_root_optional=True`（**不阻塞**，缺失行仍原样打印，
  绝不静默）；显式 `--no-framework-root-optional` 时缺失即 BLOCK（本地直连编译验证会话用）。
- **运行参数门**（源 §2 明文「`--app-branch`（基线无默认分支；未配置时必填）」+ issue 模板明文
  「`REPO_URL`（基线不内置 git 服务器地址/账号）」）：`` 或
  `` 为空 → rc=1 停步，**先向用户取得这两个值再重跑本步**——
  不得凭记忆填一个分支名或仓库地址，也不得从其它命令产物猜。
- CMock/lcov 属非门禁后段依赖（`cmock,lcov`，只记录缺失）：远端 Worker
  §5 的 `generate_mocks` 需要 CMock，缺失沿 issue 内失败路径显式可见。
- 基建探测开关 `gate3_probe_env=False`：本命令默认 **false**
  （`--no-probe-env`）——协调器本机不执行编译，探测本机 cmake/ctest/Unity 无判定意义，只打印探测行；
  report 步开启 `local_build_verify` 时再置 true 走完整基建门。

**② 模块表提取与过滤**（源 §4 Step 1 逐字）——只以 `project/specs/sw-arch/sw-arch-*.md` 为模块清单权威来源：
识别 SW-ARCH 模块设计表/软件模块分解表/模块清单（列名命中 `module_id,模块ID,module_name,模块名,baseline_action,module_type,类型,source_files,source_files_impl,实现文件,源文件,source_hint,module_path,interface_doc,接口文档` 词表），
提取 module_id / module_name / baseline_action / module_type / source_files(source_hint) / interface_doc。
`baseline_action ∈ new,evolve,reuse,delete,deprecated`（缺失标 unknown，默认不进目标清单）；
status 不作过滤条件。默认过滤集 = `evolve,new`（源 §2「`--all` 全部
evolve/new 模块（默认）」），`--module MOD{NNN}` 单选（源 §2「指定单个模块」）例外允许 unknown
进入但必须记 `arch_metadata_gap`。source_files 原样带进队列行（dep-analysis 步按其优先消费）。

> **偏离源登记（本仓基线口径，显式记录，非静默丢弃）**：
> ① **模块清单权威源**——源 §4 Step 1 为 `Glob("project/specs/sw-mdg/sw-mdg-*-index-simple.md")`
>    → Read INDEX → 提取模块表（基线无 MDG 时才改查编码批次 `$BDIR/plan/` 产物）；本仓基线模块清单
>    权威源 = SW-ARCH `project/specs/sw-arch/sw-arch-*.md`（与 `yxspec-swe-unit-verify` 源
>    Step 1「只以 SW-ARCH 为模块清单权威来源」逐字一致）。MDG index 在本命令只保留为 G2 编码契约门
>    的一条路线（`project/specs/sw-mdg/sw-mdg-*-index-simple.md,project/tasks/**/*-plan.json`），不再充当模块表来源。
> ② **模块级 status 过滤**——源 §4 Step 1 明文「过滤：baseline_action ∈ {evolve, new}, status = done」；
>    本仓 SW-ARCH 模块表不含模块级 status 字段（`yxspec-swe-unit-verify` 源 Step 1 亦明文
>    「status 字段不再作为过滤条件；若 SW-ARCH 中存在 review/status，仅作为 notes 记录」），
>    故本步 **status 不作过滤条件**（偏离源在此显式登记；模块行若带 status 字段则随队列行原样保留，
>    供下游参考，不用于准入判定）。

```bash
python3 project/traceability/mounts/scripts/scope_scan.py \
  --source-c-glob "project/source/**/*.c" \
  --sw-arch-glob "project/specs/sw-arch/**/sw-arch-*.md" --tests-cmake project/tests/CMakeLists.txt \
  --module-columns "module_id,模块ID,module_name,模块名,baseline_action,module_type,类型,source_files,source_files_impl,实现文件,源文件,source_hint,module_path,interface_doc,接口文档" \
  --baseline-actions "new,evolve,reuse,delete,deprecated" --target-actions "evolve,new" \
  --queue-out project/tasks/task_sw_ut.json --unity-root "/opt/test-frameworks/Unity" \
  --cmake-min 3.16 \
  --app-branch "" --repo-url "" \
  --repo-dir "" --no-probe-env \
  --json
```

（可选附加：`--module MOD{NNN}` 单选；`--scope <actions>` 覆盖默认过滤集；
`--test-scope auto|full|changed-api-lite`；`--api func_name` 可重复。基建探测开关按
`False` —— 本命令默认 false 传 `--no-probe-env`；置 true 时改传 `--probe-env`。）

**③ test-scope 决策**（源 §4 Step 1 逐字）——`--test-scope` 缺省 auto：`baseline_action=new → full`、
`evolve → changed-api-lite`；显式 `full` 强制全量；`new` 且指定 changed-api-lite → **自动降级 full**
并记录 `scope_override_reason`；`--api` 清单原样落队列行（changed-api-lite 模式手动指定接口，可重复）。

**④ 队列落盘**（旧源 Step 8「更新 `project/task_sw_ut.md`」的台账面 → 本仓 JSON 队列；
列名逐字保留 module_id / module_name / baseline_action / effective_test_scope / api_list /
function_count / status / test_count / ut_start / ut_done_at / duration / done）——`function_count=0`
占位（dep-analysis 步回填）；`done` 标志 + 各下游步幂等过滤 = 断点续传语义（不立 resume 检测步）。
队列另落 **`run_parameters`** 节（`app_branch` / `repo_url` / `repo_dir`）：remote-dispatch 步渲染
issue prompt 时从这里权威取值，命令内正文零字面分支名/仓库地址。
重入：队列已存在且模块集一致 → 保留 done 行；模块集漂移 → rc=2 停步等用户裁决（重置或合并）。

**⑤ 清单展示与用户确认**（本步完成前置）——向用户复述：`本次将为以下模块生成单元测试（共 N 个）`
+ 表格（模块ID / 模块名 / 类型 / 测试范围 / 接口·入口数 / SW-ARCH 文档）+ 远端执行面声明
（daemon 地址 / 模型分档 / `--app-branch` 取值 / `--concurrency` 取值）。**用户确认（[Y/n]）后才可
`--next`**；用户要求调整（增删模块/改范围/改并发或模型档）→ 改队列后重新展示再确认，
不得带确认跳过直接推进。确认结果（模块数 N / app_branch / 各行 effective_test_scope）原样写回
队列行 `notes`，使「已确认」与「运行参数」在产物里可见（不靠对话记忆）。

> 幂等：队列 done 行重入即跳过；强制重测某模块删其行状态字段重跑；换 SW-ARCH 基线或编码契约批次 → 删队列重跑全链。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-ut-pipeline \
  --node plan-confirm --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node plan-confirm --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
