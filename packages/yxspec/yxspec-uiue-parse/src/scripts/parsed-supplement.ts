/**
 * Supplement parsed_ui_ue UE documents with reverse-engineered v3 code-behavior notes.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/parsed-supplement
 */

import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const MARK = 'reverse v3 补充'
const FAV_CATS = ['跳转', '操作', '显示条件'] as const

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

/**
 * Prefer jump, action, and display-condition facts, then keep the remaining facts.
 * @param facts - semantic fact records.
 * @param limit - maximum number of facts to return.
 * @returns the selected facts.
 */
function pickFacts(facts: readonly unknown[], limit: number): Record<string, unknown>[] {
  const favorite: Record<string, unknown>[] = []
  const rest: Record<string, unknown>[] = []
  for (const fact of facts) {
    if (!isRecord(fact)) continue
    if (FAV_CATS.some(category => category === fact.category)) favorite.push(fact)
    else rest.push(fact)
  }
  return [...favorite, ...rest].slice(0, limit)
}

/** Model-facing description of the v3 supplement operation. */
export const description = 'Append reverse-engineered v3 code-behavior notes (facts and dialogs with source '
  + 'evidence) to mapped parsed_ui_ue UE documents, skipping files already marked as supplemented.'

/** Operation parameters mirroring the original `parsed_supplement_v3.py` CLI flags. */
export const parameters = {
  apply: {
    type: 'boolean',
    description: 'When true, write the appended note blocks to the UE documents; otherwise run a dry-run.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the v3 supplement.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the summary line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const apply = args.apply === true
    const workspaceEnv = process.env.YXSPEC_WORKSPACE
    const workspace = resolve(ctx.cwd, workspaceEnv === undefined ? '.' : workspaceEnv)
    const semanticsDir = join(workspace, 'project', 'design', 'uiue-reverse', 'semantics')
    let pageCount = 0
    let ueCount = 0
    for (const [page, [domain, deliverable]] of Object.entries(MAPPING)) {
      const semanticsPath = join(semanticsDir, `${page}.json`)
      if (!existsSync(semanticsPath)) continue
      const semanticsRaw: unknown = JSON.parse(readFileSync(semanticsPath, 'utf8'))
      if (!isRecord(semanticsRaw)) throw new TypeError(`semantics file must be a JSON object: ${semanticsPath}`)
      const factsRaw = semanticsRaw.ue_facts
      const facts: unknown[] = Array.isArray(factsRaw) ? factsRaw : []
      const dialogsRaw = semanticsRaw.dialogs
      const dialogs: unknown[] = Array.isArray(dialogsRaw) ? dialogsRaw : []

      const pattern = `${globPath(workspace)}/project/inputs/parsed_ui_ue/ue/${domain}/*${deliverable}.md`
      const qbPattern = new RegExp(`qb_${escapeRegExp(deliverable)}_\\d+\\.md$`)
      const hits = globSync(pattern).filter(path => !qbPattern.test(path))
      const uePath = hits[0]
      if (uePath === undefined) continue

      let ueText = readText(uePath)
      if (!ueText.includes(MARK) && facts.length > 0) {
        const picks = pickFacts(facts, 6)
        const blockLines: string[] = []
        for (const fact of picks) {
          const category = pyStr(getDefault(fact, 'category', ''))
          const trigger = esc(getDefault(fact, 'trigger', '')).slice(0, 60)
          const result = esc(getDefault(fact, 'result', '')).slice(0, 180)
          const evidence = esc(getDefault(fact, 'evidence', ''))
          blockLines.push(`- [${category}] ${trigger}：${result}〔依据：源码 ${evidence}〕`)
        }
        for (const dialog of dialogs.slice(0, 4)) {
          if (!isRecord(dialog)) continue
          const name = esc(getDefault(dialog, 'name', ''))
          const trigger = esc(getDefault(dialog, 'trigger', '')).slice(0, 60)
          const content = esc(getDefault(dialog, 'content', '')).slice(0, 80)
          const evidence = esc(getDefault(dialog, 'evidence', ''))
          blockLines.push(`- [弹窗] ${name}：触发 ${trigger}；内容 ${content}〔依据：源码 ${evidence}〕`)
        }
        const block = `\n### 代码行为事实注记（${MARK}，源码逆向页 ${page}，供对照；以设计稿 _note/效果图为准）\n\n`
          + `${blockLines.join('\n')}\n`
        let insertAt = ueText.indexOf('## 待确认')
        if (insertAt < 0) insertAt = ueText.length
        ueText = ueText.slice(0, insertAt) + block + '\n' + ueText.slice(insertAt)
        ueCount += 1
      }
      if (apply && ueText.includes(MARK)) writeFileSync(uePath, ueText, 'utf8')
      if (ueText.includes(MARK)) pageCount += 1
    }
    lines.push(`[${apply ? 'APPLY' : 'DRY-RUN'}] 触及 ${pageCount} 屏：ue 注记块 ${ueCount}`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
