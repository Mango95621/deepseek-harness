---
name: yxspec-init-scan-manifest
description: '扫 raw/ 生成解析清单 manifest.json——分桶/复制/摘要的唯一范围依据；扫完向用户确认解析范围'
principle: 'raw/ 只读；清单幂等重扫；确认范围后才进入下一步。'
inputs: '{"raw": "project/inputs/raw"}'
outputs: '{"manifest": "project/inputs/manifest.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---
> **单步调试包**（pack-step）：来自命令 `init` 的 step `scan-manifest`。读下方正文执行本步——
> 首动作自判输入就绪（缺任停步），末动作自判产物落盘（落**当前工作区** `project/` 下）；
> 门控/收尾自判在正文内。调试产物与台账看当前工作区 project/。

> **本步原则**：raw/ 只读；清单幂等重扫；确认范围后才进入下一步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage init --node scan-manifest \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/raw; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：scan（manifest 扫描）** —— 递归扫 `project/inputs/raw`，为每个文件算 SHA-256，写 `project/inputs/manifest.json`（含 kind 归类）。A1：`project/config/yxspec.json` 的 `init_file_kinds{native,convert,attachment}` 可选键按**追加**语义扩展三分类（`--product-config` 传入；配置文件缺失/无该键 = 用框架默认集）。

```bash
python3 project/traceability/mounts/scripts/manifest-scan.py --raw project/inputs/raw --out project/inputs/manifest.json \
  --product-config project/config/yxspec.json --json
```

- **幂等**：重复执行只是重扫，不产生副作用；raw/ 有变更需重解析时，删除对应下游产物（`project/inputs/extracted/init/bucket_ambiguity_*.json`）后重跑即可。
- **空扫描即失败**：raw/ 缺失或扫描得 0 个支持文件 → run 以 rc≠0 结束（`no_supported_files`），停步。
- **扫完统计**：run 的 `--json` 输出含 `entry_count` 与各类 kind 计数，直接向用户复述确认范围（复核：`python3 -c "import json;m=json.load(open('project/inputs/manifest.json',encoding='utf-8'));print(m.get('entry_count'),m.get('kinds'))"`）。
- **SI-27 提示级预检（非阻塞，随本步做）**：下游 PRD 阶段依赖锚点模板；建区时若未同步，问题会延迟两个阶段才暴露（`resolve-anchor-template` rc=1）。本步扫完顺带提示一次、**不改变本步 rc、不阻塞流程**：

  ```bash
  python3 -c "
  import sys, json
  from pathlib import Path
  cfg = Path('project/config/yxspec.json')
  if not cfg.exists():
      sys.exit(0)
  d = json.loads(cfg.read_text(encoding='utf-8')) or {}
  ov = (d.get('overrides') or {}).get('product') or {}
  at = str(ov.get('anchor_template') or d.get('anchor_template') or '').strip()
  if not at or not Path(at).exists():
      print('[HINT] 锚点模板未随建区同步：请在 project/config/yxspec.json 顶层 '
            'anchor_template 指向锚点模板文件（PRD Phase 0 依赖，模板住 project/config/anchor-templates/）')
  "
  ```

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/manifest.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage init \
  --node scan-manifest --outputs "project/inputs/manifest.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage init \
  --node scan-manifest --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。


## 步协议（单步包内联）

> **步协议（每步收尾通用纪律）**——命令见各步正文，步尾「按总纲 §步协议 收尾」即指本节；字段细则、可选参数与回滚配方在 references/step-protocol.md（按需读取）。

**台账**：post 通过后必须追加一行；append-only，重跑记新行；post 未通过停步也照记一行 `--signal other --note "<停步原因>"`，不得空缺；计数抄本步 run.py 的 `--json` 输出（机械值），没吐的字段填 0。

**快照**：只提交本步产物；零产物步无快照；幂等重跑无变更、不在 git 仓一律记行且 rc=0 不停步。

**失败埋点**：任何失败先记 fault 再停步（不记就停 = 丢现场）；记录前先读 references/step-protocol.md 的埋点节（severity/category 字段纪律与可选参数）。

**gate/post**：缺任一输入/产物停步，不得自报完成；以落盘产物为唯一完成依据。
