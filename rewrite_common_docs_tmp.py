import re
from pathlib import Path

ROOT = Path('yxspec-skills')
DIRS = [
    ROOT / 'yxspec/yxspec-defect-report',
    ROOT / 'yxspec/yxspec-sqt-tp-review',
    ROOT / 'yxspec/yxspec-tc-review',
    ROOT / 'yxspec/yxspec-tr-manual-review',
    ROOT / 'common/project-bootstrap',
    ROOT / 'common/submodule-aware-commit',
]

SCRIPTS = {
    # defect-report
    'apply_enhancement_patches.py': ('yxspec_apply_enhancement_patches', {}),
    'build_def_context.py': ('yxspec_build_def_context', {}),
    'context-build.py': ('yxspec_context_build', {
        'logs-root': 'logsRoot', 'run-id': 'runId', 'batch': 'batch', 'env': 'env',
        'version': 'version', 'result': 'result', 'log': 'log',
        'defect-reports-root': 'defectReportsRoot', 'out': 'out', 'source-root': 'sourceRoot',
        'arch-doc-dir': 'archDocDir', 'arch-doc-glob': 'archDocGlob',
        'sys-req-doc-dir': 'sysReqDocDir', 'sys-req-doc-glob': 'sysReqDocGlob',
        'sqt-tc-dir': 'sqtTcDir', 'sqt-tp-path': 'sqtTpPath',
        'module-map-override': 'moduleMapOverride', 'start-def-seq': 'startDefSeq',
        'tc': 'tc', 'json': 'json',
    }),
    'enhance-patches.py': ('yxspec_enhance_patches', {
        'batch-dir': 'batchDir', 'batch-summary-glob': 'batchSummaryGlob',
        'shard-size': 'shardSize', 'patch-file': 'patchFile',
        'gen-failure-policy': 'genFailurePolicy', 'out': 'out', 'context': 'context', 'json': 'json',
    }),
    'report-render.py': ('yxspec_report_render', {
        'ctx': 'ctx', 'defect-reports-root': 'defectReportsRoot', 'out-root': 'outRoot',
        'logs-root': 'logsRoot', 'no-archive': 'noArchive', 'no-strict': 'noStrict', 'json': 'json',
    }),
    'find_module_candidates.py': ('yxspec_find_module_candidates', {}),
    'generate_defect_reports.py': ('yxspec_generate_defect_reports', {}),
    'generate_enhancement_patches.py': ('yxspec_generate_enhancement_patches', {}),
    'verify_defect_enhancement.py': ('yxspec_verify_defect_enhancement', {}),
    # sqt-tp-review
    'gates-sqt-tp.py': ('yxspec_gates_sqt_tp', {
        'root': 'root', 'product': 'product', 'config': 'config', 'out-dir': 'outDir',
        'spec-id': 'specId', 'checklist-version': 'checklistVersion', 'json': 'json',
    }),
    'score-weighted.py': ('yxspec_score_weighted', {
        'gate': 'gate', 'out': 'out', 'facts': 'facts', 'spec-id': 'specId', 'json': 'json',
    }),
    # tc-review
    'blocks-regex-split.py': ('yxspec_blocks_regex_split', {
        'root': 'root', 'out': 'out', 'header-re': 'headerRe', 'extensions': 'extensions',
        'type-dirs': 'typeDirs', 'score-markers': 'scoreMarkers', 'criteria-keywords': 'criteriaKeywords',
        'verification-keywords': 'verificationKeywords', 'trace-keywords': 'traceKeywords',
        'excerpt-max-chars': 'excerptMaxChars', 'exclude-dirs': 'excludeDirs', 'json': 'json',
    }),
    'sources-map.py': ('yxspec_sources_map', {
        'raw': 'raw', 'clq': 'clq', 'out-map': 'outMap', 'out-missing': 'outMissing',
        'extensions': 'extensions', 'heading-max-level': 'headingMaxLevel',
        'clq-source-field': 'clqSourceField', 'clq-status-field': 'clqStatusField', 'json': 'json',
    }),
    'render-json2md.py': ('yxspec_render_json2md', {
        'blocks-dir': 'blocksDir', 'results-dir': 'resultsDir', 'out-dir': 'outDir',
        'dimensions': 'dimensions', 'rollup-name': 'rollupName', 'rollup-min-files': 'rollupMinFiles',
        'self-check': 'selfCheck', 'log-file': 'logFile', 'json': 'json',
    }),
    # tr-manual-review
    'target-scan.py': ('yxspec_target_scan', {
        'target': 'target', 'target-glob': 'targetGlob', 'out': 'out', 'id-prefix': 'idPrefix',
        'section-range': 'sectionRange', 'fuzzy-words': 'fuzzyWords', 'mode': 'mode',
        'confirm-scope': 'confirmScope', 'mode-a-max': 'modeAMax', 'mode-b-max': 'modeBMax',
        'mode-c-min': 'modeCMin', 'quant-warn-pct': 'quantWarnPct', 'json': 'json',
    }),
    'verdict-counts.py': ('yxspec_verdict_counts', {
        'scope': 'scope', 'items': 'items', 'out': 'out', 'blocking-checks': 'blockingChecks',
        'rc-map': 'rcMap', 'dims': 'dims', 'symbols': 'symbols', 'verdicts': 'verdicts', 'json': 'json',
    }),
    'score-engine.py': ('yxspec_score_engine', {
        'scope': 'scope', 'facts-dir': 'factsDir', 'facts-suffix': 'factsSuffix', 'out': 'out', 'json': 'json',
    }),
    'writeback-inline.py': ('yxspec_writeback_inline', {
        'action': 'action', 'scope': 'scope', 'backup-dir': 'backupDir', 'date': 'date',
        'verdict': 'verdict', 'out': 'out', 'rc-verify-failed': 'rcVerifyFailed', 'json': 'json',
    }),
    'score_tr_engine.py': ('yxspec_score_tr_engine', {
        'out': 'out', 'json': 'json',
    }),
    # project-bootstrap
    'check_structure.py': ('yxspec_bootstrap_check_structure', {
        'plan': 'plan', 'doc': 'doc', 'tpl': 'tpl',
    }),
    'collect_check.py': ('yxspec_bootstrap_collect_check', {
        'check': 'check', 'group-id': 'groupId', 'spawn-dir': 'spawnDir', 'params-file': 'paramsFile',
        'swrs-file': 'swrsFile', 'scope': 'scope', 'out-report': 'outReport', 'timeout': 'timeout',
    }),
    'collect_check_prd.py': ('yxspec_bootstrap_collect_check_prd', {
        'check': 'check', 'group-id': 'groupId', 'spawn-dir': 'spawnDir', 'params-file': 'paramsFile',
        'prd-file': 'prdFile', 'out-report': 'outReport', 'timeout': 'timeout',
    }),
    'render_prompt.py': ('yxspec_bootstrap_render_prompt', {
        'prompt': 'prompt', 'map': 'map', 'require': 'require',
    }),
    'scan_srs.py': ('yxspec_bootstrap_scan_srs', {'srs-file': 'srsFile', 'out': 'out'}),
    'submodule_commit.py': ('yxspec_submodule_commit', {
        'files': 'files', 'prefix': 'prefix', 'message-body': 'messageBody',
        'dry-run': 'dryRun', 'json': 'json', 'repo-root': 'repoRoot',
    }),
}
BOOL_FLAGS = {'batch', 'json', 'noArchive', 'noStrict', 'confirmScope', 'dryRun'}
INT_FLAGS = {
    'startDefSeq', 'shardSize', 'excerptMaxChars', 'headingMaxLevel', 'rollupMinFiles', 'selfCheck',
    'modeAMax', 'modeBMax', 'modeCMin', 'timeout', 'rcVerifyFailed',
}
NUM_FLAGS = {'quantWarnPct'}
ARRAY_FLAGS = {'patchFile', 'target', 'map', 'require'}


