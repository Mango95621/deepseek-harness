<!-- 占位符映射表（project-bootstrap Phase 1 填充，全部来自机制画像）：
  {{PROJECT_NAME}}      项目名
  {{MID_DEF_HEADERS}}   模块 ID 定义头文件列表（ID→中文名解析与 DDD 约束引用）
  {{FEATURE_CONFIGS}}   特性开关文件列表（判定产品实际启用进程）
  {{SAME_NAME_RULE}}    同名进程互斥规则（无则删 3.3 引用）
  {{GROUP_TABLE}}       分组表（按 Phase 0 扫描产物构建，见分组原则）
  {{OUT_DIR}}           SRS 输出目录（默认 doc/srs/）
  {{SPEC_ID_DEFAULT}}   默认文档编号
  {{COMMIT_RULE}}       提交规则（仓库/前缀/中文描述）
  {{TRACE_SEMANTICS}}   "实现追溯"三要素语义（如 进程/模块ID/源文件）
  {{BOUNDARY_SOURCE}}   §2.1 逆推路径的进程边界权威源描述
  {{IF_EVIDENCE}}       §2.1 逆推路径的接口证据源描述
  {{SCAN_OUTPUT}}       Phase 0 扫描脚本的实际产出说明
  {{PLATFORM_CONF}}     平台/产品配置文件（骨架变量填充用）
  {{SRC_ROOT}}          源码根（trunk 同类物；模块目录定位用）
  {{KEEP_WHITELIST}}    keep_whitelist 描述（该项目的电源/安全核心类模块，boundary_rules.json 中体现）
-->

---
name: code-to-srs
description: |
  从 {{PROJECT_NAME}} 现有业务代码实现逆向推导生成 SW-SRS 软件需求规格说明书（ASPICE SWE.1）。
  当用户要求"代码反推需求"、"从代码逆推 sw-srs"、"逆向生成软件需求规格"、"从实现生成 SRS"、
  "整理现有功能的需求文档"时触发。按进程分组，经盲派发（spawn-file + sha256）滑窗并发 ≤5 个
  子 agent 推导，mailbox 收口。仅生成 SW-SRS。
---

# 从代码逆推 SW-SRS 软件需求规格说明书

## 1. 适用场景

{{PROJECT_NAME}} 代码库已有完整实现，反向推导符合 ASPICE SWE.1 的软件需求规格书（SW-SRS）：
功能需求（FUN）、接口需求（IF）、约束、追溯矩阵、统计。只生成 SW-SRS。

## 2. 核心原则

### 2.1 逆推路径

```
{{BOUNDARY_SOURCE:进程边界权威源，按画像形态（order 表/注册序列/链接边界）}} → 模块源码 → {{IF_EVIDENCE:接口证据源（消息定义/共享属性/协议报文/导出 API）}}
    ↓ 提炼
SW-SRS（FUN + IF，15 字段，实现追溯 = {{TRACE_SEMANTICS}}）
```

需求是"代码已实现行为的规范化描述"。代码里没有的不写，语义不明的进 TBD。

### 2.2 ID 体系

```
Worker 阶段: D{组号}-SWR-FUN-T{序号} / D{组号}-SWR-IF-T{序号}
merge 阶段:  {{SPEC_ID_DEFAULT}}-SWR-{CAT}-{SEQ:4}
```

### 2.3 模板驱动 + 证据强制

- 章节结构严格按 `references/sw-srs.md.tpl`（8 章），不可缺漏。
- 「需求来源」必须是可 grep 复现的代码证据（文件:行号+函数名）；处理规则中每个常量写实际值+宏名。
- 字段挖掘方法见 `references/field-mining-guide.md`。

### 2.4 并发编排

按进程组派发 `general-purpose` 子 agent：滑窗并发 ≤5、盲派发（渲染产物全文不进主会话）、
mailbox 完成信号（decision.json 落盘）、watchdog 超时收口、断点续传（详见 §3 Phase 3）。

### 2.5 需求边界判定（A~F 类排除，规则单点：`references/boundary_rules.json`）

**「代码中可观察的行为」≠「产品需求」。** 平台机制/内部中间件/测试支撑是实现决策（SW-ARCH/DDD 范畴），不立 SWR 条目。规则权威在 `references/boundary_rules.json`（改规则只改该文件），三层执行：

| 层 | 执行点 | 动作 |
|----|--------|------|
| L1 分组排除 | Phase 1 生成 params.json | 边界类模块不进 modules 清单（平台机制组不建、中间件/测试模块剔除）；keep_whitelist（{{KEEP_WHITELIST}}）强制保留随宿主入组 |
| L2 提炼排除 | worker prompt 硬性约束 R1~R5 | 已入组模块中的机制行为/装配编排/骨架桩不立条目；拿不准 → decision.json `borderline` 数组上报，merge 裁决 |
| L3 merge 校验 | Phase 4 第 1 步 + `collect_check.py --check boundary` | 按 judge_order 输出 drop/to_tbd/merge_hint 候选清单（`.spawn/boundary_report.json`），controller 复核后执行 |

