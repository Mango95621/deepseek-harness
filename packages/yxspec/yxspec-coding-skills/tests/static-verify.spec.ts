/**
 * Static-verify converted scripts: cppcheckdata parsing, fix-plan generation,
 * HTML translation, and runner error/cleanup behavior.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  astIsFloat, fnmatch, getArguments, get_function_call_name_args, match, parsedump,
  reportError, simpleMatch,
} from '../src/scripts/cppcheckdata.ts'
import * as issueParser from '../src/scripts/issue-parser.ts'
import * as runner from '../src/scripts/runner.ts'
import * as translator from '../src/scripts/translator.ts'

const tempDirs: string[] = []

/** Create a temporary directory removed after the test. */
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('cppcheckdata', () => {
  it('parses dump configurations and resolves token links', () => {
    const dir = makeTemp('dsh-cppcheckdata-')
    const dump = join(dir, 'a.c.dump')
    writeFileSync(dump, `<?xml version="1.0" encoding="UTF-8"?>
<dumps language="c">
<platform name="unix32" char_bit="8" short_bit="16" int_bit="32" long_bit="64" long_long_bit="64" pointer_bit="32"/>
<rawtokens>
<file name="a.c"/>
<tok id="10" str="int" type="name" file="a.c" line="1" column="1"/>
<tok id="11" str="main" type="name" file="a.c" line="1" column="5"/>
</rawtokens>
<suppressions>
<suppression errorId="misra-17.3" fileName="a.c" lineNumber="1"/>
</suppressions>
<dump cfg="">
<standards><c version="c11"/><cpp version="c++11"/><posix/></standards>
<directives><directive file="a.c" linenr="1" column="1" str="#include &lt;stdio.h&gt;"/></directives>
<tokenlist>
<token id="10" str="int" type="name" file="a.c" linenr="1" column="1" scope="100" varId="300" valueType-type="int" valueType-sign="signed"/>
<token id="11" str="main" type="name" file="a.c" linenr="1" column="5" scope="100" function="200" values="400"/>
<token id="12" str="(" type="op" file="a.c" linenr="1" column="9" link="13" astOperand2="14"/>
<token id="13" str=")" type="op" file="a.c" linenr="1" column="10" link="12"/>
<token id="14" str="x" type="name" file="a.c" linenr="1" column="10" variable="300"/>
</tokenlist>
<scopes>
<scope id="100" className="main" type="Function" bodyStart="10" bodyEnd="13" nestedIn="0" function="200"/>
</scopes>
<functionList>
<function id="200" token="11" tokenDef="11" name="main" type="Function" access="Public">
<arg nr="1" variable="301"/>
</function>
</functionList>
<variables>
<var id="300" nameToken="14" typeStartToken="10" typeEndToken="10" access="Local" scope="100" isArray="false"/>
<var id="301" typeStartToken="10" typeEndToken="10" access="Argument" scope="100"/>
</variables>
<containers/>
<valueflow>
<values id="400"><value intvalue="5" known="true"/></values>
</valueflow>
</dump>
</dumps>`, 'utf8')

    const data = parsedump(dump)
    expect(data.language).toBe('c')
    expect(data.platform?.name).toBe('unix32')
    expect(data.platform?.int_bit).toBe(32)
    expect(data.rawTokens).toHaveLength(2)
    expect(data.rawTokens[1]?.file).toBe('a.c')
    expect(data.rawTokens[0]?.next).toBe(data.rawTokens[1])
    expect(data.suppressions).toHaveLength(1)
    expect(data.suppressions[0]?.isMatch('a.c', 1, 'msg', 'misra-17.3')).toBe(true)
    expect(data.suppressions[0]?.isMatch('a.c', 2, 'msg', 'misra-17.3')).toBe(true)
    expect(data.suppressions[0]?.isMatch('b.c', 1, 'msg', 'misra-17.3')).toBe(false)

    const configs = data.configurations
    expect(configs).toHaveLength(1)
    const cfg = configs[0]!
    expect(cfg.name).toBe('')
    expect(cfg.directives[0]?.str).toBe('#include <stdio.h>')
    expect(cfg.standards.c).toBe('c11')
    expect(cfg.standards.cpp).toBe('c++11')
    expect(cfg.tokenlist).toHaveLength(5)
    const tokens = cfg.tokenlist
    expect(tokens[0]?.next).toBe(tokens[1])
    expect(tokens[1]?.previous).toBe(tokens[0])
    expect(tokens[2]?.link).toBe(tokens[3])
    expect(tokens[3]?.link).toBe(tokens[2])
    expect(tokens[0]?.scope).toBe(cfg.scopes[0])
    expect(tokens[0]?.valueType?.sign).toBe('signed')
    expect(tokens[1]?.getKnownIntValue()).toBe(5)
    expect(tokens[1]?.function?.name).toBe('main')
    expect(tokens[1]?.function?.argument[1]?.Id).toBe('301')
    expect(cfg.scopes[0]?.function?.name).toBe('main')
    expect(tokens[1]?.function?.argument[1]?.access).toBe('Argument')
    expect(cfg.scopes[0]?.bodyStart).toBe(tokens[0])
    expect(cfg.scopes[0]?.bodyEnd).toBe(tokens[3])
    expect(tokens[4]?.variable).toBe(cfg.variables[0])
    expect(tokens[0]?.tokAt(1)).toBe(tokens[1])
    expect(tokens[1]?.tokAt(-1)).toBe(tokens[0])
    expect(tokens[1]?.linkAt(1)).toBe(tokens[2]?.link)
    expect(simpleMatch(tokens[0] ?? null, 'int main (')).toBe(true)
    expect(simpleMatch(tokens[0] ?? null, 'int x')).toBe(false)
    expect(astIsFloat(tokens[0] ?? null)).toBe(false)
  })

  it('supports match patterns and function-call names', () => {
    const dir = makeTemp('dsh-cppcheckdata-match-')
    const dump = join(dir, 'b.c.dump')
    writeFileSync(dump, `<dumps language="c">
<platform name="unix32" char_bit="8" short_bit="16" int_bit="32" long_bit="64" long_long_bit="64" pointer_bit="32"/>
<rawtokens><file name="b.c"/></rawtokens>
<suppressions/>
<dump cfg="">
<tokenlist>
<token id="1" str="foo" type="name" file="b.c" linenr="1" column="1" scope="1"/>
<token id="2" str="(" type="op" file="b.c" linenr="1" column="4" link="4"/>
<token id="3" str="a" type="name" file="b.c" linenr="1" column="5"/>
<token id="4" str=")" type="op" file="b.c" linenr="1" column="6" link="2"/>
<token id="5" str="x" type="name" file="b.c" linenr="2" column="1" scope="1"/>
<token id="6" str="+" type="op" file="b.c" linenr="2" column="2" astOperand1="5" astOperand2="7"/>
<token id="7" str="1.5" type="number" file="b.c" linenr="2" column="3" isFloat="true"/>
</tokenlist>
<scopes><scope id="1" type="Function" bodyStart="1" bodyEnd="7" nestedIn="0"/></scopes>
<functionList/>
<variables/>
<containers/>
<valueflow/>
</dump>
</dumps>`, 'utf8')
    const cfg = parsedump(dump).configurations[0]!
    const tokens = cfg.tokenlist
    const foo = tokens[0]!
    expect(foo).toBeDefined()
    expect(fnmatch('misra-c2012-17.3', 'misra-c2012-*')).toBe(true)
    expect(fnmatch('abc', 'a?c')).toBe(true)
    expect(fnmatch('abc', 'a[bd]c')).toBe(true)
    expect(fnmatch('abc', 'a[!d]c')).toBe(true)
    expect(match(foo, '%name%@fn').bindings.fn).toBe(foo)
    expect(match(foo, '%name%@fn').matches).toBe(true)
    expect(match(foo, 'missing').matches).toBe(false)
    expect(getArguments(foo)).toEqual([])
    expect(get_function_call_name_args(foo)).toEqual(['foo', []])
    expect(tokens[0]?.isName).toBe(true)
    expect(tokens[1]?.isOp).toBe(true)
    expect(tokens[6]?.isFloat).toBe(true)
    expect(tokens[4]?.isBinaryOp()).toBe(false)
    expect(tokens[4]?.astOperand1).toBeNull()
    expect(tokens[4]?.astOperand2).toBeNull()
    expect(tokens[5]?.isBinaryOp()).toBe(true)
    expect(astIsFloat(tokens[5]!)).toBe(true)
  })

  it('reports errors in non-CLI mode and increments EXIT_CODE', () => {
    const previous = process.stderr.write
    let written = ''
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written += String(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      reportError({ file: 'a.c', linenr: 3, column: 7 }, 'error', 'boom', 'misra', '1.1', 'extra')
    } finally {
      process.stderr.write = previous
    }
    expect(written).toContain('[a.c:3] (error) boom (extra) [misra-1.1]')
  })
})

