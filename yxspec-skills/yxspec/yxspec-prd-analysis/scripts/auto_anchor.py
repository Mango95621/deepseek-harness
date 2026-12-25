"""auto_anchor.py — UNANCHORED 条目自动处置引擎（V2.0 锚点线·收敛为库模式）。

锚点线 V2.0（2026-08-29/30）状态：
  - 旧 auto-anchor CLI 子命令已从 pipeline.py 移除（指纹树写库/leaf-proposal 流程
    随四级指纹树废弃）；UNANCHORED/UNMATCHED 条目归类改由 domain-judge
    （yxspec-prd-anchor-worker judge_only 模式）+ supplement-plan 承接。
  - 本文件保留为**库模式**，仅向 worker_prompt 等提供条目提取工具函数：
      _extract_unanchored_from_partials / _extract_unanchored_from_merged
    （主键 anchor_id，读侧兜底旧 fingerprint 字段）。
  - 其余写树类函数（Layer A/B/C、tags codebook、leaf-proposal）为遗留代码，
    无 CLI 入口，不在锚点线调用路径上。
"""

from __future__ import annotations
import json
import os
import hashlib
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import yaml

import partial_io
import domains
# 锚点线 V2.0：fp_tree 模块级 import 移除（指纹树废弃）；遗留写树函数内的
# 惰性 import 保留（无 CLI 入口、锚点线调用路径不会触达）。


# LLM 语义域判定点（2026-08-08）：置信度采信阈值（模块级，供 _classify 默认参数用）
_DOMAIN_JUDGE_CONF_THRESHOLD = 0.70


# ── N6 修复(2026-08-08): tags codebook 值域校验 ─────────────────────────────
# 根因：auto-anchor 写树 tags 硬编码 `action: auto-anchor / target: auto`，不在 codebook
# 值域（templates/anchor-templates/tags/*.yaml 顶层键集）→ verify EQ-7 fail。
# 写前统一过 codebook：非法拒绝（raise）或替换为合法占位。

# LD-037 自包含修正（2026-09-23）：原值 "yxspec/templates/anchor-templates/tags" 为
# CWD 相对路径，指向已废弃的仓根集中目录（实际不存在 → 加载恒为空集，值域校验形同
# 虚设）。改为包内 templates/anchor-templates/tags/（codebook 三件随包分发，
# 由 _ACTION/_CHANNEL/_DOMAIN_TARGET_FALLBACK 常量核验值重建，见各 codebook 头注）。
_PKG_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_TAGS_DIR = os.path.join(_PKG_ROOT, "templates", "anchor-templates", "tags")


def _load_tag_codebook_values() -> Dict[str, set]:
    """加载 tags codebook 值域 {action: set, target: set, channel: set}（顶层 section 的键）。"""
    vals: Dict[str, set] = {}
    for key, fname in (("action", "action-codebook.yaml"),
                       ("target", "target-codebook.yaml"),
                       ("channel", "channel-codebook.yaml")):
        p = os.path.join(_TAGS_DIR, fname)
        try:
            cb = yaml.safe_load(Path(p).read_text(encoding="utf-8")) or {}
            keys = set()
            for k, v in cb.items():
                if isinstance(v, dict):
                    keys.update(v.keys())
            vals[key] = keys
        except Exception:
            vals[key] = set()
    return vals


# target 合法占位（domain → target-codebook 已有实体，已逐一核验存在）
_DOMAIN_TARGET_FALLBACK = {
    "TSP": "tsp_data", "BLE": "ble_connection", "SIF": "sif_frame",
    "GNSS": "gnss", "PWR": "power_circuit", "DATA": "vehicle_dynamic",
    "ALRM": "alarm", "VCTL": "vehicle", "OTA": "ota", "SEC": "communication",
    "LED": "led_blue", "SYS": "system", "RS485": "rs485_frame", "MFG": "factory_test",
}
_ACTION_FALLBACK = "define"
_CHANNEL_FALLBACK = "local"


def _coerce_tags(tags: Dict[str, str], domain_code: str,
                 codebook_vals: Dict[str, set],
                 reject_invalid: bool = True) -> Dict[str, str]:
    """tags 值域校验：非法则拒绝（raise）或替换为合法占位。

    Args:
        tags: {action/target/channel} 原始值。
        domain_code: F 域码（用于 target 合法占位选择）。
        codebook_vals: _load_tag_codebook_values() 返回值。
        reject_invalid: True 时非法值 raise ValueError；False 时替换为合法占位。

    Raises:
        ValueError: reject_invalid=True 且任一键值不在 codebook 值域。
    """
    out: Dict[str, str] = {}
    for key, fallback in (("action", _ACTION_FALLBACK),
                          ("target", _DOMAIN_TARGET_FALLBACK.get(domain_code, "param")),
                          ("channel", _CHANNEL_FALLBACK)):
        v = str(tags.get(key, "") or "").strip()
        valid = codebook_vals.get(key, set())
        if not v:
            out[key] = fallback
        elif v in valid:
            out[key] = v
        elif reject_invalid:
            raise ValueError(
                f"tags.{key} 值不在 codebook 值域: {v!r}（合法值示例: {sorted(valid)[:8]}）")
        else:
            out[key] = fallback
    return out


# ── 关键词提取 ─────────────────────────────────────────────────────────────

def _extract_keywords_from_text(text: str, quality: str = "high") -> List[str]:
    """从 UNANCHORED 条目文本中提取候选关键词。

    策略（分层）：
    - Tier 1 (精确): 协议标识符（0xNNNN）、数字+单位、英文缩写
    - Tier 2 (中文): 中文名词短语 3~6 字，经停用词 + 领域白名单双重过滤
    - Tier 3 (LLM): 从 _meta.keyword_contributions 读取 LLM 建议关键词（最优）

    quality="high": 仅 Tier 1 + Tier 3（无噪声）
    quality="medium": Tier 1 + Tier 2（有噪声但有停用词过滤）
    """
    keywords = []

    # ── Tier 1: 精确模式 ──
    # 协议标识符: 0xNNNN / 0xNN
    hex_matches = re.findall(r'0x[0-9A-Fa-f]{2,4}', text)
    keywords.extend(hex_matches)

    # 数字+单位（工程参数）
    unit_matches = re.findall(
        r'\d+\.?\d*\s*(?:秒|s\b|min|小时|h\b|km/h|dBm|dB|米|m\b|V\b|A\b|W\b|Hz|'
        r'%|字节|byte|mA|mV|mW|kHz|MHz|GHz|kbps|Mbps|bps|ms\b|μs|ns)',
        text
    )
    keywords.extend(unit_matches)

    # 英文缩写（大写字串，过滤纯通用词）
    en_matches = re.findall(r'\b[A-Z]{2,8}\b', text)
    _generic_en = {'SHALL', 'THE', 'AND', 'FOR', 'WITH', 'FROM', 'WHEN', 'THAT',
                   'THIS', 'HAVE', 'WILL', 'NOT', 'ARE', 'BUT', 'HAS', 'BEEN',
                   'ALL', 'CAN', 'MAY', 'ITS', 'NEW', 'USE', 'VIA', 'PER',
                   'TBOX', 'SHOULD', 'MUST', 'SHALLNOT', 'NONE', 'NULL', 'TRUE',
                   'FALSE', 'TODO', 'FIXME', 'NOTE', 'SOR', 'PRD', 'SYS', 'SWE'}
    keywords.extend([m for m in en_matches if m not in _generic_en])

    # ── Tier 3: LLM 建议关键词（最优来源）──
    # 仅当 quality="high" 时，跳过中文 n-gram 提取（避免噪声）
    if quality == "high":
        return list(dict.fromkeys(keywords))

    # ── Tier 2: 中文 n-gram（带停用词过滤）──
    # 3~6 字中文片段
    cn_words = re.findall(r'[一-鿿]{3,6}', text)

    # 扩展停用词表：按词性分类
    _stop_cn = {
        # 虚词/副词
        '的是', '并在', '以及', '对于', '通过', '进行', '一个', '这个', '可以',
        '需要', '使用', '所有', '其中', '其他', '或者', '并且', '因为', '所以',
        '如果', '虽然', '但是', '然而', '关于', '根据', '按照', '经过', '由于',
        '为了', '已经', '正在', '将要', '没有', '不会', '不能', '不可', '不是',
        '不同', '是否', '什么', '怎么', '怎样', '每个', '各个', '各种', '一些',
        '必须', '应该', '应当', '能够', '可能', '也许', '一定', '必须',
        # 通用动词（太泛）
        '执行', '实现', '完成', '开始', '结束', '启动', '停止', '关闭', '打开',
        '设置', '获取', '发送', '接收', '处理', '检测', '检查', '判断', '计算',
        '支持', '满足', '包括', '包含', '含有关', '提供', '采用', '依据',
        # 通用名词（太泛）
        '系统', '设备', '终端', '平台', '服务器', '模块', '功能', '数据',
        '信息', '状态', '参数', '配置', '模式', '方式', '条件', '要求',
        '如下', '以上', '以下', '具体', '相关', '相应', '对应', '有效',
        # 协议文档通用词
        'TBOX', 'SHALL', 'SHOULD', 'MAY', '格式', '内容', '定义', '说明',
        '消息', '字段', '字节', '长度', '类型', '描述', '备注',
    }

    cn_filtered = [w for w in cn_words if w not in _stop_cn]

    # 频率过滤：同一文本中出现 >3 次的词可能是噪声
    from collections import Counter
    word_counts = Counter(cn_filtered)
    cn_quality = [w for w in cn_filtered if word_counts[w] <= 3]

    keywords.extend(cn_quality[:20])  # 限制数量

    return list(dict.fromkeys(keywords))


# ── 指纹匹配（确定性关键词搜索） ────────────────────────────────────────────

def _extract_llm_keywords(entry: Dict[str, Any]) -> List[str]:
    """从 UNANCHORED 条目的 V8.4 语义兜底输出中提取 LLM 建议的关键词。

    Extract Worker V8.4 在 semantic_rescue 时会输出:
      - _meta.keyword_contributions: L2 匹配时发现的新术语
      - _meta.semantic_rescue.NEW_KEYWORDS: V8.4 语义兜底时 LLM 输出的新关键词

    这些是 LLM 语义理解后的高质量关键词，优于正则 n-gram。

    注意: keyword_contributions 可能包含 fingerprint 引用（如 F:MFG-DIAG-GENERAL），
    需要过滤掉——只保留自然语言关键词。
    """
    import re as _re
    _FP_PATTERN = _re.compile(r'^[FPHMTR]:[A-Z]{2,6}-[A-Z0-9_]+-[A-Z0-9_]+$')

    kws = []
    meta = entry.get("_meta", {}) if isinstance(entry.get("_meta"), dict) else {}

    # 从 keyword_contributions 读取（过滤 fingerprint 格式的引用）
    for kw in meta.get("keyword_contributions", []):
        if isinstance(kw, str) and len(kw) >= 2:
            # 过滤 fingerprint 格式: F:DOMAIN-SUB-LEAF
            if not _FP_PATTERN.match(kw.strip()):
                kws.append(kw.strip())

    # 从 V8.4 semantic_rescue 的 NEW_KEYWORDS 读取
    rescue = meta.get("semantic_rescue", {})
    new_kws = rescue.get("NEW_KEYWORDS", "")
    if isinstance(new_kws, str):
        for kw in new_kws.split(","):
            kw = kw.strip()
            if kw and len(kw) >= 2 and not _FP_PATTERN.match(kw):
                kws.append(kw)

    return list(dict.fromkeys(kws))


def _find_best_fingerprint(
    entry_text: str,
    fp_index: Dict[str, Any],
    entry_meta: Optional[Dict[str, Any]] = None,
    domain_hint: Optional[str] = None,
    ambiguity_note: Optional[List[str]] = None,
) -> Optional[Tuple[str, float, List[str]]]:
    """在 fp_index 中搜索与 UNANCHORED 条目最匹配的已有 fingerprint。

    关键词来源优先级:
      1. LLM 建议关键词（V8.4 semantic_rescue 输出）
      2. Tier 1 精确模式（协议标识符+数字单位+英文缩写）
      3. 不使用中文 n-gram（噪声太大）

    P1a(2026-08-21) 近分歧义降级：top1 命中数**并列组 ≥2**（同域或跨域）时，
    词袋匹配对近义功能（8-20 回归实测：「设备检测回复故障诊断位定义」被误挂
    F:TSP-MQTT-HEARTBEAT——词交叠、命中数并列）无分辨力，max() 的选择退化为
    字典序——锚定等同赌博 → 返回 None 降级（走域判定/子功能匹配/建叶/人工
    通道）。worker 侧 L2 有三元组守门，anchor 侧此前无对应守门，本规则即其
    确定性近似。ambiguity_note 提供时回填歧义 fp 组供分类 reason 呈现证据。

    Returns:
        (fingerprint, score, matched_keywords) 或 None（无可匹配指纹/歧义降级）
    """
    # 优先使用 LLM 建议关键词
    llm_kws = _extract_llm_keywords(entry_meta or {})

    # Tier 1 精确关键词（quality="high"：无中文噪声）
    regex_kws = _extract_keywords_from_text(entry_text, quality="high")

    # 兜底：Tier 1 为空时，降级到 Tier 2（中文 n-gram + 停用词过滤）
    if not llm_kws and not regex_kws:
        regex_kws = _extract_keywords_from_text(entry_text, quality="medium")

    # 合并：LLM 关键词优先
    keywords = llm_kws + [kw for kw in regex_kws if kw not in llm_kws]

    if not keywords:
        return None

    entries = fp_index.get("entries", {})
    if not entries:
        return None

    scores: Dict[str, Tuple[int, List[str]]] = {}

    for fp, fp_data in entries.items():
        fp_keywords = fp_data.get("keywords", [])
        if not fp_keywords:
            continue

        # 确定域过滤（可选）
        if domain_hint:
            fp_domain = fp_data.get("domain", "")
            if domain_hint.lower() not in fp_domain.lower():
                continue

        matched = []
        for kw in keywords:
            kw_lower = kw.lower()
            for fkw in fp_keywords:
                # V1.3.2(A-6): 指纹树关键词可能为裸数值（如 - 9600 解析为 int），
                # isinstance(fkw, str) 会静默排除导致数值关键词失效。统一 str(fkw) 归一化。
                fkw_str = str(fkw) if fkw is not None else ""
                if not fkw_str:
                    continue
                # S-6 修复：收紧匹配——禁用反向子串（原 `fkw in kw` 会让"条件"命中
                # "使用条件"等泛匹配），仅允许：精确相等 OR 中文词(≥2字)为指纹词子串。
                fkw_lower = fkw_str.lower()
                if kw_lower == fkw_lower or (len(kw) >= 2 and kw_lower in fkw_lower):
                    matched.append(fkw_str)
                    break

        if matched:
            scores[fp] = (len(matched), matched)

    if not scores:
        return None

    # 取最高分（match_count 为匹配到的关键词数）；P1a: 并列组 ≥2 → 歧义降级
    ranked = sorted(scores.items(), key=lambda kv: (-kv[1][0], kv[0]))
    best_fp, (match_count, matched_kws) = ranked[0]
    if match_count >= 2:
        _tied = [fp for fp, (cnt, _) in ranked if cnt == match_count]
        if len(_tied) > 1:
            # 词袋无分辨力：top1 并列（同域或跨域）——max() 的选择退化为字典序
            # （8-20 实测「检测回复」挂 HEARTBEAT 即此类），锚定是赌博 → 降级
            if ambiguity_note is not None:
                ambiguity_note.append(
                    f"近分歧义: {' vs '.join(_tied[:3])} 命中数并列 ({match_count})，"
                    f"词袋无分辨力，拒绝锚定")
            return None

    # 评分公式（S-6 修复）：单匹配不再触发 keyword_growth
    # - 1 个匹配 → score=0.40 (<0.5 阈值，降级走 new_leaf，避免弱匹配误判)
    # - 2 个匹配 → score=0.80
    # - 3+ 个匹配 → score=0.95
    # 不再用 len(keywords) 做分母（避免通用词稀释分数）
    if match_count >= 3:
        score = 0.95
    elif match_count >= 2:
        score = 0.80
    elif match_count >= 1:
        score = 0.40
    else:
        score = 0.0

    return (best_fp, score, matched_kws[:10])


