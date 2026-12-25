# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/pipeline_state.py
# │ 原型：多命令共享脚本——主会话统一归位 core/scripts/ops/ 后本副本退役。
# │ 除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pipeline_state.py — SWE.4 编码流水线状态事实账本

单事实源：模块编码生命周期 + 上次成功 SHA + fix_history。
任何不一致按"最严事实"收敛（result=failed 但索引=done → 一律按 failed 修正）。

子命令（M1 落地范围）：
  reconcile     按 §6.4.2 算法收敛 5 事实源 → pipeline_state.json
  read          读 pipeline_state.json 中指定模块字段
  mark-success  do 命令完成单模块 commit 后写入 last_success_sha
  restore       按 last_success_sha 还原工作区源文件（不产生 commit）

子命令（M2~M3）：
  classify-fix       按错误信号产出 confidence + candidate_modules
  mark-fix-round     追加 fix_history 条目 + 卡死检测
  mark-verified      verify 全通过写入 verified_at
  build-s1-errors    从 s1_stability.json 构造 errors-json（供 mark-fix-round 消费）

退出码：
  0 成功（含 drift 修正）
  1 致命 drift 无法自动收敛 / 输入参数错
  2 输入文件不存在 / 解析失败
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

# Windows 兜底 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
if hasattr(sys.stderr, 'reconfigure'):
    try:
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

try:
    import yaml
except ImportError:
    print(
        json.dumps({'error': 'PyYAML not installed; pip install pyyaml'},
                   ensure_ascii=False),
        file=sys.stderr,
    )
    sys.exit(2)


SCHEMA_VERSION = 'pipeline-state/v1'

# F'：pipeline_state.json 随批次走（coding-{seq}/），顶层不保留（DEFAULT_STATE_FILE 已删）。
DEFAULT_INDEX_FILE = 'project/tasks/coding-plan/coding-plan-index.md'
# legacy 大写索引名（迁移前历史工程）；reader 兜底用
LEGACY_INDEX_FILE = 'project/tasks/coding-plan/coding-plan-INDEX.md'
DEFAULT_DO_DIR = 'project/tasks/coding-do'
DEFAULT_GITMODULES = '.gitmodules'


def _current_batch_index(root: Path) -> Path | None:
    """F' §4.3：扫当前批次 coding-{seq}/coding-plan-index.md，存在则返回，否则 None。"""
    try:
        from coding_batch import current_batch
        batch = current_batch(root)
        if batch:
            cand = root / 'project' / 'tasks' / f'coding-{batch}' / 'coding-plan-index.md'
            if cand.exists():
                return cand
    except Exception:
        pass
    return None


def resolve_index_file(root: Path, given: str | None = None) -> Path:
    """解析编码索引文件（F' §4.3 批次优先 + legacy 回退）：
    given 非空 → 透传；否则优先当前批次 INDEX；回退 canonical 顶层（过渡兼容）/ legacy 大写。
    """
    if given:
        return Path(given)
    batch_idx = _current_batch_index(root)
    if batch_idx is not None:
        return batch_idx
    canonical = root / DEFAULT_INDEX_FILE
    if canonical.exists():
        return canonical
    legacy = root / LEGACY_INDEX_FILE
    if legacy.exists():
        return legacy
    return canonical


def resolve_state_file(root: Path, given: str | None = None) -> Path:
    """解析 pipeline_state.json（F' §4.3 批次优先；顶层不保留，无批次 raise）：
    given 非空 → 透传；否则返回当前批次 pipeline_state.json（read 语义：须已存在）。
    无当前批次 / 批次 state 未创建 → raise FileNotFoundError（F' 顶层全空，state 强制随批次；
    读调用方 gate_check/next_decision 以 try/except 兜底降级为空 state）。
    """
    if given:
        return Path(given)
    from coding_batch import current_batch
    batch = current_batch(root)
    if not batch:
        raise FileNotFoundError(
            "no active coding batch; pipeline_state.json is batch-scoped (F' 顶层不保留)")
    cand = root / 'project' / 'tasks' / f'coding-{batch}' / 'pipeline_state.json'
    if not cand.exists():
        raise FileNotFoundError(
            f"batch pipeline_state.json not found: {cand}（批次 {batch} 尚未 reconcile）")
    return cand


def resolve_state_file_for_write(root: Path, given: str | None = None) -> Path:
    """解析 pipeline_state.json 写入目标（F' Task7b write 语义）：
    given 非空 → 透传；否则返回当前批次 pipeline_state.json（不检查存在，save_state 创建）。
    无当前批次 → raise FileNotFoundError（write 返回 None 会变 "None" 字符串破坏 save_state，
    且 F' 顶层不保留，write 必须落批次路径）。
    """
    if given:
        return Path(given)
    from coding_batch import current_batch
    batch = current_batch(root)
    if not batch:
        raise FileNotFoundError(
            "no active coding batch; pipeline_state.json is batch-scoped (F' 顶层不保留)")
    return root / 'project' / 'tasks' / f'coding-{batch}' / 'pipeline_state.json'


from plan_io import extract_frontmatter_yaml, VERIFIED_PREV_ALLOWED  # noqa: E402


# ---------- 通用工具 ----------

