
> **本步原则**：分组推导规则资产化（本步 layer-derive 策略 references/rules/grouping-rules.md）不是自由发挥——L1=共享接口的同层模块对、L2=跨子系统信号流、L3=app_main.c 装配序列推导的端到端业务链，逐条标注被测接口与理由；范围严控：只保留 sandbox 实际 cherry-pick 进来的模块涉及的接口（meta.pick_log 交叉核对），未入沙盒的模块一律不建分组。⏸ 确认是本步完成前置——提案展示（L1/L2/L3 计数 + 分组表）后用户 [Y] 确认 / [E] 编辑后重新确认 / [A] 中止，确认前不得 --next；[E] 改的是提案文件本体，改完重跑本步确认。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node grouping \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-arch project/specs/sw-arch/sw-if project/source/app_src/app/app_main.c project/tasks/.it-sandbox-meta.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：layer-derive（L1/L2/L3 集成分组推导 + 确认）** —— ① 确定性提取（机械）→ ② 分组推导（语义，按规则）→ ③ 提案落盘 + 确认（人工）。

**① 确定性提取**（一条命令；rc≠0 停步——issues 即缺料清单）：

```bash
python3 project/traceability/mounts/scripts/scan.py extract --sw-arch-glob "project/specs/sw-arch/**/sw-arch-*.md" \
  --sw-if-globs "project/specs/sw-arch/sw-if/sw-if-*.md,project/specs/sw-arch/sw-if/sw-if-*-index.md" --meta-json project/tasks/.it-sandbox-meta.json \
  --out project/inputs/extracted/swe-it/derive-inventory.json --json
```

产出**范围接口映射**（2.1 读 sw-arch-*.md 提取模块列表/层级结构/子系统划分 + 2.2 读 sw-if-*-index.md / sw-if-mod-*.md 提取接口 ID 与模块映射 + 2.3 按 `project/tasks/.it-sandbox-meta.json` `pick_log` 过滤本轮沙盒范围）。范围严控：**只保留实际 cherry-pick 进来的模块涉及的接口**——未入沙盒的模块不建分组。

**② 分组推导**（LLM 判定，规则唯一口径 = `project/traceability/mounts/rules/grouping-rules.md`——旧文 2.4 资产化）：

- **L1 模块级**——同层模块间接口：找到共享接口的同层模块对 → 生成 L1-001, L1-002, …
- **L2 子系统级**——跨层/跨子系统通信：识别跨子系统信号流 → 生成 L2-001, L2-002, …
- **L3 系统级**——系统级端到端：从 app_main.c 装配序列推导完整业务链 → 生成 L3-001, …

逐分组写推导证据 `project/inputs/extracted/swe-it/derive-L{N}.yaml`（level / group_name / participating_modules / covered_interfaces / reason 逐字段给来源：接口 ID 必须命中 ①底稿，理由写依赖/信号流/业务链本质）。规则之外不物化分组——证据不足的候选进提案「未分组候选」小节并写明缺什么，禁止臆造接口补齐。

**③ 提案落盘 + 确认**（机械校验 + 人工裁决；rc≠0 = 分组表不合规，先修证据再 merge）：

```bash
python3 project/traceability/mounts/scripts/scan.py merge --inventory project/inputs/extracted/swe-it/derive-inventory.json \
  --derive-glob "project/inputs/extracted/swe-it/derive-*.yaml" --out project/inputs/extracted/swe-it/it-grouping-proposal.md \
  --levels "L1,L2,L3" --id-seq-width 3 \
  --proposal-columns "group_id,level,group_name,参与模块,被测接口,理由" --json
```

`project/inputs/extracted/swe-it/it-grouping-proposal.md` 提案表（列 = `group_id,level,group_name,参与模块,被测接口,理由`，旧文 2.5 逐字）：

| group_id | level | group_name | 参与模块 | 被测接口 | 理由 |
|----------|-------|-----------|----------|----------|------|
| L1-001 | L1 | signal_flow_led_power | MOD-015, MOD-020 | IF-LED-001, IF-POWER-003 | LED 状态依赖电源事件 |

**向用户展示并等待确认**（旧文 2.6 框图逐字；确认前不得 `--next`）：

```text
本次将生成以下集成测试分组（共 N 个）：
  L1（模块级）: N1 个
  L2（子系统级）: N2 个
  L3（系统级）: N3 个
[Y] 确认执行
[E] 编辑分组提案后重新确认
[A] 中止
```

- **[Y]** → 本步完成（提案内容锁定），`--next` 进入 brief-pack
- **[E]** → 用户编辑 `project/inputs/extracted/swe-it/it-grouping-proposal.md` 本体（增删行/改参与模块与接口），然后**重跑本步**（③ merge 重新校验落盘）再确认
- **[A]** → 中止本命令（记台账，不产出下游任何产物）

> 幂等：①②证据文件重跑覆盖再生；提案已确认后重入本步 = 重新确认（提案是人工裁决物，机器不代裁）。下游（brief-pack / spawn-it-workers）以 `project/inputs/extracted/swe-it/it-grouping-proposal.md` 为唯一分组事实源。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/swe-it; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node grouping --outputs "project/inputs/extracted/swe-it" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node grouping --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
