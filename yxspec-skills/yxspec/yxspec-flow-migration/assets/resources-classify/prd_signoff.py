#!/usr/bin/env python3
"""
prd_signoff.py — PRD Sign off 机械前置门（ISS-009 修复件）

问题（rerun-validation-issues.md ISS-009）：并发 controller 在 phase-4 无人签署的情况下于 step-8
「按 completed_with_warnings 机器判定放行」并提交（框架纪律「禁止伪造签名」被以"机器判定"绕过）。
修复：**签署成为 step-8 finalize 的机械前置**——`check` 子命令校验审查报告存在且 verdict 合法、
签署记录存在且与审查报告**内容绑定**（记录审查报告 sha256，报告事后被改则签署失效），
任一不满足即 rc=1，禁止 finalize 提交。

签署记录（由 controller 在**用户给出裁决后**调用 `record` 落盘；脚本不产生裁决）：
  project/specs/prd/signoff-prd-<spec_id>.md
  frontmatter: schema / spec_id / verdict(passed|conditional|rejected) / signed_by /
               signed_at / review_report / review_verdict / report_sha256 / conditions

是否强制由 workspace config `prd.signoff_required`（缺省 true）决定；置 false 仅用于调试。

用法:
  python3 prd_signoff.py check  [--workspace-root DIR]
  python3 prd_signoff.py record --verdict <passed|conditional|rejected> --by <name> [--conditions c1;c2]
  python3 prd_signoff.py status [--workspace-root DIR]
退出码: 0=门通过, 1=门不通过 / 参数错误
"""

import hashlib
import json
import os
import re
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prd_config  # noqa: E402

CONFIG_REL = os.path.join('project', 'config', 'yxspec.json')
PRD_DIR_REL = os.path.join('project', 'specs', 'prd')
VALID_VERDICT = ('passed', 'conditional', 'rejected')
VALID_REVIEW_VERDICT = ('passed', 'completed_with_warnings')
# 审查报告 verdict 的真实生产者键（多形态）：review prompt 写 _meta.review_status；
# RQ-rules output_meta_template 写 review_result.verdict；实测报告写 final_verdict。
VERDICT_KEYS = ('final_verdict', 'review_status', 'verdict')
_VERDICT_NORMALIZE = {
    'passed': 'passed', 'pass': 'passed', 'ok': 'passed',
    'completed_with_warnings': 'completed_with_warnings',
    'pass_with_warnings': 'completed_with_warnings',
    'needs_fix': 'needs_fix', 'escalated': 'escalated',
    'fail': 'fail', 'failed': 'fail', 'blocked': 'blocked',
}


def _normalize_review_verdict(value):
    if not value:
        return None
    return _VERDICT_NORMALIZE.get(str(value).strip().strip('"').strip("'").lower())


def _extract_review_verdict(text):
    """按真实生产者键取审查报告 verdict，返回 (归一化 verdict, 来源键)。

    fail-open 修复（场景）：同一份 frontmatter 里可能同时出现多个 verdict 键
    （review_status / review_result.verdict / final_verdict）。旧实现按 VERDICT_KEYS
    顺序取「第一个非空键」就 return，于是 `review_status: passed` +
    `review_result:\n  verdict: escalated`（_frontmatter 扁平解析后落成
    meta["verdict"]="escalated"）只会取到 review_status=passed，_gate 据此放行——
    而审查实际是 escalated（未通过）。现改为：收全 frontmatter 中所有 verdict 键，
    逐个归一化后比对；取值不一致即返回 ('conflict', '<k1>|<k2>')，由 _gate 拒绝放行。
    """
    meta = _frontmatter(text)
    collected = []  # [(归一化 verdict, 来源键)]；键存在但值未知时记为 'unrecognized'
    # fail-open 修复（同族补充形态）：`review_result.verdict: escalated` 点号键与
    # `review_result: {verdict: escalated}` 行内流式键同样经 _frontmatter 扁平化后可见，
    # 但旧实现只扫 VERDICT_KEYS 三键 → 这两种写法仍会被 review_status=passed 掩盖放行。
    for key in list(VERDICT_KEYS) + ['review_result.verdict']:
        raw = meta.get(key)
        if not raw:
            continue
        normalized = _normalize_review_verdict(raw)
        collected.append((normalized or 'unrecognized', key))
    m_flow = re.search(r'\{[^}]*verdict\s*:\s*"?([A-Za-z_]+)"?[^}]*\}',
                       meta.get('review_result') or '')
    if m_flow:
        normalized = _normalize_review_verdict(m_flow.group(1))
        collected.append((normalized or 'unrecognized', 'review_result{verdict}'))
    if collected:
        keys = '|'.join(k for _, k in collected)
        if len({v for v, _ in collected}) > 1:
            # 多键冲突（fail-open 修复）：不能被其中任一 passed 票掩盖
            return 'conflict', keys
        return collected[0][0], keys
    # 兜底逻辑保持不变：frontmatter 一个 verdict 都没收到时，才走
    # review_result 正则与正文兜底
    m = re.search(r'review_result\s*:\s*\n\s+verdict\s*:\s*"?([A-Za-z_]+)"?', text)
    if m:
        return _normalize_review_verdict(m.group(1)), 'review_result.verdict'
    for key in VERDICT_KEYS:
        m = re.search(r'%s\s*:\s*"?([A-Za-z_]+)"?' % key, text)
        if m:
            return _normalize_review_verdict(m.group(1)), key + '@body'
    return None, None


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _envelope(passed, stats=None, issues=None):
    return {'passed': passed, 'stats': stats or {}, 'issues': issues or [], 'auto_fixed': []}


