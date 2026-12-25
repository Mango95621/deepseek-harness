/**
 * Apply the supplement-from-reverse code facts to existing parsed_ui_ue UE documents.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/supplement-apply
 */

import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const MARK = 'reverse supplement'
const DEFAULT_SOURCE = '见语义面 semantics/{page}.json'

const MAPPING: Readonly<Record<string, readonly [string, string]>> = {
  radio: ['qa_收音机', '收音机-FM'],
  radiofavorite: ['qa_收音机', '收音机-喜欢列表'],
  usbaudio: ['qa_音乐', 'USB音乐-播放'],
  usbaudiolist: ['qa_音乐', 'USB音乐-列表'],
  btmusic: ['qa_音乐', '蓝牙音乐'],
  video: ['qa_视频', '视频-播放'],
  videolist: ['qa_视频', '视频-列表'],
  picture: ['qa_图片', '图片-播放'],
  picturemenu: ['qa_图片', '图片'],
  btphone: ['qa_蓝牙电话', '蓝牙电话-蓝牙未连接'],
  btphonecall: ['qa_蓝牙电话', '蓝牙电话-通话记录-所有通话'],
  setting: ['qa_设置', '设置-亮度设置'],
  vinsetting: ['qa_工程模式', '工程模式-VIN设置'],
  acselfcheck: ['qa_工程模式', '工程模式-空调自检'],
  factorycfg: ['qa_工程模式', '工程模式-出厂配置'],
  faultcode: ['qa_工程模式', '工程模式-空调故障'],
  manual: ['qa_用户手册', '用户手册-内容浏览状态'],
  manualdir: ['qa_用户手册', '用户手册-目录'],
  home: ['qa_主页', 'home'],
  main: ['qa_主页', 'home'],
  ac: ['qa_空调', '空调-吹头'],
  ecaboutpage: ['qa_手机互联', '手机互联'],
  eclinkpage: ['qa_手机互联', '手机互联'],
  ecprepare: ['qa_手机互联', '手机互联'],
  virtualpage: ['qa_主页', 'home'],
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style `str` for a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
}