def _match_subdomain_leaf(
    entry_text: str,
    fp_index: Dict[str, Any],
    domain_hint: str,
    entry_meta: Optional[Dict[str, Any]] = None,
) -> Optional[Tuple[str, float, List[str]]]:
    """阶段1 整改: 域内"子功能匹配 → LEAF 锚定"。

    当条目已归入某个域（domain_hint）时，在该域内做二级匹配：
    1. 子功能层：用 subdomain_name 与条目文本相似度匹配（≥阈值）
    2. LEAF 层：在匹配到的子功能下，用关键词匹配具体 LEAF

    这是用户流程"域 → 子功能 → 功能点"的编程落地，解决
    `_suggest_domain` 只出域、直接降级 OI 而跳过了功能点的断点。

    Returns:
        (fingerprint, score, matched_keywords) 或 None
    """
    entries = fp_index.get("entries", {})
    if not entries:
        return None

    # 阶段1 整改(C5): 关键词质量过滤 —— 禁数字/单字/通用词（模块级 _is_valid_kw），
    # 避免"车速提示音"因 "8"/"22" 纯数字命中 RS485 域、或通用词跨域误匹配。
    # 收集该域内所有 LEAF（按 subdomain_name 分组）
    domain_leaves = []
    for fp, d in entries.items():
        if d.get("domain", "").lower() == str(domain_hint).lower():
            domain_leaves.append((fp, d))
    if not domain_leaves:
        return None

    # 1. 子功能层: 统计每个子功能的高质量关键词命中数
    from collections import defaultdict
    sub_scores = defaultdict(int)
    for fp, d in domain_leaves:
        sub = d.get("subdomain_name", "")
        kws = d.get("keywords", [])
        for kw in kws:
            if _is_valid_kw(kw) and str(kw).lower() in entry_text.lower():
                sub_scores[sub] += 1

    # 选择命中最高且 >=2 的子功能（避免单关键词噪声）
    best_sub = None
    best_sub_score = 0
    for sub, cnt in sub_scores.items():
        if cnt > best_sub_score:
            best_sub, best_sub_score = sub, cnt
    if not best_sub or best_sub_score < 2:
        return None

    # 2. LEAF 层: 在 best_sub 下找最匹配的 LEAF
    best_leaf = None
    best_leaf_score = 0
    best_kws = []
    for fp, d in domain_leaves:
        if d.get("subdomain_name", "") != best_sub:
            continue
        kws = d.get("keywords", [])
        matched = [kw for kw in kws if _is_valid_kw(kw) and str(kw).lower() in entry_text.lower()]
        cnt = len(matched)
        if cnt > best_leaf_score:
            best_leaf = fp
            best_leaf_score = cnt
            best_kws = matched
    if not best_leaf or best_leaf_score < 2:
        return None

    # 评分对齐: 2 匹配=0.80, 3+=0.95
    score = 0.95 if best_leaf_score >= 3 else (0.80 if best_leaf_score >= 2 else 0.40)
    return (best_leaf, score, best_kws[:10])


# ── 关键词质量过滤（阶段1 整改 C5）─────────────────────────────────────────
# 用于 _suggest_domain 归域 + _match_subdomain_leaf 子功能匹配，
# 排除纯数字/单字/通用词，避免"车速提示音"因 "8"/"22" 命中 RS485 域等噪声误匹配。
_GENERIC_KW_BLOCK = {
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15',
    '16', '17', '18', '19', '20', '21', '22', '23', '24', '30', '31', '32', '33', '34', '35',
    '状态', '数据', '上报', '管理', '功能', '系统', '设备', '信息', '参数', '配置',
    '支持', '设置', '获取', '发送', '接收', '处理', '检测', '判断', '查询', '控制',
    '通信', '连接', '协议', '平台', '模块', '模式', '方式', '类型', '内容', '格式',
    '值', '号', '型', '类', 'bit', 'byte', 'msg', 'req', 'rsp', 'cmd', 'id', 'key', 'sn',
}


def _is_valid_kw(kw) -> bool:
    """关键词质量门槛: 排除纯数字/单字/短英文/通用词（阶段1 整改修复: 中文2字词不误判 + 标准缩写/协议值放行）。"""
    s = str(kw).strip()
    if not s:
        return False
    if s in _GENERIC_KW_BLOCK:
        return False
    if s in _VALID_SHORT_KW:
        return True
    if len(s) <= 1:
        return False
    if s.isdigit():
        return len(s) >= 3  # ≥3位数字视为协议值（UUID/波特率）
    if s.isascii() and len(s) <= 2:
        return False
    return True


# 标准缩写白名单（有明确语义的短缩写/协议术语）
_VALID_SHORT_KW = {
    'NC', 'PC', 'CE', 'BLE', 'GPS', 'GNSS', 'BMS', 'OTA', 'SIF', 'SOH', 'SOC',
    'CRC', 'NMEA', 'APN', 'TTFF', 'LED', 'IP', 'UI', 'NTP', 'MQTT', 'TSP',
    'ICCID', 'IMEI', 'PIN', 'SMS', 'OTA808', 'HTTP', 'JSON', 'QR',
    'manufacturer specific data',
}


# ── 域归类 ─────────────────────────────────────────────────────────────────

_DOMAIN_KEYWORD_MAP = {
    "TSP": ["TSP", "MQTT", "OTA808", "4G", "CAT1", "TCP", "蜂窝", "平台通信", "Topic", "注册", "鉴权"],
    "GNSS": ["GNSS", "GPS", "北斗", "定位", "NMEA", "卫星", "经纬度", "AGPS", "LBS", "TTFF"],
    "PWR": ["电源", "电池", "电压", "功耗", "充电", "供电", "断电", "后备电池"],
    "DATA": ["数据采集", "上报", "状态上报", "字段", "枚举", "动态信息", "骑行", "静止"],
    "ALRM": ["报警", "告警", "超速", "震动", "围栏", "侧翻", "断电告警"],
    "VCTL": ["控车", "远程控制", "设防", "撤防", "上电", "下电", "0x83", "限速", "资产保全"],
    "OTA": ["OTA", "升级", "参数设置", "参数下发", "固件", "0x06", "0x84", "配置修正"],
    "SEC": ["安全", "加密", "鉴权", "防篡改", "认证"],
    "LED": ["指示灯", "LED", "蓝灯", "绿灯", "红灯"],
    "SYS": ["系统", "设备信息", "版本", "固件版本", "模组型号"],
    "RS485": ["RS485", "UART", "串行", "控制器通信", "0x16", "0x32"],
    "MFG": ["工装", "下线检测", "自动化检测", "测试数据", "外设测试"],
    "BLE": ["BLE", "蓝牙", "AB2026", "广播", "配对"],
    "SIF": ["一线通", "SIF"],
}