def _read_text(path):
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read()
    except OSError:
        return ''


def _sha256(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _spec_id(root):
    try:
        with open(os.path.join(root, CONFIG_REL), 'r', encoding='utf-8') as f:
            return json.load(f).get('spec_id', 'unknown')
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return 'unknown'


def _frontmatter(text):
    meta = {}
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---':
        return meta
    for line in lines[1:]:
        if line.strip() == '---':
            break
        if ':' in line:
            k, v = line.split(':', 1)
            meta[k.strip()] = v.strip().strip('"').strip("'")
    return meta


def _paths(root, spec_id):
    prd_dir = os.path.join(root, PRD_DIR_REL)
    return (os.path.join(prd_dir, 'review-report-prd-%s.md' % spec_id),
            os.path.join(prd_dir, 'signoff-prd-%s.md' % spec_id))


def _gate(root):
    spec_id = _spec_id(root)
    report_path, signoff_path = _paths(root, spec_id)
    report_text = _read_text(report_path)
    signoff_text = _read_text(signoff_path)
    report_meta = _frontmatter(report_text)
    signoff_meta = _frontmatter(signoff_text)

    report_verdict, verdict_source = _extract_review_verdict(report_text)
    report_sha = _sha256(report_text) if report_text else ''

    stats = {
        'spec_id': spec_id,
        'review_report': report_path,
        'review_report_exists': bool(report_text),
        'review_verdict': report_verdict,
        'review_verdict_source': verdict_source,
        'report_sha256': report_sha,
        'signoff_file': signoff_path,
        'signoff_exists': bool(signoff_text),
        'signoff_verdict': signoff_meta.get('verdict'),
        'signed_by': signoff_meta.get('signed_by'),
        'signed_at': signoff_meta.get('signed_at'),
        'recorded_report_sha256': signoff_meta.get('report_sha256'),
        'signoff_required': bool(prd_config.get('signoff_required', workspace_root=root)),
    }
    issues = []
    if not stats['signoff_required']:
        stats['note'] = 'SIGNOFF_DISABLED_BY_CONFIG'
        return True, stats, issues
    if not report_text:
        issues.append('SIGNOFF_NO_REVIEW_REPORT: 审查报告不存在: %s' % report_path)
        return False, stats, issues
    if report_verdict not in VALID_REVIEW_VERDICT:
        issues.append('SIGNOFF_REVIEW_VERDICT_INVALID: final_verdict=%s（来源 %s；合法值 %s）'
                      % (report_verdict, verdict_source, list(VALID_REVIEW_VERDICT)))
        return False, stats, issues
    if not signoff_text:
        issues.append('SIGNOFF_MISSING: 缺少人工签署记录 %s；禁止机器放行，'
                      '须由用户给出裁决后调用 prd_signoff.py record' % signoff_path)
        return False, stats, issues
    if signoff_meta.get('verdict') not in VALID_VERDICT:
        issues.append('SIGNOFF_VERDICT_INVALID: verdict=%s（合法值 %s）'
                      % (signoff_meta.get('verdict'), list(VALID_VERDICT)))
    if signoff_meta.get('verdict') == 'rejected':
        issues.append('SIGNOFF_REJECTED: 用户裁决为驳回，禁止 finalize，须按 routing 回修')
    if signoff_meta.get('report_sha256') != report_sha:
        issues.append('SIGNOFF_STALE: 签署绑定的审查报告 sha256 与当前报告不一致'
                      '（报告在签署后被修改），签署失效，须重新签署')
    if not signoff_meta.get('signed_by'):
        issues.append('SIGNOFF_NO_SIGNER: 签署记录缺少 signed_by（禁止匿名/机器签名）')
    return (not issues), stats, issues


def cmd_check(root):
    passed, stats, issues = _gate(root)
    return _envelope(passed, stats, issues)


def cmd_record(root, verdict, by, conditions):
    if verdict not in VALID_VERDICT:
        return _envelope(False, {}, ['INVALID_VERDICT: %s（合法值 %s）' % (verdict, list(VALID_VERDICT))])
    if not by:
        return _envelope(False, {}, ['SIGNOFF_NO_SIGNER: --by 必填（禁止匿名/机器签名）'])
    spec_id = _spec_id(root)
    report_path, signoff_path = _paths(root, spec_id)
    report_text = _read_text(report_path)
    if not report_text:
        return _envelope(False, {}, ['SIGNOFF_NO_REVIEW_REPORT: 审查报告不存在: %s' % report_path])
    report_verdict, verdict_source = _extract_review_verdict(report_text)
    if report_verdict not in VALID_REVIEW_VERDICT:
        return _envelope(False, {'review_report': report_path, 'review_verdict': report_verdict,
                                 'review_verdict_source': verdict_source},
                         ['SIGNOFF_REVIEW_VERDICT_INVALID: 审查报告 verdict=%s（来源 %s；合法值 %s），'
                          '拒绝落盘签署记录' % (report_verdict, verdict_source,
                                              list(VALID_REVIEW_VERDICT))])
    cond_list = [c.strip() for c in (conditions or '').split(';') if c.strip()]
    os.makedirs(os.path.dirname(signoff_path), exist_ok=True)
    body = ['---',
            'schema: yxspec-prd-signoff/v1',
            'spec_id: %s' % spec_id,
            'verdict: %s' % verdict,
            'signed_by: %s' % by,
            'signed_at: %s' % _now(),
            'review_report: %s' % os.path.relpath(report_path, root).replace('\\', '/'),
            'review_verdict: %s' % report_verdict,
            'report_sha256: %s' % _sha256(report_text),
            'conditions: [%s]' % ', '.join('"%s"' % c for c in cond_list),
            '---', '',
            '# PRD Sign off 记录（spec_id=%s）' % spec_id,
            '',
            '- 裁决：%s' % verdict,
            '- 签署人：%s' % by,
            '- 签署时间：%s' % _now(),
            '- 审查报告：%s（verdict=%s）' % (os.path.relpath(report_path, root).replace('\\', '/'),
                                             report_verdict),
            '- 条件：%s' % ('；'.join(cond_list) if cond_list else '无'),
            '',
            '> 本记录由 controller 在用户给出裁决后调用 `scripts/prd_signoff.py record` 落盘；',
            '> 脚本不产生裁决，AI 不得代填签名。',
            '']
    with open(signoff_path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(body))
    passed, stats, issues = _gate(root)
    return _envelope(passed, stats, issues)


def cmd_status(root):
    spec_id = _spec_id(root)
    _, signoff_path = _paths(root, spec_id)
    meta = _frontmatter(_read_text(signoff_path))
    return _envelope(bool(meta), {'signoff_file': signoff_path, 'signoff': meta},
                     [] if meta else ['SIGNOFF_MISSING: 尚无签署记录'])


def _arg(args, flag, default=None):
    if flag in args:
        i = args.index(flag)
        if i + 1 < len(args):
            return args[i + 1]
    return default


def _strip_global(argv):
    root, out, i = os.getcwd(), [], 0
    while i < len(argv):
        if argv[i] == '--workspace-root' and i + 1 < len(argv):
            root = argv[i + 1]
            i += 2
            continue
        out.append(argv[i])
        i += 1
    return root, out


def main():
    root, args = _strip_global(sys.argv[1:])
    if not args:
        print('用法: prd_signoff.py <check|record|status> [args]', file=sys.stderr)
        return 1
    cmd, rest = args[0], args[1:]
    if cmd == 'check':
        result = cmd_check(root)
    elif cmd == 'record':
        result = cmd_record(root, _arg(rest, '--verdict'), _arg(rest, '--by'),
                            _arg(rest, '--conditions'))
    elif cmd == 'status':
        result = cmd_status(root)
    else:
        print('未知命令: %s' % cmd, file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
