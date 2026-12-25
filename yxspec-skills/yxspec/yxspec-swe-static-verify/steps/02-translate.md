
> **本步原则**：中文报告是可选增强：翻译失败记警告并继续（英文报告始终可用），不停步。只读本轮 html/，唯一写者是 html_zh/。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-static-verify --node translate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/static; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：html-zh（报告中文翻译）** —— 依赖 Python 包 **beautifulsoup4**（`pip install beautifulsoup4`；缺失即翻译失败，走警告通道不阻断）。

**① 定位本轮目录**（scan 步备好的会话/轮，一条 bash 现取）：

```bash
STATIC_ROOT="project/tests/static"
SESSION_DIR=$(ls -d "$STATIC_ROOT"/*/ 2>/dev/null | sort | tail -1); SESSION_DIR="${SESSION_DIR%/}"
LAST_ROUND=$(ls -d "$SESSION_DIR"/round-* 2>/dev/null | sed 's/.*round-//' | sort -n | tail -1)
ROUND_DIR="$SESSION_DIR/round-$LAST_ROUND"
echo "$ROUND_DIR/html"
```

**② 翻译**（misra.csv 与 translator.py 同 assets 根随迁，`configs/` 相对定位）：

```bash
python3 project/traceability/mounts/scripts/translator.py \
  --html-dir="$ROUND_DIR/html" \
  --output-dir="$ROUND_DIR/html_zh" \
  --misra-csv="project/traceability/mounts/assets/translate-html-zh/misra.csv"
```

- 逐页转译（index + 数字命名的详情页），附属文件（style.css / stats.html / analysis.xml 等）原样复制。
- **失败不阻断**：任一页转译失败只记警告继续；translator 整体不可用（如缺 beautifulsoup4）→ 记警告「中文报告跳过，英文报告可用」后本步仍放行。

**③ 收尾** —— 确认 `$ROUND_DIR/html_zh/index.html` 落盘后，向用户报告本轮报告路径：

```
第{N}轮报告：
  英文：$ROUND_DIR/html/index.html
  中文：$ROUND_DIR/html_zh/index.html
  XML： $ROUND_DIR/analysis.xml
```

> 幂等：重复执行只重写 html_zh/，不动 html/ 与 analysis.xml。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/static; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-static-verify \
  --node translate --outputs "project/tests/static" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-static-verify \
  --node translate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