def strip_comment(text):
    out = []
    quote = None
    i = 0
    while i < len(text):
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == '\\' and i + 1 < len(text):
                i += 1
                out.append(text[i])
            elif ch == quote:
                quote = None
        elif ch in ('"', "'"):
            quote = ch
            out.append(ch)
        elif ch == '#' and (i == 0 or text[i - 1].isspace()):
            break
        else:
            out.append(ch)
        i += 1
    return ''.join(out).strip()


def split_tokens(text):
    # Handle --flag=value as two tokens; preserve quoted values.
    pat = re.compile(r'"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|\S+')
    raw = []
    for m in pat.finditer(text):
        tok = m.group(0)
        if tok.startswith('--') and '=' in tok:
            flag, value = tok.split('=', 1)
            raw.append((flag, False))
            quoted = len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'")
            raw.append((value[1:-1] if quoted else value, quoted))
        else:
            quoted = len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in ('"', "'")
            raw.append((tok[1:-1] if quoted else tok, quoted))
    return raw


def render_val(name, val, quoted):
    if name in BOOL_FLAGS:
        return 'true' if val.lower() in ('true', '1', 'yes') else 'false'
    if (name in INT_FLAGS and val.isdigit()) or (name in NUM_FLAGS and re.fullmatch(r'-?\d+(\.\d+)?', val)):
        return val
    escaped = val.replace('\\', '\\\\').replace("'", "\\'")
    return f"'{escaped}'"