def now_str() -> str:
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def atomic_write(path: Path, content: str) -> None:
    """tempfile + os.replace 原子化写入。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(
        prefix=path.name + '.', suffix='.tmp', dir=str(path.parent),
    )
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
            f.write(content)
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def run_git(args: list[str], cwd: str | None = None,
            check: bool = False) -> tuple[int, str, str]:
    proc = subprocess.run(
        ['git', *args], cwd=cwd, capture_output=True, text=True,
        encoding='utf-8', errors='replace',
    )
    if check and proc.returncode != 0:
        raise RuntimeError(
            f'git {" ".join(args)} failed (rc={proc.returncode}): {proc.stderr.strip()}'
        )
    return proc.returncode, proc.stdout, proc.stderr


def load_gitmodules(repo_root: Path) -> list[str]:
    gmf = repo_root / DEFAULT_GITMODULES
    if not gmf.exists():
        return []
    paths = []
    text = gmf.read_text(encoding='utf-8', errors='replace')
    for m in re.finditer(r'^\s*path\s*=\s*(.+?)\s*$', text, re.MULTILINE):
        paths.append(m.group(1).strip())
    return paths


def find_submodule_root(file_path: str, submodule_paths: list[str]) -> str | None:
    """返回 file_path 归属的 submodule path（最长前缀匹配）；不在任何 submodule 中返回 None。"""
    norm = file_path.replace('\\', '/')
    best = None
    for sp in submodule_paths:
        sp_norm = sp.replace('\\', '/').rstrip('/')
        if norm == sp_norm or norm.startswith(sp_norm + '/'):
            if best is None or len(sp_norm) > len(best):
                best = sp_norm
    return best


def group_files_by_repo(file_paths: list[str],
                        submodules: list[str]) -> dict[str, list[str]]:
    """按归属仓库分组：{'.': [files], 'project/source/app_src': [rel_files]}"""
    groups: dict[str, list[str]] = {}
    for fp in file_paths:
        sub = find_submodule_root(fp, submodules)
        norm = fp.replace('\\', '/')
        if sub is None:
            groups.setdefault('.', []).append(norm)
        else:
            sub_norm = sub.rstrip('/')
            if norm.startswith(sub_norm + '/'):
                rel = norm[len(sub_norm) + 1:]
            elif norm == sub_norm:
                rel = ''
            else:
                rel = norm
            groups.setdefault(sub_norm, []).append(rel)
    return {k: v for k, v in groups.items() if v}


# ---------- 状态文件 / 索引 / 结果文件 读取 ----------

def load_state(state_file: Path) -> dict:
    if not state_file.exists():
        return {
            'schema': SCHEMA_VERSION,
            'generated_at': now_str(),
            'spec_id': '',
            'modules': {},
            'drift': [],
        }
    try:
        return json.loads(state_file.read_text(encoding='utf-8'))
    except Exception as e:
        raise RuntimeError(f'failed to parse {state_file}: {e}')


def save_state(state_file: Path, state: dict) -> None:
    state['generated_at'] = now_str()
    atomic_write(
        state_file,
        json.dumps(state, ensure_ascii=False, indent=2) + '\n',
    )


INDEX_HEADER_TITLE_RE = re.compile(r'^## ', re.MULTILINE)


def load_index(index_file: Path) -> dict:
    """读 coding-plan-index.md，返回 frontmatter 字段（含 modules: 列表）。

    格式来自 plan_io.py：开头 # 标题 + 中间 YAML 字段（含 modules:） + `## 模块列表` 之后是派生表。
    """
    text = index_file.read_text(encoding='utf-8')
    m = INDEX_HEADER_TITLE_RE.search(text)
    header_text = text[:m.start()] if m else text

    yaml_lines = []
    for line in header_text.split('\n'):
        s = line.strip()
        if s.startswith('#'):
            continue
        yaml_lines.append(line)
    yaml_text = '\n'.join(yaml_lines)
    try:
        data = yaml.safe_load(yaml_text) or {}
    except yaml.YAMLError as e:
        raise RuntimeError(f'failed to parse index frontmatter: {e}')

    if not isinstance(data, dict):
        data = {}
    return data


def _strip_md_intro(text: str) -> str:
    lines = text.split('\n')
    yaml_start = 0
    for i, ln in enumerate(lines):
        s = ln.strip()
        if not s:
            continue
        if s.startswith('#') or s.startswith('>') or s.startswith('-'):
            continue
        if re.match(r'^[A-Za-z_][\w_]*\s*:', s):
            yaml_start = i
            break
    return '\n'.join(lines[yaml_start:])


def load_result_yaml(path: Path) -> dict | None:
    """容错读取裸 YAML 或 ```yaml 块或 --- frontmatter ---。"""
    if not path.exists():
        return None
    try:
        text = path.read_text(encoding='utf-8')
    except OSError:
        return None
    # 1) ```yaml ``` 块（复用 plan_io 公共解析器）
    data = extract_frontmatter_yaml(text)
    if data:
        return data
    # 2) --- frontmatter ---
    fm = re.match(r'^---\s*\n(.*?)\n---\s*\n', text, re.DOTALL)
    if fm:
        try:
            data = yaml.safe_load(fm.group(1))
            if isinstance(data, dict):
                return data
        except yaml.YAMLError:
            pass
    # 3) 裸 YAML
    try:
        data = yaml.safe_load(_strip_md_intro(text))
        if isinstance(data, dict):
            return data
    except yaml.YAMLError:
        pass
    return None


# ---------- 源文件路径解析 ----------

def read_source_files(module_meta: dict, repo_root: Path, do_dir: Path,
                      prev_module_state: dict) -> list[str]:
    """优先级：plan frontmatter > result frontmatter > pipeline_state.last_success_files。"""
    plan_files = module_meta.get('source_files')
    if isinstance(plan_files, list) and plan_files:
        return [str(x) for x in plan_files]

    plan_file = module_meta.get('plan_file')
    if plan_file:
        candidate = repo_root / plan_file
        if candidate.exists():
            data = load_result_yaml(candidate)
            if data and isinstance(data.get('source_files'), list):
                return [str(x) for x in data['source_files']]

    module_id = module_meta.get('module_id')
    if module_id:
        result_path = do_dir / f'coding-result-{module_id}.md'
        result = load_result_yaml(result_path)
        if result and isinstance(result.get('source_files'), list):
            return [str(x) for x in result['source_files']]

    last_files = prev_module_state.get('last_success_files') or []
    return [str(x) for x in last_files]


# ---------- worktree / 还原 / 清理 ----------

def detect_worktree_status(file_paths: list[str], repo_root: Path,
                           submodules: list[str]) -> str:
    """返回 'clean' / 'dirty' / 'unknown'。"""
    if not file_paths:
        return 'unknown'
    groups = group_files_by_repo(file_paths, submodules)
    for sub, files in groups.items():
        cwd = str(repo_root) if sub == '.' else str(repo_root / sub)
        if not Path(cwd).exists():
            return 'unknown'
        rc, out, _ = run_git(['status', '--porcelain', '--', *files], cwd=cwd)
        if rc != 0:
            return 'unknown'
        if out.strip():
            return 'dirty'
    return 'clean'


def restore_files(sha: str, file_paths: list[str], repo_root: Path,
                  submodules: list[str], dry_run: bool) -> list[dict]:
    """按 git checkout <sha> -- <files> 还原；submodule 自适应。"""
    actions: list[dict] = []
    if not sha or not file_paths:
        return actions
    groups = group_files_by_repo(file_paths, submodules)
    for sub, files in groups.items():
        cwd = str(repo_root) if sub == '.' else str(repo_root / sub)
        cmd_str = f'git checkout {sha} -- ' + ' '.join(files)
        entry = {'action': 'git_checkout', 'cwd': sub, 'sha': sha,
                 'files': files, 'cmd': cmd_str}
        if not dry_run:
            rc, _, err = run_git(['checkout', sha, '--', *files], cwd=cwd)
            if rc != 0:
                entry['error'] = err.strip() or f'rc={rc}'
        actions.append(entry)
    return actions


def cleanup_unborn(file_paths: list[str], repo_root: Path,
                   dry_run: bool) -> list[dict]:
    """rm -f 半成品文件（首次失败无 last_success_sha 时使用）。"""
    actions: list[dict] = []
    for fp in file_paths:
        full = repo_root / fp
        if full.exists():
            entry = {'action': 'rm', 'file': fp}
            if not dry_run:
                try:
                    full.unlink()
                except OSError as e:
                    entry['error'] = str(e)
            actions.append(entry)
    return actions


def delete_result_checkpoint(module_id: str, do_dir: Path,
                             dry_run: bool) -> list[dict]:
    actions: list[dict] = []
    for fname in (f'coding-result-{module_id}.md',
                  f'coding-checkpoint-{module_id}.md'):
        p = do_dir / fname
        if p.exists():
            entry = {'action': 'rm', 'file': str(p)}
            if not dry_run:
                try:
                    p.unlink()
                except OSError as e:
                    entry['error'] = str(e)
            actions.append(entry)
    return actions


# 失败 result 归档保留份数；供 do.md §9 自动 rebake 扫描
# 超过 ARCHIVE_KEEP_N 的更老归档被删除以防膨胀
ARCHIVE_KEEP_N = 3
ARCHIVE_SUBDIR = 'archive'


def archive_result_checkpoint(module_id: str, do_dir: Path,
                              dry_run: bool) -> list[dict]:
    """把失败的 coding-result-{module_id}.md 移到归档目录而非直接删除，
    供 §9 自动 rebake 与人工接手时读取 previous_failures 上下文。

    归档命名：{do_dir}/archive/coding-result-{module_id}.failed-{YYYYMMDD-HHMMSS}.md
    checkpoint 文件继续删除（中间态，无诊断价值，保留反而误导续跑判定）。
    每模块归档目录最多保留 ARCHIVE_KEEP_N 份；按文件名时间戳排序，更老的删除。
    """
    actions: list[dict] = []
    archive_dir = do_dir / ARCHIVE_SUBDIR

    # 1) 归档 result 文件
    result_path = do_dir / f'coding-result-{module_id}.md'
    if result_path.exists():
        ts = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
        archive_name = f'coding-result-{module_id}.failed-{ts}.md'
        archive_path = archive_dir / archive_name
        entry = {
            'action': 'archive',
            'src': str(result_path),
            'dst': str(archive_path),
        }
        if not dry_run:
            try:
                archive_dir.mkdir(parents=True, exist_ok=True)
                result_path.rename(archive_path)
            except OSError as e:
                entry['error'] = str(e)
        actions.append(entry)

    # 2) 删除 checkpoint（无诊断价值）
    cp_path = do_dir / f'coding-checkpoint-{module_id}.md'
    if cp_path.exists():
        entry = {'action': 'rm', 'file': str(cp_path)}
        if not dry_run:
            try:
                cp_path.unlink()
            except OSError as e:
                entry['error'] = str(e)
        actions.append(entry)

    # 3) 清理过期归档（保留最近 ARCHIVE_KEEP_N 份）
    if archive_dir.exists():
        pattern = f'coding-result-{module_id}.failed-*.md'
        archives = sorted(
            archive_dir.glob(pattern),
            key=lambda p: p.name,
            reverse=True,
        )
        for old in archives[ARCHIVE_KEEP_N:]:
            entry = {'action': 'rm_archive', 'file': str(old)}
            if not dry_run:
                try:
                    old.unlink()
                except OSError as e:
                    entry['error'] = str(e)
            actions.append(entry)

    return actions


# ---------- reconcile ----------

_DO_DIR_FROM_PLAN = re.compile(r'^(.*coding-\d{8}-\d{3}/)plan/')


def _derive_do_dir(plan_file_rel: str, repo_root: Path) -> Path:
    """从 plan_file 反推 do_dir（B1/M2）。

    plan_file = .../coding-{date}-{seq}/plan/coding-plan-mod-{nnn}.md → .../coding-{date}-{seq}/do
    顶层 legacy（coding-plan/）或空 → 回退 project/tasks/coding-do
    """
    if plan_file_rel:
        m = _DO_DIR_FROM_PLAN.match(plan_file_rel.replace('\\', '/'))
        if m:
            return Path(repo_root) / (m.group(1) + 'do')
    return Path(repo_root) / DEFAULT_DO_DIR


def reconcile_module(module_meta: dict, prev_modules: dict,
                     repo_root: Path, submodules: list[str],
                     dry_run: bool) -> tuple[dict, list[dict]]:
    """单模块按 §6.4.2 算法收敛，返回 (新状态, drift 条目列表)。

    v4.1 §5.4 B1：do_dir 从 module_meta['plan_file'] 反推（删形参）。
    """
    module_id = module_meta.get('module_id', '')
    declared_status = str(module_meta.get('status', '') or 'unknown')
    prev_raw = prev_modules.get(module_id) or {}
    prev = dict(prev_raw)

    plan_file_rel = module_meta.get('plan_file', '')
    plan_path = repo_root / plan_file_rel if plan_file_rel else None
    do_dir = _derive_do_dir(plan_file_rel, repo_root)  # B1: 从 plan_file 反推
    result_path = do_dir / f'coding-result-{module_id}.md'
    checkpoint_path = do_dir / f'coding-checkpoint-{module_id}.md'

    plan_exists = bool(plan_path and plan_path.exists())
    result = load_result_yaml(result_path)
    checkpoint = load_result_yaml(checkpoint_path)

    self_check = result.get('self_check') if result else None
    next_task = (result or {}).get('next_task') or ''

    last_success_sha = prev.get('last_success_sha') or ''
    last_success_submodule_sha = prev.get('last_success_submodule_sha') or ''
    last_success_at = prev.get('last_success_at') or ''
    last_success_files = prev.get('last_success_files') or []

    source_files = read_source_files(module_meta, repo_root, do_dir, prev)
    worktree = detect_worktree_status(source_files, repo_root, submodules)

    actions: list[dict] = []
    warnings: list[str] = []

    auto_healed_review_failed = False

    # review_failed 短路：编排器侧 review 门已判定失败，强制 failed，不走 §6.4.2
    # 这是粘性标志：清理半成品 + 删 result/checkpoint，但保留 review_failed=true
    # 直到人工通过 mark-review-cleared（未来）或重新 mark-success 才清除。
    if prev.get('review_failed'):
        # 自愈规则：若索引已 done 且 worker 自述 passed → review_failed 是残留粘性标志
        # （编排器 crash 导致 mark-review-cleared 未被调用），自动清除并进入正常收敛
        if declared_status == 'done' and self_check == 'passed':
            auto_healed_review_failed = True
            warnings.append(
                'auto_cleared_stale_review_failed: index=done + self_check=passed '
                '→ review_failed 粘性标志自动清除（可能由编排器异常中断导致残留）'
            )
        else:
            actions += cleanup_unborn(source_files, repo_root, dry_run)
            actions += archive_result_checkpoint(module_id, do_dir, dry_run)
            new_status = 'failed'
            drift: list[dict] = []
            if new_status != declared_status:
                drift.append({
                    'module_id': module_id,
                    'from': declared_status,
                    'to': new_status,
                    'reason': 'review_failed=true (sticky; forced failed regardless of self_check)',
                })
            module_state = {
                'status': new_status,
                'last_success_sha': '',
                'last_success_submodule_sha': '',
                'last_success_at': last_success_at,
                'last_success_files': [],
                'evidence': {
                    'plan_file': 'exists' if plan_exists else 'missing',
                    'result_file': (
                        f'self_check={self_check}' if self_check is not None
                        else ('parse_error' if result_path.exists() else 'missing')
                    ),
                    'checkpoint_file': (
                        f'next_task={(checkpoint or {}).get("next_task", "null")}'
                        if checkpoint is not None
                        else ('missing' if not checkpoint_path.exists() else 'parse_error')
                    ),
                    'worktree_clean': worktree == 'clean',
                    'worktree': worktree,
                },
                'fix_history': prev.get('fix_history', []),
                'warnings': warnings + ['review_failed sticky flag set; status forced failed'],
                'reconcile_actions': actions,
                'review_failed': True,
                'review_failed_at': prev.get('review_failed_at', ''),
                'review_failed_summary': prev.get('review_failed_summary', ''),
            }
            return module_state, drift

    # §6.4.2 收敛矩阵
    # verified 终态优先：已验证模块在无新失败证据时保持 verified（self_check=='failed'
    # 表示验证后出现新故障，落入矩阵降级回滚）。
    if (prev.get('status') == 'verified' and declared_status == 'verified'
            and self_check != 'failed'):
        new_status = 'verified'
        if worktree != 'clean':
            warnings.append(
                'verified module has uncommitted changes after verify '
                '(manual_diff; re-verify if changes affect verified scope)'
            )
    elif self_check == 'passed' and last_success_sha and worktree == 'clean':
        new_status = 'done'
    elif self_check == 'partial':
        new_status = 'partial_done'
        if not next_task:
            warnings.append('partial without next_task')
    elif self_check == 'failed':
        if last_success_sha and source_files:
            actions += restore_files(
                last_success_sha, source_files, repo_root, submodules, dry_run,
            )
        else:
            actions += cleanup_unborn(source_files, repo_root, dry_run)
        actions += archive_result_checkpoint(module_id, do_dir, dry_run)
        new_status = 'planned'
    elif result is None:
        if last_success_sha and worktree == 'clean':
            new_status = 'done'
        elif not last_success_sha and worktree in ('clean', 'unknown'):
            allowed = {'planned'}
            new_status = declared_status if declared_status in allowed else 'planned'
        else:
            # result 缺 + worktree dirty 但无 SHA → 当前未编码完成且工作区有杂物
            new_status = declared_status or 'planned'
            warnings.append(
                f'no result file but worktree={worktree} (sha={"set" if last_success_sha else "empty"})'
            )
    elif self_check == 'passed' and worktree == 'dirty':
        # 已 passed 但工作区有未提交修改：视为用户手工修改，不动
        new_status = 'done'
        warnings.append('manual_diff: worktree has uncommitted changes after passed')
    else:
        new_status = declared_status

    drift: list[dict] = []
    if auto_healed_review_failed:
        drift.append({
            'module_id': module_id,
            'from': 'failed (review_failed sticky)',
            'to': new_status,
            'reason': 'auto_cleared stale review_failed flag (index=done + self_check=passed)',
        })
    if new_status != declared_status:
        drift.append({
            'module_id': module_id,
            'from': declared_status,
            'to': new_status,
            'reason': (
                f'self_check={self_check}, worktree={worktree}, '
                f'sha={"set" if last_success_sha else "empty"}'
            ),
        })

    module_state = {
        'status': new_status,
        'last_success_sha': last_success_sha,
        'last_success_submodule_sha': last_success_submodule_sha,
        'last_success_at': last_success_at,
        'last_success_files': last_success_files,
        'evidence': {
            'plan_file': 'exists' if plan_exists else 'missing',
            'result_file': (
                f'self_check={self_check}' if self_check is not None
                else ('parse_error' if result_path.exists() else 'missing')
            ),
            'checkpoint_file': (
                f'next_task={(checkpoint or {}).get("next_task", "null")}'
                if checkpoint is not None
                else ('missing' if not checkpoint_path.exists() else 'parse_error')
            ),
            'worktree_clean': worktree == 'clean',
            'worktree': worktree,
        },
        'fix_history': prev.get('fix_history', []),
        'warnings': warnings,
        'reconcile_actions': actions,
    }
    # review_failed 字段为粘性：若 prev 中存在则原样保留进 new_state（仅在
    # mark-review-cleared / mark-success 等显式动作下才被清除；本路径不清除）
    # 例外：auto_healed_review_failed 为 True 时不保留（自愈已清除）
    if not auto_healed_review_failed and 'review_failed' in prev:
        module_state['review_failed'] = prev['review_failed']
    if not auto_healed_review_failed and prev.get('review_failed_at'):
        module_state['review_failed_at'] = prev['review_failed_at']
    if not auto_healed_review_failed and prev.get('review_failed_summary'):
        module_state['review_failed_summary'] = prev['review_failed_summary']
    # verified 终态字段透传：reconcile 重构 module_state 时保留 verified_at
    if new_status == 'verified' and prev.get('verified_at'):
        module_state['verified_at'] = prev['verified_at']
    return module_state, drift


def cmd_reconcile(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    index_arg = Path(args.modules)
    index_path = index_arg if index_arg.is_absolute() else (root / index_arg)
    # 默认路径（canonical 小写）不存在时，兜底 legacy 大写索引名
    if not index_path.exists() and args.modules == DEFAULT_INDEX_FILE:
        index_path = resolve_index_file(root)
    if not index_path.exists():
        raise FileNotFoundError(f'index file not found: {index_path}')

    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (root / state_arg)

    index_data = load_index(index_path)
    modules_list = index_data.get('modules') or []
    spec_id = index_data.get('spec_id', '')

    prev_state = load_state(state_path)
    prev_modules = prev_state.get('modules') or {}

    submodules = load_gitmodules(root)

    new_modules: dict[str, dict] = {}
    drift_all: list[dict] = []
    for module_meta in modules_list:
        if not isinstance(module_meta, dict):
            continue
        module_id = module_meta.get('module_id')
        if not module_id:
            continue
        new_state, drift = reconcile_module(
            module_meta, prev_modules, root, submodules, args.dry_run,
        )
        new_modules[module_id] = new_state
        drift_all.extend(drift)

    out = {
        'schema': SCHEMA_VERSION,
        'generated_at': now_str(),
        'spec_id': spec_id,
        'modules': new_modules,
        'drift': drift_all,
    }

    if not args.dry_run:
        save_state(state_path, out)

    summary = {
        'state_file': str(state_path),
        'modules_processed': len(new_modules),
        'drift_count': len(drift_all),
        'drift': drift_all,
        'dry_run': args.dry_run,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


# ---------- read ----------

def cmd_read(args: argparse.Namespace) -> int:
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (Path('.') / state_arg)
    state = load_state(state_path)
    modules = state.get('modules') or {}
    if args.module not in modules:
        print(json.dumps(
            {'error': f'module {args.module!r} not found in {state_path}'},
            ensure_ascii=False), file=sys.stderr)
        return 1
    rec = modules[args.module]
    if args.field:
        if args.field not in rec:
            print(json.dumps(
                {'error': f'field {args.field!r} not present',
                 'available': sorted(rec.keys())},
                ensure_ascii=False), file=sys.stderr)
            return 1
        out = {args.field: rec[args.field]}
    else:
        out = rec
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


# ---------- mark-success ----------

def cmd_mark_success(args: argparse.Namespace) -> int:
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (Path('.') / state_arg)
    state = load_state(state_path)
    state.setdefault('modules', {})

    files = [f.strip() for f in args.files.split(',') if f.strip()] if args.files else []
    rec = state['modules'].get(args.module) or {
        'status': 'done',
        'last_success_sha': '',
        'last_success_submodule_sha': '',
        'last_success_at': '',
        'last_success_files': [],
        'evidence': {},
        'fix_history': [],
        'warnings': [],
        'reconcile_actions': [],
    }
    rec['status'] = 'done'
    rec['last_success_sha'] = args.sha
    rec['last_success_submodule_sha'] = args.submodule_sha or ''
    rec['last_success_at'] = now_str()
    if files:
        rec['last_success_files'] = files
    state['modules'][args.module] = rec

    save_state(state_path, state)
    print(json.dumps(
        {'module': args.module, 'last_success_sha': args.sha,
         'last_success_submodule_sha': args.submodule_sha or '',
         'last_success_files': rec['last_success_files'],
         'state_file': str(state_path)},
        ensure_ascii=False, indent=2))
    return 0


# ---------- mark-review-failed ----------

def cmd_mark_review_failed(args: argparse.Namespace) -> int:
    """编排器 review 门判定模块失败时调用：
    - 设置 review_failed=true（粘性，reconcile 短路强制 failed）
    - 清空 last_success_*（避免后续 restore 回滚到含瑕疵的 SHA）
    - status='failed'（与判定结果一致）
    """
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (Path('.') / state_arg)
    state = load_state(state_path)
    state.setdefault('modules', {})

    rec = state['modules'].get(args.module) or {
        'status': 'failed',
        'last_success_sha': '',
        'last_success_submodule_sha': '',
        'last_success_at': '',
        'last_success_files': [],
        'evidence': {},
        'fix_history': [],
        'warnings': [],
        'reconcile_actions': [],
    }
    ts = now_str()
    rec['review_failed'] = True
    rec['review_failed_at'] = ts
    rec['review_failed_summary'] = args.summary
    rec['last_success_sha'] = ''
    rec['last_success_submodule_sha'] = ''
    rec['last_success_files'] = []
    rec['status'] = 'failed'
    state['modules'][args.module] = rec

    save_state(state_path, state)
    print(json.dumps(
        {'module': args.module,
         'review_failed': True,
         'review_failed_at': ts,
         'state_file': str(state_path)},
        ensure_ascii=False, indent=2))
    return 0


# ---------- mark-review-cleared ----------

def cmd_mark_review_cleared(args: argparse.Namespace) -> int:
    """人工修干净 TBD/TODO/FIXME 残留 + 重新 mark-success 之前调用：
    - 清除 review_failed / review_failed_at / review_failed_summary 三个粘性字段
    - 不改 status（由下一轮 reconcile 按事实源决定，避免双重权威冲突）
    设计意图：spec 已知缺口——review_failed=true 设置后无自动清除路径。
    本命令是清除路径，由编排器在 worker 重派 + review-gate 通过后调用。
    """
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (Path('.') / state_arg)
    state = load_state(state_path)
    modules = state.get('modules') or {}
    rec = modules.get(args.module)
    if not rec:
        print(json.dumps(
            {'error': f'module {args.module!r} not found in {state_path}'},
            ensure_ascii=False), file=sys.stderr)
        return 1
    cleared = {}
    for f in ('review_failed', 'review_failed_at', 'review_failed_summary'):
        if f in rec:
            cleared[f] = rec.pop(f)
    state['modules'][args.module] = rec
    save_state(state_path, state)
    print(json.dumps(
        {'module': args.module,
         'cleared_fields': sorted(cleared.keys()),
         'state_file': str(state_path)},
        ensure_ascii=False, indent=2))
    return 0


# ---------- restore ----------

def cmd_restore(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (root / state_arg)
    state = load_state(state_path)
    modules = state.get('modules') or {}
    rec = modules.get(args.module)
    if not rec:
        print(json.dumps(
            {'error': f'module {args.module!r} not found in {state_path}'},
            ensure_ascii=False), file=sys.stderr)
        return 1
    sha = rec.get('last_success_sha') or ''
    files = rec.get('last_success_files') or []
    if not sha:
        print(json.dumps(
            {'error': f'module {args.module!r} has no last_success_sha; nothing to restore',
             'hint': 'this module has never been mark-success-ed'},
            ensure_ascii=False), file=sys.stderr)
        return 1
    if not files:
        print(json.dumps(
            {'error': f'module {args.module!r} has no last_success_files; nothing to restore'},
            ensure_ascii=False), file=sys.stderr)
        return 1
    submodules = load_gitmodules(root)
    actions = restore_files(sha, files, root, submodules, args.dry_run)
    print(json.dumps(
        {'module': args.module, 'sha': sha, 'files': files,
         'dry_run': args.dry_run, 'actions': actions},
        ensure_ascii=False, indent=2))
    has_error = any('error' in a for a in actions)
    return 1 if has_error else 0


# ---------- M2 实现：classify-fix / mark-fix-round / mark-verified ----------

# GCC 错误格式解析

ERROR_FORMS = (
    re.compile(r'^(?P<file>.+?):(?P<line>\d+):(?P<col>\d+):\s*(?:fatal\s+)?error:\s*(?P<msg>.*)$'),
    re.compile(r'^(?P<file>.+?):(?P<line>\d+):\s*(?:fatal\s+)?error:\s*(?P<msg>.*)$'),
    # ld 链接错误 e.g.  ld.exe: file:(.text+0x12): undefined reference to ...
    re.compile(r'^(?:[^:]+:\s+)?(?P<file>[^:\s]+(?:/[^:\s]+)*\.[ch]\w*)(?::\(.*?\))?:\s*(?P<msg>.*)$'),
)

CATEGORY_RULES = (
    # (regex on msg, category, symbol_group_idx | -1 for none)
    (re.compile(r"undefined reference to[\s`']+([^\s`']+)", re.IGNORECASE),
     'undefined_reference', 1),
    (re.compile(r"implicit declaration of function\s+['`]([^'`]+)['`]"),
     'implicit_declaration', 1),
    (re.compile(r"['`]([^'`]+)['`]\s*undeclared", re.IGNORECASE),
     'undeclared_identifier', 1),
    (re.compile(
        r"(?:too few arguments|too many arguments|incompatible argument|"
        r"passing argument).*?(?:to function|of)\s+['`]([^'`]+)['`]"),
     'argument_mismatch', 1),
    (re.compile(
        r"(?:incompatible types?|invalid conversion|cannot convert|"
        r"assignment to .* from incompatible)", re.IGNORECASE),
     'incompatible_type', -1),
    (re.compile(
        r"(?:redefinition|multiple definition) of\s+['`]([^'`]+)['`]"),
     'multiple_definition', 1),
    (re.compile(
        r"['`<]?([^'`>:\s]+\.h)['`>]?:\s*No such file or directory"),
     'header_not_found', 1),
    (re.compile(r"No such file or directory"),
     'header_not_found', -1),
)

