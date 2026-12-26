/**
 * Chinese/English display-object synonym groups shared by control matching and
 * message-ID matching. Converted from `synonyms.py`; the group table is the
 * single source of semantic normalization.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/synonyms
 */

/** Synonym groups: tokens in one group name the same display object. */
export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['车速', 'speed', 'vehspd', 'velocity', '速度'],
  ['平均速度', 'speed_avg', 'avg_speed'],
  ['总里程', '里程', 'odo', 'odometer', 'mileage'],
  ['小计里程', '单次里程', 'trip'],
  ['剩余里程', '续航里程', 'remain_dis', '续航', 'range'],
  ['电压', 'volt', 'voltage'],
  ['额定电压', 'rated_voltage'],
  ['电流', 'current', 'ampere'],
  ['电量', 'soc', 'battery', 'capacity', '电量百分比'],
  ['挡位', '档位', 'gear', '驾驶模式', 'driving_mode'],
  ['功率', 'power', 'kw'],
  ['温度', 'temp', 'temperature', '胎温'],
  ['能耗', 'consumption', 'energy', 'wh'],
  ['骑行', 'ride', 'riding', 'ride_time'],
  ['边撑', 'kickstand', '座垫'],
  ['时钟', 'clock', '时间显示', '时分', 'hour', 'minute', 'week', '星期'],
  ['日期', 'date', 'year', 'month', 'day', '年月日'],
  ['故障', 'fault', 'err', 'error', 'dtc', '报警', '异常'],
  ['胎压', 'tpms', 'tire', 'pressure', '轮胎', 'tirepress', 'tire_press'],
  ['雷达', 'radar', 'bsd', 'rcw', '盲区', '后碰撞'],
  ['胎压故障', 'tirepress_err'],
  ['位置灯', 'position'],
  ['近光', 'low_light', 'auto_low_light', '自动大灯'],
  ['远光', 'high_light'],
  ['照明', 'lighting', '照明总开关'],
  ['左转', 'left'],
  ['右转', 'right'],
  ['超车', 'overtaking', '超车灯'],
  ['双闪', 'hazard'],
  ['雨天', 'rainy', 'weather_rainy'],
  ['雾灯', 'fog'],
  ['定速巡航', 'cruise', 'cruise_speed'],
  ['陡坡缓降', 'rapid_descent'],
  ['坡道驻车', 'slope_parking'],
  ['abs', 'abs'],
  ['tcs', 'tcs'],
  ['充电', 'charge', 'charging'],
  ['充电剩余时间', 'charge_remain_time'],
  ['充电进度', 'charge_process'],
  ['充电指示灯', 'charge_indicator'],
  ['蓝牙', 'bluetooth', 'bt', 'ble'],
  ['投屏', 'cast', '导航投屏'],
  ['定位', 'gps'],
  ['信号', 'signal', '4g', 'signal_4g'],
  ['nfc', 'nfc', '刷卡'],
  ['音乐', 'music'],
  ['电话', 'phone', 'call', '来电'],
  ['导航', 'navi', 'navigation'],
  ['按键', 'key', 'keypress', '组合开关'],
  ['页面', 'page', 'page_push', 'page_pop', 'page_replace', 'page_go_home', '界面跳转'],
  ['确定键', 'key_enter', 'key_back', '确认键', '返回键'],
  ['亮度', 'bright', 'brightness', 'backlight', '背光'],
  ['音量', 'volume'],
  ['音效', 'sound', 'audio'],
  ['语言', 'language'],
  ['主题', 'theme'],
  ['显示模式', 'display_mode', '浅色', '深色'],
]

/** Pre-normalization separator pattern (whitespace, underscore, hyphen). */
const SEP_RE = /[\s_-]+/g

/** Latin-letter detector that selects whole-token matching. */
const HAS_LATIN = /[a-z]/

/**
 * Normalize text by lower-casing and stripping whitespace, underscores, and hyphens.
 * @param text - text to normalize.
 * @returns normalized text.
 */
export function norm(text: string): string {
  return (text || '').toLowerCase().replace(SEP_RE, '')
}

/**
 * Split an identifier into alphanumeric word tokens.
 * @param name - identifier such as `MSG_VEHICLE_SPEED`.
 * @returns tokens without separators.
 */
export function splitIdentifier(name: string): string[] {
  return (name || '').split(/[^A-Za-z0-9]+/).filter(part => part.length > 0)
}

/**
 * Match one synonym token against raw text.
 * @param groupToken - synonym token from a group.
 * @param raw - original text.
 * @param words - lower-cased identifier tokens.
 * @param joined - normalized text.
 * @returns matched token text, or null.
 */
function matchOne(groupToken: string, raw: string, words: ReadonlySet<string>, joined: string): string | null {
  const gl = groupToken.toLowerCase()
  if (HAS_LATIN.test(gl)) {
    if (words.has(gl)) return gl
    if (gl.includes('_') && joined.includes(norm(gl))) return gl
    return null
  }
  return raw.includes(groupToken) ? groupToken : null
}

/**
 * Return the synonym-group indices matched by text, preferring longer matches
 * and suppressing shorter Chinese matches embedded in longer Chinese ones.
 * @param text - requirement or identifier text.
 * @returns matched group indices.
 */
export function concepts(text: string): Set<number> {
  const raw = text || ''
  const low = raw.toLowerCase()
  const words = new Set(splitIdentifier(low))
  const joined = norm(low)
  const hits: Array<[number, string]> = []
  for (let index = 0; index < SYNONYM_GROUPS.length; index += 1) {
    const group = SYNONYM_GROUPS[index] ?? []
    let best: string | null = null
    for (const token of group) {
      const match = matchOne(token, raw, words, joined)
      if (match !== null && (best === null || match.length > best.length)) best = match
    }
    if (best !== null) hits.push([index, best])
  }
  const out = new Set<number>()
  for (const [index, matched] of hits) {
    if (!HAS_LATIN.test(matched.toLowerCase())
      && hits.some(([, other]) =>
        other !== matched
        && other.includes(matched)
        && !HAS_LATIN.test(other.toLowerCase()))) {
      continue
    }
    out.add(index)
  }
  return out
}

/**
 * Convert concept indices to their group-head display names.
 * @param idxs - concept indices.
 * @returns group-head names ordered by index.
 */
export function conceptNames(idxs: Iterable<number>): string[] {
  const sorted = [...idxs].sort((left, right) => left - right)
  const names: string[] = []
  for (const index of sorted) {
    const head = SYNONYM_GROUPS[index]?.[0]
    if (head !== undefined) names.push(head)
  }
  return names
}