def convert(script, args_text):
    tool, flag_map = SCRIPTS[script]
    text = strip_comment(args_text)
    toks = split_tokens(text)
    if script == 'score_tr_engine.py':
        pos = []
        rest = []
        for tok, quoted in toks:
            if tok.startswith('--') or tok.startswith('-'):
                rest.append((tok, quoted))
            elif len(pos) < 2:
                pos.append((tok, quoted))
            else:
                rest.append((tok, quoted))
        terms = []
        if len(pos) > 0:
            terms.append(f"trFile: {render_val('trFile', pos[0][0], pos[0][1])}")
        if len(pos) > 1:
            terms.append(f"facts: {render_val('facts', pos[1][0], pos[1][1])}")
        toks = rest
    else:
        terms = []
    arrays = {}
    i = 0
    while i < len(toks):
        tok, _ = toks[i]
        if tok.startswith('--'):
            flag = tok[2:]
            mapped = flag_map.get(flag)
            if mapped in BOOL_FLAGS:
                terms.append(f'{mapped}: true' if not (i + 1 < len(toks) and not toks[i + 1][0].startswith('--')) else f'{mapped}: {render_val(mapped, toks[i + 1][0], toks[i + 1][1])}')
                i += 2 if (mapped in BOOL_FLAGS and i + 1 < len(toks) and not toks[i + 1][0].startswith('--')) else 1
                continue
            if mapped in ARRAY_FLAGS and i + 1 < len(toks):
                arrays.setdefault(mapped, []).append(render_val(mapped, toks[i + 1][0], toks[i + 1][1]))
                i += 2
                continue
            if i + 1 < len(toks) and mapped:
                terms.append(f'{mapped}: {render_val(mapped, toks[i + 1][0], toks[i + 1][1])}')
                i += 2
                continue
        i += 1
    for name, vals in arrays.items():
        terms.append(f"{name}: [{', '.join(vals)}]")
    return f"{tool} {{ {', '.join(terms)} }}" if terms else f'{tool} {{}}'


def find_command_spans(lines):
    spans = []
    i = 0
    while i < len(lines):
        line = lines[i]
        m = re.match(r'^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*python3?\s+\S*/([A-Za-z0-9_.-]+\.py)\b(.*)$', line)
        if m and m.group(1) in SCRIPTS:
            script = m.group(1)
            start = i
            parts = [m.group(2)]
            while lines[i].rstrip().endswith('\\') and i + 1 < len(lines):
                parts[-1] = parts[-1].rstrip()[:-1]
                i += 1
                parts.append(lines[i].strip())
            spans.append((start, i + 1, script, ' '.join(parts).strip()))
        i += 1
    return spans


def transform(path):
    text = path.read_text(encoding='utf-8')
    lines = text.splitlines()
    out = []
    i = 0
    changes = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith('```'):
            fence = stripped
            block = []
            j = i + 1
            while j < len(lines) and not lines[j].strip().startswith('```'):
                block.append(lines[j])
                j += 1
            closing = lines[j] if j < len(lines) else '```'
            spans = find_command_spans(block)
            if spans:
                covered = set()
                for start, end, _, _ in spans:
                    covered.update(range(start, end))
                remaining = [idx for idx, bl in enumerate(block) if idx not in covered and bl.strip()]
                calls = [convert(script, args) for _, _, script, args in spans]
                kept = list(block)
                for start, end in sorted([(s, e) for s, e, _, _ in spans], reverse=True):
                    del kept[start:end]
                if not remaining:
                    out.extend(['```', *calls, '```'])
                else:
                    out.append(fence)
                    out.extend(kept)
                    out.append(closing)
                    for call in calls:
                        out.extend(['', '```', call, '```'])
                changes += len(spans)
            else:
                out.append(fence)
                out.extend(block)
                out.append(closing)
            i = j + 1
            continue
        out.append(line)
        i += 1
    if changes:
        path.write_text('\n'.join(out) + ('\n' if text.endswith('\n') else ''), encoding='utf-8')
    return changes


total = 0
for d in DIRS:
    for p in sorted(d.rglob('*.md')):
        if 'common/defect-report' in str(p) or 'common/sqt-tp-review' in str(p) or 'common/tc-review' in str(p) or 'common/tr-manual-review' in str(p):
            continue
        total += transform(p)
print('changed', total)