def _classify_unanchored_entry(
    entry: Dict[str, Any],
    fp_index: Dict[str, Any],
    allow_new_leaf: bool = False,
    domain_judge_threshold: float = _DOMAIN_JUDGE_CONF_THRESHOLD,
    disabled_domains: Optional[set] = None,
    non_tbox_keywords: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """对单条 UNANCHORED 条目做三级分类。

    LLM 语义域判定点（2026-08-08）：优先消费 entry 自带 LLM 域判定结果
    （suggested_domain + domain_confidence ≥ 阈值才采纳），否则回退 _suggest_domain。
    防误消费：仅当 domain_confidence 标记存在且 ≥ 阈值才采纳 entry.suggested_domain，
    否则完全忽略（extract worker 的 naive suggested_domain 不带 confidence，不会误用）。

    Returns:
        {
            "req_id": str,
            "title": str,
            "description": str,
            "classification": "keyword_growth" | "new_leaf" | "permanent_oi",
            "best_fingerprint": str or None,
            "match_score": float,
            "matched_keywords": list,
            "suggested_domain": str,
            "suggested_leaf_name": str,
            "reason": str,
        }
    """
    title = entry.get("name", entry.get("title", ""))
    desc = entry.get("description", "")
    source_text = entry.get("source_text", "")
    # partial-extract 条目使用 temp_id；merged 后才有 req_id。缺 req_id 时回退 temp_id
    req_id = entry.get("req_id", "") or entry.get("temp_id", "")

    # 合并文本用于关键词提取
    combined_text = f"{title} {desc} {source_text}"

    # Step 1: 先尝试确定性关键词匹配已有指纹
    # P1a: ambiguity_note 收集近分歧义证据（同域命中数并列 → _find_best_fingerprint
    # 返回 None 拒绝锚定），最终落 reason 供 A.2 人工裁决时看到歧义 fp 对。
    amb_note: List[str] = []
    best = _find_best_fingerprint(combined_text, fp_index, entry_meta=entry,
                                  ambiguity_note=amb_note)

    if best and best[1] >= 0.5:
        fp, score, matched_kws = best
        fp_data = fp_index["entries"].get(fp, {})
        return {
            "req_id": req_id,
            "title": title[:80],
            "description": desc[:200],
            "classification": "keyword_growth",
            "best_fingerprint": fp,
            "match_score": round(score, 2),
            "matched_keywords": matched_kws,
            "suggested_domain": fp_data.get("domain", ""),
            "suggested_leaf_name": fp_data.get("name", ""),
            "domain_confidence": 0.0,
            "domain_source": "fingerprint",
            "reason": f"已有指纹 {fp} 关键词部分匹配(score={score:.2f})，自动补充关键词即可",
        }

    # Step 2: 判断是否为元信息/非功能需求
    meta_patterns = [
        r'参考文档', r'引用文件', r'参考文献',
        r'依据以下', r'^参考\s*[:：]',
    ]
    for pat in meta_patterns:
        if re.search(pat, combined_text):
            return {
                "req_id": req_id,
                "title": title[:80],
                "description": desc[:200],
                "classification": "permanent_oi",
                "best_fingerprint": None,
                "match_score": 0,
                "matched_keywords": [],
                "suggested_domain": "META",
                "suggested_leaf_name": "",
                "domain_confidence": 0.0,
                "domain_source": "meta",
                "reason": "元信息/参考文档列表 — 非功能需求，应由 §1.2 引用文件覆盖",
            }

    # Step 3: 无匹配指纹的条目
    # 联调修复(阶段1 整改): 在降级 OI 前，先执行"子功能匹配层"——
    # 若能归入已有域 + 匹配子功能，则锚定子功能内 LEAF（L1），而非直接降级 OI。
    # 这解决"域固定(50域) + 子功能可匹配"场景下，语义明确需求被关键词子串误降级的问题。
    # LLM 语义域判定点（2026-08-08）：高置信 LLM 结果优先，否则启发式兜底
    suggested_domain, domain_conf, domain_src = _resolve_entry_domain(
        entry, combined_text, fp_index, llm_threshold=domain_judge_threshold)

    # excluded 域检查（V1.4 修复 2026-08-08）：按【建议域】判断，而非文本关键词子串。
    # 原实现用 _DOMAIN_KEYWORD_MAP 的 BLE/SIF 关键词做子串匹配，误伤 LLM 判为 PWR/DATA 的条目
    # （如"电池接线"含"一线通"字样被 SIF exclude 误拦）。现改为仅当最终建议域是 BLE/SIF 才降级。
    # R9-3(2026-08-13): 扩展为读项目 disabled_fingerprint_domains（如 tlc25 F:RS485），
    # 禁用域不提议新 leaf（降级 permanent_oi）。治 G1×G3：Layer B 曾为"电池电量LED"条目
    # 误提 RS485 禁用域 leaf（tlc25 不实现 RS485）。disabled_domains 形如 {"F:RS485"}，
    # 取域码（冒号后）与 suggested_domain 比较。
    _disabled_dom_codes = set()
    for _d in (disabled_domains or []):
        _dc = str(_d).split(":", 1)[1] if ":" in str(_d) else str(_d)
        if _dc:
            _disabled_dom_codes.add(_dc)
    if suggested_domain in ("BLE", "SIF") or suggested_domain in _disabled_dom_codes:
        return {
            "req_id": req_id,
            "title": title[:80],
            "description": desc[:200],
            "classification": "permanent_oi",
            "best_fingerprint": None,
            "match_score": 0,
            "matched_keywords": [],
            "suggested_domain": suggested_domain,
            "suggested_leaf_name": "",
            "domain_confidence": domain_conf,
            "domain_source": domain_src,
            "reason": f"{suggested_domain} 域已 exclude/disabled — 保留 OI 待 SYS 阶段决策",
        }

    suggested_name = _suggest_leaf_name(title, suggested_domain)
    if suggested_domain and suggested_domain != "UNKNOWN":
        # 已有域归属 → 尝试子功能匹配（域内找 subdomain，再找 LEAF）
        sub_match = _match_subdomain_leaf(combined_text, fp_index, suggested_domain, entry_meta=entry)
        if sub_match:
            fp2, score2, matched2 = sub_match
            if score2 >= 0.5:
                fp_data2 = fp_index["entries"].get(fp2, {})
                return {
                    "req_id": req_id,
                    "title": title[:80],
                    "description": desc[:200],
                    "classification": "keyword_growth",
                    "best_fingerprint": fp2,
                    "match_score": round(score2, 2),
                    "matched_keywords": matched2,
                    "suggested_domain": fp_data2.get("domain", suggested_domain),
                    "suggested_leaf_name": fp_data2.get("name", ""),
                    "domain_confidence": domain_conf,
                    "domain_source": domain_src,
                    "reason": f"子功能匹配(L1): {suggested_domain}域内子功能 {fp_data2.get('subdomain_name','?')} 锚定 LEAF {fp2}(score={score2:.2f})",
                }

    # LLM 语义域判定点（2026-08-08）：UNKNOWN/META 无法生成有意义的指纹前缀 → 降级永久 OI
    # （即使 allow_new_leaf，也不生成 UNKNOWN 域垃圾 proposal 污染指纹树）
    if suggested_domain in ("UNKNOWN", "META"):
        classification = "permanent_oi"
        dom_hint = ("（域待人工裁定）" if suggested_domain == "UNKNOWN"
                    else "（META 非功能需求，待人工确认）")
        reason = f"无匹配指纹 → 默认保留为永久 OI 待人工裁定{dom_hint}"
    elif allow_new_leaf:
        classification = "new_leaf"
        reason = f"指纹树中无匹配 LEAF → 建议新增 {suggested_domain} 域指纹（--allow-new-leaf 已开启，需人工确认）"
    else:
        classification = "permanent_oi"
        dom_hint = (f"（建议域: {suggested_domain}，若确认为新需求可人工建 LEAF）"
                    if suggested_domain != "UNKNOWN" else "（域待人工裁定）")
        reason = f"无匹配指纹 → 默认保留为永久 OI 待人工裁定{dom_hint}"

    # P1a: 近分歧义证据附加（A.2 裁决者需要看到「为什么两个候选都不锚」）
    if amb_note:
        reason = f"{reason}；{amb_note[0]}"

    return {
        "req_id": req_id,
        "title": title[:80],
        "description": desc[:200],
        "classification": classification,
        "best_fingerprint": best[0] if best else None,
        "match_score": best[1] if best else 0,
        "matched_keywords": best[2] if best else [],
        "suggested_domain": suggested_domain,
        "suggested_leaf_name": suggested_name,
        # LLM 语义域判定点（2026-08-08）
        "domain_confidence": domain_conf,
        "domain_source": domain_src,
        # N6-④: 二次守门需全文本（含 source_text）做域↔语义一致性校验
        "source_text": source_text[:200],
        "reason": reason,
    }


def _count_domain_hits(text: str, fp_index: Optional[Dict[str, Any]] = None) -> Dict[str, int]:
    """统计文本中各域关键词/描述/子功能命中数（N6 修复：fp_index 全量域评分）。

    与 _suggest_domain 的 fp_index 扫描段同源，抽为共享函数供域语义一致门复用
    （此前 _domain_semantic_consistent 只用 14 个硬编码域，与 _suggest_domain 的 50 域
    不同源，导致"建议域不在 14 域→恒降级"或"单关键词唯一命中→恒放行"两个缺陷）。
    fp_index 缺失时回退硬编码 _DOMAIN_KEYWORD_MAP（兼容无 fp_index 场景/既有测试）。
    """
    text_lower = text.lower()
    scores: Dict[str, int] = defaultdict(int)
    if fp_index:
        entries = fp_index.get("entries", {})
        for fp, d in entries.items():
            dom = d.get("domain", "")
            if not dom:
                continue
            dom_kw_hits = 0
            for kw in d.get("keywords", []):
                if _is_valid_kw(kw) and str(kw).lower() in text_lower:
                    dom_kw_hits += 1
            desc = d.get("domain_desc", "") or ""
            desc_hits = 1 if any(len(w) >= 2 and w.lower() in text_lower
                                for w in desc.split()[:20]) else 0
            sub = d.get("subdomain_name", "") or ""
            sub_hits = 1 if sub and len(sub) >= 2 and sub.lower() in text_lower else 0
            total = dom_kw_hits + desc_hits + sub_hits
            if total > 0:
                scores[dom] += total
    if not scores:
        for domain, keywords in _DOMAIN_KEYWORD_MAP.items():
            for kw in keywords:
                if kw.lower() in text_lower:
                    scores[domain] += 1
    return dict(scores)


# ── LLM 语义域判定点（2026-08-08）────────────────────────────────────────
# 批量对 UNANCHORED 条目做 LLM 域归类（从正确域白名单选域 + 置信度），替代
# _suggest_domain 启发式评分。LLM 结果经 _load_domain_judge_results 加载 →
# _apply_domain_judge_results 写回 entry → _resolve_entry_domain 在 _classify 中
# 高置信(≥阈值)采纳、否则回退启发式。阈值常量在模块顶部。


def _load_domain_judge_results(
    results_path: Optional[str],
    valid_domains: Optional[set] = None,
) -> Dict[str, Dict[str, Any]]:
    """加载 LLM 域判定结果（目录 glob domain_judge_*.json 或单文件）。

    Args:
        results_path: 目录或单文件 JSON 路径；None/不存在 → 返回空
        valid_domains: 合法域集合；非空时剔除幻觉域码（UNKNOWN/META/UNANCHORED 放行）

    Returns:
        {entry_id: {suggested_domain, domain_type_code, confidence, reason}}
    """
    if not results_path or not os.path.exists(results_path):
        return {}
    files = []
    if os.path.isdir(results_path):
        import glob as _glob
        files = sorted(_glob.glob(os.path.join(results_path, "domain_judge_*.json")))
    else:
        files = [results_path]
    results: Dict[str, Dict[str, Any]] = {}
    for fp in files:
        try:
            _raw = Path(fp).read_text(encoding="utf-8")
            try:
                data = json.loads(_raw)
            except json.JSONDecodeError:
                # 容错：LLM 常把 reason 里的英文引号未转义 → 替换为中文引号后重试
                import re as _re_esc
                _raw_fixed = _re_esc.sub(
                    r'"reason": "(.*?)"(?=[,}\n])',
                    lambda m: '"reason": ' + json.dumps(
                        m.group(1).replace('"', "“")), _raw, flags=_re_esc.DOTALL)
                data = json.loads(_raw_fixed)
        except Exception:
            continue
        items = data if isinstance(data, list) else data.get("results", data.get("judged", []))
        if not isinstance(items, list):
            continue
        for r in items:
            if not isinstance(r, dict):
                continue
            eid = str(r.get("entry_id", "") or "").strip()
            dom = str(r.get("suggested_domain", "") or "").strip()
            if not eid or not dom:
                continue
            if dom not in ("UNKNOWN", "META", "UNANCHORED"):
                if valid_domains is not None and dom not in valid_domains:
                    continue  # 幻觉域码过滤
            conf = float(r.get("confidence", 0) or 0)
            conf = max(0.0, min(1.0, conf))
            results[eid] = {
                "suggested_domain": dom,
                "domain_type_code": str(r.get("domain_type_code", "") or ""),
                "confidence": conf,
                "reason": str(r.get("reason", "") or "")[:80],
            }
    return results


def _build_valid_domain_set(fp_index: Optional[Dict[str, Any]] = None) -> set:
    """合法域集合 = domains.py 14 F 域 ∪ fp_index.entries.domain ∪ fp_index.domains.domain_code。

    用于过滤 LLM 幻觉域码。F 域用 domains.py 权威（fp_index entry.domain 错位：
    F:PWR-* 挂 GNSS 下，不能用它判合法性）。
    """
    valid = set(domains.F_DOMAIN_ORDER)
    for e in (fp_index or {}).get("entries", {}).values():
        d = e.get("domain", "")
        if d:
            valid.add(d)
    for dom in (fp_index or {}).get("domains", []):
        d = dom.get("domain_code", "")
        if d:
            valid.add(d)
    return valid


def _apply_domain_judge_results(entries: List[Dict[str, Any]],
                                results: Dict[str, Dict[str, Any]]) -> int:
    """把 LLM 域判定结果写回 entry（suggested_domain/domain_confidence 等）。

    Returns:
        注入条目数
    """
    applied = 0
    if not results:
        return applied
    for e in entries:
        r = None
        for key in (str(e.get("temp_id") or "").strip(),
                    str(e.get("req_id") or "").strip()):
            if key and key in results:
                r = results[key]
                break
        if not r:
            continue
        e["suggested_domain"] = r["suggested_domain"]
        e["domain_confidence"] = r["confidence"]
        e["domain_type_code"] = r["domain_type_code"]
        e["domain_judge_reason"] = r["reason"]
        applied += 1
    return applied


def _resolve_entry_domain(
    entry: Dict[str, Any], combined_text: str,
    fp_index: Optional[Dict[str, Any]] = None,
    llm_threshold: float = _DOMAIN_JUDGE_CONF_THRESHOLD,
) -> "tuple[str, float, str]":
    """解析条目归属域：LLM 高置信(≥阈值且非 UNKNOWN) → 采纳；否则回退 _suggest_domain。

    Returns:
        (suggested_domain, domain_confidence, domain_source)
        domain_source: "llm" | "heuristic"
    """
    llm_dom = str(entry.get("suggested_domain", "") or "").strip()
    llm_conf = float(entry.get("domain_confidence", 0) or 0)
    if llm_dom and llm_dom not in ("UNKNOWN", "UNANCHORED") and llm_conf >= llm_threshold:
        return llm_dom, llm_conf, "llm"
    return _suggest_domain(combined_text, fp_index), 0.0, "heuristic"


def _suggest_domain(text: str, fp_index: Optional[Dict[str, Any]] = None) -> str:
    """根据文本内容建议归属域（N6 修复：保守版，仅作 advisory）。

    阶段1 整改: 增加 fp_index 全量域匹配——优先扫描 fp_index 的 50 个域
    （domain 关键词 + domain_desc + subdomain_name），覆盖范围远超硬编码
    `_DOMAIN_KEYWORD_MAP`（仅 14 域）。解决了"线束/塑料/法规"等非功能域
    因关键词表缺失而 UNKNOWN 的问题。

    N6 根因：原实现「单关键词子串命中 + 无命中默认 TSP」导致上下文无关误判
    （"定位模块外壳"→GNSS、"充电剩余时间"→PWR、无匹配→默认 TSP）。
    修复：① 要求 ≥2 个域关键词命中才采信该域；② 无可靠依据一律 UNKNOWN，
    强制人工裁定，禁止臆测默认值。
    注意：本函数仅产出 advisory 建议域；权威域归属应由指纹匹配(Layer A)或
    LLM 带上下文判定得出，不得仅凭本函数结论写指纹树。
    """
    # N6 修复(2026-08-08): 评分逻辑收敛到 _count_domain_hits（fp_index 全量域 + 关键词表兜底）
    scores = _count_domain_hits(text, fp_index)
    if scores:
        top_domain, top_score = max(scores.items(), key=lambda x: x[1])
        if top_score >= 2:
            return top_domain
        return "UNKNOWN"  # 单关键词命中不可靠 → 不臆测
    return "UNKNOWN"  # N6: 无任何域关键词命中 → 不臆测，待人工


def _domain_semantic_consistent(text: str, suggested_domain: str,
                                fp_index: Optional[Dict[str, Any]] = None,
                                domain_confidence: float = 0.0) -> bool:
    """域↔条目语义一致性校验（N6-④ 二次守门加固）。

    LLM 语义域判定点（2026-08-08）：`domain_confidence` ≥ 阈值 → 直接放行
    （LLM 语义判定强于关键词评分）；否则回退关键词评分判断。

    根因：`_suggest_domain` 平票时按 _DOMAIN_KEYWORD_MAP 字典序取第一个域
    （如 "电池管理系统数据上报" 的 "电池"→PWR 与 "数据上报"→DATA 各 1 分，
    PWR 先赢），导致建议域与条目语义错配，--confirm-leafs 写错误域 LEAF 污染指纹树。
    校验：与 _suggest_domain 同源评分（fp_index 全量域，N6 修复），**建议域必须满足
    score>=2 且为唯一最高命中域**才放行。
    平票（存在并列第一）→ 域归属语义存疑 → 保守降级 OI，不自动建 LEAF；
    建议域命中 <2（含零命中）→ 依据不足 → 同样降级（堵住"单巧合关键词唯一命中即放行"）。
    宁缺毋错：降级为 OI 可由人工确认后重建 LEAF，错误 LEAF 却会系统性污染指纹树。
    """
    # LLM 语义域判定点（2026-08-08）：高置信 LLM 结果直接放行（语义判定强于关键词评分）
    if domain_confidence >= _DOMAIN_JUDGE_CONF_THRESHOLD:
        return True
    # N6 修复(2026-08-08): 评分收敛到 _count_domain_hits（与 _suggest_domain 同源），
    # 消除此前"仅 14 硬编码域计数 → 与 50 域建议不同源"的结构性缺陷。
    scores = _count_domain_hits(text, fp_index)
    score = scores.get(suggested_domain, 0)
    if score < 2:
        return False  # N6 绝对下限：<2 命中（含零命中）→ 依据不足降级
    sorted_scores = sorted(scores.values(), reverse=True)
    second = sorted_scores[1] if len(sorted_scores) > 1 else 0
    return score > second  # 唯一最高才放行；平票 → 降级


def _suggest_leaf_name(title: str, domain: str) -> str:
    """根据条目标题生成建议的 leaf name。"""
    # 清理前缀
    cleaned = re.sub(r'^\[.*?\]\s*', '', title)
    cleaned = re.sub(r'^.*?SHALL\s+', '', cleaned)
    cleaned = re.sub(r'^.*?:\s*', '', cleaned)
    # 截断
    if len(cleaned) > 40:
        cleaned = cleaned[:40] + "..."
    return cleaned


# ── 关键词自动生长（写指纹树 YAML） ──────────────────────────────────────────

def _apply_keyword_growth(
    fp_tree_path: str,
    growth_items: List[Dict[str, Any]],
    dry_run: bool = False,
    disabled_domains: Optional[set] = None,
    non_tbox_keywords: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """将新关键词自动追加到对应 fingerprint 的 keywords 列表。

    每个 growth_item 需包含:
      - best_fingerprint: 目标 fingerprint
      - matched_keywords: 本次匹配到的关键词（会被加入源文本衍生词）
      - title/description: 用于提取更多关键词

    Returns:
        {"applied": int, "fingerprints_updated": list[str], "keywords_added": dict}
    """
    if not growth_items:
        return {"applied": 0, "fingerprints_updated": [], "keywords_added": {}}

    with open(fp_tree_path, 'r', encoding='utf-8') as f:
        content = f.read()
        lines = content.split('\n')

    applied = 0
    fps_updated = set()
    kw_added: Dict[str, List[str]] = defaultdict(list)

    # 按 fingerprint 分组
    by_fp: Dict[str, List[Dict]] = defaultdict(list)
    for item in growth_items:
        fp = item.get("best_fingerprint", "")
        if fp:
            by_fp[fp].append(item)

    # V1.2: 指纹格式白名单 — 阶段1 整改 D3: 严格三段 TYPE:DOMAIN-SUB-LEAF_CODE（与 anchor-worker 统一）
    _FP_CLEAN = re.compile(r'^[FPHMTR]:[A-Z0-9]{2,12}-[A-Z0-9]{2,20}-[A-Z0-9]{3,20}$')

    # S-5 修复：跨 fp 通用词去重——统计每个关键词出现在多少个 fp，>=2 fp 的视为歧义通用词，不注入任何 fp
    _kw_fp_count: Dict[str, set] = defaultdict(set)
    for _fp, _items in by_fp.items():
        if not _FP_CLEAN.match(_fp):
            continue
        for _item in _items:
            for _kw in _item.get("matched_keywords", []):
                if _kw and len(_kw) >= 2:
                    _kw_fp_count[_kw].add(_fp)
    _GENERIC_KWS = {kw for kw, fps in _kw_fp_count.items() if len(fps) >= 2}

    for fp, items in by_fp.items():
        # R1(2026-08-12): 项目禁用域 fp 不加 keyword（auto-anchor scope 感知）。
        # 避免给 F:RS485 等禁用域加词 → WRITE-BACK 把 UNANCHORED 写回禁用域污染 merged。
        if disabled_domains and any(fp.startswith(d) for d in disabled_domains):
            print(f"  [SCOPE] auto-anchor: 禁用域 {fp} 跳过关键词生长（disabled_fingerprint_domains）")
            continue
        # V1.2: 指纹格式校验 — 拒绝含中文/空格/特殊字符的脏指纹
        if not _FP_CLEAN.match(fp):
            print(f"  [WARN] auto-anchor: 拒绝写入非法指纹格式 '{fp[:80]}'（跳过关键词生长）")
            continue

        # 收集所有新关键词（仅 Tier 1 精确模式）
        new_keywords = set()
        for item in items:
            for kw in item.get("matched_keywords", []):
                if kw and len(kw) >= 2 and kw not in _GENERIC_KWS:
                    new_keywords.add(kw)
            # 从 title/description 提取精确关键词（quality=high，无中文n-gram噪声）
            extra = _extract_keywords_from_text(
                f"{item.get('title', '')} {item.get('description', '')}",
                quality="high"
            )
            for kw in extra:
                if kw and len(kw) >= 2 and kw not in _GENERIC_KWS:
                    new_keywords.add(kw)

        # 质量过滤：排除过短/纯数字/过泛的关键词
        _noise_patterns = [
            r'^\d+$',           # 纯数字
            r'^[A-Z]{2}$',      # 2字母缩写（太泛）
            r'^.{1,1}$',        # 单字符
        ]
        filtered = set()
        for kw in new_keywords:
            # 联调修复(B-2): 拒绝脏关键词——超长/含 " - " 拼接/含空格的长串。
            # 根因: matched_keywords 来自指纹树自身匹配词，一旦指纹树被写入
            # "IMEI - 0.01V - 0.1A - BMSINFO..." 拼接串，会被反复读回+拼接加长
            # 滚雪球污染。真实关键词应短且无空格分隔（协议标识符/数字单位/缩写）。
            if len(kw) > 40 or ' - ' in kw or (len(kw) > 20 and ' ' in kw):
                continue
            if any(re.match(pat, kw) for pat in _noise_patterns):
                continue
            filtered.add(kw)
        new_keywords = filtered

        if not new_keywords:
            continue

        # 在 YAML 中定位 fingerprint 的 keywords 段
        fp_pattern = f"fingerprint: {fp}"
        fp_line_idx = None
        for i, line in enumerate(lines):
            if fp_pattern in line:
                fp_line_idx = i
                break

        if fp_line_idx is None:
            continue

        # V1.2: 定位 keywords 段 — 先找 "keywords:" 头，再找其下的 "- " 列表
        fp_indent = len(lines[fp_line_idx]) - len(lines[fp_line_idx].lstrip())
        kw_section_start = None  # "keywords:" 行的索引
        kw_list_start = None     # 第一个 "- " 关键词行
        kw_list_end = None       # 最后一个 "- " 关键词行

        for j in range(fp_line_idx + 1, min(fp_line_idx + 80, len(lines))):
            # S-5 真根因修复：rstrip() 只去尾空白保留前导空格，导致 'keywords:' / '- ' 的
            # startswith/== 比较对缩进内容全部失配 → 找不到已有 keywords 段 → 每轮新建重复
            # keywords: header（YAML 解析后者覆盖前者，growth 静默丢失 + 去重失效）。
            stripped = lines[j].strip()
            line_indent = len(lines[j]) - len(lines[j].lstrip())

            # 遇到同缩进或更浅的非空行 → 可能已离开当前 LEAF
            if stripped and not stripped.startswith('- ') and not stripped.startswith('#'):
                if line_indent <= fp_indent and kw_list_end is not None:
                    break  # 已离开当前 LEAF 范围

            # 定位 "keywords:" 头
            if kw_section_start is None and stripped == 'keywords:':
                kw_section_start = j
                continue

            # 在 keywords: 头之后，找 "- " 列表项
            if kw_section_start is not None:
                if stripped.startswith('- '):
                    if kw_list_start is None:
                        kw_list_start = j
                    kw_list_end = j
                elif kw_list_end is not None and stripped and not stripped.startswith(' '):
                    break  # S-5 修复：空行(stripped='')不终止列表扫描，避免漏收已有词导致重复注入

        if kw_list_end is None:
            # 无 keywords 段 → 在 keywords: 之后或 name: 之后创建
            if kw_section_start is not None:
                # 有 keywords: 头但无列表项 → 在 keywords: 下一行插入
                insert_pos = kw_section_start + 1
            else:
                # 无 keywords: 头 → 找到 name: 行，在其后插入 keywords: 头
                name_line = None
                for j in range(fp_line_idx + 1, min(fp_line_idx + 30, len(lines))):
                    if lines[j].strip().startswith('name:'):
                        name_line = j
                        break
                if name_line is not None:
                    insert_pos = name_line + 1
                    lines.insert(insert_pos, f'{" " * fp_indent}keywords:')
                    insert_pos += 1
                else:
                    continue  # 无法定位插入点，跳过
        else:
            insert_pos = kw_list_end + 1

        # 检查哪些关键词已存在
        # S-5 加固：归一化去重——strip 引号/空白后比对，避免 "- \"北斗\"" 与 "北斗" 判不等
        # 导致重复注入（幂等性保证：多次 growth 同一关键词只注入一次）。
        def _norm_kw(k: str) -> str:
            return k.strip().strip('"').strip("'").strip()

        existing_kws = set()
        if kw_list_start is not None and kw_list_end is not None:
            for j in range(kw_list_start, kw_list_end + 1):
                kw_text = _norm_kw(lines[j].strip().lstrip('- ').strip())
                if kw_text:
                    existing_kws.add(kw_text)

        # 新关键词按归一化键去重（同一词仅保留一个原始形式），再过滤已存在
        new_normalized: Dict[str, str] = {}
        for kw in new_keywords:
            nk = _norm_kw(kw)
            if nk and nk not in new_normalized:
                new_normalized[nk] = kw
        truly_new = [orig for nk, orig in new_normalized.items() if nk not in existing_kws]
        if not truly_new:
            continue

        # 在 keywords 列表末尾插入新关键词
        # G3 修复(2026-08-12): kw_indent 取【既有 keyword 项的缩进】（与 keywords: 头平级，
        # = fp_indent），而非 fp_indent+2。原 fp_indent+2 把新 keyword 写成嵌套序列项
        # （进到上一条 keyword 之下），破坏 YAML 块映射——回归实锤 F:VCTL-CMD-GUARDON 的
        # 0x0A02/0x0A09 嵌套污染即此 bug。无既有 keyword 项时回退 fp_indent（field 缩进）。
        if kw_list_start is not None:
            kw_indent = ' ' * (len(lines[kw_list_start]) - len(lines[kw_list_start].lstrip()))
        else:
            kw_indent = ' ' * fp_indent
        new_lines = [f"{kw_indent}- {kw}" for kw in sorted(truly_new)[:20]]

        for ni, nl in enumerate(new_lines):
            lines.insert(insert_pos + ni, nl)

        applied += 1
        fps_updated.add(fp)
        kw_added[fp] = sorted(truly_new)[:20]

    if not dry_run and applied > 0:
        with open(fp_tree_path, 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines))

    return {
        "applied": applied,
        "fingerprints_updated": sorted(fps_updated),
        "keywords_added": dict(kw_added),
    }


# ── Leaf Proposal 生成 ──────────────────────────────────────────────────────

def _generate_leaf_proposals(
    new_leaf_items: List[Dict[str, Any]],
    output_dir: str,
    spec_id: str,
) -> List[str]:
    """为新 LEAF 条目生成结构化提案文件。

    按 suggested_domain 分组，每组输出一个 leaf-proposal-{domain}.md
    """
    if not new_leaf_items:
        return []

    os.makedirs(output_dir, exist_ok=True)

    # 按域分组
    by_domain: Dict[str, List[Dict]] = defaultdict(list)
    for item in new_leaf_items:
        domain = item.get("suggested_domain", "UNKNOWN")
        by_domain[domain].append(item)

    generated_files = []

    for domain, items in sorted(by_domain.items()):
        proposal_path = os.path.join(output_dir, f"leaf-proposal-{domain.lower()}-auto.md")
        timestamp = _get_timestamp()

        lines = [
            f"# Leaf Proposal — {domain} 域自动生成",
            "",
            f"**生成时间**: {timestamp}",
            f"**spec_id**: {spec_id}",
            f"**提案来源**: auto-anchor (merge 后 UNANCHORED 自动处置)",
            f"**候选 LEAF 数**: {len(items)}",
            f"**状态**: proposed (待人工确认)",
            "",
            "---",
            "",
        ]

        for i, item in enumerate(items, 1):
            lines.extend([
                f"## LEAF-{i}: {item.get('suggested_leaf_name', 'UNKNOWN')}",
                "",
                f"- **来源 REQ-ID**: {item.get('req_id', 'N/A')}",
                f"- **原始标题**: {item.get('title', 'N/A')}",
                f"- **原始描述**: {item.get('description', 'N/A')}",
                f"- **建议归属域**: {item.get('suggested_domain', 'UNKNOWN')}",
                f"- **分类理由**: {item.get('reason', 'N/A')}",
                "",
                "### 建议 fingerprint",
                f"`F:{domain}-AUTO-{i:03d}`  ← 待人工确认后重命名",
                "",
                "### 建议 keywords",
                "",
            ])

            # 提取关键词
            kw = _extract_keywords_from_text(
                f"{item.get('title', '')} {item.get('description', '')}"
            )
            for k in kw[:15]:
                lines.append(f"- {k}")

            lines.append("")
            lines.append("### 确认项（人工填写）")
            lines.append("")
            lines.append("| 字段 | 值 |")
            lines.append("|------|-----|")
            lines.append("| 确认 fingerprint | `F:DOMAIN-SUB-CODE` |")
            lines.append("| 确认 name | |")
            lines.append("| sub-domain code | |")
            lines.append("| mandatory | true / false |")
            lines.append("| tags (action) | |")
            lines.append("| tags (target) | |")
            lines.append("| tags (channel) | |")
            lines.append("| slot_file | |")
            lines.append("")
            lines.append("---")
            lines.append("")

        with open(proposal_path, 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines))

        generated_files.append(proposal_path)

    return generated_files