/** Read a record field, returning the fallback only when the key is absent. */
function getDefault(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Escape table cell newlines and pipes. */
function esc(value: unknown): string {
  return pyStr(value).replaceAll('\n', ' ').replaceAll('|', '\\|')
}

/** Normalize a path for use inside a glob pattern. */
function globPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Escape a literal string for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Read a UTF-8 text file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Model-facing description of the supplement apply operation. */
export const description = 'Apply reverse-engineered code facts (jump notes and mechanism notes) to mapped '
  + 'parsed_ui_ue UE documents, skipping documents already marked as supplemented.'

/** Operation parameters mirroring the original `supplement_apply.py` CLI flags. */
export const parameters = {
  dryRun: {
    type: 'boolean',
    description: 'When true, report the planned edits without writing documents or the touched manifest.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the supplement apply operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const dry = args.dryRun === true
    const workspaceEnv = process.env.YXSPEC_WORKSPACE
    const workspace = resolve(ctx.cwd, workspaceEnv === undefined ? '.' : workspaceEnv)
    const semanticsDir = join(workspace, 'project', 'design', 'uiue-reverse', 'semantics')
    let screenCount = 0
    let navCount = 0
    let mechanismCount = 0
    const touched: string[] = []

    for (const [page, [domain, deliverable]] of Object.entries(MAPPING)) {
      const semanticsPath = join(semanticsDir, `${page}.json`)
      if (!existsSync(semanticsPath)) continue
      const semanticsRaw: unknown = JSON.parse(readFileSync(semanticsPath, 'utf8'))
      if (!isRecord(semanticsRaw)) throw new TypeError(`semantics file must be a JSON object: ${semanticsPath}`)

      const pattern = `${globPath(workspace)}/project/inputs/parsed_ui_ue/ue/${domain}/*${deliverable}.md`
      const qbPattern = new RegExp(`qb_${escapeRegExp(deliverable)}_\\d+\\.md$`)
      const hits = globSync(pattern).filter(path => !qbPattern.test(path))
      const uePath = hits[0]
      if (uePath === undefined) {
        lines.push(`  跳过 ${page}: 无主屏文件`)
        continue
      }

      let text = readText(uePath)
      if (text.includes(MARK)) continue

      const additionsNav: string[] = []
      const navNotesRaw = semanticsRaw.navNotes
      const navNotes: unknown[] = Array.isArray(navNotesRaw) ? navNotesRaw : []
      for (const note of navNotes) {
        if (!isRecord(note)) continue
        const source = getDefault(note, 'source', '')
        if (pyStr(source).startsWith('inventory.')) continue
        const desc = getDefault(note, 'desc', '')
        additionsNav.push(`| 代码跳转事实（${MARK}）：${esc(desc)} | 〔依据：源码 ${esc(source)}〕 |`)
      }

      const additionsMech: string[] = []
      const sectionsRaw = semanticsRaw.sections
      const sections: unknown[] = Array.isArray(sectionsRaw) ? sectionsRaw : []
      for (const section of sections) {
        if (!isRecord(section)) continue
        const dynamics = pyStr(getDefault(section, 'dynamics', ''))
        if (
          (dynamics.includes('消息') || dynamics.includes('订阅') || dynamics.includes('状态机')
            || dynamics.includes('GotoView'))
          && dynamics !== '—'
        ) {
          const name = getDefault(section, 'name', '')
          const source = getDefault(semanticsRaw, '_src', DEFAULT_SOURCE)
          additionsMech.push(`- ${esc(name)}机制（${MARK}）：${esc(dynamics)}〔依据：源码 ${esc(source)}〕`)
        }
      }

      if (additionsNav.length === 0 && additionsMech.length === 0) continue

      if (additionsNav.length > 0) {
        const sectionStart = text.indexOf('## 六、界面跳转')
        const sectionEnd = text.indexOf('## 七、溯源')
        if (sectionStart >= 0 && sectionEnd > sectionStart) {
          const segment = text.slice(sectionStart, sectionEnd)
          const segmentLines = segment.trimEnd().split('\n')
          let lastTable = -1
          for (let index = 0; index < segmentLines.length; index += 1) {
            if ((segmentLines[index] ?? '').startsWith('|')) lastTable = index
          }
          if (lastTable < 0) throw new Error(`界面跳转段无表格行: ${uePath}`)
          segmentLines.splice(lastTable + 1, 0, additionsNav.join('\n'))
          text = text.slice(0, sectionStart) + segmentLines.join('\n') + '\n\n' + text.slice(sectionEnd)
          navCount += additionsNav.length
        }
      }

      if (additionsMech.length > 0) {
        const sectionStart = text.indexOf('### 8.3')
        const sectionEnd = text.indexOf('## 待确认')
        if (sectionStart >= 0 && sectionEnd > sectionStart) {
          const segment = text.slice(sectionStart, sectionEnd).trimEnd()
          text = text.slice(0, sectionStart) + segment + '\n' + additionsMech.join('\n') + '\n\n'
            + text.slice(sectionEnd)
          mechanismCount += additionsMech.length
        }
      }

      if (!dry) writeFileSync(uePath, text, 'utf8')
      screenCount += 1
      touched.push(relative(workspace, uePath))
    }

    lines.push(`[${dry ? 'DRY-RUN' : 'APPLY'}] 补充 ${screenCount} 屏：跳转事实 ${navCount} 行 + 机制注记 ${mechanismCount} 行`)
    if (!dry) {
      const outputPath = join(workspace, 'project', 'traceability', 'uiue-parse', 'supplement-touched.json')
      const payload = { touched, nav_lines: navCount, mech_lines: mechanismCount }
      writeFileSync(outputPath, JSON.stringify(payload, null, 1), 'utf8')
      lines.push(`  touched 清单 → supplement-touched.json（${touched.length} 屏）`)
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
