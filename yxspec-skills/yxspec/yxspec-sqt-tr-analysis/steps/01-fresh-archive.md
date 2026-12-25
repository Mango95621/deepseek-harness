
> **本步原则**：本步只做隔离归档（move 不 rm、不留原地副本），不做任何生成。红线（最高优先·防误归档）：严禁 move project/specs/prd/、project/inputs/parsed/、协议 references 等任何上游输入——归档清单白名单外一律拒绝（宁可不 fresh 不可误归档）。归档后全流程禁读 project/.fresh-archive/，禁 git show <ref>:<path> / git log -p / git stash 捞历史版本产物当输入（旧产物已 move 出工作区，不许再从归档区或 git 找回）；质量门一个不降。scope 精确：--domain=<fd> → sqt-tr-func-{fd}-*.md；--top=FUNC → 全部 sqt-tr-func-*.md；--top=NFR → sqt-tr-nfr-*.md；--top=IF → sqt-tr-if-*.md；--all → 三类全部。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tr-analysis --node fresh-archive \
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

**策略：archive（--fresh 先破后立条件归档）** —— 判定主体是主 agent：本轮用户是否显式请求了 fresh 全新重刷，以及本轮 scope（`--domain=<fd>` / `--top=FUNC|NFR|IF` / `--all`，缺省 = --all）。**无 fresh 请求 → 本步自跳**（零产物零写入，幂等，直接 `--next`）；有 fresh 请求 → 按下面 Step A 执行，Step B 红线随后续全流程生效。

**Step A — 先破·隔离归档**（一条 bash 备料 + 一条 run.py，零生成动作）：

> **scope 必须精确**：`--all` 用 `sqt-tr-func-*.md,sqt-tr-nfr-*.md,sqt-tr-if-*.md`；`--top=FUNC`/`NFR`/`IF` 分别用 `sqt-tr-func-*.md` / `sqt-tr-nfr-*.md` / `sqt-tr-if-*.md`；`--domain=<fd>` 用 `sqt-tr-func-{fd}-*.md`（`{fd}` 替换为本轮域短码，如 `sqt-tr-func-daq-*.md`）。**禁止恒传 `whitelist_all`**——否则 `--top=NFR` 会把 FUNC/IF 文件一并归档，违背「scope 外不动」。

```bash
RUN_ID="fresh-$(date +%Y%m%d-%H%M%S)"
mkdir -p "project/.fresh-archive/$RUN_ID"
python3 project/traceability/mounts/scripts/guard.py --specs-tr-dir project/specs/sqt-tr \
  --archive-root project/.fresh-archive --run-id "$RUN_ID" \
  --patterns "sqt-tr-func-*.md,sqt-tr-nfr-*.md,sqt-tr-if-*.md" --protected-dirs "project/specs/prd,project/inputs,project/specs/protocols,steps" \
  --gitignore .gitignore --json
```

guard 做三件事（rc≠0 停步）：

1. **归档清单校验（两条红线，任一命中即整体拒绝、零移动）**：① **包含性**——每个候选 resolve 后必须仍在本阶段产物目录 `project/specs/sqt-tr` 内，越界（如 `--patterns "../prd/*.md"`）一律拒绝；② **显式保护清单** `project/specs/prd,project/inputs,project/specs/protocols,steps`（`project/specs/prd`、`project/inputs`、`project/specs/protocols`、`steps`＝协议解析能力 `*-parser/references/` 所在树）命中即拒绝。scope 精确见上方 scope 段；`sqt-tr-func-*.md,sqt-tr-nfr-*.md,sqt-tr-if-*.md` 只服务 `--all`。
2. **隔离移动**：命中文件按**相对目录结构** mv 进 `project/.fresh-archive/<RUN_ID>/`（叶子改名 `<stem>.OLD.md`；不 rm、不留原地副本、不留 `.bak` 原地）。move 后工作目录里这些文件消失——后续步读不到历史即无从复用，但归档区随时可还原（后悔药）。
3. **隔离区不可见保证**：检查 `.gitignore` 含 `project/.fresh-archive`，缺失则追加一行（归档区不进版本库；本阶段反向对账 / 覆盖率扫描必须排除 `project/.fresh-archive`）。

**Step B — 后立·全新生成（红线，随本步生效、后续各步持续遵守）**：

- 唯一输入 = 当前 PRD 三源 + 客户原始协议文档 + 当前模板（`project/traceability/mounts/templates` 下 `sqt-tr-func/nfr/if.md.tpl`）+ SQT-TP 框架（若有）。过程文件（gate 判定留痕等）随本步全新重写，不继承旧内容。
- **禁读 `project/.fresh-archive/` 归档区**；**禁 `git show <ref>:<path>` / `git log -p` / `git stash` 捞历史版本产物当输入**（旧产物已 move 出工作区，不许再从归档区或 git 找回）。
- 质量门一个不降：质量诊断（FUNC 五维 / NFR 量化+8 子类 / IF cmd_id 完备性）+ 覆盖率门控（量化覆盖率 ≥90% / IF cmd_id 完备性 100%）照常执行。

> 幂等：无 fresh 请求自跳；归档区已存在同名 RUN_ID 时 guard 拒绝重入（先清点再建）。run_id 仅用于归档目录命名（`project/.fresh-archive/fresh-*/sqt-tr-*.OLD.md` 可清点批次），不写入任何产物、不透传下游、无收尾校验。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tr-analysis \
  --node fresh-archive --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