def _get_timestamp() -> str:
    from datetime import datetime
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# ── 主入口 ──────────────────────────────────────────────────────────────────

def auto_anchor(
    merged_path: str,
    fp_tree_path: str,
    fp_index_path: str,
    output_dir: str,
    spec_id: str = "",
    dry_run: bool = False,
    allow_new_leaf: bool = False,
    domain_judge_results: Optional[str] = None,
    domain_judge_threshold: float = _DOMAIN_JUDGE_CONF_THRESHOLD,
    disabled_domains: Optional[set] = None,
    non_tbox_keywords: Optional[List[str]] = None,
    auto_apply_layer_b: bool = False,
    overlay_path: str = "",
    suppress_suspect: bool = True,
) -> Dict[str, Any]:
    """对 prd-merged.md 中的 UNANCHORED 条目执行自动处置。

    LLM 语义域判定点（2026-08-08）：`domain_judge_results` 指向 LLM 域判定结果
    （目录/单文件），收集 UNANCHORED 后批量注入。无结果时行为不变。

    Args:
        merged_path: prd-merged.md 路径
        fp_tree_path: tbox-anchor-template.yaml 路径
        fp_index_path: fp_index.json 路径
        output_dir: leaf-proposal 输出目录
        spec_id: 项目 spec_id
        dry_run: True 时不写 YAML，仅预览
        domain_judge_results: LLM 域判定结果路径（目录或单文件，可选）
        domain_judge_threshold: LLM 置信度采信阈值

    Returns:
        {
            "total_unanchored": int,
            "keyword_growth": int,       # Layer A: 关键词自动补充
            "new_leaf": int,             # Layer B: 需人工确认的新 LEAF
            "permanent_oi": int,         # Layer C: 永久 OI
            "keyword_growth_detail": {...},
            "leaf_proposals": [...],
            "domain_judge": {"applied": int, "total": int},   # LLM 域判定注入统计
        }
    """
    # 1. 加载数据源
    with open(merged_path, 'r', encoding='utf-8') as f:
        merged_content = f.read()

    with open(fp_index_path, 'r', encoding='utf-8') as f:
        fp_index = json.load(f)

    # 2. 提取 UNANCHORED 条目
    unanchored_entries = _extract_unanchored_from_merged(merged_content)
    if not unanchored_entries:
        return {
            "total_unanchored": 0,
            "keyword_growth": 0,
            "new_leaf": 0,
            "permanent_oi": 0,
            "keyword_growth_detail": {},
            "leaf_proposals": [],
            "message": "No UNANCHORED entries found.",
        }

    # 2.5 LLM 语义域判定点（2026-08-08）：批量注入 LLM 域判定结果
    dj = _load_domain_judge_results(domain_judge_results,
                                    valid_domains=_build_valid_domain_set(fp_index))
    dj_applied = _apply_domain_judge_results(unanchored_entries, dj)

    # 3. 逐条分类
    classified = []
    for entry in unanchored_entries:
        result = _classify_unanchored_entry(entry, fp_index, allow_new_leaf=allow_new_leaf,
                                            domain_judge_threshold=domain_judge_threshold,
                                            disabled_domains=disabled_domains)
        classified.append(result)

    growth_items = [c for c in classified if c["classification"] == "keyword_growth"]
    new_leaf_items = [c for c in classified if c["classification"] == "new_leaf"]
    oi_items = [c for c in classified if c["classification"] == "permanent_oi"]

    # 4. Layer A: 自动关键词生长
    growth_detail = _apply_keyword_growth(fp_tree_path, growth_items, dry_run=dry_run, disabled_domains=disabled_domains)

    # 5. Layer B: 生成 LEAF 提案
    proposal_dir = os.path.join(output_dir, "anchor-proposals")
    leaf_proposals = _generate_leaf_proposals(new_leaf_items, proposal_dir, spec_id)

    # 5b. Layer B auto-apply(2026-08-13, 回归原意图): --allow-new-leaf 自动落 overlay + 回写 merged。
    # 守门替代 N6 人工 gate：AUTO-AUTO/scope 硬拦(不落) + 域可疑/关键字过范标记(A.2 通告)。
    auto_apply_result = {"applied": 0, "reclassified_to_c": 0, "new_fingerprints": []}
    write_back_merged = {"updated_count": 0}
    if auto_apply_layer_b and not dry_run and new_leaf_items:
        auto_apply_result = _auto_apply_layer_b(
            new_leaf_items, fp_tree_path, fp_index_path, classified, overlay_path=overlay_path,
            non_tbox_keywords=non_tbox_keywords, suppress_suspect=suppress_suspect,
        )
        # merged 模式回写：auto-apply 成功项的 UNANCHORED→真实 fp（治 partials-gotcha）
        write_back_merged = write_back_to_merged(merged_path, classified, disabled_domains=disabled_domains)

    # 6. Layer C: 永久 OI 汇总
    oi_summary = [
        {"req_id": o["req_id"], "title": o["title"][:60], "reason": o["reason"]}
        for o in oi_items
    ]

    # 7. 判断是否需要 spawn anchor-worker (Layer B 需 AI 做 LEAF 结构设计)
    spawn_anchor_worker = len(new_leaf_items) > 0

    return {
        "total_unanchored": len(unanchored_entries),
        "keyword_growth": len(growth_items),
        "new_leaf": len(new_leaf_items),
        "permanent_oi": len(oi_items),
        "keyword_growth_detail": growth_detail,
        "leaf_proposals": leaf_proposals,
        "permanent_oi_detail": oi_summary,
        "classified": classified,
        # LLM 语义域判定点（2026-08-08）
        "domain_judge": {"applied": dj_applied, "total": len(unanchored_entries)},
        # V8.5: anchor-worker 集成指令
        "spawn_anchor_worker": spawn_anchor_worker,
        "anchor_worker_prompt": _build_anchor_worker_prompt(new_leaf_items, spec_id) if spawn_anchor_worker else None,
        # 2026-08-13 auto-apply 回归原意图：自动落 overlay + merged 回写
        "auto_apply": auto_apply_result,
        "write_back_merged": write_back_merged,
    }


