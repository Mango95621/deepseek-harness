
> **本步原则**：外部工具链缺失即停：cppcheck / misra.py / cppcheck-htmlreport 任一不可用 → 本步 rc≠0 停步（不降级不跳过）。--src 是用户参数（默认见策略 config，用户覆盖），非上游产物——缺失即问，不做文件门控。--src 只读，扫描在临时副本上做编码转换后即清理。每轮扫描幂等重跑（重扫只新开 round 目录，不改历史轮产物）。执行计划与报告路径须向用户展示，展示后自动继续（非签署门）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-static-verify --node scan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：cppcheck（Cppcheck + MISRA C 2012 静态扫描）** —— 需外部工具链 **cppcheck**（含 addons/misra.py 与 htmlreport）+ Python 包 **chardet**（缺失仅降级为原样复制）+ **beautifulsoup4**（中文报告步用，本步不依赖）。

**① 备料（一轮一条 bash 完成，零派发回合）** —— 解析参数、定会话与轮目录：

```bash
SRC="project/source/app_src"            # 用户 --src 覆盖（逗号分隔）
INC=""            # 额外头文件目录（可空）
SESSION_TIME=$(date +"%Y-%m-%d_%H-%M-%S")
STATIC_ROOT="project/tests/static"
# 幂等续跑：最新会话缺 SESSION-REPORT.md 即续用该会话（不新开）；否则新开时间戳会话
LAST=$(ls -d "$STATIC_ROOT"/*/ 2>/dev/null | sort | tail -1)
if [ -n "$LAST" ] && [ ! -f "${LAST}SESSION-REPORT.md" ]; then
  SESSION_DIR="${LAST%/}"; SESSION_TIME=$(basename "$SESSION_DIR")
else
  SESSION_DIR="$STATIC_ROOT/$SESSION_TIME"; mkdir -p "$SESSION_DIR"
fi
ROUND=1; ROUND_DIR="$SESSION_DIR/round-$ROUND"
if [ -f "$ROUND_DIR/analysis.xml" ]; then
  R=$(ls -d "$SESSION_DIR"/round-* 2>/dev/null | sed 's/.*round-//' | sort -n | tail -1)
  ROUND=$((R+1)); ROUND_DIR="$SESSION_DIR/round-$ROUND"
fi
mkdir -p "$ROUND_DIR"
echo "SESSION_DIR=$SESSION_DIR"; echo "ROUND_DIR=$ROUND_DIR"
```

> project_root 推导：用户给 `--project` 用之；否则从 `--src` 向上逐级找含 `project/tasks/` 或 `project/tests/` 的目录；仍找不到取 `--src` 上两级并告知用户。
> 备好后**向用户展示执行计划**（源码目录 / 头文件目录 / 工程根 / 报告输出目录 / 模式：「扫描 + 自动修复（最多 3 轮）」或「仅扫描」/ 修复级别 `error,warning` 与修复规则 `*`——后两项仅修复模式显示）**并自动继续**（源无人工确认点，展示不是签署门）。

**② 工具链自检（rc≠0 即停步；不降级不跳过）** —— cppcheck 可执行 + deps 离线件在位：

```bash
command -v cppcheck >/dev/null 2>&1 || { echo "错误: 未找到 cppcheck，请安装（Windows: C:\Program Files\Cppcheck；Linux: sudo apt install cppcheck）"; exit 1; }
[ -f "project/traceability/mounts/scripts/misra.py" ] || echo "警告: 离线 misra.py 缺失，将回退 cppcheck 安装目录 addons/"
[ -f "project/traceability/mounts/scripts/cppcheck-htmlreport" ] || echo "警告: 离线 cppcheck-htmlreport 缺失，将回退安装目录 htmlreport/"
```

**③ 扫描** —— deps/configs 相对路径可解析的前提是 runner.py 按其所在 assets 根定位（`SKILL_DIR = ops/ 的上级`，即本 cell assets/，其下 `configs/`、`deps/` 原样随迁）：

```bash
python3 project/traceability/mounts/scripts/runner.py \
  --src="$SRC" --inc="$INC" --round-dir="$ROUND_DIR" \
  --title="STATIC CHECK REPORT（第{ROUND}轮）"
```

- `python` 不可用改 `python3`。从输出末尾解析标准行：`ROUND_DIR=` / `ANALYSIS_XML=` / `FILE_COUNT=`。
- **rc≠0 且输出含「错误:」→ 停步**，把错误原文告知用户。源规定的三条停止语义逐条落在这里：
  - 「未找到 cppcheck」→ 检查 cppcheck 安装完整性（Windows: `C:\Program Files\Cppcheck`；Linux: `sudo apt install cppcheck`）。
  - 「未找到 misra.py（cppcheck MISRA addon）」→ 确认 addons 目录存在（Windows: `C:\Program Files\Cppcheck\addons\misra.py`；Linux: `/usr/share/cppcheck/addons/misra.py`）。
  - 「未找到 cppcheck-htmlreport」→ 确认 htmlreport 目录存在（Windows: `C:\Program Files\Cppcheck\htmlreport\`；Linux: `sudo apt install cppcheck` 或 `pip install cppcheck-htmlreport`）。
  - 「未找到任何 .c/.cpp 文件」→ 提示检查 `--src` 路径（本仓源目录是否为空或路径写错）。
- runner 自管临时目录：非 UTF-8 源文件先转码到 `round-N/.tmp/` 副本，扫描结束（含失败）自动清理，不落残留。

**④ 收尾** —— 确认 `round-N/analysis.xml` 与 `round-N/html/index.html` 落盘，把 `SESSION_DIR` / `ROUND` / `ANALYSIS_XML` / `FILE_COUNT` 备给下游步；`FILE_COUNT` 抄进本步指标台账。

> 幂等：重跑本步即重扫（新 round 目录），不改历史轮产物；raw 源码只读。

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
  --node scan --outputs "project/tests/static" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-static-verify \
  --node scan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