类别：A 平台机制（drop，压缩为 §3.1 全局约束 ≤10 行）｜B 内部中间件（drop，效果并入使用方「前置条件」）｜C 文件/日志设施（drop）｜D 测试调试（drop）｜E 骨架桩（to_tbd：迁 §7「规划中能力」）｜F 同构接口族（merge_hint：>阈值条同构通道归并 1~2 条）。

**keep_whitelist 优先级最高**，任何 scope 下保留。scope 矩阵：`business`（缺省，A~F 全排除）/ `business+platform`（保留 A）/ `full`（全保留，仅资产盘点）。

## 3. 执行流程

### 目录约定

```
BDIR  = {{OUT_DIR}}                    # 输出目录 = 批次目录
OUT   = $BDIR/sw-srs.md
SPAWN = $BDIR/.spawn/                  # 邮箱目录（草稿不入库）
  ├── G{NN}.params.json / dispatch/srs-worker-G{NN}.md
  ├── G{NN}.fragment.md / G{NN}.decision.json
  └── worker_runtime.jsonl / worker_timeouts.jsonl
```

### Phase 0: 代码全景探测

```bash
mkdir -p {{OUT_DIR}}/.spawn
bash .agents/skills/code-to-srs/scripts/scan_processes.sh > {{OUT_DIR}}/.spawn/process_scan.md
```

脚本提取每进程的：{{SCAN_OUTPUT:按画像写实际产出（入口/进程名/模块注册表/链接库/开关）}}。
人工补充：① 读 {{FEATURE_CONFIGS}} 判定当前产品实际启用进程（{{SAME_NAME_RULE}}）；
② 为每个业务模块定位源码目录（{{SRC_ROOT}}/modules/<名>/ 同类路径）并统计行数；
③ 模块 ID → 中文名/说明解析以 {{MID_DEF_HEADERS}} 为唯一权威（扫描脚本与 DDD 均引用）。

### Phase 1: 分组策略 + params.json 落盘

分组原则（**先过 §2.5 边界 L1 层**，`--scope business` 缺省）：边界类模块不进 modules 清单（平台机制模块不建组；中间件/测试调试模块剔除）；keep_whitelist（电源/安全核心类）随宿主进程入组；被排除的平台机制由 Phase 2 骨架 §3.1 全局约束段（≤10 行）承载，业务条目「前置条件」引用——取代旧"平台组先行"串行约束（`business+platform`/`full` 时才建平台组且串行先行）。业务进程每 1~2 个一组；每组头文件 ≤2000 行；大模块（>1500 行）单独成组；测试/工具类默认排除；总组数 6~12。

{{GROUP_TABLE}}

每组落盘 params.json（worker 权威数据源）并校验：

```bash
python3 .agents/skills/code-to-srs/scripts/collect_check.py --check params \
    --params-file {{OUT_DIR}}/.spawn/G03.params.json
```

params.json 字段：group_id / group_name / spec_id / scope / fun_section / if_section / temp_id_prefix /
processes[{name, main, modules[{id, cn_name, src_dir, est_lines}]}]。

### Phase 2: 文档骨架初始化

复制 `references/sw-srs.md.tpl` 到 `$OUT`；填骨架变量（{{PLATFORM_CONF}}、日期、范围等）；
§2.2 功能域表 + §4/§5 子节标题与 params.json 一致；不放每组追加标记（Phase 4 从 fragment 插入）。

### Phase 3: 逐组推导（滑窗盲派发）

**状态机**：pending（组号升序）/ in_flight（≤5）/ done；完成信号 = `$SPAWN/G{NN}.decision.json` 落盘。
**顺序约束**：`business` scope（缺省）无平台组，直接业务组滑窗（平台语义由骨架 §3.1 全局约束承载）；`business+platform`/`full` 时平台组逐个派发（并发=1）先完成，业务组再开滑窗。

#### 3.1 渲染（锚点 = 含花括号完整占位符串；--require 缺失 rc=3 拒绝派发）

```bash
SKILL=.agents/skills/code-to-srs
DISPATCH="$SPAWN/dispatch/srs-worker-G03.md"; mkdir -p "$SPAWN/dispatch"
python3 "$SKILL/scripts/render_prompt.py" --prompt "$SKILL/prompts/srs-worker-prompt.md" \
  --map '{group_id}=G03' --map '{group_name}=…' --map "{spawn_dir}=$SPAWN" \
  --map "{template_file}=$PWD/$SKILL/references/sw-srs.md.tpl" \
  --map "{mining_guide}=$PWD/$SKILL/references/field-mining-guide.md" \
  --map '{epoch}=<int(time.time())>' \
  --require '{group_id}' --require '{group_name}' --require '{spawn_dir}' \
  --require '{template_file}' --require '{mining_guide}' --require '{epoch}' \
  > "$DISPATCH"
PROMPT_SHA256=$(sha256sum "$DISPATCH" | cut -d" " -f1)   # 主会话禁止 Read 渲染产物全文
```

