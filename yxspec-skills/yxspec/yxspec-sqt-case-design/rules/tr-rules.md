# TR 分组与提取规则（load-context · 旧 sqt-case-design Step 2 逐字收编）

> 本文件是 load-context 步 tr 槽的分组规则载体：三分法口径 / 功能域清单提取 / 验证点描述照搬 /
> IF 输入源纪律。常量取值域（三分法定义 / NFR 8 子类 / FD 短码格式）权威 = sqt-strategy 命令级
> `references/rules/sqt-constants.md` §0.1~§0.26（vendor 引用，本文件不内联复述）。

## R1 三分法分组口径（§0.1）

| 类别 | 扫描 glob | 分组产物 |
|---|---|---|
| FUNC | `sqt-tr-func-*.md` | `func_domains[]`：{name, tr_anchor, tr_id_range, tc_section_anchor, fd_code} |
| NFR | `sqt-tr-nfr-*.md` | 按 §0.2 八子类（PERF/ENV/COMPAT/SAFE/REL/USAB/REG/OTHER）分组条目 |
| IF | `sqt-tr-if-*.md` | 仅统计与追溯（verifies），不作生成输入源 |

- 归类已由上游 sqt-tr-analysis 完成（归类优先级 IF > NFR > FUNC）；本步按文件名前缀归组，不改判。

## R2 功能域清单提取（P0 防孤儿/简版根因）

1. 唯一来源 = `project/specs/sqt-tr/sqt-tr-func-*.md` 分文件集：
   - `fd_code` = 文件名 `{fd}` 段（2~5 字符大写，格式权威 §0.3）；
   - `name` = 分文件功能域标题（业务侧命名，AI 动态推导禁止硬编码）；
   - `tr_anchor` = 分文件 §4 测试需求条目表锚点；
   - `tr_id_range` = 表内 TR-FUNC ID 首尾（如 TR-FUNC-DAQ-001~TR-FUNC-DAQ-012）；
   - `tc_section_anchor` = SQT-TP §11.3 功能域映射表对应行的 TC 分文件锚点。
2. 严禁从 SYS-REQ §3 / PRD / 其他来源引入额外功能域；无对应 SQT-TR 的「需求域」不进 func_domains、不派 Worker。
3. 缺 TR 的域 → 报「功能域缺 TR，需先补 sqt-tr-analysis」并跳过；禁止退化用 SYS-REQ 的 SR 生成简版 TC。
4. FD 短码三处一致：TR 分文件 fd ↔ SQT-TP §11.3 行 fd ↔ brief fd_code。

## R3 验证点描述逐字照搬（治 TR→TC Feature 追溯断裂）

- 按 TR 行登记「验证点描述」原文指针（tr_file + §4 表行号）；
- brief §1 该列 = 指针所指**全文逐字照搬**（含①②③⑤；④语义维度在 §4 独立列、不在本句）；
- 严禁缩写/改写/提炼/杜撰/丢弃任一要素；原句多长照搬多长，量化数值不丢精度；
- 断裂链：brief 缩写 → 全部 TC Feature 描述行失真（同型缺陷，历史 TSP/IF 域已踩）。

## R4 TR 行字段登记（worker 派发数据面）

每条 TR 行登记：TR-ID / 验证点描述指针 / 对象类型（T1~T7，T7 协同/编排标识跨外设·跨协议栈触发链）/
枚举法（含 T7 的 MSC+E2E-BVA）/ 主武器 / 辅助武器 / 测试方法 / 测试层级 / 优先级字段（§4 逐条，
tc_priority 域权威 §0.12.1）/ TR-STATUS（non-testable 条目单独收集，供 §11 登记表，不计覆盖率分母）。

## R5 IF 输入源纪律

- SQT-TR IF 仅用于统计追溯；禁止把 SQT-TR §3.4 内嵌 cmd_id 表当数据源；
- 主输入源 = 协议解析能力 references（`*-parser/references/*.md`，路径以当轮 SQT-TP §7.4.1 /
  gate-status 登记为准），cmd_id 全集为覆盖基线（计数口径 §0.26）；
- 辅助/降级源 = `project/inputs/parsed/`（仅 references 缺失时，标 WARNING）；
- `SKILL.md` = 运行期解析器；`references/*.md` = 设计期目录——本阶段消费后者。
