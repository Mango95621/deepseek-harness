
> **本步原则**：目录强隔离：产物只落 $BDIR/verify-pc/，严禁读写 $BDIR/verify/。pc-env setup 是环境副作用（切分支/清产物），失败不可原样重放——重放前必须先向用户确认；restore 归收尾步，本步只 setup。编译错误先按 error type 根因聚合再进修复队列；toolchain_error 是环境问题，停步上报不进 fix。ARM .o 残留清理（make clean）仅首次切 PC 编译触发，不计修复轮次。外部能力缺件（ISS-032）：本步**实际调用** pc-env（setup）与 pc-verify（编译），二者任一在宿主 skills 根缺件 → 明确 BLOCK（停在本步、不进修复、不写成功结论），输出「缺失能力名 + 期望安装位置 `<宿主 skills 根>/<能力名>/SKILL.md` + 获取途径」三要素，禁止猜测路径、禁止以本包位置或 cwd 拼装；mqtt-check 不在本步调用范围，其缺件不影响本步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify-pc --node pc-build \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/g1_keywords.txt; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：pc-build-check（pc-env 就绪 + 编译门 G0）** —— 环境先于编译。入口判定（g1_keywords 存在，确定性脚本）→ pc-env setup → init run_state → pc_build_check 分流。

**⚠ 环境副作用不可幂等重放（本步头 pc-env setup 段）**——setup 含 git checkout 平台分支、清理构建产物等**改变工作区状态**的动作；失败/中断后**不得原样自动重放**：先读 `git status` 评估当前工作区状态，重放前必须向用户确认（已改动文件可能丢失）。restore（还原）归最后一步 report-restore，本步只 setup。

**宿主资产铺设（幂等，先于 ①；与 ② 的 setup 副作用无关，只覆盖同源内容）**：工作区根 `.claude/` 自备（清单见 references/host-deps.md） + `tools/`（pc-verify 工具链 PCV_ROOT 约定落工作区根，见 pc-verify SKILL 权威性声明）：

```bash
# （host_supply=off：宿主件由工作区自备，包内不携带，清单见 references/host-deps.md）
mkdir -p .claude/skills tools
for p in .claude/skills/pc-verify/SKILL.md project/traceability/mounts/scripts/pc_env_manager.py \
         project/traceability/mounts/scripts/fix_loop.py tools/pc-verify/pc_build_check.py; do
  [ -e "$p" ] || { echo "宿主依赖缺失（host_supply=off：工作区自备）: $p"; exit 1; }
done
```

**外部能力在位校验（ISS-032，先于 ②）**——本步**实际调用** `pc-env`（setup）与 `pc-verify`（编译门）。上述铺设后逐一校验 `<宿主 skills 根>/<能力名>/SKILL.md` 是否在位；**任一缺失即明确 BLOCK**（停在本步、不进修复、不写成功结论、不降级为通过），输出三要素：①**缺失能力名**（pc-env / pc-verify 中实际缺失者）②**期望安装位置** `<宿主 skills 根>/<能力名>/SKILL.md`（由宿主显式提供 skills 根后按名解析并校验存在，**禁止猜测路径**、禁止以本包位置或 cwd 拼装）③**获取途径**（联系维护人；或从产品线分支完整安装 yxspec 框架后重跑本阶段）。`mqtt-check` 不属本步调用范围，其缺件不影响本步。

工程路径 `{effective_path}` 取 `--path` 传入值，缺省取 ① JSON 的 `project_path`。

**① 入口判定**（旧编排 `gate_coding_verify.py --flow verify-pc --gate run` 的继承位；rc=2 停步）：

```bash
python3 project/traceability/mounts/scripts/build-pc-build-check.py --gate run --json
```

**② pc-env setup**（调宿主 `pc-env` skill，传 `platform`、`project_root={effective_path}`、`source_branch=origin/develop/platform/{platform}` 填入 win/linux）：
> submodule 当前分支通常不含 `develop/platform/{win|linux}` 本地引用，须用 `origin/` 远程引用 checkout（见 config 模板）。

**③ init run_state**（产物 `artifact.run_state`，即 `$PCDIR/.spawn/run_state.json`）：

```bash
T0=$(python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))")
python3 project/traceability/mounts/scripts/fix_loop.py --action init-run-state \
  --mode verify_fix --result-dir "$PCDIR/" --t-verify-start "$T0"
```

run_state 承载 `hard_cap`（默认 8，见 fix-loop 步 config）/`current_round`；用户授权后 `--action authorize-override --what hard_cap --override <N>`。

**④ 编译门 G0**（执行 `python3 tools/pc-verify/pc_build_check.py --platform {win|linux} --output-dir $PCDIR --json`，用法权威 = `pc-verify` SKILL.md；`output_dir` **必须显式传** `$PCDIR`，否则产物落 pc-verify 默认 legacy 目录与批次错位）：

| BUILD_RC | 动作 |
|----------|------|
| 0（passed） | G0 ✅ → 本步完成（衔接下一步） |
| 1（failed） | 编译错误 → 先按 error type 根因分组合并，再进 fix loop（failure_records 见 fix-loop 步规则） |
| 2（toolchain_error） | 环境问题 → 报告 + 停步（不进 fix） |

**ARM 残留清理（不计轮次）**——编译输出含 `unknown file type` → swe-coding-do 的 ARM `.o` 残留：`cd {effective_path} && make clean` 后重编。**仅首次切 PC 编译触发**；fix loop 重编为 PC 增量编译，不再 clean（rc 语义注释：ARM 残留重编不消耗 run_state.current_round）。错误文件在 `al/ osdrv/` → `out_of_pc_scope`；在 `app/ features/ common/` → 进 fix。

> 真正的 out_of_pc_scope / env_blocked 判定按 root cause 类型（非文件位置），判定表见命令级共享规则 `project/traceability/mounts/rules/scope-classify-pc.md`。编译判定快照落 `runtime.gate_snapshot`（即 `$PCDIR/.spawn/build_gate.json`）（stats：build_rc / error_groups / arm_residue_cleaned）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/.spawn/run_state.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify-pc \
  --node pc-build --outputs "$PCDIR/.spawn/run_state.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify-pc \
  --node pc-build --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
