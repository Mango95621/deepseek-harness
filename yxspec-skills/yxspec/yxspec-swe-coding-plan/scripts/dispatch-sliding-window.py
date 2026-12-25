#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan-dispatch 备料段 —— 机械渲染 plan-worker prompt（LD-018）+ 打点 + sha256 留痕。

一条命令出齐本步「零派发回合」的全部备料事实（自包含仅 stdlib；plan_io 以子进程调用）：

  1. 批次反查定位 $BDIR（coding_batch current-batch，禁用 next-seq 预分配）
  2. 读 INDEX（plan_io read-index）取 pending 模块：status=planned 且 plan_file 缺失
     且 $SPAWN/{module_id}.decision.json 未落盘（幂等：已收口模块不重备料）
  3. 优先级排序 new → evolve（baseline_action），取 ≤concurrency 成窗
  4. watchdog 时序打点：worker_timeouts.jsonl / worker_runtime.jsonl 各追加一行；
     **已打点模块复用原 start_ts 作 epoch**（同参数重派逐字节同 hash 的前提）
  5. 机械渲染 templates/prompts/spawn-prompt.md（LD-018：最长锚点优先 + 哨兵通道，
     值里含别的锚点也不会二次替换），**必须**含全部 7 个锚点，缺一即 rc=3 不带残留派发
  6. 渲染产物只落 dispatch_root/（不写回 templates/），计 sha256（64 hex）；
     invocation 留痕落 invocations_root/{module_id}.invocation.json

渲染产物全文不回传：stdout 只给 JSON 计数与 prompt_file/prompt_sha256（LD-027 盲派发——
主 agent 不得为派发 Read 全文）。

退出码：0 = 备料完成；2 = 门控不过（无批次 / INDEX 缺失）；3 = 必需锚点缺失；1 = 其它错误。
输出协议：stdout 恒为 JSON（--json 旗标兼容调用方习惯）：
  {"ok":bool,"batch":..,"bdir":..,"spawn_dir":..,"pending_total":n,"window":n,
   "channel":"spawn-file"|"inline","prompts":[{module_id,module_name,baseline_action,epoch,
   prompt_file,prompt_sha256,prompt_bytes}],"issues":[...]}
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

# LD-018 锚点全集（顺序不敏感：渲染按最长优先，不按声明顺序）
ANCHORS = ["{module_id}", "{module_name}", "{baseline_action}", "{epoch}",
           "{spawn_dir}", "{shared_worker_prompt}", "{shared_coding_rules}"]
_START = "\x00R:"
_END = ":R\x00"


def _render(text: str, pairs: dict[str, str]) -> tuple[str, dict[str, int]]:
    """LD-018 机械渲染：先把全部锚点按最长优先抽成哨兵，再逐位插入值，不做二次扫描。

    值与锚点形似（如路径里嵌了别的锚点字面）时不会触发二次替换——这是本函数存在的原因。
    """
    order = sorted(pairs, key=len, reverse=True)
    carried = text
    counts: dict[str, int] = {}
    for rank, anchor in enumerate(order):
        found = carried.count(anchor)
        if found:
            counts[anchor] = found
        carried = carried.replace(anchor, f"{_START}{rank}{_END}")
    for rank, anchor in enumerate(order):
        carried = carried.replace(f"{_START}{rank}{_END}", pairs[anchor])
    return carried, counts


