
> **本步原则**：追溯以 SWR 为唯一主锚，trace 缺席只保留 SWR 一层、SWR 缺席（无 SW-SRS 或清单为空）降级为仅列 git log + 报告警告节——降级不报错、不停步。UT 或 IT 任一 FAIL → FAIL，均 N/A → 未覆盖，其余 PASS。首版（无 last-tag）用首版模板语义、迭代用迭代语义——两路同归一个报告，模板内由 REPORT_KIND/SECTION_2_TITLE 分支表达。报告正文不允许「余…/详见…」省略写法；报告与 changelog 计数一次算完落 changelog-facts，下游照抄不重算。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release-promote --node report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-srs project/traceability project/tests/reports project/tests/static project/traceability/invocations/swe-release-promote/promote.json project/traceability/invocations/swe-release-promote/build.json project/source/app_src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（7 项）"
```

**策略：three-layer（三层追溯 + 变更分类 + 报告落盘）** —— 主锚读取 → 上回链 → 下对账 → 变更分类 → 首版/迭代分支 → 模板填充落盘。

> **本步口径（源 Step 5「复用 swe-release 流程」）**：本步 = swe-release 发布流程的报告生成段在本命令下的同构实现；版本取数与报告目录段以阶段过渡凭据 `project/traceability/invocations/swe-release-promote/promote.json` 为准（本命令只调 stage，seq 归零 / release 去 seq 段）。

**① SWR 主锚**：取 `project/specs/sw-srs/sw-srs-*.md` 第一份，提取全部 `SWR-FUN-xxxx` / `SWR-PRF-xxxx` / `SWR-INT-xxxx`（ID + 类型 + 描述）。
**降级（源的失败行）**：无 SW-SRS 文件、或文件内 SWR 清单为空 → **不停步**，报告降级为「仅列 git log 不列需求」并在报告内加**警告节**写明缺失的 glob 与"未取到需求锚"。

**② 上回链（可降级）**：`project/traceability/trace-*.md` 存在则按 `PRD-REQ → SYS-REQ → SWR` 聚合；缺席只保留 SWR 一层（降级写进报告备注，不算失败——trace 由上游命令产出，可能尚未跑）。

**③ 下对账 + 静态**：遍历 `project/tests/reports/sw-ut-*.md` / `project/tests/reports/sw-it-*.md` 的「关联需求」列映射到各 SWR 的 UT/IT 状态；`project/tests/static/*/SESSION-REPORT.md` 取各会话结论。综合结论规则：UT 或 IT 任一 FAIL → **FAIL**；两者均 N/A → **未覆盖**；其余 → **PASS**。

**④ 变更分类（tag 区间）**：

```bash
LAST_TAG=$(YXSPEC_PROJECT_ROOT=. python3 project/traceability/mounts/scripts/version_state.py last-tag)
mkdir -p project/traceability/invocations/swe-release-promote
cd project/source/app_src
if [ -z "$LAST_TAG" ]; then
  git log -50 --format='%h|%ad|%s' --date=short > project/traceability/invocations/swe-release-promote/changes.txt
else
  git log "${LAST_TAG}..HEAD" --format='%h|%ad|%s' --date=short > project/traceability/invocations/swe-release-promote/changes.txt
fi
```

按 Conventional Commits + 老前缀双识别分类：Added = `feat:`/`feat(...)`/`Added:`/`platform:`；Fixed = `fix:`/`fix(...)`/`Fixed:`；Changed = `refactor:`/`chore:`/`Doc:`/`docs:`；Removed = `Remove:`/`remove:`/`revert:`；subject 含 `[portable]` → 独立「回流 main 的公共改动」栏。区间必须**全部 commit 已分类**（未命中四类的归 Changed 并在报告备注计数）。

**⑤ 首版/迭代判定**（两路同归一个报告，策略内分支不立判定步）：`LAST_TAG` 为空 = **首版**（`REPORT_KIND=首版`、`SECTION_2_TITLE=已实现功能清单（初始版本）`列全部 SWR、变更节标题「首次实现范围」直接列 git log 全量）；非空 = **迭代**（`REPORT_KIND=迭代版本`、`SECTION_2_TITLE=功能项验证清单`按需求+新增/变更/修复标志、`CHANGE_RANGE=<LAST_TAG>..HEAD`）。

**⑥ 报告落盘**：输出目录按目标 stage 分支（`{'alpha': 'beta', 'beta': 'beta', 'rc': 'rc', 'release': 'releases'}`：alpha/beta → `project/build/beta/`，rc → `project/build/rc/`，release → `project/build/releases/`——取 `project/traceability/invocations/swe-release-promote/promote.json` 的 `new_stage`），路径 `project/build/<stage_dir>/<FULL_VERSION>_<YYYYMMDD>/release-report.md`（FULL_VERSION 取 `project/traceability/invocations/swe-release-promote/build.json`）。按 `project/traceability/mounts/templates/release_report.md` 填全部双花括号占位符——文档信息（`APP_VERSION`/`STAGE` 取 promote_record 的 `to`/`new_stage`）/三层表格/变更四栏 + portable 栏/验证汇总/交付物 sha256（取 build_record）；交付物路径/工具名占位（`FIRMWARE_PACKAGE` / `FIRMWARE_OTA` / `PACK_TOOL` / `FLASH_TOOL`）取 cell config 同名键（产品现场值经 yxspec.json overrides 覆盖，为空 → 相应处写「待产品配置：<键名>」）。**报告正文不允许「余…」「详见…」省略写法**：所有需求项、变更项必须完整列出，条数过多可用每条一行简述。
一并写 `project/traceability/invocations/swe-release-promote/changelog-facts.json`（供 commit-tag-state 步直接照抄，不重新计算）：

```json
{"added": 0, "fixed": 0, "changed": 0, "removed": 0, "portable": 0, "change_range": "<LAST_TAG>..HEAD",
 "swr_total": 0, "swr_implemented": 0, "swr_pass": 0, "swr_fail": 0, "sys_total": 0, "sys_covered": 0,
 "prd_total": 0, "prd_covered": 0, "ut_verdict": "PASS|FAIL|N/A", "it_verdict": "PASS|FAIL|N/A",
 "static_verdict": "clean|dirty|N/A", "compare_link": "<远端 URL>/compare/<LAST_TAG>...<APP_VERSION_NEW>"}
```

（`compare_link` 的末 tag 取不到时写 changelog 模板可接受的降级文本；`ut/it/static` 三个结论同时供 commit-tag-state 的 state 事件 `gates` 字段用。）

**写盘纪律**：报告/changelog 按模板章节**分批写**——单次 Write ≤ 50 行，超出用 Edit 追加；单文件 ≥ 2000 行的输入按章节分片读取。
**静态件禁写运行上下文**：workspace / 版本号 / attempt 等运行上下文只落本轮运行记录（`project/traceability/invocations/swe-release-promote/`），**不得写进任何被引用的静态模板**。

> 幂等：同路径 `release-report.md` 已存在且 SWR 总数一致 → 本步自跳；需求/报告源更新后强制重生成需删该文件重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/build; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release-promote \
  --node report --outputs "project/build" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release-promote \
  --node report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