FIX_HINT_BY_CATEGORY = {
    'undefined_reference': '检查 {symbol} 是否实现，或 .c 文件是否加入编译',
    'implicit_declaration': '在对应 .h 补函数声明 {symbol}',
    'undeclared_identifier': '检查 {symbol} 类型定义或 #include 头文件',
    'argument_mismatch': '对齐函数 {symbol} 的调用与签名',
    'incompatible_type': '修正类型转换或赋值兼容性',
    'multiple_definition': '改重复定义 {symbol} 为声明 / 加 static',
    'header_not_found': '修正 #include {symbol} 路径',
    'other': '见原始 error 信息',
}


def parse_error(error_str: str) -> dict | None:
    """从 GCC 错误信息抽取 file / line / col / msg；不可识别返回 None。"""
    s = error_str.strip()
    for pat in ERROR_FORMS:
        m = pat.match(s)
        if m:
            d = m.groupdict()
            return {
                'file': d.get('file', '').strip(),
                'line': int(d.get('line') or 0),
                'col': int(d.get('col') or 0),
                'msg': d.get('msg', '').strip(),
            }
    return None


def classify_msg(msg: str) -> tuple[str, str]:
    """从 error msg 提取 (category, symbol)；symbol 缺失时返回空串。"""
    for pat, cat, idx in CATEGORY_RULES:
        m = pat.search(msg)
        if m:
            sym = m.group(idx) if idx > 0 else ''
            return cat, sym
    return 'other', ''