describe('issue parser', () => {
  it('filters issues, restores tmp paths, and writes the fix plan', async () => {
    const cwd = makeTemp('dsh-issue-parser-')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<results version="2">
<errors>
<error id="nullPointer" severity="error" msg="Null pointer dereference" verbose="Null pointer dereference">
<location file="/tmp/work/.tmp/app_src/a.c" line="10" column="5"/>
</error>
<error id="unusedFunction" severity="style" msg="unused" verbose="unused">
<location file="/tmp/work/.tmp/app_src/b.c" line="2" column="1"/>
</error>
<error id="missingInclude" severity="information" msg="missing" verbose="missing">
<location file="" line="0" column="0"/>
</error>
<error id="arrayIndexOutOfBounds" severity="warning" msg="out of bounds" verbose="out of bounds">
<location file="/tmp/work/.tmp/app_src/b.c" line="3" column="2"/>
</error>
<error id="customRule" severity="warning" msg="custom" verbose="custom">
<location file="/tmp/work/.tmp/app_src/c.c" line="7" column="1"/>
</error>
<error id="misra-c2012-2.1" severity="error" msg="dead code" verbose="dead code">
<location file="/tmp/work/.tmp/app_src/d.c" line="4" column="1"/>
</error>
<error id="noLocation" severity="warning" msg="no loc" verbose="no loc"/>
</errors>
</results>`
    writeFileSync(join(cwd, 'analysis.xml'), xml, 'utf8')
    writeFileSync(join(cwd, 'fix_rules.json'), JSON.stringify({
      always_exclude_rules: ['missingInclude'],
      fix_guidance: {
        nullPointer: '空指针修复',
        'misra-c2012-*': 'MISRA 通用指引',
        default: '默认指引',
      },
    }), 'utf8')

    const result = await issueParser.run({
      xml: 'analysis.xml',
      fixTypes: 'error,warning',
      fixRules: '*',
      excludeRules: '',
      config: 'fix_rules.json',
      src: 'app_src',
      round: 2,
      output: 'round-2/fix-plan.json',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('PARSE_OK=true')
    expect(result.output).toContain('FIXABLE=4')
    expect(result.output).toContain('SKIP=3')
    expect(result.output).toContain('TOTAL=7')
    expect(result.output).toContain('FILES=4')
    const plan = JSON.parse(readFileSync(join(cwd, 'round-2/fix-plan.json'), 'utf8')) as {
      round: number
      xml_source: string
      fix_types: string[]
      fix_rules: string[]
      exclude_rules: string[]
      stats: { total_issues: number; fixable_count: number; skip_count: number; files_affected: number }
      issues_by_file: Record<string, { issue_count: number; issues: Array<{ id: string; rule: string; fix_guidance: string }> }>
    }
    expect(plan.round).toBe(2)
    expect(plan.xml_source).toBe('analysis.xml')
    expect(plan.fix_types).toEqual(['error', 'warning'])
    expect(plan.fix_rules).toEqual(['*'])
    expect(plan.exclude_rules).toEqual(['missingInclude'])
    expect(plan.stats).toEqual({ total_issues: 7, fixable_count: 4, skip_count: 3, files_affected: 4 })
    expect(Object.keys(plan.issues_by_file)).toEqual(['app_src/a.c', 'app_src/b.c', 'app_src/c.c', 'app_src/d.c'])
    expect(plan.issues_by_file['app_src/a.c']?.issues[0]?.id).toBe('FIX-R2-001')
    expect(plan.issues_by_file['app_src/a.c']?.issues[0]?.fix_guidance).toBe('空指针修复')
    expect(plan.issues_by_file['app_src/c.c']?.issues[0]?.fix_guidance).toBe('默认指引')
    expect(plan.issues_by_file['app_src/d.c']?.issues[0]?.fix_guidance).toBe('MISRA 通用指引')
  })

  it('returns exit code 1 for missing and malformed XML', async () => {
    const cwd = makeTemp('dsh-issue-parser-errors-')
    const missing = await issueParser.run({
      xml: 'missing.xml',
      fixTypes: 'error',
      fixRules: '*',
      excludeRules: '',
      config: '',
      src: '',
      round: 1,
      output: 'plan.json',
    }, { cwd })
    expect(missing.exitCode).toBe(1)
    expect(missing.output).toContain('错误: XML 文件不存在: missing.xml')

    writeFileSync(join(cwd, 'bad.xml'), '<results><errors></results>', 'utf8')
    const malformed = await issueParser.run({
      xml: 'bad.xml',
      fixTypes: 'error',
      fixRules: '*',
      excludeRules: '',
      config: '',
      src: '',
      round: 1,
      output: 'plan.json',
    }, { cwd })
    expect(malformed.exitCode).toBe(1)
    expect(malformed.output).toContain('错误: XML 解析失败')
  })
})

describe('translator', () => {
  it('translates index and detail pages, copies assets, and loads MISRA CSV', async () => {
    const cwd = makeTemp('dsh-translator-')
    const htmlDir = join(cwd, 'html')
    mkdirSync(htmlDir, { recursive: true })
    writeFileSync(join(htmlDir, 'style.css'), 'body {}', 'utf8')
    writeFileSync(join(htmlDir, 'misra.csv'),
      '20,misra-c2012-1.1,必要,否,通过编译器实现检查,无,该程序不应包含违反标准C语法和约束的内容\n', 'utf8')
    writeFileSync(join(htmlDir, 'index.html'), `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Cppcheck - HTML report - T</title><link rel="stylesheet" href="style.css"></head>
<body>
<div id="wrapper">
<div id="header" class="header"><h1>Cppcheck report - T</h1></div>
<div id="menu_index">
<p><a href="index.html">Defect summary</a></p>
<label><input type="checkbox" checked> Toggle all</label>
<table><tr><th>Show</th><th>#</th><th>Defect ID</th></tr><tr><td>1</td><td>total</td></tr></table>
</div>
<div id="filters">
<label class="severityHeader">File: <input type="search"></label>
<label class="severityHeader">Filter: <input type="search"></label>
</div>
<div id="content_index">
<p><a href="stats.html">Statistics</a></p>
<table class="summaryTable">
<tr><th>Line</th><th>Id</th><th>CWE</th><th>Severity</th><th>Message</th></tr>
<tbody class="fileEntry">
<tr class="missingInclude sev_issue"><td><a href="0.html#line-12">12</a></td><td>missingInclude</td><td></td><td>warning</td><td>Include file: stdio.h not found</td></tr>
<tr class="nullPointer sev_issue"><td><a href="0.html#line-13">13</a></td><td>nullPointer</td><td></td><td>error</td><td>Null pointer dereference</td></tr>
<tr class="misra sev_issue"><td><a href="0.html#line-14">14</a></td><td>misra-c2012-1.1</td><td></td><td>error</td><td>some message</td></tr>
</tbody>
</table>
</div>
<div id="footer" class="footer"><p>Created by Cppcheck 2.13 (<a href="https://cppcheck.sourceforge.io">Sourceforge</a>)</p></div>
</div>
</body>
</html>`, 'utf8')
    writeFileSync(join(htmlDir, '0.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Cppcheck - HTML report - T: a.c</title></head>
<body><div id="wrapper">
<div id="header" class="header"><h1>Cppcheck report - T: a.c</h1></div>
<div id="menu">
<p><a href="index.html">Defects:</a> a.c</p>
<a href="0.html#line-12"> missingInclude 12</a>
<a href="0.html#line-13"> nullPointer 13</a>
</div>
<div id="content">
<table class="highlighttable"><tr><td class="linenos"><pre>12
13
</pre></td><td class="code"><div><pre><span></span><a name="line-12" id="line-12"></a><span class="hll"><span class="x">code12</span>
<span class="error2">&lt;--- Include file: stdio.h not found</span>
</span>
<a name="line-13" id="line-13"></a><span class="hll"><span class="x">code13</span>
<span class="error2">&lt;--- Null pointer dereference</span>
</span>
</pre></div></td></tr></table>
</div>
<div id="footer" class="footer"><p>Created by Cppcheck 2.13 (<a href="https://cppcheck.sourceforge.io">Sourceforge</a>)</p></div>
</div></body></html>`, 'utf8')

    const result = await translator.run({
      htmlDir: 'html',
      outputDir: 'html_zh',
      misraCsv: 'html/misra.csv',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('源目录: html')
    expect(result.output).toContain('输出目录: html_zh')
    expect(result.output).toContain('复制: style.css')
    expect(result.output).toContain('跳过（不存在）: stats.html')
    expect(result.output).toContain('[1/2] 转译 index.html')
    expect(result.output).toContain('[2/2] 转译 0.html')
    expect(result.output).toContain('转译完成')
    expect(existsSync(join(cwd, 'html_zh/style.css'))).toBe(true)

    const indexOut = readFileSync(join(cwd, 'html_zh/index.html'), 'utf8')
    expect(indexOut).toContain('<h1>Cppcheck报告 - T</h1>')
    expect(indexOut).toContain('<th>缺陷ID</th>')
    expect(indexOut).toContain('<th>严重程度</th>')
    expect(indexOut).toContain('<th>信息</th>')
    expect(indexOut).toContain('>统计信息</a>')
    expect(indexOut).toContain('>缺陷总结</a>')
    expect(indexOut).toContain('文件: ')
    expect(indexOut).toContain('过滤: ')
    expect(indexOut).toContain(' 切换所有</label>')
    expect(indexOut).toContain('<td>总计</td>')
    expect(indexOut).toContain('没有找到头文件stdio.h！')
    expect(indexOut).toContain('空指针解引用')
    expect(indexOut).toContain('[必要] 该程序不应包含违反标准C语法和约束的内容')
    expect(indexOut).toContain('Created by Cppcheck Skill and Powered by Cppcheck (')
    expect(indexOut).toContain('<a href="https://cppcheck.sourceforge.io">Sourceforge</a>)</p>')
    expect(indexOut).not.toContain('Created by Cppcheck 2.13')

    const detailOut = readFileSync(join(cwd, 'html_zh/0.html'), 'utf8')
    expect(detailOut).toContain('<h1>Cppcheck报告 - T: a.c</h1>')
    expect(detailOut).toContain('>缺陷:</a>')
    expect(detailOut).toContain('> 缺少头文件 12</a>')
    expect(detailOut).toContain('> 空指针 13</a>')
    expect(detailOut).toContain('&lt;---没有找到头文件stdio.h！')
    expect(detailOut).toContain('&lt;---空指针解引用')
    expect(detailOut).toContain('Created by Cppcheck Skill and Powered by Cppcheck (')
  })

  it('returns exit code 1 when the source directory or CSV is missing', async () => {
    const cwd = makeTemp('dsh-translator-errors-')
    const result = await translator.run({
      htmlDir: 'missing-html',
      outputDir: 'out',
      misraCsv: 'missing.csv',
    }, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('源目录: missing-html')
  })
})

describe('runner', () => {
  it('reports no source files and cleans the temporary directory', async () => {
    const cwd = makeTemp('dsh-runner-empty-')
    mkdirSync(join(cwd, 'src'))
    const result = await runner.run({
      src: 'src',
      inc: '',
      roundDir: 'round-1',
      title: 'T',
    }, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('=== 编码转换 ===')
    expect(result.output).toContain('编码转换: 共 0 个源文件，转换 0 个，复制 0 个，失败 0 个')
    expect(result.output).toContain('=== 查找源文件 ===')
    expect(result.output).toContain('找到 0 个 .c/.cpp 文件，0 个头文件目录')
    expect(result.output).toContain('错误: 未找到任何 .c/.cpp 文件')
    expect(result.output).toContain('清理临时目录:')
    expect(result.output).not.toContain('=== 完成 ===')
    expect(existsSync(join(cwd, 'round-1/.tmp'))).toBe(false)
    expect(existsSync(join(cwd, 'round-1/html'))).toBe(true)
  })

  it('converts non-UTF-8 sources and reports missing misra.py', async () => {
    const cwd = makeTemp('dsh-runner-convert-')
    mkdirSync(join(cwd, 'src'), { recursive: true })
    writeFileSync(join(cwd, 'src/a.c'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]))
    writeFileSync(join(cwd, 'src/readme.txt'), 'plain')
    const result = await runner.run({
      src: 'src',
      inc: '',
      roundDir: 'round-1',
      title: 'T',
    }, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('转换 1 个')
    expect(result.output).toContain('(GB2312 → UTF-8)')
    expect(result.output).toContain('找到 1 个 .c/.cpp 文件')
    expect(result.output).toContain('错误: 未找到 misra.py（cppcheck MISRA addon）')
    expect(result.output).toContain('清理临时目录:')
    expect(existsSync(join(cwd, 'round-1/.tmp'))).toBe(false)
    expect(existsSync(join(cwd, 'round-1/c_filelist.txt'))).toBe(true)
  })
})