#### 3.2 打点 + 3.3 派发（payload ~1KB，spawn-file 通道；inline 仅 ≲4KB 且并发=1）

```
Agent(subagent_type="general-purpose", description="srs G03 …", run_in_background=true, prompt=YAML):
  worker_role: srs-worker
  prompt_path: <SKILL>/prompts/srs-worker-prompt.md     # 未渲染原件，worker 禁读
  prompt_file: <$SPAWN/dispatch/srs-worker-G03.md 绝对路径>
  prompt_sha256: <PROMPT_SHA256>                        # worker 首个动作 Read+核对
  workspace_root / spawn_dir / group_id / attempt: 1
  run_parameters: 见 params.json（worker 自行 Read）
  output_contract: fragment（FRAGMENT 分节标记）+ decision（status/计数/tbd）+ 瘦回报
```

打点：spawn 前 `{"group_id","start_ts","status":"spawning"}` 追加 runtime 与 timeouts 两个 jsonl。
重派：渲染 {epoch} 复用首次值（同 sha256）；timeouts 追加新行（watchdog 重置）。

#### 3.4 滑窗循环与收口四关

```
取 ≤5 成批 → 逐组【渲染→打点→后台 spawn】→ 轮询（decision.json 落盘 或 agent 终止）
→ 四关收口 → 补位直至 pending 空
```

```bash
python3 $SKILL/scripts/collect_check.py --check watchdog  --group-id G03 --spawn-dir "$SPAWN" --timeout 1800  # rc=1 超时→failed
python3 $SKILL/scripts/collect_check.py --check decision  --group-id G03 --spawn-dir "$SPAWN"                 # rc=1/2→failed
python3 $SKILL/scripts/collect_check.py --check fragment  --group-id G03 --spawn-dir "$SPAWN"                 # rc=1/3→failed
# 关4：status==done 且计数>0 → done；每组最多重派 1 次，二次失败保留 failed 零阻塞推进
```

#### 3.5 断点续传

重跑按产物存在性定位：decision+fragment 存在且四关过 = done 不重跑。

### Phase 4: 收尾（merge）

1. **边界过滤（L3 层，先于拼接）**：`collect_check.py --check boundary --swrs-file <拼接前中间态> --out-report $SPAWN/boundary_report.json`；controller 复核后执行——A~D 类剔除、E 类迁 §7「规划中能力（代码骨架）」、F 类按 merge_hint 归并同构 IF、borderline 逐条裁决（KEEP 须给理由）
2. fragment 机械拼接：FUN 块 → §4.x 子节后、IF 块 → §5.x 子节后，剥离分节标记
3. ID 重排：D{N}-…-T{x} → 正式 SEQ（连续唯一，被删编号不留空洞），更新交叉引用
4. 收尾章节：§3 约束（含 business scope 下平台机制全局约束段）、§6 RTM（SWR→{{TRACE_SEMANTICS}}→代码证据）、§7 TBD（合并各组 decision 的 tbd + E 类骨架登记 + borderline 裁决记录）、§8 统计
5. 清理校验：`grep -c '<!-- '` = 0、`grep -c 'FRAGMENT'` = 0、`grep -c 'D[0-9]*-SWR'` = 0

### Phase 5: 提交

{{COMMIT_RULE}}；`$SPAWN/` 草稿不入库（确认 .gitignore）。

## 4. 失败与停止

| 触发 | 动作 |
|------|------|
| render rc=3 | 补锚点重渲染 |
| prompt_hash_mismatch / watchdog 超时 / decision 未落盘或 schema 不合 / fragment 空或标记不全 | failed + attempt+1 重派一次（可上调 --timeout 或拆组） |
| worker blocked | 保留进报告（上下文不足/需产品决策，不猜测） |
| 二次失败 | 保留 failed 零阻塞推进 |
| 全部 failed | 停止，首查单元粒度过大 |

## 5. 质量检查清单

- [ ] 章节与模板一致（8 章）；每个启用进程的业务模块（**扣除 boundary_rules.json 排除类**）至少 1 条 FUN
- [ ] 每个对外消息/属性/导出 API（扣除排除类与 merge_hint 归并族成员）至少 1 条 IF
- [ ] **边界零泄漏**：`--check boundary` 复跑 drop/to_tbd 候选为 0；keep_whitelist 条目均在
- [ ] 每条 SWR 15 字段完整 + 实现追溯三要素 + 抽查数值可 grep 复现
- [ ] RTM 全覆盖；§8 统计与条目数一致；全组 done
- [ ] 三条 grep 归零（注释标记、FRAGMENT、D[0-9]*-SWR）；TBD 全收拢 §7

## 6. 输入参数

| 参数 | 缺省 |
|------|------|
| --spec-id | {{SPEC_ID_DEFAULT}} |
| --scope | `business`（A~F 类边界排除，规则见 references/boundary_rules.json；`business+platform` 保留平台机制；`full` 全量） |
| --out | {{OUT_DIR}}/sw-srs.md |
| --processes | 当前产品启用进程（排除测试/工具类） |
| --concurrency | 5 |
| --timeout | 1800 |
