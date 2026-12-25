/**
 * Behavior tests for the converted review-skill scripts.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { run as runBlocks } from '../src/scripts/blocks-regex-split.ts'
import { run as runSources } from '../src/scripts/sources-map.ts'
import { run as runRender } from '../src/scripts/render-json2md.ts'
import { compute, run as runScoreTr } from '../src/scripts/score-tr-engine.ts'
import { run as runScoreEngine } from '../src/scripts/score-engine.ts'
import { run as runTargetScan } from '../src/scripts/target-scan.ts'
import { run as runVerdictCounts } from '../src/scripts/verdict-counts.ts'
import { run as runWriteback } from '../src/scripts/writeback-inline.ts'
import { run as runScoreWeighted } from '../src/scripts/score-weighted.ts'
import { run as runGates } from '../src/scripts/gates-sqt-tp.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-review-scripts-'))
  tempDirs.push(dir)
  return dir
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

function parseOutput(result: { output: string }): Record<string, unknown> {
  return JSON.parse(result.output) as Record<string, unknown>
}

const TR_MARKDOWN = `---
文档编号: TR-001
版本: V1.0
日期: 2026-01-01
状态: draft
PRD 范围: REQ-F-001~REQ-F-002
---

# 测试需求

## 4. 测试需求

| TR-ID | PRD-ID | 语义维度 | 主武器 | 验证点 | TR-STATUS | 备注 | 优先级 |
|---|---|---|---|---|---|---|---|
| TR-FUNC-001 | REQ-F-001 | V1 正向 | EP | 输出等于 42 | testable | 无 | P0 |
| TR-FUNC-002 | REQ-F-002 | V3 异常 | BVA | 返回错误码 | testable | 无 | P1 |

## 5. 量化覆盖率

量化覆盖率 = 100%

## 6. 追溯

| TR-ID | TC-ID |
|---|---|
| TR-FUNC-001 | TC-001 |

变更履历: v1
待澄清: 无
安全: GB17761
`

describe('blocks-regex-split', () => {
  it('splits TC blocks and writes the index', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'project/specs/tc/func/case.md'), [
      '#### TC-001: first case',
      '',
      '| 字段 | 值 |',
      '|---|---|',
      '| 编号 | TC-001 |',
      '',
      '**验证语句**',
      '输出等于 1',
      '',
      '#### TC-002: second case',
      '',
      '**验证语句**',
      '输出等于 2',
    ].join('\n'))
    const result = await runBlocks({
      root: 'project/specs/tc',
      out: 'project/blocks',
      headerRe: '^#### (TC-[^:\\n]+):',
      verificationKeywords: '验证语句',
      typeDirs: 'func=FUNC,nfr=NFR,if=IF',
      excerptMaxChars: 200,
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.file_count).toBe(1)
    expect(payload.tc_count).toBe(2)
    const index = JSON.parse(readFileSync(join(cwd, 'project/blocks/index.json'), 'utf8')) as {
      files: Array<{ blocks_file: string; tc_type: string }>
    }
    expect(index.files[0]?.tc_type).toBe('FUNC')
    const blocksFile = index.files[0]?.blocks_file ?? ''
    expect(existsSync(join(cwd, blocksFile))).toBe(true)
    const blocks = JSON.parse(readFileSync(join(cwd, blocksFile), 'utf8')) as {
      blocks: Array<{ tc_id: string; verification: string }>
    }
    expect(blocks.blocks[0]?.tc_id).toBe('TC-001')
    expect(blocks.blocks[0]?.verification).toContain('输出等于 1')
  })

  it('returns 3 when no TC blocks exist and 1 when the root is missing', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'notes.md'), '# no blocks')
    const none = await runBlocks({
      root: '.',
      out: 'out',
      headerRe: '^#### (TC-[^:\\n]+):',
    }, { cwd })
    expect(none.exitCode).toBe(3)
    const missing = await runBlocks({
      root: 'absent',
      out: 'out',
      headerRe: '^#### (TC-[^:\\n]+):',
    }, { cwd })
    expect(missing.exitCode).toBe(1)
  })
})

describe('sources-map', () => {
  it('indexes headings and reports missing referenced documents', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'raw/spec.md'), '# 标题\n\n## 1.1 范围\n')
    write(join(cwd, 'clq.json'), JSON.stringify([{ source_path: 'absent.md', status: 'open' }]))
    const result = await runSources({
      raw: 'raw',
      clq: 'clq.json',
      outMap: 'out/map.md',
      outMissing: 'out/missing.json',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.doc_count).toBe(1)
    expect(payload.heading_count).toBe(2)
    expect(payload.missing_count).toBe(1)
    expect(readFileSync(join(cwd, 'out/map.md'), 'utf8')).toContain('spec.md 行3: 1.1 范围')
    const missing = JSON.parse(readFileSync(join(cwd, 'out/missing.json'), 'utf8')) as {
      missing: Array<{ source_path: string }>
    }
    expect(missing.missing[0]?.source_path).toBe('absent.md')
  })

  it('degrades when clq is missing and stops on an empty raw library', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'raw/spec.md'), '# 标题')
    const noClq = await runSources({
      raw: 'raw',
      clq: 'absent.json',
      outMap: 'out/map.md',
      outMissing: 'out/missing.json',
    }, { cwd })
    expect(noClq.exitCode).toBe(0)
    expect(parseOutput(noClq).clq_present).toBe(false)
    const empty = makeTempDir()
    mkdirSync(join(empty, 'raw'))
    const result = await runSources({
      raw: 'raw',
      clq: 'absent.json',
      outMap: 'out/map.md',
      outMissing: 'out/missing.json',
    }, { cwd: empty })
    expect(result.exitCode).toBe(3)
  })
})

describe('render-json2md', () => {
  it('renders TC reports, aggregate table, and rollup', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'dims.json'), JSON.stringify({
      dims: [
        { id: '1', name: '维度一', weight: 0.5 },
        { id: '2', name: '维度二', weight: 0.5 },
      ],
      conclusion_order: ['通过', '不通过'],
    }))
    write(join(cwd, 'blocks/index.json'), JSON.stringify({
      files: [
        { source_rel: 'a.md', blocks_file: 'blocks/a_blocks.json' },
        { source_rel: 'b.md', blocks_file: 'blocks/b_blocks.json' },
      ],
    }))
    write(join(cwd, 'blocks/a_blocks.json'), JSON.stringify({ tc_count: 1, blocks: [{}] }))
    write(join(cwd, 'blocks/b_blocks.json'), JSON.stringify({ tc_count: 1, blocks: [{}] }))
    const tc = {
      tc_id: 'TC-001',
      trace: { source: 'PRD', location: '§1', quote: 'q', verdict: '一致', note: 'n' },
      checklist: { ref: 'pass', domain: 'check', pre: 'fail' },
      dims: {
        '1': { grade: 'A', score: 90, evidence: 'e1', flag: '' },
        '2': { grade: 'B', score: 80, evidence: 'e2', flag: 'risk' },
      },
      score: 85,
      conclusion: '通过',
      risk_flags: ['r1'],
      test_value: '高',
    }
    write(join(cwd, 'results/a.json'), JSON.stringify([tc]))
    write(join(cwd, 'results/b.json'), JSON.stringify([{ ...tc, tc_id: 'TC-002' }]))
    const result = await runRender({
      blocksDir: 'blocks',
      resultsDir: 'results',
      outDir: 'out',
      dimensions: 'dims.json',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.file_count).toBe(2)
    expect(payload.rendered_count).toBe(2)
    expect(payload.rollup).toBe('out/tc-review-summary.md')
    const rendered = readFileSync(join(cwd, 'out/a_rendered.md'), 'utf8')
    expect(rendered).toContain('### TC-001')
    expect(rendered).toContain('**用例总评分** = 85.00 / 100')
    expect(rendered).toContain('| 1 | 维度一 | 0.5000 | 90.0 | 100 |')
    expect(existsSync(join(cwd, 'out/tc-review-summary.md'))).toBe(true)
  })

  it('returns 2 on count mismatch', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'dims.json'), JSON.stringify({ dims: [{ id: '1', name: 'd', weight: 1 }] }))
    write(join(cwd, 'blocks/index.json'), JSON.stringify({
      files: [{ source_rel: 'a.md', blocks_file: 'blocks/a_blocks.json' }],
    }))
    write(join(cwd, 'blocks/a_blocks.json'), JSON.stringify({ tc_count: 2, blocks: [{}, {}] }))
    write(join(cwd, 'results/a.json'), JSON.stringify([{
      tc_id: 'TC-1',
      trace: { source: 's' },
      dims: { '1': { score: 1 }, '2': { score: 1 } },
    }]))
    const result = await runRender({
      blocksDir: 'blocks',
      resultsDir: 'results',
      outDir: 'out',
      dimensions: 'dims.json',
    }, { cwd })
    expect(result.exitCode).toBe(2)
    expect(parseOutput(result).mismatch_count).toBe(1)
  })
})

describe('score-tr-engine', () => {
  it('computes a deterministic card and JSON summary', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'tr.md'), TR_MARKDOWN)
    const result = await runScoreTr({ trFile: 'tr.md', json: true }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.ok).toBe(true)
    expect(payload.tr_count).toBe(2)
    expect(typeof payload.total).toBe('number')
    expect(String(payload.band)).toMatch(/approved|conditional|rejected/)
    const card = compute('tr.md', null, cwd).card
    expect(card).toContain('# TR 八维加权评分卡 — tr.md')
    expect(card).toContain('#### 维度 A')
    expect(card).toContain('TR 总数 2')
  })

  it('writes the scorecard and prints the OK line', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'tr.md'), TR_MARKDOWN)
    mkdirSync(join(cwd, 'out'))
    const result = await runScoreTr({ trFile: 'tr.md', out: 'out/card.md' }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('[OK] 评分卡已写入 out/card.md')
    expect(existsSync(join(cwd, 'out/card.md'))).toBe(true)
  })

  it('applies semantic facts and worst-deduct floors', () => {
    const cwd = makeTempDir()
    write(join(cwd, 'tr.md'), TR_MARKDOWN)
    write(join(cwd, 'facts.json'), JSON.stringify({
      per_tr: {
        'TR-FUNC-001': {
          A: { implicit_covered: false, no_over_scope: false, mandatory_scenario: false },
          B: { has_stimulus: false, observation_external: false, has_judgment: false, reachable: false },
          C: { quant_matches_upstream: false },
          D: { is_single_assertion: false, composite_split: false, no_over_split: false, granularity_consistent: false },
          E: { semantic_match: false, bidirectional: false },
          F: { no_conflict: false, upstream_compliant: false, no_duplicate: false },
          G: { high_risk_intensity: false },
          H: { worst_deduct: 10 },
        },
      },
    }))
    const withFacts = compute('tr.md', 'facts.json', cwd)
    const withoutFacts = compute('tr.md', null, cwd)
    expect(withFacts.summary.semantic_facts).toBe(true)
    expect(withFacts.summary.total).not.toBe(withoutFacts.summary.total)
    expect(withFacts.summary.dims.H?.worst_deduct).toBe(10)
    expect(withFacts.card).toContain('语义事实：facts.json')
  })
})

describe('score-engine', () => {
  it('aggregates per-file scorecards into one scorecard', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'tr.md'), TR_MARKDOWN)
    write(join(cwd, 'scope.json'), JSON.stringify({ targets: [{ path: 'tr.md' }] }))
    mkdirSync(join(cwd, 'facts'), { recursive: true })
    const result = await runScoreEngine({
      scope: 'scope.json',
      factsDir: 'facts',
      factsSuffix: '.facts.json',
      out: 'scorecard.md',
      json: true,
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.files).toBe(1)
    expect(payload.scored_files).toBe(1)
    expect(readFileSync(join(cwd, 'scorecard.md'), 'utf8')).toContain('# TR 八维加权评分卡（集中）')
  })

  it('returns 2 when scope has no targets', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'scope.json'), JSON.stringify({ targets: [] }))
    const result = await runScoreEngine({
      scope: 'scope.json',
      factsDir: 'facts',
      factsSuffix: '.facts.json',
      out: 'scorecard.md',
    }, { cwd })
    expect(result.exitCode).toBe(2)
    expect(parseOutput(result).error).toBe('no_targets_in_scope')
  })
})

describe('target-scan', () => {
  it('scans glob candidates and writes scope.json', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'project/specs/sqt-tr/sqt-tr-1.md'), TR_MARKDOWN)
    const result = await runTargetScan({
      targetGlob: 'project/specs/sqt-tr/sqt-tr-*.md',
      out: 'scope.json',
      idPrefix: 'TR-FUNC-',
      sectionRange: '4-6',
      fuzzyWords: '正常,合理',
      modeAMax: 10,
      modeBMax: 30,
      modeCMin: 31,
      quantWarnPct: 90,
      json: true,
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.file_count).toBe(1)
    expect(payload.tr_total).toBe(2)
    const scope = JSON.parse(readFileSync(join(cwd, 'scope.json'), 'utf8')) as {
      targets: Array<{ tr_count: number; sections_missing: number[] }>
      mode_suggested: string
    }
    expect(scope.targets[0]?.tr_count).toBe(2)
    expect(scope.targets[0]?.sections_missing).toEqual([])
    expect(scope.mode_suggested).toBe('A')
  })

  it('returns 3 for an explicit missing target', async () => {
    const cwd = makeTempDir()
    const result = await runTargetScan({
      target: ['missing.md'],
      targetGlob: '*.md',
      out: 'scope.json',
      idPrefix: 'TR-',
      sectionRange: '4',
      fuzzyWords: '正常',
      modeAMax: 1,
      modeBMax: 2,
      modeCMin: 3,
      quantWarnPct: 90,
    }, { cwd })
    expect(result.exitCode).toBe(3)
  })
})

describe('verdict-counts', () => {
  it('approves a clean item set and writes verdict.json', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'scope.json'), JSON.stringify({ totals: { tr_total: 1, files: 1 } }))
    write(join(cwd, 'items.json'), JSON.stringify({
      counts: { total: 1, pass: 1, warn: 0, fail: 0, blocking: 0, major: 0, minor: 0 },
      per_tr: [{
        file: 'tr.md',
        tr_id: 'TR-1',
        verdict: 'PASS',
        symbol: '合理✅',
        dims: { A: 'pass', B: '✓' },
      }],
    }))
    const result = await runVerdictCounts({
      scope: 'scope.json',
      items: 'items.json',
      out: 'verdict.json',
      blockingChecks: 'CHK-TRC-001,CHK-TRC-009',
      rcMap: 'approved=0,conditional=3,rejected=4,unconverged=6',
      dims: 'A,B',
      symbols: '合理✅,冲突🔀,存疑❌',
      verdicts: 'PASS,WARN,FAIL',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.verdict).toBe('approved')
    expect(payload.converged).toBe(true)
    const verdict = JSON.parse(readFileSync(join(cwd, 'verdict.json'), 'utf8')) as {
      verdict: string
      counts: { pass: number }
    }
    expect(verdict.verdict).toBe('approved')
    expect(verdict.counts.pass).toBe(1)
  })
})

describe('writeback-inline', () => {
  it('backs up files and verifies annotation coverage', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'tr.md'), TR_MARKDOWN)
    write(join(cwd, 'scope.json'), JSON.stringify({ targets: [{ path: 'tr.md' }] }))
    const backup = await runWriteback({
      action: 'backup',
      scope: 'scope.json',
      backupDir: 'backups',
      date: '2026-01-01',
    }, { cwd })
    expect(backup.exitCode).toBe(0)
    expect(existsSync(join(cwd, 'backups/backup-2026-01-01/tr.md'))).toBe(true)
    expect(existsSync(join(cwd, 'backups/backup-2026-01-01/backup-manifest.json'))).toBe(true)

    const annotated = `${TR_MARKDOWN}\n> **TR-FUNC-001 — 审查通过**\n> **TR-FUNC-002 — 审查通过**\n`
    write(join(cwd, 'tr.md'), annotated)
    write(join(cwd, 'verdict.json'), JSON.stringify({
      counts_check: { converged: true, items: [{ name: 'ok', pass: true }] },
    }))
    const verify = await runWriteback({
      action: 'verify',
      scope: 'scope.json',
      backupDir: 'backups',
      date: '2026-01-01',
      verdict: 'verdict.json',
      out: 'writeback.json',
      rcVerifyFailed: 5,
    }, { cwd })
    expect(verify.exitCode).toBe(0)
    expect(parseOutput(verify).all_pass).toBe(true)
    expect(parseOutput(verify).annotated_tr_total).toBe(2)
  })

  it('returns rcVerifyFailed when annotations are incomplete', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'tr.md'), TR_MARKDOWN)
    write(join(cwd, 'scope.json'), JSON.stringify({ targets: [{ path: 'tr.md' }] }))
    await runWriteback({
      action: 'backup',
      scope: 'scope.json',
      backupDir: 'backups',
      date: '2026-01-01',
    }, { cwd })
    const verify = await runWriteback({
      action: 'verify',
      scope: 'scope.json',
      backupDir: 'backups',
      date: '2026-01-01',
      out: 'writeback.json',
      rcVerifyFailed: 7,
    }, { cwd })
    expect(verify.exitCode).toBe(7)
    expect(parseOutput(verify).all_pass).toBe(false)
  })
})

describe('score-weighted', () => {
  it('computes the weighted scorecard and gate lock', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'gate.json'), JSON.stringify({
      spec_id: 'S1',
      checklist_version: '3.5',
      gates: [
        { id: 'G1', passed: true, na: false, covers: 'C1' },
        { id: 'G2', passed: false, na: false, covers: 'C2' },
      ],
    }))
    write(join(cwd, 'facts.json'), JSON.stringify({
      chks: {
        'CHK-1': { verdict: 'pass' },
        'CHK-2': { verdict: 'deviation', severity: 'Minor' },
      },
    }))
    const result = await runScoreWeighted({
      gate: 'gate.json',
      facts: 'facts.json',
      out: 'scorecard.md',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.gate_locked).toBe(true)
    expect(payload.spec_id).toBe('S1')
    const counts = payload.counts as { gate_score: number; chk_score: number; total: number }
    expect(counts.gate_score).toBe(80)
    expect(counts.chk_score).toBe(95)
    expect(counts.total).toBe(87.5)
    const card = readFileSync(join(cwd, 'scorecard.md'), 'utf8')
    expect(card).toContain('# SQT-TP 审查评分卡 — S1')
    expect(card).toContain('门控锁')
  })

  it('returns 2 for an unreadable gate report', async () => {
    const cwd = makeTempDir()
    const result = await runScoreWeighted({ gate: 'missing.json', out: 'card.md' }, { cwd })
    expect(result.exitCode).toBe(2)
    expect(parseOutput(result).error).toBe('gate_unreadable')
  })
})

describe('gates-sqt-tp', () => {
  it('parses the real checklist and reports a missing product', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'project/config/yxspec.json'), JSON.stringify({ spec_id: 'S1' }))
    const config = join(process.cwd(), 'yxspec-skills/yxspec/yxspec-sqt-tp-review/references/tp-review.yaml')
    const result = await runGates({
      root: '.',
      product: 'project/config/yxspec.json',
      config,
      outDir: 'out',
    }, { cwd })
    expect(result.exitCode).toBe(2)
    expect(parseOutput(result).error).toBe('product_missing')
  })

  it('runs all ten gates and writes the reports', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'project/config/yxspec.json'), JSON.stringify({ spec_id: 'S1' }))
    write(join(cwd, 'checklist.yaml'), [
      'meta:',
      '  version: "3.5"',
      '  gate_params:',
      '    paths:',
      '      product: project/specs/sqt-tp/sqt-tp-{spec_id}.md',
      '      template: project/tpl.md',
      '      constants: project/constants.md',
      '      prd: project/missing-prd.md',
      '      sysarch: project/missing-sysarch.md',
      '      stimulus_map: project/missing-stim.md',
      '      decision_args: project/missing-args.md',
      '    tpl_anchors:',
      '      allowed_top_sections: [1, 7, 10]',
      '      deprecated_sections: ["9"]',
      '    tc_priority_thresholds: {}',
      '    sysarch:',
      '      fake_subs: ["XXX", "AT"]',
    ].join('\n'))
    write(join(cwd, 'project/specs/sqt-tp/sqt-tp-S1.md'), [
      '## 1. 概述',
      '',
      '## 7.4.1 输入源',
      '- .agents/skills/demo/',
      '',
      '## 10.3 优先级',
      '',
      '无门槛引用',
    ].join('\n'))
    mkdirSync(join(cwd, '.agents/skills/demo'), { recursive: true })
    write(join(cwd, 'project/constants.md'), '### §0.2 NFR\n')
    const result = await runGates({
      root: '.',
      product: 'project/config/yxspec.json',
      config: 'checklist.yaml',
      outDir: 'out',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const payload = parseOutput(result)
    expect(payload.ok).toBe(true)
    expect(Array.isArray(payload.gates)).toBe(true)
    expect(Array.isArray(payload.gates) ? payload.gates.length : 0).toBe(10)
    const counts = payload.counts as { passed: number; failed: number; na: number }
    expect(counts.failed).toBe(0)
    expect(counts.na).toBeGreaterThan(0)
    expect(existsSync(String(payload.gate_report_md))).toBe(true)
    expect(existsSync(String(payload.gate_report_json))).toBe(true)
  })

  it('reports template-anchor and generated-sequence failures', async () => {
    const cwd = makeTempDir()
    write(join(cwd, 'project/config/yxspec.json'), JSON.stringify({ spec_id: 'S1' }))
    write(join(cwd, 'checklist.yaml'), [
      'meta:',
      '  version: "3.5"',
      '  gate_params:',
      '    paths:',
      '      product: project/specs/sqt-tp/sqt-tp-{spec_id}.md',
      '      constants: project/constants.md',
      '    tpl_anchors:',
      '      allowed_top_sections: [1, 7, 10]',
      '      deprecated_sections: ["9"]',
      '    tc_priority_thresholds: {}',
      '    sysarch:',
      '      fake_subs: ["XXX", "AT"]',
    ].join('\n'))
    write(join(cwd, 'project/specs/sqt-tp/sqt-tp-S1.md'), [
      '## 1. 概述',
      '',
      'AI_FILL 残留',
      '',
      '## 7.4.1 输入源',
      '- .agents/skills/demo/',
      '',
      '## 9. 作废节',
      '',
      '## 10.3 优先级',
      '',
      '引用 TR-FUNC-001',
    ].join('\n'))
    mkdirSync(join(cwd, '.agents/skills/demo'), { recursive: true })
    write(join(cwd, 'project/constants.md'), '### §0.2 NFR\n')
    const result = await runGates({
      root: '.',
      product: 'project/config/yxspec.json',
      config: 'checklist.yaml',
      outDir: 'out',
    }, { cwd })
    expect(result.exitCode).toBe(1)
    const payload = parseOutput(result)
    const gates = Array.isArray(payload.gates) ? payload.gates : []
    const failedIds = gates
      .filter(gate => typeof gate === 'object' && gate !== null && (gate as Record<string, unknown>).passed === false)
      .map(gate => (gate as Record<string, unknown>).id)
    expect(failedIds).toContain('GATE-TPL-ANCHOR')
    expect(failedIds).toContain('GATE-GEN-SEQ')
    expect(readFileSync(String(payload.gate_report_md), 'utf8')).toContain('### GATE-TPL-ANCHOR — FAIL')
  })
})