def _build_anchor_worker_prompt(
    new_leaf_items: List[Dict[str, Any]],
    spec_id: str,
) -> str:
    """为 anchor-worker agent 构建 prompt，包含所有待处理的 LEAF 候选。

    此 prompt 可直接传给 Agent({agentType: 'yxspec-prd-anchor-worker', prompt: ...})
    """
    items_desc = []
    for i, item in enumerate(new_leaf_items, 1):
        items_desc.append(
            f"{i}. REQ-ID: {item.get('req_id', 'N/A')}\n"
            f"   标题: {item.get('title', 'N/A')}\n"
            f"   描述: {item.get('description', 'N/A')}\n"
            f"   建议归属域: {item.get('suggested_domain', 'UNKNOWN')}\n"
            f"   建议名称: {item.get('suggested_leaf_name', 'UNKNOWN')}\n"
            f"   理由: {item.get('reason', 'N/A')}"
        )

    return f"""## UNANCHORED 条目 LEAF 结构设计

请为以下 {len(new_leaf_items)} 个 UNANCHORED 条目设计指纹树 LEAF 结构：

{chr(10).join(items_desc)}

## 执行要求

按 yxspec-prd-anchor-worker.md Step 4 (UNANCHORED 三级判定) 执行：
1. 对每条 UNANCHORED 条目执行 L2 语义匹配确认（确认确实无已有 fingerprint 可匹配）
2. 对确认需要新增的 LEAF:
   a. 确定 type_code (F/P/H/M/T/R)
   b. 确定归属 DOMAIN 和 SUB code
   c. 生成 fingerprint: {{TYPE}}:{{DOMAIN}}-{{SUB}}-{{LEAF_CODE}}
   d. 提取 5-15 个高质量关键词（Tier 1 优先: 协议标识符+数字单位+专有缩写）
   e. 推断 tags (action/target/channel)
   f. 按 leaf-proposal.md.tpl 模板格式化输出
3. 直接写入 tbox-anchor-template.yaml (status=proposed)
4. 生成 leaf-proposal-{spec_id}.md

spec_id: {spec_id}
数据源: prd-merged.md (UNANCHORED 条目)
"""


def _extract_unanchored_from_merged(merged_content: str) -> List[Dict[str, Any]]:
    """从 prd-merged.md 中提取 UNANCHORED 条目。

    prd-merged.md 格式: Markdown 标题行 + JSON 顶层对象，entries 数组在 JSON 内。
    结构: # PRD Merged ...\\n\\n{ "_meta": {...}, "entries": [{...}, ...] }
    """
    entries = []

    # 提取顶层 JSON 对象
    json_start = merged_content.find('{')
    if json_start < 0:
        return entries

    try:
        data = json.loads(merged_content[json_start:])
        all_entries = data.get("entries", [])
        for e in all_entries:
            if isinstance(e, dict):
                # 锚点线 V2.0：主键 anchor_id，读侧兜底旧 fingerprint；安全网值
                # 含 UNMATCHED（UNANCHORED/UNMATCHED/空 均为待归类条目）
                fp = str(e.get("anchor_id") or e.get("fingerprint") or "").strip()
                if fp in ("UNANCHORED", "UNMATCHED", ""):
                    entries.append(e)
        return entries
    except json.JSONDecodeError:
        pass

    # Fallback: 逐对象 raw_decode 解析（N33 2026-08-07: 支持嵌套 JSON，
    # 避免旧正则 [^}]*? 遇嵌套 _meta/params 截断 → json.loads 失败静默丢弃）
    _decoder = json.JSONDecoder()
    _search_from = 0
    while True:
        _m = re.search(r'\{\s*"(?:temp_id|req_id)"', merged_content[_search_from:])
        if not _m:
            break
        _abs_start = _search_from + _m.start()
        try:
            _obj, _end = _decoder.raw_decode(merged_content[_abs_start:])
            if isinstance(_obj, dict) and ("temp_id" in _obj or "req_id" in _obj):
                entries.append(_obj)
            _search_from = _abs_start + _end
        except json.JSONDecodeError:
            _search_from = _abs_start + 1

    return entries


def _extract_unanchored_from_partials(partial_dir: str) -> List[Dict[str, Any]]:
    """从 partial-extract 文件中提取 UNANCHORED 条目（merge 之前使用）。

    遍历 partial_dir 下所有 partial-extract-*.md 文件，
    用 partial_io.load_partial_entries 加载条目，
    过滤 fingerprint == 'UNANCHORED' 或为空的条目。
    """
    import glob as _glob

    entries = []
    partial_files = sorted(_glob.glob(os.path.join(partial_dir, "partial-extract-*.md")))
    if not partial_files:
        return entries

    for pf in partial_files:
        try:
            pf_entries = partial_io.load_partial_entries(pf)
            for e in pf_entries:
                # 锚点线 V2.0：主键 anchor_id，读侧兜底旧 fingerprint；安全网值
                # 含 UNMATCHED（UNANCHORED/UNMATCHED/空 均为待归类条目）
                fp = str(e.get("anchor_id") or e.get("fingerprint") or "").strip()
                if fp in ("UNANCHORED", "UNMATCHED", ""):
                    entries.append(e)
        except Exception:
            continue

    return entries


# ── N11: 非 canonical 指纹防御（两门判定统一） ────────────────────────────────

def _collect_non_canonical_partials(partial_dir: str, fp_index: Dict) -> List[Dict]:
    """N11 防御：扫描 partial-extract 全部条目的 fingerprint。

    找出「非 UNANCHORED 且不在指纹树」的自拟/漂移指纹（extract worker 漏守门的
    兜底）。此类指纹既非 UNANCHORED 也非 canonical → 会漏过 auto-anchor、
    卡在 verify EQ-5（两门判定不一致）。本函数提前暴露供降级处理。

    Returns:
        [{file, temp_id, title, fingerprint}]
    """
    import glob as _glob
    known = set(fp_index.get("entries", {}).keys())
    findings = []
    for pf in sorted(_glob.glob(os.path.join(partial_dir, "partial-extract-*.md"))):
        try:
            pf_entries = partial_io.load_partial_entries(pf)
        except Exception:
            continue
        for e in pf_entries:
            fp = e.get("fingerprint", "")
            if fp and fp != "UNANCHORED" and fp not in known:
                findings.append({
                    "file": os.path.basename(pf),
                    "temp_id": e.get("temp_id", ""),
                    "title": (e.get("title", "") or e.get("name", ""))[:60],
                    "fingerprint": fp,
                })
    return findings


def _demote_non_canonical_fingerprints(partial_dir: str, findings: List[Dict]) -> int:
    """N11 防御：把非 canonical 条目的 fingerprint 写回 UNANCHORED（§0 规则 8）。

    降级后条目进入 _extract_unanchored_from_partials 重新收集 → 走 Layer A/B/C
    三级分类（缺的指纹由 Layer B 生成 proposal 自动生长，不臆造）。
    只改指纹行，保留 temp_id/title/source_text 等原始字段。

    Returns:
        降级条数
    """
    import re as _re
    from pathlib import Path as _P
    by_file: Dict[str, List[str]] = {}
    for f in findings:
        by_file.setdefault(f["file"], []).append(f["temp_id"])

    demoted = 0
    for fname, temp_ids in by_file.items():
        pf = _P(partial_dir) / fname
        if not pf.exists():
            continue
        lines = pf.read_text(encoding="utf-8").split("\n")
        in_entries = False
        entries_key_re = _re.compile(r'^\s*entries:\s*$')
        tid_re = _re.compile(r'^\s*-?\s*temp_id:\s*"?(.+?)"?\s*$')
        fp_re = _re.compile(r'^(\s*-?\s*)fingerprint:\s*"?(.+?)"?\s*$')
        pending = set(temp_ids)
        current_tid = None
        modified = False
        for i, line in enumerate(lines):
            if entries_key_re.match(line):
                in_entries = True
                continue
            if not in_entries:
                continue
            tm = tid_re.match(line)
            if tm:
                current_tid = tm.group(1).strip()
                continue
            fm = fp_re.match(line)
            if fm and current_tid in pending:
                if fm.group(2).strip() != "UNANCHORED":
                    lines[i] = fm.group(1) + 'fingerprint: "UNANCHORED"'
                    modified = True
                    demoted += 1
                pending.discard(current_tid)
        if modified:
            pf.write_text("\n".join(lines), encoding="utf-8")
    return demoted


def auto_anchor_from_partials(
    partial_dir: str,
    fp_tree_path: str,
    fp_index_path: str,
    output_dir: str,
    spec_id: str = "",
    dry_run: bool = False,
    allow_new_leaf: bool = False,
    auto_apply_layer_b: bool = False,
    domain_judge_results: Optional[str] = None,
    domain_judge_threshold: float = _DOMAIN_JUDGE_CONF_THRESHOLD,
    disabled_domains: Optional[set] = None,
    non_tbox_keywords: Optional[List[str]] = None,
    overlay_path: str = "",
    suppress_suspect: bool = True,
) -> Dict[str, Any]:
    """对 partial-extract 文件中的 UNANCHORED 条目执行自动处置（merge 之前使用）。

    与 auto_anchor() 相同的三级分类逻辑，但输入来源是 partial-extract 文件而非 prd-merged.md。
    完成后直接写回 partial-extract 文件（Layer A 匹配的 fingerprint）。

    LLM 语义域判定点（2026-08-08）：`domain_judge_results` 指向 LLM 域判定结果
    （目录/单文件），收集 UNANCHORED 后批量注入 entry.suggested_domain+domain_confidence，
    供 _classify 高置信采纳（否则回退启发式）。无结果时行为不变。

    Args:
        partial_dir: 含 partial-extract-*.md 文件的目录
        fp_tree_path: tbox-anchor-template.yaml 路径
        fp_index_path: fp_index.json 路径
        output_dir: leaf-proposal 输出目录
        spec_id: 项目 spec_id
        dry_run: True 时不写 YAML，仅预览
        allow_new_leaf: True 时把无匹配条目分类为 new_leaf（生成提案）
        auto_apply_layer_b: N6 修复(2026-08-08)——**默认 False**。True 时才把 Layer B
            new_leaf 直写指纹树（仅显式确认模式）。--allow-new-leaf 只产 leaf-proposal，
            不再直写（修复 --help 声称"仍需 --confirm-leafs"但实跑直写的矛盾）。
        domain_judge_results: LLM 域判定结果路径（目录或单文件，可选）
        domain_judge_threshold: LLM 置信度采信阈值

    Returns:
        同 auto_anchor() 返回结构
    """
    # 1. 加载 fp_index
    with open(fp_index_path, 'r', encoding='utf-8') as f:
        fp_index = json.load(f)

    # 2a. N11 防御：非 canonical 指纹（extract worker 漏守门的自拟 ID）
    #     提前捕获 + 降级 UNANCHORED（§0 规则 8），避免漏过本门控卡在 EQ-5。
    non_canonical = _collect_non_canonical_partials(partial_dir, fp_index)
    demoted_count = 0
    if non_canonical:
        for nc in non_canonical:
            print(f"  [WARN] [N11] 非 canonical 指纹 {nc['fingerprint']} "
                  f"（{nc['title']} @ {nc['file']}:{nc['temp_id']}）→ 降级 UNANCHORED 走三级分类")
        demoted_count = _demote_non_canonical_fingerprints(partial_dir, non_canonical)

    # 2. 从 partial 文件提取 UNANCHORED 条目（含刚降级的非 canonical 条目）
    unanchored_entries = _extract_unanchored_from_partials(partial_dir)
    if not unanchored_entries:
        return {
            "total_unanchored": 0,
            "keyword_growth": 0,
            "new_leaf": 0,
            "permanent_oi": 0,
            "keyword_growth_detail": {},
            "leaf_proposals": [],
            "non_canonical_demoted": demoted_count,
            "message": "No UNANCHORED entries found in partial-extract files.",
        }

    # 2.5 LLM 语义域判定点（2026-08-08）：批量注入 LLM 域判定结果
    dj = _load_domain_judge_results(domain_judge_results,
                                    valid_domains=_build_valid_domain_set(fp_index))
    dj_applied = _apply_domain_judge_results(unanchored_entries, dj)

    # 3. 逐条分类
    classified = []
    for entry in unanchored_entries:
        result = _classify_unanchored_entry(entry, fp_index, allow_new_leaf=allow_new_leaf,
                                            domain_judge_threshold=domain_judge_threshold,
                                            disabled_domains=disabled_domains)
        classified.append(result)

    growth_items = [c for c in classified if c["classification"] == "keyword_growth"]
    new_leaf_items = [c for c in classified if c["classification"] == "new_leaf"]
    oi_items = [c for c in classified if c["classification"] == "permanent_oi"]

    # 4. Layer A: 自动关键词生长
    growth_detail = _apply_keyword_growth(fp_tree_path, growth_items, dry_run=dry_run, disabled_domains=disabled_domains)

    # 5. Layer B: 自动处置（V1.3 — 生成 LEAF → 写入模板 → 重匹配）
    proposal_dir = os.path.join(output_dir, "anchor-proposals")
    leaf_proposals = _generate_leaf_proposals(new_leaf_items, proposal_dir, spec_id)
    layer_b_auto_applied = 0
    layer_b_reclassified = 0
    # N6 修复(2026-08-08): 直写开关默认关闭——--allow-new-leaf 只产提案不写树
    if auto_apply_layer_b and not dry_run and new_leaf_items:
        lb_result = _auto_apply_layer_b(
            new_leaf_items, fp_tree_path, fp_index_path, classified, overlay_path=overlay_path,
            non_tbox_keywords=non_tbox_keywords, suppress_suspect=suppress_suspect,
        )
        layer_b_auto_applied = lb_result["applied"]
        layer_b_reclassified = lb_result["reclassified_to_c"]

    # 6. Layer C: 永久 OI 汇总
    oi_summary = [
        {"req_id": o["req_id"], "title": o["title"][:60], "reason": o["reason"]}
        for o in oi_items
    ]

    # 7. 写回 partial-extract（Layer A + Layer B 自动匹配）
    write_back_result = write_back_to_partials(partial_dir, classified, disabled_domains=disabled_domains)

    return {
        "total_unanchored": len(unanchored_entries),
        "keyword_growth": len(growth_items),
        "new_leaf": len(new_leaf_items),
        "new_leaf_auto_applied": layer_b_auto_applied,
        "new_leaf_reclassified_to_c": layer_b_reclassified,
        "permanent_oi": len(oi_items),
        "non_canonical_demoted": demoted_count,
        "keyword_growth_detail": growth_detail,
        "leaf_proposals": leaf_proposals,
        "oi_summary": oi_summary,
        "write_back": write_back_result,
        "classified": classified,
        # LLM 语义域判定点（2026-08-08）
        "domain_judge": {"applied": dj_applied, "total": len(unanchored_entries)},
    }



