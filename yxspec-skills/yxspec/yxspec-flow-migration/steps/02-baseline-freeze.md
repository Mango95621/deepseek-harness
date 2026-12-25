
> **本步原则**：先冻结、后写入——任何 target 写入之前完成。**运行事实优先**：用实际脚本行为、CLI help、测试与隔离运行结果证明行为，文件注释里的「应该」不能单独充当运行事实。dirty source 必须显式标记，不许含糊；baseline revision 不可达即 blocker，**不靠重基线化静默消除**。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node baseline-freeze \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：hash-freeze（冻结基线）** —— 在**任何 target 写入之前**冻结旧世界基线，落 `project/inputs/migration-records/<target>/source-baseline.json`。hash 一律用 `project/traceability/mounts/scripts/hash_baseline.py` 产出（LF-normalized 是 canonical 登记形；`--raw` 只给必须逐字节比较的件）——**不要手算、不要猜 raw 还是 normalized**。

```bash
# ① revision + 工作树状态（旧世界只读；-C 不改 cwd、不写任何东西）
git -C "<legacy-root>" rev-parse HEAD
git -C "<legacy-root>" status --porcelain          # 非空 = dirty source，必须显式登记
# ② 每个 source 文件 hash（key=basename；LF-normalized；--raw 仅用于必须逐字节比较的件）
python3 project/traceability/mounts/scripts/hash_baseline.py <file1> <file2> ... > project/inputs/migration-records/<target>/hashes.json
# ③ revision 本仓可达性（不可达 → blocker，不许重基线化静默消除）
git cat-file -t "$(python3 -c "import json;print(json.load(open(r'project/inputs/migration-records/<target>/source-baseline.json'))['revision'])")"
```

把 ①②③ 的结果组装成 `source-baseline.json`：`revision` / `worktree_status` / `dirty_files[]` / `files_sha256{basename: hash}` / `eol_mode` / `revision_reachable`。

- **运行事实优先**：行为证据取自实际脚本行为、CLI help、测试与隔离运行结果；文件注释里的「应该」**不能**单独充当运行事实。
- **dirty 不许含糊**：工作树有改动 → 逐个登记进 `dirty_files`；工作树文件与冻结 revision 不一致时，先 commit/revert 处理 dirty 再登记（「标记 dirty」不能替代字节一致）。
- **幂等**：重复执行只是重新冻结（revision 变了就记新值），零副作用。

**完成条件**：`source-baseline.json` 落盘且含 revision、工作树状态、逐文件 sha256、dirty 清单；baseline revision 在本仓 `git cat-file -t` 可达（不可达 → 已列 blocker 并停）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage flow-migration \
  --node baseline-freeze --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node baseline-freeze --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
