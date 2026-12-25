
> **本步原则**：docgen 前置断言（contract 步 if_contract_assert 语义）rc=0 才可生成；gen_sw_arch 只接受单一 --baseline-sw-arch（禁直接传 glob，多候选先 ls|sort|tail -1 解析）；结构校验 FAIL 走 --lenient partial 降级 + UF 不硬停，三方一致性/布局检查失败走半保留零阻塞（标 partial + UF + continue）；机械检测逻辑禁修改，--lenient 仅切退出码。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch --node docgen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/mod-swr-mapping.json $EX/sw-arch-framework-preview.md $EX/sw-arch-mapping-review.md $EX/baseline-modules.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：generate（架构文档族生成 + 一致性校验）** —— 双冻结门禁 → sw-arch-{spec}.md → if-contract →
modules 三件套 → 三方一致性 + 分层兜底 + 布局检查。flag 语义（glob 单文件化 / --lenient / rc 含义 /
无基线降级）见 `project/traceability/mounts/rules/docgen-flags.md`；三方一致性门 + 收尾 UF 桶见
`project/traceability/mounts/rules/consistency-gates.md`。

**① 前置门禁 + 备料**（确定性脚本，rc≠0 停步——含旧 gate_arch --gate docgen 双冻结判定）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/docgen-generate.py --mode entry --mapping $EX/mod-swr-mapping.json \
  --preview $EX/sw-arch-framework-preview.md --spec-config project/config/yxspec.json
python3 .agents/skills/yxspec-swe-arch/scripts/docgen-generate.py --mode context --mapping $EX/mod-swr-mapping.json \
  --preview $EX/sw-arch-framework-preview.md --spec-config project/config/yxspec.json --json
```

`context` 输出 spec_id 与 impl 负载聚合（`--json` 抄进步指标台账）；本步产物文件名以该 spec_id 派生
（`sw-arch-<spec_id>-<track>.md`，落 `project/specs/sw-arch/<track>/`）。基线 SW-ARCH 单文件解析 **按轨取**（双轨：MCU 轨取 MCU 侧基线、MPU 轨取 SOC 侧基线——注意 **SOC=MPU 命名**）：
1. 首选配置路径 `project/inputs/baselines/基线产品软件架构详设docs/SW-ARCH-*.md` 经 `ls -1 … | sort | tail -1` 取字典序末位；
2. 首选路径无命中 → 兜底 **Glob 发现** `project/inputs/baselines/**/SW-ARCH-*.md`，按**全路径字典序末位**取确定性唯一候选；
3. **轨绑定**：命中多份时按轨挑——`$TRACK=mcu` → 文件名含 `-MCU`（如 `SW-ARCH-<project>-MCU.md`）；`$TRACK=mpu` → 文件名含 `-SOC`（如 `SW-ARCH-<project>-SOC.md`，SOC 即 MPU 侧）；该轨无专属基线 → 回退综合 `SW-ARCH-<project>.md`；均无 → 无基线降级。**glob 单文件化：生成器只接受单一 `--baseline-sw-arch`，禁止直接传 glob**。
4. 两段皆空 → 无基线：跳过基线继承 + UF(`baseline_sw_arch_missing`) + 不传该参。

**② 生成 sw-arch-{spec_id}-{track}.md**（vendored 生成器，§1~§9 含 cross_module_contract → §7/§8）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/gen_sw_arch.py \
  --mapping $EX/mod-swr-mapping.json --baseline-modules $EX/baseline-modules.json \
  --track "$TRACK" \
  [--baseline-sw-arch <单文件>] --mandatory-constraints project/design/arch-constraints-$TRACK.md \
  --spec <spec_id> \
  --out $ARCH --lenient
```

rc=0 结构校验 ALL PASS；rc=2 partial（--lenient，标 `validation.status=partial` +
UF(`structure_check_partial`) + continue）；其他 rc → UF + continue（不硬停）。机械检测逻辑（章节重复 /
基线泄漏 / Mermaid 语法 / 模块表格行数）禁修改，`--lenient` 仅切退出码。

**③ 生成 SWE.3 输入契约**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/docgen_generate_scan_arch.py arch-if-contract-build \
  --sw-arch $ARCH \
  --mapping $EX/mod-swr-mapping.json \
  --framework-preview $EX/sw-arch-framework-preview.md \
  --out $EX/sw-arch-if-contract.json --spec-id <spec_id> --confirmed-at "$CONFIRMED_AT" --pretty
```

落点 `project/inputs/extracted/swe-arch/sw-arch-if-contract.json`；`confirmed_at` 用 freeze 步盖章回显值（同源同一次，缺省占位兜底
UF(`confirmed_at_missing_placeholder`)）。

**④ 生成 sw-arch-modules.json（勿漏）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/docgen_generate_scan_arch.py list-modules \
  $ARCH \
  --module-action all --spec <spec_id> --mapping $EX/mod-swr-mapping.json \
  --out $EX/sw-arch-modules.json --pretty
```

⚠ `arch_file` 是**位置参数**（非 `--sw-arch`，传错 rc=2）；`--module-action all` 输出**全量**模块清单
（默认 new,evolve 子集会致下游 module_set 对账 fail），落 `project/inputs/extracted/swe-arch/sw-arch-modules.json`。
单源 = `project/inputs/extracted/swe-arch/mod-swr-mapping.json` 的 `module_catalog`（§6 表由 `gen_sw_arch.py` 从该 catalog 机械渲染，
二者同源）；`module_catalog[*].quality_decisions.C5.answer=是` 作协议信号，使命令码 token 正则漏判的协议模块
仍标 mixed。