# ── V1.2: 写回 partial-extract 文件 ──────────────────────────────────────────

# ── V1.3: Layer B 自动处置 ──────────────────────────────────────────────────

def _lookup_domain_type(fp_index_path: str, domain_code: str) -> str:
    """从 fp_index 反查 domain 对应的 type_code（F/P/H/M/T/R）。

    V1.3.1: _suggest_domain 返回纯 domain 名，而 LEAF 写入需要 TYPE:DOMAIN 前缀。
    通过 fp_index entries 中任一含该 domain 的 LEAF 取其 type_code。
    查不到 → 返回空字符串。
    """
    try:
        with open(fp_index_path, "r", encoding="utf-8") as f:
            fp_index = json.load(f)
    except Exception:
        return ""
    entries = fp_index.get("entries", {})
    for fp, data in entries.items():
        if isinstance(data, dict) and data.get("domain") == domain_code:
            return data.get("type_code", "")
    return ""


# R-A2(2026-08-17)：非产品主体通用词（产品无关；产品形态词如 整车/座椅/车把 走
# config extract.non_tbox_subject_keywords —— anchor/项目数据不进框架代码）
_GENERIC_NON_SUBJECT_KEYWORDS = [
    "消费者", "销售方", "销售时", "购车时",
    "平台侧", "服务器", "信息管理平台",
    "制造", "生产", "装配", "出厂",
]


def _auto_apply_layer_b(
    new_leaf_items: List[Dict[str, Any]],
    fp_tree_path: str,
    fp_index_path: str,
    classified: List[Dict[str, Any]],
    overlay_path: str = "",
    non_tbox_keywords: Optional[List[str]] = None,
    suppress_suspect: bool = True,
) -> Dict[str, Any]:
    """对 Layer B 条目自动生成 LEAF → 写入指纹树 → 重建 fp_index → 回填 classified。

    二次守门：检查条目的执行主体是否为 TBOX。非 TBOX 主体 → 降级为 Layer C。

    R1-5(2026-08-12): overlay 写侧 — overlay_path 提供时读源(overlay 累积或 base 首次) + 写 overlay，
    base 永不变（跨项目隔离）。

    W4(2026-08-18): domain_suspect / keyword_broad 候选**不再自动落库**（修正 2026-08-13
    "仍落库+事后抽查"决策——实测天气条目 domain_suspect=true 挂 R:RADIOCERT 域进正文）。
    可疑候选降级 suppressed_suspect 队列（条目保持 UNANCHORED，留 A.2 待人工建 LEAF），
    auto_anchor_result.json 拆 applied/suppressed 两组。开关 suppress_suspect=False 回退旧行为。

    Returns:
        {applied: int, reclassified_to_c: int, suppressed_suspect: int, new_fingerprints: [str]}
    """
    # R1-5: overlay 读源/写目标解析
    import os as _os5
    if overlay_path:
        read_path = overlay_path if _os5.path.exists(overlay_path) else fp_tree_path
        write_path = overlay_path
    else:
        read_path = write_path = fp_tree_path
    applied = 0
    reclassified = 0
    suppressed = 0
    new_fps = []

    # N6 修复(2026-08-08): 加载 fp_index 供域语义一致门全量域评分（与 _suggest_domain 同源）
    _fp_idx = None
    try:
        with open(fp_index_path, "r", encoding="utf-8") as _f:
            _fp_idx = json.load(_f)
    except Exception:
        _fp_idx = None

    for item in new_leaf_items:
        title = item.get("title", "")
        desc = item.get("description", "")
        suggested_domain = item.get("suggested_domain", "")
        req_id = item.get("req_id", "")

        # ── 二次守门：非产品主体 → 降级 Layer C ──
        # R-A2(2026-08-17)：通用默认词（产品无关）+ config extract.non_tbox_subject_keywords
        # 项目/产品形态扩展（两轮车词如 整车/座椅/车把 属项目数据，不再硬编码框架）。
        _kw = list(_GENERIC_NON_SUBJECT_KEYWORDS) + list(non_tbox_keywords or [])
        source_text = (title + " " + desc).lower()
        if any(kw in source_text for kw in _kw):
            item["classification"] = "permanent_oi"
            item["reason"] = f"二次守门: 执行主体非TBOX（{suggested_domain}）"
            reclassified += 1
            continue

        # ── 域↔语义一致性（原 N6-④ 二次守门，2026-08-13 回归原意图改 MARK）──
        # 原实现降级 permanent_oi 过严 → Layer B 候选全被拦、auto-apply 失效。按"域可疑 → 标记
        # （仍落库）"改为设 domain_suspect，仍自动建 LEAF，人工在 A.2 看 [域可疑] 事后复核。
        _dom = suggested_domain.split(":")[-1].strip()
        _full = " ".join((title, desc, item.get("source_text", "")))
        if not _domain_semantic_consistent(_full, _dom, fp_index=_fp_idx,
                                           domain_confidence=item.get("domain_confidence", 0.0)):
            item["domain_suspect"] = True

        # ── 构造 minimal LEAF proposal ──
        if not suggested_domain:
            continue

        # 从 suggested_domain 提取 type_code 和 domain_code
        # V1.3.1: 兼容纯 domain 名（_suggest_domain 返回 "TSP"/"GNSS"）与 "TYPE:DOMAIN" 两种格式。
        # 纯 domain 名 → 从 fp_index 反查该 domain 的 type_code。
        parts = suggested_domain.split(":")
        if len(parts) == 2:
            type_code, domain_code = parts[0], parts[1]
        else:
            domain_code = suggested_domain.strip()
            type_code = _lookup_domain_type(fp_index_path, domain_code)
            if not type_code:
                item["classification"] = "permanent_oi"
                item["reason"] = f"Layer B 无法判定域归属（domain={domain_code} 不在 fp_index）"
                reclassified += 1
                continue

        # 生成 fingerprint: TYPE:DOMAIN-AUTO-{ascii_code}{hash_suffix}
        # V1.3.1: fingerprint 必须匹配 _FP_CLEAN_PATTERN（^[FPHMTR]:[A-Z][A-Z0-9_]*(-[A-Z0-9_]+){2,}$），
        # 禁止使用中文（原实现用中文 title 提取 leaf_code 导致 fingerprint 非法被 fp_index 拒绝）。
        # leaf_code 仅取 ASCII 字母/数字（title 中的英文术语，如 "BLE"/"VIN"/"OTA"），无则用 "AUTO"。
        import hashlib
        title_hash = hashlib.md5(title.encode("utf-8")).hexdigest()[:4].upper()
        # 词干取 title+desc 的 ASCII 术语（中文标题常无 ASCII，但 desc 多含协议码/单位/英文术语如 UART/mm）
        # 跳过 RFC 模态词/项目词（SHALL/MUST/TBOX 等），取最长剩余词干（更像领域术语，非 CLQ 类短引用）
        _BOILERPLATE = {"SHALL", "SHOULD", "MUST", "MAY", "WILL", "WOULD", "CAN", "COULD",
                        "TBOX", "REQ", "WHEN", "THEN", "AND", "FOR", "THE", "NOT"}
        ascii_codes = [a for a in re.findall(r'[A-Za-z][A-Za-z0-9]{1,5}', title + " " + desc)
                       if a.upper() not in _BOILERPLATE]
        if ascii_codes:
            ascii_codes.sort(key=len, reverse=True)
            leaf_code = ascii_codes[0].upper()[:6]
        else:
            leaf_code = "AUTO"
        # AUTO-AUTO 硬拦(2026-08-13): title+desc 均 无 ASCII 词干 → leaf_code 退化为 "AUTO"，
        # 生成 F:DOMAIN-AUTO-AUTOxxxx 非语义 fp → HARD-REJECT 不落库（治 AUTO-AUTOB6A1 类自创 fp）
        if leaf_code == "AUTO":
            item["classification"] = "permanent_oi"
            item["reason"] = "自动指纹无 ASCII 词干（AUTO-AUTO），不落库待人工建 LEAF"
            reclassified += 1
            continue
        fp = f"{type_code}:{domain_code}-AUTO-{leaf_code}{title_hash}"

        # 提取 keywords（中文关键词 + 协议码）
        kws = list(set(re.findall(r'[一-鿿]{2,6}', title + desc)[:10]))
        kws.extend(re.findall(r'0x[0-9A-Fa-f]{2,4}', title + desc)[:3])
        if ascii_codes:
            kws.extend([c.lower() for c in ascii_codes[:3]])

        # MARK 守门(2026-08-13, 仍落库 → A.2 通告标记供事后抽查)：
        # 关键字过范（有效关键字<2，不具区分性）+ 域可疑（非 LLM/fingerprint 判定，启发式猜测）
        try:
            from validate_leaf import is_valid_kw as _isvalid_kw
            _valid_kws = [k for k in kws if _isvalid_kw(k)]
        except Exception:
            _valid_kws = kws
        item["keyword_broad"] = len(_valid_kws) < 2
        # domain_suspect OR 合并：域↔语义不一致（上方 N6-④）或 启发式域猜测（非 LLM/fingerprint）
        item["domain_suspect"] = bool(item.get("domain_suspect")) or (
            str(item.get("domain_source", "")) not in ("llm", "fingerprint"))

        # ── W4(2026-08-18): 可疑候选阻塞 auto-apply ──
        # domain_suspect（域可疑）或 keyword_broad（关键字过范）→ 不落库不进正文，
        # 条目保持 UNANCHORED 留 A.2 待人工建 LEAF（治"天气挂 R:RADIOCERT 进正文"类错域）。
        if suppress_suspect and (item.get("domain_suspect") or item.get("keyword_broad")):
            item["classification"] = "suppressed_suspect"
            item["reason"] = ("W4: domain_suspect/keyword_broad 候选不自动落库"
                              "（防错域条目进正文），保持 UNANCHORED 待人工建 LEAF")
            suppressed += 1
            continue

        try:
            leaf_name = title[:50] if title else f"auto-{req_id}"
            _apply_leaf_to_template(
                fp_tree_path=fp_tree_path,
                fp_index_path=fp_index_path,
                domain_code=domain_code,
                leaf_code=leaf_code,
                leaf_name=leaf_name,
                fingerprint=fp,
                keywords=kws,
                mandatory=False,
                overlay_path=overlay_path,
            )
            applied += 1
            new_fps.append(fp)

            # 回填 classified：更新匹配指纹
            item["best_fingerprint"] = fp
            item["match_score"] = 0.60
            item["classification"] = "keyword_growth"  # 变为 Layer A 匹配
            item["matched_keywords"] = kws[:5]
            item["auto_applied"] = True  # 2026-08-13: 标记为 auto-apply 新 leaf（区别于 Layer A 既有 fp 匹配）
        except Exception as e:
            item["classification"] = "permanent_oi"
            item["reason"] = f"Layer B 自动写入失败: {e}"
            reclassified += 1

    return {"applied": applied, "reclassified_to_c": reclassified,
            "suppressed_suspect": suppressed, "new_fingerprints": new_fps}


def write_back_to_merged(merged_path: str, classified: List[Dict[str, Any]],
                         disabled_domains: Optional[set] = None) -> Dict[str, Any]:
    """把 auto-apply 成功的新 fingerprint 回写到 prd-merged.md 对应条目（merged 模式重匹配）。

    治 partials-gotcha：merge 后 partial-extract 已清，write_back_to_partials 失效；本函数直接改
    merged entries[].fingerprint（UNANCHORED→新 fp），使条目经重 splice 进正文（真实 REQ-ID）。
    仅回写 classification==keyword_growth 且 best_fingerprint 的 item（auto-apply 成功项）；
    禁用域不回写。MARK 字段（domain_suspect/keyword_broad）作副字段写入供 A.2 通告。
    """
    import partial_io as _pio
    if not os.path.exists(merged_path):
        return {"updated_count": 0, "error": "merged_path 不存在"}
    raw = open(merged_path, "r", encoding="utf-8").read()
    data = _pio.load_prd_merged(merged_path)
    entries = data.get("entries", []) or []
    # 建 req_id/temp_id → classified（仅 auto-apply 成功项）
    apply_map: Dict[str, Dict[str, Any]] = {}
    for c in classified:
        if c.get("classification") != "keyword_growth" or not c.get("best_fingerprint"):
            continue
        fp = c["best_fingerprint"]
        if disabled_domains and any(fp.startswith(d) for d in disabled_domains):
            continue  # scope：禁用域不回写
        for key in (c.get("req_id"), c.get("temp_id")):
            if key:
                apply_map[str(key)] = c
    updated = 0
    updated_ids = []
    for e in entries:
        eid = str(e.get("req_id") or e.get("temp_id") or "")
        c = apply_map.get(eid)
        if not c:
            continue
        e["fingerprint"] = c["best_fingerprint"]
        e["_anchor_classification"] = "auto_applied"
        if c.get("domain_suspect"):
            e["_anchor_domain_suspect"] = True
        if c.get("keyword_broad"):
            e["_anchor_keyword_broad"] = True
        updated += 1
        updated_ids.append(eid)
    if updated == 0:
        return {"updated_count": 0}
    # 写回：保留注释头（行首 #）+ JSON 体
    data["entries"] = entries
    header_lines = [ln for ln in raw.split("\n") if ln.startswith("#")]
    header = ("\n".join(header_lines) + "\n\n") if header_lines else ""
    body = json.dumps(data, ensure_ascii=False, indent=2)
    open(merged_path, "w", encoding="utf-8").write(header + body + "\n")
    print(f"  [WRITE-BACK-MERGED] {updated} 条 UNANCHORED → 已回写真实 fingerprint: {updated_ids[:10]}")
    return {"updated_count": updated, "updated_ids": updated_ids}


