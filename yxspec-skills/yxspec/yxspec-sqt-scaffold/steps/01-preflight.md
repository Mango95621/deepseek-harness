
> **本步原则**：spec_id 只取自配置件的顶层键（禁止硬编码、禁止从文件名 glob 反推）；工具链未就位 = 降级继续并登记 pending，不是停步理由；raw/ 与三类资产产出目录 env 只读不写。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-scaffold --node preflight \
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

**策略：resolve（前置件/门控 + 作用域）** —— 旧 Gate 0~3 与参数契约的机械判定全在本 cell 的 rc 语义里；判定结论落 `project/traceability/sqt-scaffold/scope.json`，下游各步只读该件，不重复判定。

```bash
python3 project/traceability/mounts/scripts/scope-resolve.py --workspace-root . \
  --asset <inventory|capability-api|step-capability|field-mapping|all> \
  --mapping "<指定映射对 ID，如 MP-01；不指定留空>" [--rescan] \
  --config project/config/yxspec.json --raw-dir project/inputs/raw \
  --parsed-dir project/inputs/parsed --protocols-dir project/specs/protocols \
  --tp-dir project/specs/sqt-tp --auto-test-root project/tests/auto_test \
  --extracted-dir project/inputs/extracted --runtime-dir project/traceability/sqt-scaffold \
  --knowledge-index project/knowledge/index.md \
  --out project/traceability/sqt-scaffold/scope.json
```

- `--asset` / `--mapping` / `--rescan` 取自**用户的本次调用指令**；用户未指定时按 `all` 填 `--asset`、`--mapping` 留空；`--rescan` 仅在用户明确要求强制重扫时**加上该开关**（不加即默认复用）。
- **rc 语义**：`0` 放行；`2` 硬阻塞 → 停步上报，不得 `--next`。

| 门 | 判定 | 缺失处置 |
|---|---|---|
| Gate 0 | `project/config/yxspec.json` 顶层 `spec_id` 键可读 | **rc=2 硬阻塞**（spec_id 不可得 → 产物命名与全链绑定无从建立）。只读消费，禁止建配置、禁止从文件名反推 |
| Gate 1 | `project/tests/auto_test` 存在且其下 `gen_code/render_step_capability.py`、`gen_code/sync_api.py` 两个关键脚本就位 | **降级继续**：capability-api 的 `sync_api` 校验记 pending；step-capability 记 WARNING（骨架生成不依赖工具链，机器半本就延后） |
| 前哨 | `raw_dir` / `protocols_dir` / `parsed_dir` 可达性 | 只进 `warnings`；`raw_dir` 缺失会使 field-mapping 零候选（Gate 3 在生成步判定） |

**复述结论（必做）**：把 `--json` 的 `spec_id`、`toolchain.ready` 与 `toolchain.missing_scripts`（pending 项）、`warnings` 逐条向用户复述——警告文本不得静默。`asset=inventory` 时同时说明：盘点报告即结论，后续生成步由用户裁决是否继续。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/scope.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-scaffold \
  --node preflight --outputs "project/traceability/sqt-scaffold/scope.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-scaffold \
  --node preflight --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