**④b 双轨一致性门禁（arch-consistency V2.19，阻塞）**：④ 生成的 sw-arch-modules.json 与 ② 生成的架构文档须与映射/契约三方一致（越侧 SWR 已跳过、展示规则、职责三方一致、§6/§9 计数、SRS 标记对齐）。任一 FAIL → 停步，不得带病进入 ⑤。

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
[ -n "$TRACK" ] || { echo "gate: track_current 缺失"; exit 1; }
EX="project/inputs/extracted/swe-arch/$TRACK"
ARCH="project/specs/sw-arch/$TRACK/sw-arch-<spec_id>-$TRACK.md"
SRS="project/specs/sw-srs/$TRACK/sw-srs-<spec_id>-$TRACK.md"
python3 .agents/skills/yxspec-swe-arch/scripts/arch_consistency_gate.py --track "$TRACK" \
  --ex "$EX" --srs "$SRS" --arch "$ARCH" \
  --out project/traceability/swe-arch/arch-consistency-$TRACK.json
```

rc=0 → 继续 ⑤；rc=1 → 按 `fail[*].rule` 分诊：C1/C2/C3 回 01-mapping，C4/C5 回 ④，C6 回 ②，C7 回 04-contract（冻结）。

**⑤ 三方一致性校验（ARCH-B14 半保留零阻塞）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/docgen_generate_scan_arch.py arch-if-consistency-check \
  --contract $EX/sw-arch-if-contract.json --modules $EX/sw-arch-modules.json \
  --mapping $EX/mod-swr-mapping.json --pretty
```

核对 `project/inputs/extracted/swe-arch/sw-arch-if-contract.json` / `project/inputs/extracted/swe-arch/sw-arch-modules.json` / `project/inputs/extracted/swe-arch/mod-swr-mapping.json` 的
module_id 集合一致 + freeze.confirmed=true；失败（rc≠0）→ UF(`consistency_freeze_drift`，evidence=三方对账
差集) + contract 标 `consistency.status=partial` + continue（不硬停，提示用户修正后重跑下游命令）。

**⑥ 结构校验 + 布局检查 + 分层兜底（零阻塞 · ARCH-B13）**：结构卫生由 ② 的 `gen_sw_arch.py` 自带机械校验
承担（rc=0 ALL PASS / rc=2 partial，机械检测章节重复 / 基线泄漏 / Mermaid 语法 / 模块表格行数），rc≠0 →
UF(`post_arch_layout_fail` / `structure_check_partial`) + continue（pre 阶段门禁属 mapping 步 ①，此处仅
卫生检查）：

```bash
python3 .agents/skills/yxspec-swe-arch/scripts/docgen_generate_scan_arch.py layout-check \
  --spec <spec_id> --phase post-arch --strict --pretty
```

rc≠0 → UF(`post_arch_layout_fail`) + continue。分层兜底复用 contract 步 `--mode layer`（生成器层 ARCH-R1
不再命中的二次保险），通过后在 `sw-arch-<spec_id>.md` 末尾追加「ARCH-R1 分层约束检查通过（0 处违规）+
验证时间」。

**⑦ 交付（本步完成前置）**：`project/specs/sw-arch/sw-arch-<spec_id>.md` +
`project/inputs/extracted/swe-arch/sw-arch-if-contract.json` + `project/inputs/extracted/swe-arch/sw-arch-modules.json` 三件齐备；preview/review 已冻结；mapping
校验通过。交付前对照**需求侧隐性需求 + 项目固定架构约束源**做符合性核对（均为「存在才做、缺失跳过零阻塞」——mapping 步 gate UF 同口径：软件级隐性需求 UF(`implicit_swr_srs_missing`)、架构约束 UF(`arch_constraints_missing`)）：**软件级隐性需求 `project/inputs/baselines/<track>-implicit-swr_srs.md`** + `project/design/arch-constraints-<track>.md` + `project/design/ai-friendly-arch-<track>.md`
（按本次承接轨取用 `mcu-`/`mpu-` 份），隐性需求落位由下方机械门判定；主会话另核对 `sw-arch-<spec_id>.md` 的架构约束关键裁决（分层归属/模块拆分/命名契约/接入点改造），
**隐性需求承载章节（机械，硬门）**：文档存在时，先把台账渲染进架构文档（标记块幂等替换），再硬校验每条承载都已落位：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
DOC="project/inputs/baselines/${TRACK}-implicit-swr_srs.md"
IC=".agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py"
[ -e "$DOC" ] && python3 $IC render --track "$TRACK" --mapping $EX/mod-swr-mapping.json --into "$ARCH" \
  && python3 $IC validate --doc "$DOC" --track "$TRACK" --mapping $EX/mod-swr-mapping.json --arch-doc "$ARCH" --require-complete
```

rc≠0 **硬停**：台账有未承载条目，或某条承载未出现在架构文档中（不再记 UF 零阻塞）。章节由台账渲染，禁止手改。

主会话仍逐项核对架构约束关键裁决（分层归属/模块拆分/命名契约/接入点改造）；架构约束偏离项记 UF(`arch_constraint_violation`)，进本步指标台账并在
preview/review 清单同步登记。收尾 UF 候选按 `project/traceability/mounts/rules/consistency-gates.md`「收尾 UF 桶」汇总进本步指标台账；
命令级收口（session/integrity/git 提交）归 master 台账，不在本步。

> 幂等：三件产物齐备且 ① rc=0 → 重入自跳（强制重生成删产物后重跑）；mapping/preview 变更 → 全部重算。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in project/specs/sw-arch $EX/sw-arch-if-contract.json $EX/sw-arch-modules.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch \
  --node docgen --outputs "project/specs/sw-arch $EX/sw-arch-if-contract.json $EX/sw-arch-modules.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch \
  --node docgen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