def _ensure_slot_file(
    fp_tree_path: str,
    type_code: str,
    domain_code: str,
    slot_ref: str,
    fingerprint: str,
    leaf_name: str,
) -> str:
    """T-N1(2026-08-10): 生成 LEAF 时确保 slots/{type}/{domain}.yaml 存在。

    根因：auto-anchor 生成 LEAF 写 `slot_file: {type}/{domain}`，但 slots 目录下
    可能无对应文件 → verify EQ-7 FAIL + 该 FP 提取条目 params 为空（RQ-7B）。
    此处缺失则补最小骨架（旧 optional_params 格式，与 auto-anchor 既有 slot 文件一致），
    不覆盖已存在文件。返回 slot 文件路径。
    """
    slots_dir = os.path.join(os.path.dirname(os.path.abspath(fp_tree_path)), "slots")
    sf_path = os.path.join(slots_dir, type_code, f"{domain_code}.yaml")
    if os.path.exists(sf_path):
        return sf_path
    os.makedirs(os.path.dirname(sf_path), exist_ok=True)
    # 新模板格式（templates/params，含 fingerprint 内联）；与 12/14 F 域既有 slot 一致。
    # 旧 optional_params 格式仅 MFG/RS485 用且其文件已存在（本函数只在缺失时建、不覆盖）→
    # 新建一律新格式。占位 param 标 optional:true（正式 param 由 slot-proposal 定义），
    # 故 GQ-8 对此骨架审计 0 必填（行为与旧骨架一致，仅格式对齐）。
    skeleton = (
        f"# slot_defs - {type_code}:{domain_code}\n"
        f"# auto-generated by yxspec-prd-anchor-worker (T-N1 slot 文件缺失补建, 新模板格式)\n"
        f"# 占位骨架——正式 param 由 slot-proposal 定义；此处仅满足 EQ-7 文件存在性\n\n"
        f"{slot_ref}:\n"
        f'  fingerprint: "{fingerprint}"\n'
        f"  min_entries: 1\n"
        f"  max_entries: 1\n"
        f"  templates:\n"
        f"  - id: T01\n"
        f"    title: {leaf_name}\n"
        f"    description_tpl: '{leaf_name}：{{value}}'\n"
        f"    params:\n"
        f"    - name: value\n"
        f"      type: string\n"
        f"      optional: true\n"
        f"      extraction_hints:\n"
        f"      - {leaf_name}\n"
    )
    with open(sf_path, "w", encoding="utf-8") as f:
        f.write(skeleton)
    print(f"  [T-N1] slot 文件缺失补建: {sf_path}")
    return sf_path


def _apply_leaf_to_template(
    fp_tree_path: str,
    fp_index_path: str,
    domain_code: str,
    leaf_code: str,
    leaf_name: str,
    fingerprint: str,
    keywords: List[str],
    mandatory: bool = False,
    overlay_path: str = "",
):
    """向指纹树 YAML 写入一个新 LEAF。轻量版 apply_leaf_confirmation。

    V1.3.1: 定位逻辑重写 — 指纹树实际结构为「type 名(中文) → type_code → domain 名(中文) → code: <DOMAIN>」，
    原实现用 `^TSP:$` 匹配英文 domain 名永远失败，导致 Layer B 自动闭环不可用。
    现在通过 `type_code: <TC>` 定位 type 段，再在段内按 `code: <DOMAIN>` 精确定位 domain，
    新 LEAF 插入 domain 段末尾（与 sub-domain 平级，indent = domain_indent + 2）。

    阶段1 整改(自动闭环): 写回前预校验（C4 三段式 + C1 唯一性 + C5 关键词质量），
    非法 LEAF 直接拒绝写入，防止脏数据污染指纹树。
    """
    # ── 读写路径解析（2026-08-13 修 read_path/write_path NameError：原依赖调用方局部变量致 auto-apply 恒失败）──
    # overlay 存在则读 overlay，否则读 base；统一写 overlay（overlay 隔离，base 永不变）
    read_path = overlay_path if (overlay_path and os.path.exists(overlay_path)) else fp_tree_path
    write_path = overlay_path if overlay_path else fp_tree_path
    if overlay_path:
        os.makedirs(os.path.dirname(overlay_path) or ".", exist_ok=True)

    # ── 写回前预校验（自动闭环: 生成→校验）──
    try:
        from validate_leaf import is_valid_fp, is_valid_kw
        # C4 三段式
        if not is_valid_fp(fingerprint):
            raise ValueError(
                f"fingerprint 格式非法（需三段式 TYPE:DOMAIN-SUB-LEAF_CODE）: {fingerprint}")
        # AUTO-AUTO 双重防御(2026-08-13)：拒绝退化 fp（leaf_code 退化为 AUTO，无 ASCII 词干）
        if "-AUTO-AUTO" in fingerprint:
            raise ValueError(f"fingerprint 含退化 AUTO-AUTO 段（无 ASCII 词干）: {fingerprint}")
        # C1 唯一性（预检全树）
        _txt = open(read_path, "r", encoding="utf-8").read()
        if re.search(r'^\s*fingerprint:\s*"?%s"?' % re.escape(fingerprint),
                     _txt, re.MULTILINE):
            raise ValueError(f"fingerprint 已存在（C1 唯一性拒绝）: {fingerprint}")
        # C5 关键词质量
        _bad_kws = [kw for kw in keywords if kw and not is_valid_kw(kw)]
        if _bad_kws:
            raise ValueError(f"关键词含脏词（C5 拒绝）: {_bad_kws[:5]}")
    except ImportError:
        pass  # validate_leaf 不可用时降级（不阻塞既有流程）

    with open(read_path, "r", encoding="utf-8") as f:
        yaml_lines = f.read().split("\n")

    # ── 解析 fingerprint 提取 type_code ──
    # fingerprint 格式: {type_code}:{DOMAIN}-{SUB}-{LEAF}，如 F:TSP-MQTT-CONNECT
    fp_parts = fingerprint.split(":")
    if len(fp_parts) != 2:
        raise ValueError(f"fingerprint 格式非法: {fingerprint}")
    type_code = fp_parts[0]

    # 1. 定位 type_code 行（如 `  type_code: F`），其上一行是 type 名行（如 `功能需求:`）
    tc_line = None
    for i, line in enumerate(yaml_lines):
        if re.match(rf"^\s*type_code:\s*{re.escape(type_code)}\s*$", line.rstrip()):
            tc_line = i
            break
    if tc_line is None:
        raise ValueError(f"Type {type_code} not found in template")

    type_name_line = tc_line - 1
    type_indent = len(yaml_lines[type_name_line]) - len(yaml_lines[type_name_line].lstrip())

    # 2. 在 type 段内定位 domain 的 code 行（如 `    code: TSP`）
    domain_code_line = None
    for j in range(type_name_line + 1, len(yaml_lines)):
        line = yaml_lines[j]
        stripped = line.rstrip()
        if not stripped:
            continue
        line_indent = len(line) - len(line.lstrip())
        # 遇到下一个 type 段 → 停止
        if line_indent <= type_indent and not stripped.startswith("#"):
            break
        if re.match(rf"^\s*code:\s*{re.escape(domain_code)}\s*$", line):
            domain_code_line = j
            break

    if domain_code_line is None:
        raise ValueError(f"Domain {domain_code} not found in template (type={type_code})")

    domain_name_line = domain_code_line - 1
    domain_indent = len(yaml_lines[domain_name_line]) - len(yaml_lines[domain_name_line].lstrip())

    # 3. 确定 domain 段结束行（下一个缩进 <= domain_indent 的非空行）
    domain_end = len(yaml_lines)
    for j in range(domain_code_line + 1, len(yaml_lines)):
        line = yaml_lines[j]
        stripped = line.rstrip()
        if not stripped:
            continue
        line_indent = len(line) - len(line.lstrip())
        if line_indent <= domain_indent:
            domain_end = j
            break

    # 4. 找到 domain 段内最后一个内容行，在其后插入（避免把新 LEAF 插到空行之后破坏格式）
    insert_line = domain_code_line + 1
    for j in range(domain_code_line + 1, domain_end):
        if yaml_lines[j].strip() and not yaml_lines[j].strip().startswith("#"):
            insert_line = j + 1

    # 5. 构建 LEAF YAML 块
    # 指纹树真实结构为四级: type(indent=0) → domain(indent=2, code@4) → sub(indent=4, code@6) → leaf(indent=6, fingerprint@8)。
    # 新 LEAF 需作为 domain 下的 sub（indent = domain_indent + 2），其下挂 leaf（indent + 4）承载 fingerprint。
    # 统一缩进规则: 每级子键相对父键 +2 空格；list 元素与父键同级键对齐。
    sub_indent = " " * (domain_indent + 2)          # sub 名（indent 4）
    sub_field = " " * (domain_indent + 4)           # sub 的 code/description（indent 6）
    leaf_indent = " " * (domain_indent + 4)         # leaf 名（indent 6）
    leaf_field = " " * (domain_indent + 6)          # leaf 的 fingerprint 等（indent 8）
    leaf_kw = " " * (domain_indent + 6)             # keywords 的 - 元素（indent 8，与 leaf_field 同）
    leaf_block = [
        f"{sub_indent}{leaf_name}:",
        f"{sub_field}code: {leaf_code}",
        f"{sub_field}description: auto-anchor 自动生成 LEAF",
        f"{leaf_indent}{leaf_name}:",
        f"{leaf_field}code: {leaf_code}-LEAF",
        f"{leaf_field}fingerprint: {fingerprint}",
        f"{leaf_field}name: {leaf_name}",
        f"{leaf_field}keywords:",
    ]
    for kw in keywords[:10]:
        if kw.strip():
            leaf_block.append(f"{leaf_kw}- {kw.strip()}")
    # N6 修复(2026-08-08): tags 写前过 codebook（非法替换为合法占位，杜绝 EQ-7 fail）
    try:
        _cb = _load_tag_codebook_values()
        _coerced = _coerce_tags(
            {"action": "auto-anchor", "target": "auto", "channel": ""},
            domain_code, _cb, reject_invalid=False)
    except Exception:
        _coerced = {"action": _ACTION_FALLBACK,
                    "target": _DOMAIN_TARGET_FALLBACK.get(domain_code, "param"),
                    "channel": _CHANNEL_FALLBACK}
    leaf_block.append(f"{leaf_field}tags:")
    leaf_block.append(f"{leaf_field}  action: {_coerced['action']}")
    leaf_block.append(f"{leaf_field}  target: {_coerced['target']}")
    leaf_block.append(f"{leaf_field}  channel: {_coerced['channel']}")
    leaf_block.append(f"{leaf_field}mandatory: {str(mandatory).lower()}")
    leaf_block.append(f"{leaf_field}slot_file: {type_code}/{domain_code}")
    leaf_block.append(f"{leaf_field}slot_ref: AUTO-{leaf_code}")
    leaf_block.append(f"{leaf_field}_meta:")
    leaf_block.append(f"{leaf_field}  source: auto-anchor --auto-layer-b")
    leaf_block.append("")

    for li, bline in enumerate(leaf_block):
        yaml_lines.insert(insert_line + li, bline)

    with open(write_path, "w", encoding="utf-8") as f:
        f.write("\n".join(yaml_lines))

    # T-N1(2026-08-10): 确保 slot 文件存在（EQ-7 门控 + 条目 params 非空）
    try:
        _ensure_slot_file(fp_tree_path, type_code, domain_code,
                          f"AUTO-{leaf_code}", fingerprint, leaf_name)
    except Exception as _slerr:
        print(f"  [T-N1] slot 文件补建失败(不阻塞 LEAF 写入): {_slerr}")

    # 重建 fp_index（R1-6 2026-08-12: 读 base+overlay，含新写入 overlay 的 leaf）
    import fp_tree as _fp_tree
    _ov = [overlay_path] if overlay_path else None
    _fp_tree.build_fp_index_file(fp_tree_path, fp_index_path, overlay_paths=_ov)


# ── V1.2: 写回 partial-extract 文件 ──────────────────────────────────────────

