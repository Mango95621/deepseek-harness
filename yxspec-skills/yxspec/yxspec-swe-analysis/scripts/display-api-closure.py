#!/usr/bin/env python3
"""display_api_closure.py — 显示层接口闭环校验（SWE.1 侧，V40/V41）。

为什么需要它
------------
显示层（``project/uiue-display``）已经是**已实现代码 + 冻结对外接口**。SWE.1 若把
一个显示层根本没有的接口写进 SW-SRS，SWE.3 会照着它立契约、SWE.4 会照着它写调用，
直到编译或台架才炸——而这条错误在 SWE.1 期是**可机械发现**的。反向同理：显示层对外
公开的接口若没被任何 SWR 消费，说明需求漏了一条，或者该接口其实应归内部。

两条校验（对应 verify 步 swr-audit 策略的显示层闭环子项）
--------------------------------
  V40 正向封闭：SW-SRS 中出现的每个 ``*`` 标识符必须 ∈ 显示层接口全集
                （``api_public`` ∪ ``api_internal``，白名单 ``NOT_DISPLAY_API`` 除外）。
  V41 反向覆盖：``api_public`` 每条必须被 ≥1 条 SWR 引用，或在清单
                ``display_layer.api_unused_reason`` 里显式登记原因。

判定与退出码
------------
  rc=0  全过（含清单不存在 → SKIP）
  rc=1  有 fail（正/反向封闭被破坏）
  rc=2  清单存在但非法 / SW-SRS 缺失 / spec_id 无法派生

产物：``--out`` 指定的 JSON（默认 stdout）+ 可选 ``--report`` markdown。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import uiue_display  # noqa: E402 — 包内 vendored 单源模块
import swr_io        # noqa: E402 — 本包仓约定单源（spec_id 派生 = project/product/product.yaml）

IDENT_RE = re.compile(r'\b[a-z0-9_]+\b')
# SW-SRS 里常见但**不是**显示层接口的同前缀标识符（消息总线宏 / 真机框架侧调用方）。
# 判据：不属于「显示层交付面」；本白名单逐条给出归类理由，改它需同时改这里与 SKILL.md。
NOT_DISPLAY_API = {
    # 消息总线宏（显示层与中间件的通信载体，非显示层交付的接口函数）
    'msg_set_int', 'msg_set_string', 'msg_get_subject', 'msg_send',
    'msg_create_int', 'msg_create_string', 'msg_process_all',
    # 页面管理器（真机框架 page_mgr，显示层调用方）
    'page_push', 'page_pop', 'page_go_home', 'page_register',
    # 真机框架其它包（显示层的邻居，不是显示层）
    'player_acquire', 'player_release', 'ani_bind_mode',
}


def _read_manifest(root: str):
    try:
        return uiue_display.load(root), None
    except uiue_display.DisplayManifestMissing:
        return None, 'missing'
    except uiue_display.DisplayManifestInvalid as e:
        return None, f'invalid: {e}'


def _swr_identifiers(srs: Path) -> set[str]:
    text = srs.read_text(encoding='utf-8', errors='replace')
    return set(IDENT_RE.findall(text))


def main() -> int:
    ap = argparse.ArgumentParser(description='显示层接口闭环校验（V40/V41）')
    ap.add_argument('--root', default='.', help='workspace 根（默认 cwd）')
    ap.add_argument('--srs', default='', help='SW-SRS 路径（默认按 spec_id 推导）')
    ap.add_argument('--out', default='', help='JSON 输出路径（默认 stdout）')
    ap.add_argument('--report', default='', help='可选 markdown 报告输出路径')
    args = ap.parse_args()

    root = args.root
    out: dict = {'ok': True, 'checked': False}

    manifest, err = _read_manifest(root)
    if err == 'missing':
        out.update({'status': 'skipped',
                    'reason': f'{uiue_display.REL_PATH} 不存在 —— 未接入显示层，'
                              '本校验 SKIP（不阻断）'})
        _emit(out, args)
        return 0
    if manifest is None:
        out.update({'ok': False, 'status': 'error', 'error': err})
        _emit(out, args)
        return 2

    srs = Path(args.srs) if args.srs else None
    if srs is None:
        # 主文档名含动态裸 spec_id（= swr_io.project_id()，宪法 project/product/product.yaml
        # 派生）——与 verify-swr-audit.py 同款 glob 解析（恰好 1 份才可用），推导失败再回
        # 旧版 yxspec.json 兼容路径；仍无 → 报错提示显式传 --srs。
        try:
            _pid = swr_io.project_id()
        except (FileNotFoundError, ValueError):
            _pid = ''
        if _pid:
            srs = Path(root) / f'project/specs/sw-srs/sw-srs-{_pid.lower()}.md'
            if not srs.is_file():
                srs = None
        if srs is None:
            cands = sorted((Path(root) / 'project/specs/sw-srs').glob('sw-srs-*.md'))
            if len(cands) == 1:
                srs = cands[0]
        if srs is None:
            out.update({'ok': False, 'status': 'error',
                        'error': 'SW-SRS 主文档无法定位（project/product/product.yaml '
                                 'spec_id 推导与 sw-srs-*.md glob 均未命中），'
                                 '且未显式传 --srs'})
            _emit(out, args)
            return 2
    if not srs.is_file():
        out.update({'ok': False, 'status': 'error', 'error': f'SW-SRS 不存在：{srs}'})
        _emit(out, args)
        return 2

    dl = manifest['display_layer']
    public = [str(x) for x in dl.get('api_public', [])]
    internal = [str(x) for x in dl.get('api_internal', [])]
    known = set(public) | set(internal)
    unused_reason = {k: str(v) for k, v in (dl.get('api_unused_reason') or {}).items()}

    used = _swr_identifiers(srs)
    unknown = sorted(i for i in used - known - set(NOT_DISPLAY_API))
    uncovered = sorted(p for p in public if p not in used and p not in unused_reason)
    internal_in_srs = sorted(i for i in internal if i in used)

    fails = []
    if unknown:
        fails.append({'check': 'V40', 'kind': 'unknown_display_api',
                      'count': len(unknown), 'items': unknown})
    if uncovered:
        fails.append({'check': 'V41', 'kind': 'public_api_unreferenced',
                      'count': len(uncovered), 'items': uncovered})

    warnings = []
    if internal_in_srs:
        warnings.append({
            'check': 'V40', 'kind': 'internal_api_referenced_in_srs',
            'count': len(internal_in_srs), 'items': internal_in_srs,
            'note': ('SW-SRS 引用了显示层内部接口（导航/控件查找/字体/叠层按键拦截等）。'
                     '内部接口不进 SWE.3 registry，需求侧一般不该直引——请确认是否为'
                     '需求写成了实现细节，或该接口应升格为 api_public。')})

    out.update({
        'checked': True,
        'status': 'pass' if not fails else 'fail',
        'ok': not fails,
        'srs': str(srs),
        'manifest': manifest.get('_path', uiue_display.REL_PATH),
        'api_public_total': len(public),
        'api_public_referenced': len([p for p in public if p in used]),
        'api_internal_total': len(internal),
        'fails': fails,
        'warnings': warnings,
    })
    _emit(out, args)
    if args.report:
        _write_report(Path(args.report), out)
    return 0 if not fails else 1


def _emit(out: dict, args) -> None:
    txt = json.dumps(out, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(txt, encoding='utf-8')
        print(json.dumps({'ok': out.get('ok', False), 'status': out.get('status'),
                          'out': args.out}, ensure_ascii=False))
    else:
        print(txt)


def _write_report(path: Path, out: dict) -> None:
    lines = ['# 显示层接口闭环校验（V40/V41）', '',
             f"- 状态：**{out.get('status')}**",
             f"- SW-SRS：`{out.get('srs')}`",
             f"- 清单：`{out.get('manifest')}`",
             f"- 对外接口引用：{out.get('api_public_referenced')}"
             f"/{out.get('api_public_total')}", '']
    for f in out.get('fails', []):
        lines += [f"## FAIL · {f['check']} · {f['kind']}（{f['count']}）", '']
        lines += [f'- `{i}`' for i in f['items']] + ['']
        lines += ['处置：V40 `unknown_display_api` → 该接口显示层不存在，改引 `api_public` 中的'
                  '真实接口，或先在显示层补齐并同步 `project/config/uiue-display.json`'
                  '（属上游变更，走 `/yxspec-feedback` 或 CR）；V41 `public_api_unreferenced` → '
                  '补一条消费该接口的 SWR，或在清单 `display_layer.api_unused_reason` '
                  '登记不使用原因。', '']
    for w in out.get('warnings', []):
        lines += [f"## WARN · {w['check']} · {w['kind']}（{w['count']}）", '',
                  w.get('note', ''), '']
        lines += [f'- `{i}`' for i in w['items']] + ['']
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('\n'.join(lines), encoding='utf-8')


if __name__ == '__main__':
    sys.exit(main())