def file_to_module(file_path: str, modules: list[dict]) -> str | None:
    """从 file_path 反查 module_id。"""
    if not file_path or not modules:
        return None
    norm = file_path.replace('\\', '/')
    base = norm.rsplit('/', 1)[-1]
    # 1) 精确匹配 source_files
    for m in modules:
        for f in (m.get('source_files') or []):
            fn = str(f).replace('\\', '/')
            if fn == norm or (fn.endswith('/' + base) and fn.split('/')[-1] == base):
                return m.get('module_id')
    # 2) 文件名精确匹配（避免不同目录下同名碰撞，仅当唯一时返回）
    by_name = []
    for m in modules:
        for f in (m.get('source_files') or []):
            fn = str(f).replace('\\', '/').rsplit('/', 1)[-1]
            if fn == base:
                by_name.append(m.get('module_id'))
                break
    if len(by_name) == 1:
        return by_name[0]
    # 3) 路径含 module_name 子段
    for m in modules:
        mod_name = (m.get('module_name') or '').strip()
        if mod_name and ('/' + mod_name + '/') in '/' + norm:
            return m.get('module_id')
    return None


def grep_symbol_in_module_headers(symbol: str, modules: list[dict],
                                  repo_root: Path) -> list[str]:
    """在所有模块 .h 文件中 grep symbol 完整匹配，返回命中模块 ID 列表。"""
    if not symbol or not modules:
        return []
    pat = re.compile(r'\b' + re.escape(symbol) + r'\b')
    hits: list[str] = []
    for m in modules:
        mid = m.get('module_id')
        if not mid:
            continue
        for f in (m.get('source_files') or []):
            fn = str(f)
            if not fn.endswith('.h'):
                continue
            p = repo_root / fn
            if not p.exists():
                continue
            try:
                text = p.read_text(encoding='utf-8', errors='ignore')
            except OSError:
                continue
            if pat.search(text):
                if mid not in hits:
                    hits.append(mid)
                break
    return hits


