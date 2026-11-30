/**
 * The standard's document checks. These assert what the standard closes and what it does
 * not: a value outside a closed set is a finding, and a record that is short a field is
 * reported for the field rather than for the rule that reads it.
 *
 * The checks report; they do not block. Which findings block is a decision for whoever
 * asks, so nothing here asserts a verdict on a document.
 * @module
 */

import { describe, expect, it } from 'vitest'
import {
  checkDocumentMetadata,
  checkRequirementEntry,
  checkTestCase,
} from '../src/conformance.ts'

/** The metadata the standard's own example carries, which conforms. */
function metadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    doc_id: 'SWE1-SRS-001',
    doc_name: '软件需求规格书',
    process: 'SWE.1',
    info_item: '17-00',
    version: '1.2',
    status: 'baselined',
    owner: '软件需求工程师',
    reviewers: ['系统架构师', '测试工程师'],
    approved_by: '项目经理',
    upstream: ['SYS2-SYSREQ-001'],
    downstream: ['SWE2-SAD-001'],
    baseline_date: '2027-01-15',
    ...overrides,
  }
}

describe('document metadata', () => {
  it('accepts the record the standard gives as its example', () => {
    expect(checkDocumentMetadata(metadata())).toEqual([])
  })

  it('reports each missing field rather than the rule that reads it', () => {
    const findings = checkDocumentMetadata(metadata({ status: undefined, owner: undefined }))
    expect(findings.map(finding => finding.rule)).toEqual(['status', 'owner'])
  })

  it('reports a process the standard does not define', () => {
    const findings = checkDocumentMetadata(metadata({ process: 'SWE.9' }))
    expect(findings).toEqual([{ rule: 'process', detail: '过程编号「SWE.9」不在标准的过程清单中。' }])
  })

  it('reports an information-item code outside the standard’s table', () => {
    expect(checkDocumentMetadata(metadata({ info_item: '99-99' })).map(f => f.rule)).toEqual(['info_item'])
  })

  it('reports a status outside the closed set', () => {
    const findings = checkDocumentMetadata(metadata({ status: 'signed' }))
    expect(findings.map(finding => finding.rule)).toEqual(['status'])
  })

  it('reports a traceability field that is not a list', () => {
    expect(checkDocumentMetadata(metadata({ upstream: 'SYS2-SYSREQ-001' })).map(f => f.rule))
      .toEqual(['upstream'])
  })

  it('reports every field of a record that is not a record at all', () => {
    expect(checkDocumentMetadata(undefined)).toHaveLength(12)
  })
})

describe('requirement entries', () => {
  /** The entry the standard gives as its example, which conforms. */
  function requirement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'SWREQ-010',
      text: '应用管理服务应提供应用快照生成接口',
      type: 'functional',
      priority: 'high',
      asil: 'B',
      verification_method: 'test',
      upstream: ['SYSREQ-002'],
      downstream: ['UTC-001'],
      status: 'approved',
      derived: false,
      ...overrides,
    }
  }

  it('accepts the entry the standard gives as its example', () => {
    expect(checkRequirementEntry(requirement())).toEqual([])
  })

  it('reports a value outside each closed set it carries', () => {
    const findings = checkRequirementEntry(requirement({
      type: 'performance', priority: 'urgent', asil: 'E', verification_method: 'review',
    }))
    expect(findings.map(finding => finding.rule)).toEqual([
      'type', 'priority', 'asil', 'verification_method',
    ])
  })

  it('reports an entry missing its identity or its statement', () => {
    expect(checkRequirementEntry({}).map(finding => finding.rule)).toContain('id')
    expect(checkRequirementEntry({}).map(finding => finding.rule)).toContain('text')
  })

  it('reports a derived flag that is not a boolean', () => {
    expect(checkRequirementEntry(requirement({ derived: 'false' })).map(f => f.rule)).toEqual(['derived'])
  })
})

describe('test cases', () => {
  /** The case the standard gives as its example, which conforms. */
  function testCase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'QTC-001',
      title: '应用快照生成时延验证',
      level: 'software_qualification',
      process: 'SWE.6',
      covers: ['SWREQ-010'],
      preconditions: ['软件已集成'],
      steps: ['触发快照生成'],
      expected: '快照生成时延 ≤ 100 ms',
      actual: '87 ms',
      result: 'pass',
      execution_date: '2027-04-20',
      ...overrides,
    }
  }

  it('accepts the case the standard gives as its example', () => {
    expect(checkTestCase(testCase())).toEqual([])
  })

  it('reports a level outside the set the standard defines', () => {
    expect(checkTestCase(testCase({ level: 'smoke' })).map(f => f.rule)).toEqual(['level'])
  })

  it('reports a level and a process that disagree', () => {
    // The levels are the ones most often conflated: an integration result offered as
    // qualification evidence names SWE.5 while claiming SWE.6's level.
    const findings = checkTestCase(testCase({ level: 'integration', process: 'SWE.6' }))
    expect(findings).toEqual([{
      rule: 'process',
      detail: '层级 integration 属于 SWE.5，用例却声明为 SWE.6。',
    }])
  })

  it('reports a case missing what it verifies or what it expected', () => {
    const rules = checkTestCase({ id: 'X', level: 'unit', process: 'SWE.4' }).map(f => f.rule)
    expect(rules).toContain('title')
    expect(rules).toContain('expected')
    expect(rules).toContain('result')
  })
})