def _run_json(cmd: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _coding_batch_value(coding_batch: Path) -> str:
    rc, out, err = _run_json([sys.executable, str(coding_batch), "current-batch", "--root", "."])
    if rc != 0:
        raise RuntimeError(f"coding_batch current-batch rc={rc}: {err.strip()[:200]}")
    return out.strip()


def _read_index(plan_io: Path, index: Path) -> list[dict]:
    rc, out, err = _run_json([sys.executable, str(plan_io), "read-index", str(index)])
    if rc != 0:
        raise RuntimeError(f"plan_io read-index rc={rc}: {err.strip()[:200]}")
    return (json.loads(out or "{}").get("modules") or [])


def _last_start_ts(timeouts_file: Path, module_id: str) -> int:
    if not timeouts_file.is_file():
        return 0
    last = 0
    for line in timeouts_file.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if str(row.get("module_id") or "") == module_id:
            last = int(row.get("start_ts") or 0)
    return last


def _jsonl_append(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def main() -> int:
    ap = argparse.ArgumentParser(description="plan-dispatch 备料段（LD-018 渲染 + 打点 + sha256）")
    ap.add_argument("--coding-batch", required=True, help="coding_batch.py 副本路径（批次单一事实源）")
    ap.add_argument("--tasks-root", required=True, help="批次根（project/tasks）")
    ap.add_argument("--plan-io", required=True, help="plan_io.py 副本路径（read-index）")
    ap.add_argument("--prompt-template", required=True, help="worker role prompt 模板（spawn-prompt.md）")
    ap.add_argument("--plan-worker-prompt", required=True,
                    help="{shared_worker_prompt} 取值：plan-worker 方法论模板路径")
    ap.add_argument("--coding-guide", required=True, help="{shared_coding_rules} 取值：编码规则 skill 路径")
    ap.add_argument("--dispatch-root", required=True, help="渲染产物落点（project/traceability/...）")
    ap.add_argument("--invocations-root", required=True, help="调用留痕与打点落点（project/traceability/...）")
    ap.add_argument("--concurrency", required=True, type=int, help="滑动窗口槽位（默认口径 8；受单消息 tool_calls ≤100 总控）")
    ap.add_argument("--inline-threshold-kb", required=True, type=int,
                    help="inline 通道例外阈值（渲染产物 ≤ 本值 且 待派 ≤1 才允许 inline）")
    ap.add_argument("--module-id", action="append", default=[],
                    help="只备料指定模块（补位用）；可重复；缺省按 INDEX pending 自动成窗")
    ap.add_argument("--json", action="store_true", help="stdout JSON（恒为 JSON，旗标兼容调用方习惯）")
    args = ap.parse_args()

    result: dict = {"ok": False, "batch": "", "bdir": "", "spawn_dir": "",
                    "pending_total": 0, "window": 0, "channel": "spawn-file",
                    "prompts": [], "issues": []}

    def emit(rc: int) -> int:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return rc

    tasks_root = args.tasks_root.rstrip("/")
    try:
        batch = _coding_batch_value(Path(args.coding_batch))
    except (RuntimeError, OSError, ValueError) as e:
        result["issues"].append(f"批次反查失败：{e}（先完成 contract-slice 生成批次 INDEX）")
        return emit(2)
    if not batch:
        result["issues"].append("无当前批次（coding_batch current-batch 为空）——先完成 contract-slice")
        return emit(2)

    bdir = f"{tasks_root}/coding-{batch}"
    index = Path(bdir) / "coding-plan-index.md"
    spawn = Path(bdir) / "plan" / ".spawn"
    result.update({"batch": batch, "bdir": bdir, "spawn_dir": spawn.as_posix()})
    if not index.is_file():
        result["issues"].append(f"INDEX 缺失：{index}——本步前置（contract-slice 产物）不齐")
        return emit(2)

    try:
        modules = _read_index(Path(args.plan_io), index)
    except (RuntimeError, OSError, ValueError) as e:
        result["issues"].append(f"INDEX 读取失败：{e}")
        return emit(1)

    requested = {m.upper() for m in args.module_id}
    pending: list[dict] = []
    for row in modules:
        mid = str(row.get("module_id") or "")
        if not mid or (requested and mid.upper() not in requested):
            continue
        if str(row.get("status") or "") != "planned":
            continue
        plan_file = str(row.get("plan_file") or "")
        if plan_file and Path(plan_file).is_file():
            continue                                     # 已有 plan → 不重派（幂等）
        if (spawn / f"{mid}.decision.json").is_file():
            continue                                     # 已收口 → 不重派
        pending.append(row)
    # 优先级：new → evolve（同优先级按 module_id 升序，保证窗口确定性）
    pending.sort(key=lambda r: (0 if str(r.get("baseline_action_arch") or "") == "new" else 1,
                                str(r.get("module_id") or "")))
    result["pending_total"] = len(pending)
    window = pending if requested else pending[: max(1, args.concurrency)]
    result["window"] = len(window)
    result["concurrency"] = args.concurrency

    template = Path(args.prompt_template)
    if not template.is_file():
        result["issues"].append(f"role prompt 模板缺失：{template}")
        return emit(1)
    template_text = template.read_text(encoding="utf-8")

    dispatch_root = Path(args.dispatch_root)
    invocations_root = Path(args.invocations_root)
    timeouts_file = invocations_root / "worker_timeouts.jsonl"
    runtime_file = invocations_root / "worker_runtime.jsonl"

    for row in window:
        mid = str(row.get("module_id") or "")
        params_file = spawn / f"{mid}.params.json"
        params: dict = {}
        if params_file.is_file():
            try:
                params = json.loads(params_file.read_text(encoding="utf-8"))
            except ValueError:
                params = {}
        module_name = str(params.get("module_name") or row.get("module_name") or mid)
        baseline_action = str(params.get("baseline_action") or row.get("baseline_action_arch") or "")

        epoch = _last_start_ts(timeouts_file, mid)
        if not epoch:
            epoch = int(time.time())
            _jsonl_append(timeouts_file, {"module_id": mid, "start_ts": epoch})
            _jsonl_append(runtime_file, {"module_id": mid, "worker_kind": "plan",
                                         "start_ts": epoch, "status": "spawning"})

        pairs = {"{module_id}": mid, "{module_name}": module_name,
                 "{baseline_action}": baseline_action, "{epoch}": str(epoch),
                 "{spawn_dir}": spawn.as_posix(),
                 "{shared_worker_prompt}": args.plan_worker_prompt,
                 "{shared_coding_rules}": args.coding_rules,
                 # 可选锚点（不进 ANCHORS 必含集）：软件级隐性需求路径，params 无该字段渲染为空串
                 "{implicit_swr_srs}": str(params.get("implicit_swr_srs_file") or "")}
        rendered, counts = _render(template_text, pairs)
        missing = [a for a in ANCHORS if counts.get(a, 0) == 0]
        if missing:
            result["issues"].append(f"{mid} 必需锚点缺失：{missing}（模板不含该锚点，拒绝带残留派发）")
            return emit(3)

        prompt_file = dispatch_root / f"plan-worker-{mid}.md"
        prompt_file.parent.mkdir(parents=True, exist_ok=True)
        prompt_file.write_text(rendered, encoding="utf-8", newline="\n")
        blob = rendered.encode("utf-8")
        prompt_sha256 = hashlib.sha256(blob).hexdigest()
        prompt_file_rel = prompt_file.as_posix()

        attempt = 1
        inv_file = invocations_root / f"{mid}.invocation.json"
        if inv_file.is_file():
            try:
                attempt = int(json.loads(inv_file.read_text(encoding="utf-8")).get("attempt") or 0) + 1
            except ValueError:
                attempt = 1
        inv_file.parent.mkdir(parents=True, exist_ok=True)
        inv_file.write_text(json.dumps({
            "module_id": mid, "worker_kind": "plan", "status": "pending", "attempt": attempt,
            "prompt_template": template.as_posix(),
            "prompt_file": prompt_file_rel, "prompt_sha256": prompt_sha256,
            "prompt_bytes": len(blob), "epoch": epoch,
            "run_parameters": {"module_id": mid, "module_name": module_name,
                               "baseline_action": baseline_action, "spawn_dir": spawn.as_posix()},
            "output_contract": "decision.json + YAML 摘要（状态词/计数/产物路径）",
            "rendered_at": int(time.time()),
        }, ensure_ascii=False, indent=2), encoding="utf-8")

        result["prompts"].append({"module_id": mid, "module_name": module_name,
                                  "baseline_action": baseline_action, "epoch": epoch,
                                  "prompt_file": prompt_file_rel, "prompt_sha256": prompt_sha256,
                                  "prompt_bytes": len(blob)})

    inline_ok = bool(result["prompts"]) and len(result["prompts"]) <= 1 \
        and all(p["prompt_bytes"] <= args.inline_threshold_kb * 1024 for p in result["prompts"])
    result["channel"] = "inline" if inline_ok else "spawn-file"
    result["ok"] = True
    if not result["prompts"]:
        result["issues"].append("本窗口无待派模块（pending 空或已全部收口）——若 INDEX 仍留 pending，检查 plan_file 指针")
    return emit(0)


if __name__ == "__main__":
    sys.exit(main())
