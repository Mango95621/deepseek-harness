#!/usr/bin/env python3
"""resolution_dialog.py — plan 步骤 12 决议交互独立闭环

注意：用户交互（4 选项 + followup_arch_update y/N）由编排器主对话执行；
本脚本提供两个数据准备/写入函数：
  - scan-pending: 扫所有 plan 的 unresolved_pending，输出按 severity+plan 分组的 JSON；
                  每条 pending 附加 `related_modules[]`（同源 SRS 锚点±5 行内有引用的其他模块）
  - apply-decision: 接受单条决议（来自用户输入），写入 plan_io + 通过 transition.py 走 D→B commit
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# 公共脚本目录：与本脚本同目录平铺（plan_io / helpers 同层）
sys.path.insert(0, str(Path(__file__).resolve().parent))
from plan_io import (  # type: ignore  # noqa: E402
    read_index, read_resolution, write_resolution, downgrade_unresolved,
    update_msgbus_entry, _load_plan,
    inject_done_check_for_resolution,
)
from helpers.subprocess import run_python_subprocess  # type: ignore  # noqa: E402


def _load_plan_safe(plan_file):
    """plan_io._load_plan 的异常安全包装。失败返回 (None, None, None, None)。"""
    try:
        return _load_plan(plan_file)
    except Exception:
        return None, None, None, None

try:
    import yaml  # 用于 related_modules 扫描时读各 plan 的 swrs[].srs_anchor
except ImportError:  # pragma: no cover
    yaml = None


# source_anchors 格式举例（兼容 canonical 小写 sw-srs-... 与 legacy 大写 SW-SRS-...）：
#   "sw-srs-tlc25-2026.md:L1411 (FUN-0058 处理规则 ...)"
#   "SW-SRS-2026-001.md:L207"
_SRS_LINE_RE = re.compile(r"(?i)SW-SRS[^:]*\.md:L(\d+)")
# swrs[].srs_anchor 同格式
_PLAN_YAML_RE = re.compile(r"```yaml\s*\n(.*?)\n```", re.DOTALL)


def _plan_path_for(plan_dir, module_id):
    """构造/解析模块 plan 路径：canonical 小写 coding-plan-<mid>.md 优先，legacy 大写兜底。"""
    base = Path(plan_dir)
    canonical = base / f"coding-plan-{str(module_id).lower()}.md"
    if canonical.exists():
        return canonical
    legacy = base / f"coding-plan-{module_id}.md"
    if legacy.exists():
        return legacy
    return canonical

# related_modules 的 SRS 行号匹配窗口（行号差 ≤ FAN_OUT_WINDOW 视为同源）
FAN_OUT_WINDOW = 5


def _upsert_resolution_followup(plan_file, u_id):
    """更新已存在 resolution 条目的 followup_arch_update=true。成功返回 True。

    用于补救首次 apply-decision 忘记传 --followup-arch-update 的场景。
    直接修改 plan 文件的 YAML frontmatter，不依赖 plan_io.write_resolution。
    """
    if yaml is None:
        return False
    try:
        content = Path(plan_file).read_text(encoding='utf-8')
    except OSError:
        return False
    m = _PLAN_YAML_RE.search(content)
    if not m:
        return False
    try:
        data = yaml.safe_load(m.group(1)) or {}
    except yaml.YAMLError:
        return False
    resolutions = data.get("resolution") or []
    updated = False
    for r in resolutions:
        if r.get("id") == u_id:
            if not r.get("followup_arch_update"):
                r["followup_arch_update"] = True
                updated = True
            break
    if not updated:
        return False
    new_yaml = yaml.dump(data, allow_unicode=True, default_flow_style=False,
                         sort_keys=False).rstrip()
    new_content = re.sub(
        r'```yaml\s*\n.*?\n```',
        f"```yaml\n{new_yaml}\n```",
        content, count=1, flags=re.DOTALL,
    )
    try:
        Path(plan_file).write_text(new_content, encoding='utf-8')
    except OSError:
        return False
    return True


def _extract_srs_line(text):
    """从一段文本（source_anchors 或 srs_anchor）抽出首个 SRS 行号；找不到返回 None。"""
    if not isinstance(text, str):
        return None
    m = _SRS_LINE_RE.search(text)
    return int(m.group(1)) if m else None


def _collect_plan_files(index_file):
    """从 INDEX modules[].plan_file 收集存在的 plan 文件（v4.1 §5.3 index 驱动，覆盖多批次）。

    替代 glob plan_dir——批次化后模块 plan 可能跨多批次目录，glob 单一 plan_dir 会漏。
    INDEX 缺失/读失败 → 返回空列表（降级，不抛）。
    """
    try:
        data = read_index(index_file)
    except Exception:
        return []
    files = []
    seen = set()
    for m in data.get('modules') or []:
        pf = m.get('plan_file')
        if not pf or pf in seen:
            continue
        if Path(pf).exists():
            files.append(Path(pf))
            seen.add(pf)
    return sorted(files)


def _build_plan_swr_index(index_file):
    """构建 {plan_file: {module_id, module_name, swr_index: [(line_no, swr_id), ...]}} 索引。

    v4.1 §5.3：从 INDEX plan_file 集合读（覆盖多批次），替代 glob plan_dir。
    yaml 不可用时返回空列表；后续 related_modules 字段均为 []，不影响主流程。
    """
    index = []
    if yaml is None:
        return index
    for plan_file in _collect_plan_files(index_file):
        try:
            text = plan_file.read_text(encoding="utf-8")
        except OSError:
            continue
        m = _PLAN_YAML_RE.search(text)
        if not m:
            continue
        try:
            data = yaml.safe_load(m.group(1)) or {}
        except yaml.YAMLError:
            continue
        swr_lines = []
        for swr in data.get("swrs") or []:
            if not isinstance(swr, dict):
                continue
            line = _extract_srs_line(swr.get("srs_anchor", ""))
            if line is not None:
                swr_lines.append((line, swr.get("id", "")))
        index.append({
            "plan_file": str(plan_file),
            "module_id": data.get("module_id", ""),
            "module_name": data.get("module_name", ""),
            "swr_lines": swr_lines,
        })
    return index


def _find_related_modules(source_anchors, current_plan_file, plan_swr_index):
    """以 source_anchors[0] 的 SRS 行号 ±FAN_OUT_WINDOW 匹配其他 plan 的 swrs[].srs_anchor。

    返回 [{"module_id", "module_name", "srs_line", "matched_swr"}]，最多 5 条。
    """
    if not source_anchors or not plan_swr_index:
        return []
    target_line = None
    for anchor in source_anchors:
        target_line = _extract_srs_line(anchor)
        if target_line is not None:
            break
    if target_line is None:
        return []

    related = []
    for plan in plan_swr_index:
        if plan["plan_file"] == current_plan_file:
            continue
        # 取该 plan 中最接近 target_line 的 SWR
        hit = None
        best_dist = FAN_OUT_WINDOW + 1
        for line, swr_id in plan["swr_lines"]:
            dist = abs(line - target_line)
            if dist <= FAN_OUT_WINDOW and dist < best_dist:
                best_dist = dist
                hit = (line, swr_id)
        if hit:
            related.append({
                "module_id": plan["module_id"],
                "module_name": plan["module_name"],
                "srs_line": hit[0],
                "matched_swr": hit[1],
            })
    related.sort(key=lambda r: r["module_id"])
    return related[:5]


def scan_pending(index_file: str, severity_filter: str = "blocking") -> list:
    """Scan all plan files (from INDEX modules[].plan_file) for unresolved_pending matching severity filter.

    v4.1 §5.3：index 驱动（覆盖多批次目录），替代 glob plan_dir。

    severity_filter == "blocking" includes both 'blocking' and 'blocking_for_TASK-*'
    (uses str.startswith). severity_filter == "all" returns every pending item.

    Returns list of pending items ordered by severity then by plan filename.
    Each item carries `related_modules[]` (P2 fan-out hint).

    JSON 输出形态（--json 选项）：直接是 list，不是 dict。
    示例：
      [
        {
          "module_id": "MOD-004",            // 从 plan frontmatter 读（权威大写）
          "plan_file": "<INDEX modules[].plan_file 指向的批次 plan 路径>",
          "u_id": "U-001",
          "severity": "blocking",
          "topic": "...",
          "why": "...",
          "source_anchors": [...],
          "proposed_default": "...",
          "related_modules": [...],
          "followup_arch_update": false
        },
        ...
      ]
    使用方：`d = json.load(f); for item in d: ...`，不要做 `d.get('pending')`。
    """
    plan_swr_index = _build_plan_swr_index(index_file)

    items = []
    for plan_file in _collect_plan_files(index_file):
        try:
            res = read_resolution(str(plan_file))
        except Exception:
            continue
        # 优先从 plan frontmatter 读 module_id（权威大写，与 INDEX 一致）；
        # filename stem 仅作兜底（避免 plan 缺 frontmatter 时丢失 module_id）。
        _, plan_data, _, _ = _load_plan_safe(plan_file)
        module_id = (plan_data or {}).get('module_id') or (
            plan_file.stem[len("coding-plan-"):] if plan_file.stem.startswith("coding-plan-") else plan_file.stem
        )
        for u in res.get("unresolved_pending", []):
            sev = u.get("severity", "")
            # 已闭合（status=resolved）跳过 — 与 plan_io.read_resolution 兜底一致
            if (u.get('status') or '') == 'resolved':
                continue
            if severity_filter == "blocking" and not sev.startswith("blocking"):
                continue
            source_anchors = u.get("source_anchors", [])
            related = _find_related_modules(
                source_anchors, str(plan_file), plan_swr_index)
            items.append({
                "module_id": module_id,
                "plan_file": str(plan_file),
                "u_id": u.get("id", "U-?"),
                "severity": sev,
                "topic": u.get("topic", ""),
                "why": u.get("why", ""),
                "source_anchors": source_anchors,
                "proposed_default": u.get("proposed_default", ""),
                "related_modules": related,
                # 透传 worker 决策时写入的 followup_arch_update（步骤14 UF 自动路由依赖此字段；
                # read_resolution 的 unresolved_pending 项已保留，scan 须一并透传，否则 UF 路由失效）
                "followup_arch_update": u.get("followup_arch_update", False),
            })
    # 排序：blocking 优先（前缀），其次按文件名
    items.sort(key=lambda x: (0 if x["severity"] == "blocking" else 1, x["plan_file"]))
    return items


def _try_auto_fix_msgbus_conflict(metadata, plan_dir):
    """根据 unresolved.msgbus_conflict_metadata 自动统一字面（subscriber → publisher 一侧）。

    可自动修复:
      - sid_lparam_mismatch:    把所有 subscriber 的 lparam_schema 改成 publisher 一侧字面
      - dsc_share_data_mismatch: 把所有 subscriber 的 share_data 改成 publisher 一侧字面
    不可自动修复（返回 {fixed:0, reason}）:
      - missing_publisher / missing_lparam_schema / orphan_publish / multi_publisher /
        dsc_missing_publisher
      （这些需要 plan worker / 用户重新编辑 plan 文件补字段）

    Returns: {'fixed': N, 'rule': '...', 'updated_plans': [...]} 或
             {'fixed': 0, 'reason': '...'}
    """
    if not isinstance(metadata, dict):
        return {"fixed": 0, "reason": "no metadata"}
    t = metadata.get("type")

    if t == "sid_lparam_mismatch":
        pubs = metadata.get("publishers") or []
        subs = metadata.get("subscribers") or []
        if not pubs:
            return {"fixed": 0, "reason": "publisher empty in metadata"}
        pub_schema = pubs[0].get("schema", "")
        if not pub_schema:
            return {"fixed": 0, "reason": "publisher schema empty"}

        # 区分字面 schema 还是 baseline_ref（emit-msgbus-registry 用 'ref:' 前缀标记）
        if pub_schema.startswith("ref:"):
            update_key = "lparam_schema_ref"
            update_val = pub_schema[len("ref:"):]
        else:
            update_key = "lparam_schema"
            update_val = pub_schema

        mid = metadata.get("mid", "")
        sid = metadata.get("sid", "")
        updated_plans = []
        total_fixed = 0
        # 同步 publisher 一侧（确保字面与 metadata 一致；通常是 no-op，但保证健壮性）
        for pub in pubs:
            plan_path = _plan_path_for(plan_dir, pub['module_id'])
            if not plan_path.exists():
                continue
            ret = update_msgbus_entry(
                str(plan_path), "msg_publishes", mid, sid,
                {update_key: update_val},
            )
            if ret["matched"]:
                total_fixed += ret["matched"]
                updated_plans.append(str(plan_path))
        # 同步所有 subscriber
        for sub in subs:
            plan_path = _plan_path_for(plan_dir, sub['module_id'])
            if not plan_path.exists():
                continue
            ret = update_msgbus_entry(
                str(plan_path), "msg_subscribes", mid, sid,
                {update_key: update_val},
            )
            if ret["matched"]:
                total_fixed += ret["matched"]
                updated_plans.append(str(plan_path))
        return {
            "fixed": total_fixed,
            "rule": f"unified-to-publisher: {update_key}={update_val}",
            "updated_plans": updated_plans,
        }

    if t == "dsc_share_data_mismatch":
        pubs = metadata.get("publishers") or []
        subs = metadata.get("subscribers") or []
        if not pubs:
            return {"fixed": 0, "reason": "publisher empty in metadata"}
        pub_data = pubs[0].get("share_data", "")
        if not pub_data:
            return {"fixed": 0, "reason": "publisher share_data empty"}

        target = metadata.get("target_module", "")
        updated_plans = []
        total_fixed = 0
        for pub in pubs:
            plan_path = _plan_path_for(plan_dir, pub['module_id'])
            if not plan_path.exists():
                continue
            ret = update_msgbus_entry(
                str(plan_path), "dsc_publishes", None, target,
                {"share_data": pub_data},
            )
            if ret["matched"]:
                total_fixed += ret["matched"]
                updated_plans.append(str(plan_path))
        for sub in subs:
            plan_path = _plan_path_for(plan_dir, sub['module_id'])
            if not plan_path.exists():
                continue
            ret = update_msgbus_entry(
                str(plan_path), "dsc_subscribes", None, target,
                {"share_data_schema": pub_data},
            )
            if ret["matched"]:
                total_fixed += ret["matched"]
                updated_plans.append(str(plan_path))
        return {
            "fixed": total_fixed,
            "rule": f"unified-to-publisher: share_data={pub_data}",
            "updated_plans": updated_plans,
        }

    return {"fixed": 0, "reason": f"conflict type {t!r} requires manual plan edit"}


def apply_decision(
    plan_file: str,
    u_id: str,
    decision_type: str,            # accept_default | custom | skip | downgrade
    decision_text: str = "",
    action: str = "",
    followup: str = "",
    followup_arch_update: bool = False,
    affected_tasks=None,
    decided_by: str = "user",
    module_id: str = "",            # for commit message
    plan_dir: str = "",             # 用于 msgbus 自动修复时定位其他 plan 文件
    index_file: str = "",           # （可选）决议后回写 coding-plan-index.md
    skip_commit: bool = False,      # 测试用：跳过 git commit；生产路径默认 False
) -> dict:
    """Apply a single decision; write to plan_io and commit via transition.py.

    若被决议的 unresolved 含 msgbus_conflict_metadata 且 decision_type 为
    accept_default / custom，apply 后会自动调用 _try_auto_fix_msgbus_conflict
    把所有 subscriber 的字面统一到 publisher 一侧。

    若 index_file 与 module_id 均提供，决议 / 降级后会回写 coding-plan-index.md
    对应模块的 blocking_unresolved 字段（避免 do 阶段 gate check 按陈旧
    index 数据误拦已决议模块）。index_file 为空字符串时跳过回写。
    """
    output = {"u_id": u_id, "plan_file": plan_file}

    # 读 unresolved 用于：(a) accept_default 取 proposed_default
    #                    (b) 检查 msgbus_conflict_metadata
    unresolved_data = None
    _, _full_data, _, _ = _load_plan_safe(plan_file)
    if _full_data:
        for u in _full_data.get("unresolved") or []:
            if u.get("id") == u_id:
                unresolved_data = u
                break

    # 自动从 unresolved 透传 followup_arch_update（worker 决策时已写入）
    # 命令行 --followup-arch-update 显式覆盖（True 优先；不会反向覆盖为 False）
    if not followup_arch_update and unresolved_data and unresolved_data.get('followup_arch_update'):
        followup_arch_update = True

    # index 回写条件：index_file + module_id 都提供
    sync_index = bool(index_file) and bool(module_id)

    # Upsert: 若 resolution 已存在且仅需补设 followup_arch_update，直接修改 YAML
    _skip_resolution_write = False
    if decision_type in ("accept_default", "custom"):
        existing_resolutions = (_full_data or {}).get("resolution") or []
        for r in existing_resolutions:
            if r.get("id") == u_id:
                # Resolution 已存在
                if followup_arch_update and not r.get("followup_arch_update"):
                    # 需要更新 followup_arch_update
                    if _upsert_resolution_followup(plan_file, u_id):
                        output["action"] = "updated_resolution_followup"
                        _skip_resolution_write = True
                        break  # 更新成功，跳出循环继续走 commit
                    else:
                        output["action"] = "upsert_failed"
                        return output
                else:
                    # 无需变更（值已相同 或 未请求更新）
                    output["action"] = "skipped_resolution_exists"
                    return output
        # 循环结束：要么找到了并 break（upsert 成功），要么没找到（正常新决议流程）

    if not _skip_resolution_write:
        # P4 反懒决议：decision 命中"do 阶段查找/确认"模式 → 输出 warning（不阻断，M-X15）
        _dec_text = ""
        if decision_type == "accept_default":
            _dec_text = (unresolved_data or {}).get("proposed_default", "") or decision_text
        elif decision_type == "custom":
            _dec_text = decision_text
        if _dec_text:
            import re as _re
            if _re.search(r"(?:coding-do|编码阶段|do\s*阶段|coding do)[^\n]{0,40}(?:查找|确认|提取|落地|搜索)", _dec_text):
                output["lazy_resolution_warning"] = {
                    "u_id": u_id,
                    "message": "decision 命中懒决议模式（M-X15：禁止'do 阶段查找/确认'类推迟）",
                    "decision_snippet": _dec_text[:120],
                    "hint": "建议回 plan 当场 grep 出具体签名/类型写进 upstream_apis；例外：依赖同轮产出的确认可推迟但须指向具体模块+字段",
                }
        if decision_type == "accept_default":
            proposed = (unresolved_data or {}).get("proposed_default", "")
            resolution_dict = {
                "decision": proposed or decision_text,
                "decided_by": decided_by,
                "action": action,
                "followup": followup,
                "followup_arch_update": followup_arch_update,
            }
            write_resolution(
                plan_file, u_id, resolution_dict,
                sync_index=sync_index,
                index_file=index_file or None,
                module_id=module_id or None,
            )
            output["action"] = "wrote_resolution_accept_default"

        elif decision_type == "custom":
            resolution_dict = {
                "decision": decision_text,
                "decided_by": decided_by,
                "action": action,
                "followup": followup,
                "followup_arch_update": followup_arch_update,
            }
            write_resolution(
                plan_file, u_id, resolution_dict,
                sync_index=sync_index,
                index_file=index_file or None,
                module_id=module_id or None,
            )
            output["action"] = "wrote_resolution_custom"

        elif decision_type == "skip":
            output["action"] = "skipped"
            return output  # no plan write, no commit

        elif decision_type == "downgrade":
            if affected_tasks:
                new_severity = f"blocking_for_TASK-{affected_tasks[0]}"
            else:
                new_severity = "blocking_for_TASK-UNKNOWN"
            downgrade_unresolved(
                plan_file, u_id, new_severity,
                affected_tasks=affected_tasks or [],
                sync_index=sync_index,
                index_file=index_file or None,
                module_id=module_id or None,
            )
            output["action"] = "downgraded"
            output["new_severity"] = new_severity

        else:
            raise ValueError(f"Unknown decision_type: {decision_type}")

    # ---- msgbus 字面自动修复 ----
    # 若该 unresolved 含 msgbus_conflict_metadata 且决议是 accept/custom，
    # 自动把所有 subscriber 的 sid/lparam_schema/share_data 对齐到 publisher 一侧。
    if not _skip_resolution_write and decision_type in ("accept_default", "custom") and unresolved_data:
        meta = unresolved_data.get("msgbus_conflict_metadata")
        if meta:
            # plan_dir 缺省时从 plan_file 父目录推断
            resolved_plan_dir = plan_dir or str(Path(plan_file).parent)
            fix_ret = _try_auto_fix_msgbus_conflict(meta, resolved_plan_dir)
            output["msgbus_auto_fix"] = fix_ret

    # ---- done_check 自动注入（优化 2，2026-05-27 引入） ----
    # accept_default / custom 决议后把决议关键句注入对应 TASK 的 done_check + 配对 SC
    # 的 check_scope，把"纸面决议"升级为"机器可验证落地"。
    # 仅新决议时注入；upsert 更新 followup 时不重复注入。
    if not _skip_resolution_write and decision_type in ("accept_default", "custom"):
        if decision_type == "accept_default":
            inject_text = (unresolved_data or {}).get("proposed_default", "")
        else:
            # custom：优先用 decision_text；空时回退 proposed_default
            inject_text = decision_text or (unresolved_data or {}).get(
                "proposed_default", "")
        if inject_text:
            try:
                inject_ret = inject_done_check_for_resolution(
                    plan_file, u_id, inject_text)
                output["auto_inject_done_check"] = inject_ret
            except Exception as e:  # noqa: BLE001
                output["auto_inject_done_check"] = {
                    "injected": 0, "targets": [], "attempted_targets": [],
                    "skipped_reason": f"error: {e!r}",
                }
        else:
            output["auto_inject_done_check"] = {
                "injected": 0, "targets": [], "attempted_targets": [],
                "skipped_reason": "decision_text_and_proposed_default_both_empty",
            }

    # commit via transition.py（走 D→B 路径）
    commit_msg_summary = (decision_text or "proposed_default")[:40]
    if decision_type in ("accept_default", "custom"):
        prefix_msg = f"决议 {module_id} {u_id}（{commit_msg_summary}）"
    else:
        prefix_msg = f"降级 {module_id} {u_id} severity"

    # commit-files：除主 plan 外，把 msgbus 自动修复涉及的其他 plan 也加入
    commit_files = plan_file
    extra_plans = output.get("msgbus_auto_fix", {}).get("updated_plans") or []
    if extra_plans:
        # transition.py --commit-files 用逗号分隔
        unique_files = [plan_file] + [p for p in extra_plans if p != plan_file]
        commit_files = ",".join(unique_files)

    if not skip_commit:
        # transition.py 以 LD-037 vendor 形式随包分发，两宿主包布局不同（ISSUE-03）：
        #   yxspec-swe-coding-do → scripts/transition.py（同目录）
        #   swe-coding-plan      → scripts/skills/coding-state-transition/scripts/transition.py
        # 按 env 覆盖 → 同目录 → coding-state-transition vendor 位 三级候选探测；
        # 全 miss 时输出候选清单诊断（不再静默 commit_status=failed）。
        _here = Path(__file__).resolve().parent
        _tr_candidates = [
            Path(os.environ['YXSPEC_TRANSITION']).resolve()
            if os.environ.get('YXSPEC_TRANSITION') else None,
            _here / 'transition.py',
            _here.parent / 'skills' / 'coding-state-transition' / 'scripts' / 'transition.py',
        ]
        _tr = next((c for c in _tr_candidates if c and c.is_file()), None)
        if _tr is None:
            output["commit_status"] = "failed"
            output["commit_stderr"] = ("transition.py not found; candidates: "
                                       + ", ".join(str(c) for c in _tr_candidates if c))
            return output
        proc = run_python_subprocess([
            str(_tr),
            "--module", module_id or "COMMON",
            "--to", "planned",                  # 不实际改 status，但 transition 需要 --to
            "--no-time-stamp",                  # 决议不更新时间
            "--commit-files", commit_files,
            "--commit-prefix", "Doc",
            "--commit-message-body", prefix_msg,
        ], timeout=120)
        output["commit_returncode"] = proc.rc
        if proc.rc != 0:
            output["commit_stderr"] = proc.stderr[-400:] if proc.stderr else ""
            output["commit_status"] = "failed"
        else:
            output["commit_status"] = "ok"
            # transition 顶层 rc=0 时 commit 段仍可能 fail（其降级语义：commit 失败不阻断
            # 状态写入）。解析 stdout JSON 的 commit.status，防 commit 失败被静默标 ok。
            try:
                _tr_out = json.loads(proc.stdout) if proc.stdout.strip() else {}
                _commit = _tr_out.get("commit") or {}
                if _commit.get("status") not in (None, "ok"):
                    output["commit_status"] = "failed"
                    output["commit_stderr"] = str(
                        _commit.get("stderr") or _commit.get("stdout") or "")[-400:]
            except json.JSONDecodeError:
                pass
    return output


def main():
    parser = argparse.ArgumentParser(description="Resolution dialog data prep + apply")
    # dest="cmd" 与子命令 --action 参数命名空间隔离
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan-pending")
    p_scan.add_argument("--index-file", default="project/tasks/coding-plan/coding-plan-index.md",
                        help="INDEX 文件，从中读 modules[].plan_file（v4.1 §5.3 不硬编码 plan_dir）")
    p_scan.add_argument("--severity-filter", default="blocking")
    p_scan.add_argument("--json", action="store_true")

    p_apply = sub.add_parser("apply-decision")
    p_apply.add_argument("--plan-file", required=True)
    p_apply.add_argument("--u-id", required=True)
    p_apply.add_argument(
        "--decision-type",
        choices=["accept_default", "custom", "skip", "downgrade"],
        required=True,
    )
    p_apply.add_argument("--decision-text", default="")
    p_apply.add_argument("--action", default="")
    p_apply.add_argument("--followup", default="")
    p_apply.add_argument("--followup-arch-update", action="store_true")
    p_apply.add_argument("--affected-tasks", help="comma-separated TASK-IDs (for downgrade)")
    p_apply.add_argument("--decided-by", default="user")
    p_apply.add_argument("--module-id", "--module", dest="module_id", default="")
    p_apply.add_argument("--plan-dir", default="",
                        help="msgbus 自动修复时定位其他 plan 文件；缺省取 plan_file 父目录")
    p_apply.add_argument("--index-file", default="",
                        help="（可选）决议后回写 coding-plan-index.md 的 blocking_unresolved"
                             "（需同时传 --module-id 才生效）")

    args = parser.parse_args()

    if args.cmd == "scan-pending":
        items = scan_pending(args.index_file, args.severity_filter)
        if args.json:
            print(json.dumps(items, indent=2, ensure_ascii=False))
        else:
            for it in items:
                print(f"{it['u_id']} [{it['severity']}] {it['plan_file']}: {it['topic'][:50]}")
        sys.exit(0)

    if args.cmd == "apply-decision":
        affected = args.affected_tasks.split(",") if args.affected_tasks else None
        result = apply_decision(
            plan_file=args.plan_file, u_id=args.u_id,
            decision_type=args.decision_type, decision_text=args.decision_text,
            action=args.action, followup=args.followup,
            followup_arch_update=args.followup_arch_update,
            affected_tasks=affected,
            decided_by=args.decided_by, module_id=args.module_id,
            plan_dir=args.plan_dir,
            index_file=args.index_file,
        )
        # 写后校验：accept/custom 决议后立即 read_resolution 验证目标 unresolved
        # 已从 unresolved_pending 移除（severity 变为 resolved）；否则视为静默吞写入（exit 1）
        if args.decision_type in ("accept_default", "custom"):
            try:
                res = read_resolution(args.plan_file)
                still_pending = [u for u in res.get("unresolved_pending", [])
                                 if u.get("id") == args.u_id]
                if still_pending:
                    result["verify_status"] = "fail_still_pending"
                    result["verify_detail"] = (
                        f"apply-decision 后 unresolved[{args.u_id}] 仍存在于 "
                        f"unresolved_pending[]，可能是 plan_io.write_resolution 未生效"
                    )
                    print(json.dumps(result, indent=2, ensure_ascii=False))
                    sys.exit(1)
                result["verify_status"] = "ok"
            except Exception as e:
                result["verify_status"] = "fail_read_error"
                result["verify_detail"] = str(e)
                print(json.dumps(result, indent=2, ensure_ascii=False))
                sys.exit(1)
        if result.get("commit_status") == "failed":
            print(json.dumps(result, indent=2, ensure_ascii=False))
            sys.exit(2)
        print(json.dumps(result, indent=2, ensure_ascii=False))
        sys.exit(0)


if __name__ == "__main__":
    main()
