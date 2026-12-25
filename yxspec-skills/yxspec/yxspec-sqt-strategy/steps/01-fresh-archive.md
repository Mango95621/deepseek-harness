
> **本步原则**：本步只做隔离归档（move 不 rm、不留原地副本），不做任何生成。红线（最高优先·防误归档）：project/specs/sqt-tp/ 下的 step_capability.md / stimulus_observation_map.md / peripheral_skill_capability_api.md 是跨阶段权威输入而非本阶段产物，严禁 move/改写；严禁触碰 project/specs/sqt-tr/、project/specs/sys/、project/inputs/。归档后全流程禁读 project/.fresh-archive/，禁 git show/log -p/stash 捞历史版本产物当输入（旧文件已 move 出工作区，不许再从归档区或 git 找回）；质量门一个不降。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-strategy --node fresh-archive \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：archive（--fresh 先破后立条件归档）** —— 判定主体是主 agent：本轮用户是否显式请求了 fresh 全新重刷。**无 fresh 请求 → 本步自跳**（零产物零写入，幂等，直接 `--next`）；有 fresh 请求 → 按下面 Step A 执行，Step B 红线随后续全流程生效。

**Step A — 先破·隔离归档**（一条 bash 备料 + 一条 run.py，零生成动作）：

```bash
RUN_ID="fresh-$(date +%Y%m%d-%H%M%S)"
python3 project/traceability/mounts/scripts/guard.py --specs-tp-dir project/specs/sqt-tp \
  --archive-root project/.fresh-archive --run-id "$RUN_ID" \
  --protected-files "step_capability.md,stimulus_observation_map.md,peripheral_skill_capability_api.md" --protected-dirs "project/specs/sqt-tr,project/specs/sys,project/inputs" \
  --gitignore .gitignore --json
```

归档目录由 guard 在全部校验通过后自建（拒绝路径零写入，不留空目录）。

guard 做三件事（rc≠0 停步）：

1. **mv 白名单校验**：只允许移动 `project/specs/sqt-tp/sqt-tp-*.md` 命中的 SQT-TP 主文件；三类拒绝（rc=1 停步，防误归档红线，宁可不 fresh 不可误归档）：① 归档源或归档落点落在 `project/specs/sqt-tr,project/specs/sys,project/inputs`（sqt-tr / sys / inputs）之内；② `step_capability.md,stimulus_observation_map.md,peripheral_skill_capability_api.md` 三份跨阶段权威输入（step_capability.md / stimulus_observation_map.md / peripheral_skill_capability_api.md）混进归档清单；③ 归档位已被同名 RUN_ID 占用。注意「在场 ≠ 被移」：三份权威输入与 SQT-TP 主文件同目录共存是常态，仅登记（`protected_hit`）不阻断，只有真会被移走才拒绝。
2. **隔离移动**：主文件 mv 进 `project/.fresh-archive/<RUN_ID>/sqt-tp-{spec_id}.OLD.md`（不 rm、不留原地副本；`.OLD.md` 命名便于新旧对照）。move 后工作区无此文件，后续步读不到历史即无从复用。
3. **隔离区不可见保证**：检查 `.gitignore` 含 `project/.fresh-archive`，缺失则追加一行（归档区不进版本库；本阶段对账/覆盖扫描必须排除该归档区）。

**Step B — 后立·全新生成（红线，随本步生效、后续各步持续遵守）**：

- 唯一输入 = 当前 PRD + 协议 references + SYS-ARCH + 当前模板（`project/traceability/mounts/templates/sqt-tp.md.tpl`）+ 外设能力/映射表三份权威输入。
- **禁读 `project/.fresh-archive/` 归档区**；**禁 `git show <ref>:<path>` / `git log -p` / `git stash` 捞历史版本产物当输入**（旧产物已 move 出工作区，不许再从归档区或 git 找回）。
- 质量门一个不降：测试层级全覆盖 / 方法匹配 / 范围完整 / 外设可落地 / 观察者视角强制照常执行。

> 幂等：无 fresh 请求自跳；归档区已存在同名 RUN_ID 时 guard 拒绝重入（先清点再建）。run_id 仅用于归档目录命名，不写入任何产物、不透传下游、无收尾校验。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-strategy \
  --node fresh-archive --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
