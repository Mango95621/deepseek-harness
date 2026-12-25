
> **本步原则**：$CFG 是派生产物，由 gen-config 独占写入（P2-2）；改配置 = 改来源后重跑 --write；--check 恒不写盘。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node gen-config \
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

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径
python3 $PIPE gen-config --check --json     # rc=0 一致 / rc=1 漂移 / rc=2 阻断
```

- rc=0 → 直接进下一步；rc=1 → `python3 $PIPE gen-config --write` 后复核 rc=0，记 `PRDFP-CONFIG`
- rc=2 → 按 .errors 分类：**必填键缺失**（product_type 空须填真值，不得留空——空值会被 `resolve_product_type()` 抛错拦截）；**配置缺失但有运行历史** → 从版本库取回原文件，确已放弃旧标定才 `--accept-defaults`；**派生契约变更**（DERIVED_KEYS 改动）→ 删旧 `BASELINE SNAPSHOT` 块后重跑 `--write`
- 降级 `--no-strict` 仅降**内容级**阻断；**配置整份缺失不降级**（放行只会让 gate 抛 FileNotFoundError）

**三源合成**：框架基线 `project/traceability/mounts/scripts/config.base.yaml` ⊕ `yxspec.json`（仅 spec_id/naming_version/product_scope）⊕ 约定探测（anchor-overlay 存在即启用）⊕ 项目覆盖层（生成文件内人工键被吸收保留）。包内资源默认值以 `@pkg/` token 透传，加载期由 `config.resolve_path` 解析为包内绝对路径（**生成文件无机器绝对路径，可入库**）。

**完成条件**：`$CFG` 存在且 `gen-config --check` rc=0；`PRDFP-CONFIG` → done。

台账 action：`config-gen/gen-config --check/--write`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/prd/prd-pipeline-config.yaml; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage prd-analysis \
  --node gen-config --outputs "project/inputs/clarify/prd/prd-pipeline-config.yaml" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node gen-config --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