def derive_confidence(category: str, candidates: list[str], parsed: dict) -> str:
    """三档置信度判定。"""
    if category == 'other':
        return 'low'
    has_loc = bool(parsed.get('file')) and parsed.get('line', 0) > 0
    if not candidates:
        return 'low' if not has_loc else 'medium'
    if len(candidates) == 1 and has_loc:
        return 'high'
    return 'medium'


def cmd_classify_fix(args: argparse.Namespace) -> int:
    parsed = parse_error(args.error)
    if not parsed or not parsed.get('msg'):
        # 无 file:line 的 ld 错误等：对原字符串再尝试分类（symbol 抽取有意义）
        category_fb, symbol_fb = classify_msg(args.error)
        out = {
            'category': category_fb,
            'confidence': 'low',
            'candidate_modules': [],
            'fix_hint': FIX_HINT_BY_CATEGORY.get(category_fb, FIX_HINT_BY_CATEGORY['other'])
                        .replace('{symbol}', symbol_fb or '<symbol>'),
            'symbol': symbol_fb,
            'file': '', 'line': 0, 'col': 0,
            'msg': args.error,
            'note': 'unable to parse file:line; confidence downgraded to low',
        }
        # 对无 file:line 但能抽出 symbol 的 undefined_reference / implicit_declaration，
        # 仍在索引中尝试按 symbol grep .h 定位主候选（参考 §6.4.3 次候选次位）
        if category_fb in ('undefined_reference', 'implicit_declaration') and symbol_fb:
            root = Path(args.root or '.').resolve()
            index_arg = resolve_index_file(root, args.index)
            if index_arg.exists():
                try:
                    data = load_index(index_arg)
                    modules = [m for m in (data.get('modules') or [])
                               if isinstance(m, dict)]
                    hits = grep_symbol_in_module_headers(symbol_fb, modules, root)
                    if hits:
                        out['candidate_modules'] = hits
                except Exception:
                    pass
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    category, symbol = classify_msg(parsed['msg'])

    root = Path(args.root or '.').resolve()
    index_arg = resolve_index_file(root, args.index)
    modules: list[dict] = []
    if index_arg.exists():
        try:
            data = load_index(index_arg)
            modules = [m for m in (data.get('modules') or [])
                       if isinstance(m, dict)]
        except Exception:
            pass

    error_module = file_to_module(parsed['file'], modules) if modules else None
    candidates: list[str] = []

    if category in ('undefined_reference', 'implicit_declaration') and symbol:
        # 主候选：grep .h 命中归属
        for c in grep_symbol_in_module_headers(symbol, modules, root):
            if c not in candidates:
                candidates.append(c)
        if error_module and error_module not in candidates:
            candidates.append(error_module)
    elif category == 'undeclared_identifier':
        if error_module:
            candidates.append(error_module)
        if symbol:
            for c in grep_symbol_in_module_headers(symbol, modules, root):
                if c not in candidates:
                    candidates.append(c)
    elif category == 'header_not_found' and symbol:
        # 反查包含该 header 文件名的模块
        base = symbol.rsplit('/', 1)[-1]
        for m in modules:
            for f in (m.get('source_files') or []):
                if str(f).replace('\\', '/').endswith('/' + base) or \
                   str(f).rsplit('/', 1)[-1] == base:
                    mid = m.get('module_id')
                    if mid and mid not in candidates:
                        candidates.append(mid)
                    break
        if error_module and error_module not in candidates:
            candidates.append(error_module)
    else:
        if error_module:
            candidates.append(error_module)

    confidence = derive_confidence(category, candidates, parsed)
    hint = FIX_HINT_BY_CATEGORY.get(category, FIX_HINT_BY_CATEGORY['other'])
    fix_hint = hint.replace('{symbol}', symbol or '<symbol>')

    out = {
        'category': category,
        'confidence': confidence,
        'candidate_modules': candidates,
        'fix_hint': fix_hint,
        'symbol': symbol,
        'file': parsed['file'],
        'line': parsed['line'],
        'col': parsed['col'],
        'msg': parsed['msg'],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def _normalize_error_for_history(e: dict) -> dict:
    return {
        'file': e.get('file', ''),
        'line': int(e.get('line') or 0),
        'symbol': e.get('symbol', ''),
        'category': e.get('category', 'other'),
    }


def _stuck_keys(errors: list[dict]) -> list[tuple]:
    """卡死判定的三元组键：(file, symbol, category)，line 不参与。"""
    return sorted({(e.get('file', ''),
                    e.get('symbol', ''),
                    e.get('category', '')) for e in errors})


def cmd_mark_fix_round(args: argparse.Namespace) -> int:
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (Path('.') / state_arg)

    errors_path = Path(args.errors_json)
    if not errors_path.exists():
        raise FileNotFoundError(f'errors-json not found: {errors_path}')
    try:
        errors_data = json.loads(errors_path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as e:
        raise RuntimeError(f'errors-json parse failed: {e}')

    if isinstance(errors_data, dict):
        # 单个 classify-fix 输出 → 包成一项
        if 'errors' in errors_data and isinstance(errors_data['errors'], list):
            errors_raw = errors_data['errors']
        else:
            errors_raw = [errors_data]
    elif isinstance(errors_data, list):
        errors_raw = errors_data
    else:
        raise RuntimeError('errors-json must be a JSON object or array')

    norm_errors = [_normalize_error_for_history(e) for e in errors_raw
                   if isinstance(e, dict)]

    result_path = Path(args.result_file)
    result = load_result_yaml(result_path) if result_path.exists() else None
    trigger_vp = ((result or {}).get('trigger_vp')
                  or (result or {}).get('vp_id')
                  or '')
    verdict = (result or {}).get('self_check') or 'unknown'

    state = load_state(state_path)
    state.setdefault('modules', {})
    existing = state['modules'].get(args.module)
    if not existing:
        print(json.dumps({
            'module': args.module,
            'error': f'mark-fix-round 拒绝:模块在 state 中不存在,不能凭空创建',
            'state_file': str(state_path),
        }, ensure_ascii=False, indent=2))
        return 1
    rec = existing
    fix_history = rec.get('fix_history') or []

    new_entry = {
        'round': args.round,
        'trigger_vp': trigger_vp,
        'errors': norm_errors,
        'verdict': verdict,
        'result_file': str(result_path),
    }
    fix_history.append(new_entry)
    rec['fix_history'] = fix_history

    # 卡死检测：连续 2 轮 (file, symbol, category) 三元组完全一致
    stuck = False
    if len(fix_history) >= 2:
        prev_keys = _stuck_keys(fix_history[-2].get('errors') or [])
        curr_keys = _stuck_keys(fix_history[-1].get('errors') or [])
        if prev_keys and prev_keys == curr_keys:
            stuck = True
            rec['status'] = 'verify_stuck'
            warnings = rec.get('warnings') or []
            warnings.append(
                f'verify_stuck: round {args.round} errors identical to round '
                f'{fix_history[-2].get("round")} (by file+symbol+category)'
            )
            rec['warnings'] = warnings

    state['modules'][args.module] = rec
    save_state(state_path, state)

    out = {
        'module': args.module,
        'round': args.round,
        'errors_count': len(norm_errors),
        'verdict': verdict,
        'trigger_vp': trigger_vp,
        'fix_history_len': len(fix_history),
        'verify_stuck': stuck,
        'state_file': str(state_path),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_mark_verified(args: argparse.Namespace) -> int:
    state_arg = Path(args.state_file)
    state_path = state_arg if state_arg.is_absolute() else (Path('.') / state_arg)
    state = load_state(state_path)
    state.setdefault('modules', {})
    existing = state['modules'].get(args.module)
    if not existing or existing.get('status') not in VERIFIED_PREV_ALLOWED:
        print(json.dumps({
            'module': args.module,
            'error': f'mark-verified 拒绝:模块前置状态需 ∈ '
                     f'{sorted(VERIFIED_PREV_ALLOWED)},实际为 '
                     f'{(existing or {}).get("status")!r}',
            'state_file': str(state_path),
        }, ensure_ascii=False, indent=2))
        return 1
    rec = existing
    rec['status'] = 'verified'
    rec['verified_at'] = now_str()
    state['modules'][args.module] = rec
    save_state(state_path, state)
    print(json.dumps({
        'module': args.module,
        'status': 'verified',
        'verified_at': rec['verified_at'],
        'state_file': str(state_path),
    }, ensure_ascii=False, indent=2))
    return 0


# ---------- build-s1-errors ----------

# 断言日志抽取:symbol 与 file:line 独立可选,覆盖
#   "ASSERT(x) failed at led.c:42"(symbol+file+line)
#   "ASSERT(x) failed at led.c"(symbol+file,无 line)
#   "ASSERT((a)&&(b)) ..."(一层嵌套括号 symbol,车载 ASSERT 宏常见)
#   "system reset now"(仅 symbol,无 file)
# ASSERT symbol 容忍一层嵌套括号(平衡正则),避免在第一个 ) 截断导致三元组键失真
_ASSERT_SYMBOL_RE = re.compile(
    r'(?P<symbol>ASSERT\((?:[^()]|\([^()]*\))*\)|assert\s+failed|Assert\s+type:\s*\d+'
    r'|system\s+(?:reset|power\s+off)\s+now|try\s+reset\s+(?:modem|mpu))',
    re.IGNORECASE,
)
_ASSERT_FILE_LINE_RE = re.compile(
    r'(?P<file>[\w./-]+\.(?:c|h|cpp))(?::(?P<line>\d+))?',
    re.IGNORECASE,
)


def _parse_assert_evidence(assert_line, involved_files):
    """从断言日志行抽取 (file, symbol, line)。

    symbol 与 file:line 独立匹配:有 file:line 抽 file:line,有 symbol 抽 symbol;
    两者皆无时回退 involved_files[0] + symbol='assert' + line=0。
    """
    sym_match = _ASSERT_SYMBOL_RE.search(assert_line)
    fl_match = _ASSERT_FILE_LINE_RE.search(assert_line)
    if sym_match or fl_match:
        file_name = fl_match.group('file') if fl_match else (
            (involved_files or [''])[0] if isinstance(involved_files, list) else '')
        symbol = ((sym_match.group('symbol') if sym_match else '') or '').strip() or 'assert'
        line_no = int(fl_match.group('line')) if (fl_match and fl_match.group('line')) else 0
        return file_name, symbol, line_no
    file_name = (involved_files or [''])[0] if isinstance(involved_files, list) else ''
    return file_name, 'assert', 0


def cmd_build_s1_errors(args: argparse.Namespace) -> int:
    """从 s1_stability.json 构造 errors-json 数组，供 mark-fix-round 消费。

    把 S1 稳定性窗口的非结构化失败翻译为 (file, symbol, category) 三元组，
    让 mark-fix-round 的 stuck 检测自然工作（连续 2 轮同三元组触发 verify_stuck）。
    """
    s1_path = Path(args.s1_json)
    if not s1_path.exists():
        raise FileNotFoundError(f's1_stability.json not found: {s1_path}')
    try:
        s1 = json.loads(s1_path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as e:
        raise RuntimeError(f's1_stability.json parse failed: {e}')

    crash = s1.get('crash') or {}
    fatal = s1.get('fatal') or {}
    assert_hits = s1.get('assert_hits') or []
    sig = crash.get('first_signature', '') or ''
    fatal_first = (fatal.get('first_lines') or [None])[0]
    involved_files = args.involved_files.split(',') if args.involved_files else (s1.get('involved_files') or [])

    # 优先级:crash signature > fatal keyword > assert 硬证据 > 泛化 reset
    # assert 分支让纯断言崩溃(无 crash signature / fatal keyword)产生可定位三元组,
    # 与泛化 reset_no_signature 区分,供 fix loop 精准归因。
    category = 'stability'
    line_no = 0
    if sig and '|' in sig:
        file_part, _, symbol_part = sig.partition('|')
        file_name = file_part.strip()
        symbol = symbol_part.strip()
    elif fatal_first:
        file_name = (involved_files or [''])[0] if isinstance(involved_files, list) else ''
        symbol = fatal_first.get('keyword', '') if isinstance(fatal_first, dict) else str(fatal_first)
    elif assert_hits:
        first_assert = assert_hits[0]
        assert_line = first_assert if isinstance(first_assert, str) else (
            first_assert.get('line', '') if isinstance(first_assert, dict) else str(first_assert))
        file_name, symbol, line_no = _parse_assert_evidence(assert_line, involved_files)
        category = 'assert'
    else:
        file_name = (involved_files or [''])[0] if isinstance(involved_files, list) else ''
        symbol = 'reset_no_signature'

    reasons = s1.get('reasons') or []
    errors_json = [{
        'file': file_name,
        'line': line_no if category == 'assert' else 0,
        'symbol': symbol,
        'category': category,
        'message': f"S1 unstable: {','.join(reasons)}" if reasons else 'S1 unstable',
    }]

    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(output_path, json.dumps(errors_json, ensure_ascii=False, indent=2) + '\n')

    summary = {
        'output': str(output_path),
        'errors_count': len(errors_json),
        'file': file_name,
        'symbol': symbol,
        'category': category,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


# ---------- CLI ----------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description='SWE.4 pipeline state ledger (single source of truth)',
    )
    sub = parser.add_subparsers(dest='cmd', required=True)

    p_rec = sub.add_parser('reconcile', help='按 §6.4.2 算法收敛事实源')
    p_rec.add_argument('--root', default='.', help='项目根目录（默认当前目录）')
    p_rec.add_argument('--modules', default=DEFAULT_INDEX_FILE,
                       help=f'编码索引文件路径（默认 {DEFAULT_INDEX_FILE}）')
    p_rec.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_rec.add_argument('--json', action='store_true', help='保留兼容（默认即 JSON）')
    p_rec.add_argument('--dry-run', action='store_true',
                       help='不执行 git checkout/rm，仅打印将执行的动作')
    p_rec.set_defaults(func=cmd_reconcile, _state_write=True)

    p_read = sub.add_parser('read', help='读 pipeline_state.json 中模块字段')
    p_read.add_argument('--module', required=True)
    p_read.add_argument('--field')
    p_read.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_read.add_argument('--json', action='store_true')
    p_read.set_defaults(func=cmd_read, _state_write=False)

    p_ms = sub.add_parser('mark-success', help='写入模块 last_success_sha')
    p_ms.add_argument('--module', required=True)
    p_ms.add_argument('--sha', required=True)
    p_ms.add_argument('--submodule-sha', default='')
    p_ms.add_argument('--files', default='', help='逗号分隔')
    p_ms.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_ms.add_argument('--json', action='store_true')
    p_ms.set_defaults(func=cmd_mark_success, _state_write=True)

    p_mrf = sub.add_parser(
        'mark-review-failed',
        help='编排器 review 门判定模块失败：置 review_failed 粘性标志 + 清 last_success_*',
    )
    p_mrf.add_argument('--module', required=True)
    p_mrf.add_argument('--summary', required=True,
                       help='review_failed: notes 摘要（前 200 字）')
    p_mrf.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_mrf.add_argument('--json', action='store_true')
    p_mrf.set_defaults(func=cmd_mark_review_failed, _state_write=True)

    p_mrc = sub.add_parser(
        'mark-review-cleared',
        help='人工修干净 TBD 残留后清除 review_failed 粘性标志（不改 status）',
    )
    p_mrc.add_argument('--module', required=True)
    p_mrc.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_mrc.add_argument('--json', action='store_true')
    p_mrc.set_defaults(func=cmd_mark_review_cleared, _state_write=True)

    p_rs = sub.add_parser('restore', help='按 last_success_sha 还原工作区源文件')
    p_rs.add_argument('--module', required=True)
    p_rs.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_rs.add_argument('--root', default='.')
    p_rs.add_argument('--dry-run', action='store_true')
    p_rs.add_argument('--json', action='store_true')
    p_rs.set_defaults(func=cmd_restore, _state_write=True)

    # M2: classify-fix / mark-fix-round / mark-verified
    p_cf = sub.add_parser('classify-fix', help='错误信号 → category + confidence + candidate_modules')
    p_cf.add_argument('--error', required=True,
                      help='GCC 错误行：file:line:col: error: msg')
    p_cf.add_argument('--index', default='',
                      help=f'编码索引文件路径（默认 {DEFAULT_INDEX_FILE}）')
    p_cf.add_argument('--root', default='.',
                      help='项目根目录（默认当前目录）')
    p_cf.add_argument('--json', action='store_true')
    p_cf.set_defaults(func=cmd_classify_fix)

    p_mfr = sub.add_parser('mark-fix-round', help='追加 fix_history 并执行卡死检测')
    p_mfr.add_argument('--module', required=True)
    p_mfr.add_argument('--round', type=int, required=True)
    p_mfr.add_argument('--errors-json', required=True,
                       help='本轮错误清单 JSON 文件（classify-fix 输出 / 或数组）')
    p_mfr.add_argument('--result-file', required=True,
                       help='本轮 worker result 文件路径，用于取 trigger_vp / verdict')
    p_mfr.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_mfr.set_defaults(func=cmd_mark_fix_round, _state_write=True)

    p_mv = sub.add_parser('mark-verified', help='verify 全通过收敛模块状态')
    p_mv.add_argument('--module', required=True)
    p_mv.add_argument('--state-file', default=None,
                        help='未传时动态 resolve 当前批次（F 批次化 §4.3；显式指定优先）')
    p_mv.set_defaults(func=cmd_mark_verified, _state_write=True)

    p_s1 = sub.add_parser('build-s1-errors', help='从 s1_stability.json 构造 errors-json（供 mark-fix-round 消费）')
    p_s1.add_argument('--s1-json', required=True,
                      help='s1_stability.json 路径')
    p_s1.add_argument('--involved-files', default='',
                      help='S1 涉及源文件，逗号分隔（回退值）')
    p_s1.add_argument('--output', required=True,
                      help='输出 errors-json 文件路径')
    p_s1.set_defaults(func=cmd_build_s1_errors)

    return parser


def _apply_dynamic_defaults(args: argparse.Namespace) -> None:
    """F' §4.3：state_file 未显式传时动态 resolve（read/write 均落当前批次路径）。

    替代各子命令 --state-file 的静态 default（原顶层硬编码 DEFAULT_STATE_FILE，F' 后删除），
    让 transition.py / fix_loop.py 等不传 --state-file 的调用方自动落到当前批次。
    无批次时 resolve raise FileNotFoundError（main 的 try 兜住，输出 JSON 错误 + 退出码 2）。
    """
    if 'state_file' not in vars(args):
        return  # 该子命令无 state_file 参数（build-s1-errors / classify-fix）
    if args.state_file is not None:
        return  # 调用方显式指定，透传
    root = Path(getattr(args, 'root', None) or '.').resolve()
    if getattr(args, '_state_write', False):
        args.state_file = str(resolve_state_file_for_write(root))
    else:
        args.state_file = str(resolve_state_file(root))


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    # _apply_dynamic_defaults 调 resolve（无批次 raise FileNotFoundError），须在 try 内，
    # 复用下方 handler 输出 JSON 错误 + 退出码 2（而非 traceback）。
    try:
        _apply_dynamic_defaults(args)
        return int(args.func(args) or 0)
    except FileNotFoundError as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except RuntimeError as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