def write_back_to_partials(
    partial_dir: str,
    classified_items: list,
    disabled_domains: Optional[set] = None,
    non_tbox_keywords: Optional[List[str]] = None,
) -> dict:
    """用 auto_anchor 的分类结果直接回写 partial-extract 文件。

    V1.2: 不再在 write_back 中重新搜索（partial-extract 的 source_text 太短），
    而是直接复用 auto_anchor() 已计算的 Layer A 匹配结果。

    Args:
        partial_dir: partial-extract 文件目录
        classified_items: auto_anchor() 返回的 classified 列表，
                          每条含 {req_id, title, best_fingerprint, score, ...}

    Returns:
        {updated_count, updated_files: [str], remaining_unanchored: int, details: [...]}
    """
    import re as _re
    from pathlib import Path as _Path

    # S-7 修复：字符集 Jaccard 替纯交集计数（中文高频字凑 3 个容易，Jaccard 需重叠占比）
    def _char_jaccard(a: str, b: str) -> float:
        sa, sb = set(a), set(b)
        u = sa | sb
        return len(sa & sb) / len(u) if u else 0.0

    # 建立 req_id -> best_fingerprint 映射（仅 Layer A keyword_growth 条目）
    growth_map = {}
    for item in (classified_items or []):
        if item.get("classification") == "keyword_growth":
            fp = item.get("best_fingerprint", "")
            score = item.get("match_score", 0.0)
            kws = item.get("matched_keywords", [])
            req_id = item.get("req_id", "")
            title = item.get("title", "")
            if fp and req_id:
                # R1(2026-08-12): 禁用域 fp 不写回 partial（保留 UNANCHORED 走 Layer C OI）
                if disabled_domains and any(fp.startswith(d) for d in disabled_domains):
                    print(f"  [SCOPE] auto-anchor: 禁用域 {fp} 不写回 UNANCHORED（保留 Layer C OI）")
                    continue
                growth_map[req_id] = (fp, score, kws, title)

    # V1.3: Layer B/C 条目 → 写入 suggested_domain + classification 供 generate 路由
    layer_bc_map = {}
    for item in (classified_items or []):
        if item.get("classification") in ("new_leaf", "permanent_oi"):
            req_id = item.get("req_id", "")
            domain = item.get("suggested_domain", "")
            cls = item.get("classification", "")
            title = item.get("title", "")
            if req_id and domain:
                layer_bc_map[req_id] = (domain, cls, title)

    if not growth_map and not layer_bc_map:
        return {"updated_count": 0, "updated_files": [], "remaining_unanchored": 0, "details": []}

    partial_files = sorted(_Path(partial_dir).glob("partial-extract-*.md"))
    if not partial_files:
        return {"updated_count": 0, "updated_files": [], "remaining_unanchored": 0, "details": []}

    updated_count = 0
    updated_files = []
    remaining = 0
    details = []
    matched_req_ids = set()

    UNANCHORED_RE = _re.compile(r'^(\s*-?\s*)fingerprint:\s*"?UNANCHORED"?\s*$')
    SRC_TEXT_RE = _re.compile(r'^(\s*)source_text:\s*"?(.+?)"?\s*$', _re.MULTILINE)

    for pf in partial_files:
        try:
            content = pf.read_text(encoding='utf-8')
        except Exception:
            continue

        file_lines = content.split('\n')
        modified = False

        # V1.3.2(A-7): 仅扫描 entries 段内的 UNANCHORED 条目。
        # 原实现 `^(\s*-?\s*)fingerprint:...` 的 `\s*` 允许 0 缩进，会误匹配
        # `_meta` 段 `unanchored_feedback`/`unanchored_capture` 列表下的
        # `fingerprint: "UNANCHORED"` 记录，导致向 meta 段注入重复 `_anchor_*` 行污染。
        # 通过跟踪"是否已进入 entries 顶级键"来限定扫描范围。
        in_entries = False
        entries_key_re = _re.compile(r'^entries:\s*$')

        i = 0
        while i < len(file_lines):
            line = file_lines[i]
            # 检测是否进入 entries 段（顶级 entries: 键，无缩进或 0 缩进）
            if not in_entries and entries_key_re.match(line):
                in_entries = True
                i += 1
                continue
            m = UNANCHORED_RE.match(line)
            if m and in_entries:
                prefix = m.group(1)  # 保留 "- " 或 "" 前缀
                # YAML 条目字段顺序: temp_id → fingerprint → title → source_text ...
                # source_text 在 fingerprint 行之后（下方），且与 fingerprint 同缩进。
                # 向下扫描最近的同缩进 source_text 行（限制 20 行内，避免跨条目）。
                base_indent = len(prefix)
                source_text = ""
                for j in range(i + 1, min(len(file_lines), i + 20)):
                    nxt = file_lines[j]
                    if not nxt.strip() or nxt.strip().startswith('#'):
                        continue
                    nxt_indent = len(nxt) - len(nxt.lstrip())
                    # 遇到下一个条目起始（缩进 < base_indent 的非注释行）→ 停止。
                    # V1.3.3(B-1): 原 `<=` 在同缩进 source_text（title 行 indent == base_indent）时
                    # 提前 break，导致 source_text 恒为空、write-back 全部无法匹配。
                    # 修正为严格 `<`：同缩进兄弟字段继续扫描，缩进变浅（新条目）才停止。
                    if nxt_indent < base_indent:
                        break
                    sm = SRC_TEXT_RE.match(nxt)
                    if sm:
                        source_text = sm.group(2).strip()
                        break

                # S-7 修复：优先按条目自身 temp_id/req_id 精确匹配（temp_id 全局唯一 →
                # 天然同文件），消除「A 文件条目消耗 B 文件 req_id」的跨文件串配。
                # 仅当精确匹配失败（条目未被分类为 keyword_growth 等）才回退到 title
                # 字符集 Jaccard 模糊匹配（低阈值最后手段）。
                entry_id = ""
                # 联调修复(B-2): 支持 YAML 列表项前缀 "- "（partial-extract 条目为 "  - temp_id: ..."）。
                # 原正则 ^\s*(?:temp_id|req_id) 不处理 "- " 前缀 → entry_id 恒空 → keyword_growth
                # 精确匹配路径全部失效 → Layer A 写回永不收敛。与 UNANCHORED_RE 的 (-?\s*) 模式对齐。
                _id_re = _re.compile(r'^\s*(?:-\s*)?(?:temp_id|req_id)\s*:\s*"?(.+?)"?\s*$')
                for j in range(max(0, i - 15), i):  # 向上扫描同条目的 temp_id/req_id 字段
                    _im = _id_re.match(file_lines[j])
                    if _im:
                        entry_id = _im.group(1).strip()
                        break

                best_match = None
                best_sim = 0.0
                short_src = (source_text or "")[:80]
                # 1) 精确 id 匹配（首选，同文件保证）
                if entry_id and entry_id in growth_map and entry_id not in matched_req_ids:
                    fp, score, kws, title = growth_map[entry_id]
                    best_match = (entry_id, fp, score, kws, title)
                    best_sim = 1.0
                # 2) 回退：title 字符集 Jaccard 模糊匹配（仅当精确失败）
                if best_match is None:
                    for req_id, (fp, score, kws, title) in growth_map.items():
                        if req_id in matched_req_ids:
                            continue
                        sim = _char_jaccard(short_src, title)
                        if sim > best_sim:
                            best_sim = sim
                            best_match = (req_id, fp, score, kws, title)

                if best_match and best_sim >= 0.34:
                    req_id, matched_fp, score, matched_kws, title = best_match
                    file_lines[i] = prefix + 'fingerprint: ' + matched_fp

                    kw_str = ', '.join(matched_kws[:5])
                    log_line = prefix + '# _anchor_log: auto-matched by keyword growth (score=' + str(round(score, 2)) + ', via_classified)'
                    file_lines.insert(i + 1, log_line)

                    updated_count += 1
                    modified = True
                    matched_req_ids.add(req_id)
                    details.append({
                        "file": pf.name,
                        "req_id": req_id,
                        "title": title[:80],
                        "matched_fp": matched_fp,
                        "score": round(score, 2),
                    })
                else:
                    # V1.3: Layer B/C 条目 → 注入 suggested_domain 供 generate 路由
                    bc_matched = None
                    best_bc_sim = 0.0
                    for req_id, (domain, cls, title) in layer_bc_map.items():
                        if req_id in matched_req_ids:
                            continue
                        sim = _char_jaccard(short_src, title)
                        if sim > best_bc_sim:
                            best_bc_sim = sim
                            bc_matched = (req_id, domain, cls, title)

                    if bc_matched and best_bc_sim >= 0.25:
                        req_id, domain, cls, title = bc_matched
                        indent = prefix if prefix else "  "
                        # 先移除该条目下已注入的 _anchor_* 行（避免重复注入）
                        k = i + 1
                        while k < len(file_lines) and k < i + 5:
                            nl = file_lines[k]
                            if nl.strip().startswith('_anchor_classification:') or nl.strip().startswith('_anchor_suggested_domain:'):
                                del file_lines[k]
                                continue
                            k += 1
                        file_lines.insert(i + 1, indent + '_anchor_classification: ' + cls)
                        file_lines.insert(i + 2, indent + '_anchor_suggested_domain: ' + domain)
                        modified = True
                        matched_req_ids.add(req_id)
                    remaining += 1

                i += 1
            i += 1

        if modified:
            pf.write_text('\n'.join(file_lines), encoding='utf-8')
            updated_files.append(pf.name)

    return {
        "updated_count": updated_count,
        "updated_files": updated_files,
        "remaining_unanchored": remaining,
        "details": details,
    }


# ── V1.2.1: Leaf Proposal 确认写入 ──────────────────────────────────────────

def apply_leaf_confirmation(
    proposal_path: str,
    fp_tree_path: str,
    fp_index_path: str,
    overlay_path: str = "",
) -> dict:
    """解析人工确认后的 leaf-proposal 文件，将新 LEAF 写入指纹树 YAML。

    Args:
        proposal_path: leaf-proposal-*.md 路径
        fp_tree_path: tbox-anchor-template.yaml 路径
        fp_index_path: fp_index.json 路径（写入后重建）

    Returns:
        {success: bool, fingerprint: str, domain: str, message: str}
    """
    # R1-5(2026-08-12): overlay 写侧 — 读源(overlay 累积或 base 首次) + 写 overlay，base 不变
    import os as _os5
    if overlay_path:
        read_path = overlay_path if _os5.path.exists(overlay_path) else fp_tree_path
        write_path = overlay_path
    else:
        read_path = write_path = fp_tree_path
    import re as _re

    with open(proposal_path, 'r', encoding='utf-8') as f:
        content = f.read()

    # 解析确认项表格
    fp_match = _re.search(r'\|\s*确认 fingerprint\s*\|\s*`?([FPHMTR]:[A-Z][A-Z0-9_]*(-[A-Z0-9_]+){2,})`?\s*\|', content)
    if not fp_match:
        return {"success": False, "fingerprint": "", "domain": "", "message": "未找到确认 fingerprint（请填写确认项表格中的 fingerprint 字段）"}

    confirmed_fp = fp_match.group(1)

    name_match = _re.search(r'\|\s*确认 name\s*\|\s*(.+?)\s*\|', content)
    confirmed_name = name_match.group(1).strip() if name_match else ""

    mandatory_match = _re.search(r'\|\s*manda?tory\s*\|\s*(true|false)\s*\|', content, _re.IGNORECASE)
    confirmed_mandatory = mandatory_match.group(1).lower() == 'true' if mandatory_match else False

    # 解析 fingerprint 获取 domain 和 sub-domain
    parts = confirmed_fp.split(':')
    if len(parts) != 2:
        return {"success": False, "fingerprint": confirmed_fp, "domain": "", "message": f"fingerprint 格式非法: {confirmed_fp}"}
    type_code = parts[0]
    fp_segments = parts[1].split('-')
    if len(fp_segments) < 3:
        return {"success": False, "fingerprint": confirmed_fp, "domain": "", "message": f"fingerprint 段数不足 (需 >=3): {confirmed_fp}"}
    domain_code = fp_segments[0]
    sub_code = fp_segments[1]
    leaf_code = fp_segments[2]

    # 提取 keywords
    kw_section = _re.search(r'##+\s*建议 keywords\s*\n+(.*?)(?:\n##+\s|\n---\s|\Z)', content, _re.DOTALL)
    keywords = []
    if kw_section:
        for kw_line in kw_section.group(1).strip().split('\n'):
            kw = kw_line.strip().lstrip('- ').strip()
            if kw and not kw.startswith('#'):
                keywords.append(kw)

    # 提取原始标题作为 LEAF name 回退
    title_match = _re.search(r'## LEAF-\d+:\s*(.+?)\s*$', content, _re.MULTILINE)
    leaf_title = title_match.group(1).strip() if title_match else leaf_code

    # 校验 fingerprint 格式（阶段1 整改 D3: 严格三段，与 anchor-worker 统一）
    _FP_CLEAN = _re.compile(r'^[FPHMTR]:[A-Z0-9]{2,12}-[A-Z0-9]{2,20}-[A-Z0-9]{3,20}$')
    if not _FP_CLEAN.match(confirmed_fp):
        return {"success": False, "fingerprint": confirmed_fp, "domain": domain_code, "message": f"fingerprint 格式不合法 (需匹配 {_FP_CLEAN.pattern})"}

    # 读取 YAML 模板（R1-5: 读 overlay 累积或 base 首次）
    with open(read_path, 'r', encoding='utf-8') as f:
        yaml_lines = f.read().split('\n')

    # 定位目标 domain
    domain_pattern = _re.compile(rf'^(\s*){domain_code}:\s*$')
    domain_line = None
    domain_indent = 0
    for i, line in enumerate(yaml_lines):
        m = domain_pattern.match(line.rstrip())
        if m:
            # 检查这行是 domain code 而不是 sub-domain code
            # domain code 的上一级是 type section
            prev_indent = len(line) - len(line.lstrip())
            if prev_indent <= 6:  # domain 通常在 4-6 缩进
                domain_line = i
                domain_indent = prev_indent
                break

    if domain_line is None:
        return {"success": False, "fingerprint": confirmed_fp, "domain": domain_code, "message": f"在 YAML 模板中未找到 domain: {domain_code}"}

    # 在 domain 下找到最后一个 sub-domain 或 LEAF 的末尾，插入新 LEAF
    insert_line = None
    for j in range(domain_line + 1, min(domain_line + 500, len(yaml_lines))):
        stripped = yaml_lines[j].rstrip()
        line_indent = len(yaml_lines[j]) - len(yaml_lines[j].lstrip())
        # 遇到同缩进或更浅的非空行（可能是下一个 domain），在此插入
        if stripped and line_indent <= domain_indent + 2 and not stripped.startswith('#'):
            insert_line = j
            break

    if insert_line is None:
        insert_line = len(yaml_lines)

    # 构建新 LEAF YAML 块
    leaf_indent = ' ' * (domain_indent + 4)
    kw_indent = ' ' * (domain_indent + 6)
    name = confirmed_name or leaf_title

    leaf_block = [
        f'{leaf_indent}{name}:',
        f'{leaf_indent}  code: {leaf_code}',
        f'{leaf_indent}  fingerprint: {confirmed_fp}',
        f'{leaf_indent}  name: {name}',
        f'{leaf_indent}  keywords:',
    ]
    for kw in (keywords or [leaf_code, name]):
        if kw.strip():
            leaf_block.append(f'{kw_indent}- {kw.strip()}')
    # N6 修复(2026-08-08): tags 写前过 codebook。
    # 优先取提案确认表 tags (action/target/channel) 行（人工可填合法值）；留空用域默认占位；
    # 填了非法值则拒绝返回失败（不写脏 tags 污染指纹树）。
    _tags_row = {}
    for _k in ("action", "target", "channel"):
        _m = _re.search(rf'\|\s*tags \({_k}\)\s*\|\s*(.*?)\s*\|', content)
        _tags_row[_k] = _m.group(1).strip() if _m else ""
    try:
        _cb = _load_tag_codebook_values()
        _coerced = _coerce_tags(_tags_row, domain_code, _cb, reject_invalid=True)
    except ValueError as _tagerr:
        return {"success": False, "fingerprint": confirmed_fp, "domain": domain_code,
                "message": f"tags 值域校验失败（可在提案表 tags 行填 codebook 合法值或留空用默认）: {_tagerr}"}
    leaf_block.append(f'{leaf_indent}  tags:')
    leaf_block.append(f'{kw_indent}action: {_coerced["action"]}')
    leaf_block.append(f'{kw_indent}target: {_coerced["target"]}')
    leaf_block.append(f'{kw_indent}channel: {_coerced["channel"]}')
    leaf_block.append(f'{leaf_indent}  mandatory: {str(confirmed_mandatory).lower()}')
    leaf_block.append(f'{leaf_indent}  slot_file: {type_code}/{domain_code}')
    leaf_block.append(f'{leaf_indent}  slot_ref: {sub_code}-{leaf_code}')
    leaf_block.append(f'{leaf_indent}  _meta:')
    leaf_block.append(f'{kw_indent}source: auto-anchor --confirm-leafs')
    leaf_block.append('')

    # 插入
    for li, bline in enumerate(leaf_block):
        yaml_lines.insert(insert_line + li, bline)

    # 写回 YAML（R1-5: 写 overlay，base 不变）
    with open(write_path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(yaml_lines))

    # T-N1(2026-08-10): 确保 slot 文件存在（EQ-7 门控 + 条目 params 非空）
    try:
        _ensure_slot_file(fp_tree_path, type_code, domain_code,
                          f"{sub_code}-{leaf_code}", confirmed_fp, name)
    except Exception as _slerr:
        print(f"  [T-N1] slot 文件补建失败(不阻塞 LEAF 写入): {_slerr}")

    # 重建 fp_index（R1-6: 读 base+overlay，含新写入 overlay 的 leaf）
    import fp_tree as _fp_tree
    _ov = [overlay_path] if overlay_path else None
    _fp_tree.build_fp_index_file(fp_tree_path, fp_index_path, overlay_paths=_ov)

    return {
        "success": True,
        "fingerprint": confirmed_fp,
        "domain": domain_code,
        "name": name,
        "keywords": keywords,
        "mandatory": confirmed_mandatory,
        "message": f"LEAF {confirmed_fp} 已写入 {fp_tree_path}，fp_index 已重建",
    }
