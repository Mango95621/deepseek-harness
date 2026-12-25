
> **本步原则**：spec_id 只取自 project/config/yxspec.json（禁止硬编码、禁止从文件名 glob 反推），取到的值绑定 sqt-dr 产物命名与 DEF 主键前缀（{spec_id}-def-{seq:4}）。Gate 0/1/2 任一不过 = 硬阻塞停步（先跑 sqt-auto-test 产出缺陷批次）；Gate 3 SQT-TC 缺失 = 硬阻塞（追溯矩阵无锚点），SQT-TP 缺失 = 仅 test_env 类判定降级 review_required 并记 WARNING 继续（由 generate 侧 enhance 逻辑承载，gate 只登记警告）。路由决策所需常量已在 ai-review 步 review/supplement 策略 cell 的 references/rules/dr-authority.md，实例数据已在 def-ctx.json——禁止为确认路由重读 sqt-tc/sqt-tp/sys-req 全文。四门判定全部沉 run.py rc 语义，禁止带病进入生成。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-defect-feedback --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控，gate-check 本地）** —— 硬输入缺失停步补料；SQT-TP 是条件输入（本步 io 契约：「缺失仅 test_env 降级」），缺席**不停步**。

硬输入（缺任一 → 停步补料，不得空跑）：

```bash
for p in project/config/yxspec.json project/tests/defect-reports project/specs/sqt-tc; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 硬输入就绪（yxspec.json + 缺陷批次 + SQT-TC）"
```

条件输入（SQT-TP 缺席 → 仅 test_env 判定降级，**禁止因缺失停步**）：

```bash
for p in project/specs/sqt-tp; do
  [ -e "$p" ] || echo "gate: $p 缺席 → SQT-TP 缺省，test_env 判定降级（零阻塞）"
done
```

**策略：gate-load（Gate 0~3 判定 + 批次登记）** —— 门禁与批次登记是同一动作两半（共享一次扫描），判定留痕 + 批次清单是本步唯一落盘产物。幂等：`project/inputs/extracted/sqt-defect-feedback/gate-status.json` 已存在且 rc≠1 时本步自跳；上游缺陷批次/规格更新后删除重跑。

**① Gate 0~3 机械判定**（rc=1 硬阻塞 → 停步上报，不得 `--next`）：

```bash
python3 project/traceability/mounts/scripts/gate.py \
  --spec-config project/config/yxspec.json --defect-reports project/tests/defect-reports \
  --tc-glob project/specs/sqt-tc/sqt-tc-*.md --tp-glob project/specs/sqt-tp/sqt-tp-*.md \
  --sys-req-glob project/specs/sys/sys-req-*.md \
  --batch-glob "project/tests/defect-reports/*/" --report-globs "def-*/report.md,DEF-*/report.md" \
  --batch-name-re "^.+_.+" \
  [--batch <指定批次名，缺省=最新批次>] \
  --out project/inputs/extracted/sqt-defect-feedback/gate-status.json --json
```

rc 语义：

| rc | 语义 | 处置 |
|---|---|---|
| 0 | 四门全过 | 继续 ② |
| 2 | 带警告过（SQT-TP 缺失 → test_env 类判定降级 review_required / SYS-REQ 缺失 → trace 降级 partial） | 记录警告继续；警告文本随步携带不得静默 |
| 1 | 硬阻塞（Gate 0 spec_id / Gate 1 无批次 / Gate 2 无 def report / Gate 3 SQT-TC 缺失） | 停步上报 issues，不得 `--next` |

四门（旧 Gate 0~3 逐字口径）：

- **Gate 0 spec_id**：只取自 `project/config/yxspec.json`，禁止硬编码字面量、禁止从文件名 glob 反推；取到的值绑定 `sqt-dr-{spec_id}-*.md` 产物命名与 DEF 主键前缀（`{spec_id}-def-{seq:4}`，示例 `sqt-dr-2026-001-def-0001`）。
- **Gate 1 缺陷批次**：`project/tests/defect-reports` 存在且 ≥1 个 `^.+_.+` 口径批次子目录；否则阻塞「未发现 auto_test 缺陷批次，请先执行 /yxspec:sqt-auto-test」。
- **Gate 2 def report**：选中批次（`--batch` 或最新）下 `def-*/report.md,DEF-*/report.md` 双口径命中 ≥1（兼容历史大写 `DEF-*`）；否则阻塞「批次未生成 def-*/report.md」。
- **Gate 3 上游 specs**：`project/specs/sqt-tc/sqt-tc-*.md` 缺失 = 硬阻塞（追溯矩阵无锚点）；`project/specs/sqt-tp/sqt-tp-*.md` 缺失 = 仅 WARNING（test_env 类判定降级 review_required，由 generate 侧 enhance 逻辑承载）；`project/specs/sys/sys-req-*.md` 缺失 = WARNING（trace_status=complete 降级 partial，TRC-01 历史兼容口径，不阻塞）。

**② 批次清单复述**：向用户复述 `--json` stats——spec_id 绑定值、批次清单（最新批次标首选 + 各批 def-ctx/report 计数）、四门逐项结论（WARNING 显式说）、选中批次。**路由纪律先行声明**：路由决策所需常量已在命令级 references/rules/dr-authority.md，实例数据已在批内 def-ctx.json——后续各步禁止为确认路由重读 sqt-tc/sqt-tp/sys-req 全文。

> 门禁纪律：四门判定全部沉在 run.py rc 语义里，判定留痕落 `project/inputs/extracted/sqt-defect-feedback/gate-status.json`，post 门控可检。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-defect-feedback/gate-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-defect-feedback \
  --node gate-check --outputs "project/inputs/extracted/sqt-defect-feedback/gate-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-defect-feedback \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
