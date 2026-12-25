#!/usr/bin/env python3
"""PC 日志关键词搜索 — 从日志文件搜索关键词，支持超时等待和增量搜索。

用法:
  pc_log_search.py --log-file <path> --keywords-file <path>
                   [--timeout <N>] [--seek-end] [--json]

退出码:
  0  全部关键词命中
  1  超时但部分命中
  2  进程已退出（crash 证据在日志中）
  3  日志无输出（silence）
"""

import argparse
import json
import os
import re
import sys
import time

# 共享崩溃签名模块（G1/S1/G2·G3 同源判定）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crash_signature  # noqa: E402

# Windows 默认 stdout/stderr 是 cp936，输出中文诊断会乱码甚至 UnicodeEncodeError
# （编排器因此拿不到结构化 verdict）。统一强制 UTF-8（params.yaml
# pc_platform.encoding_fix.method = stdout.reconfigure）。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


# 崩溃签名（CRASH_PATTERNS/_SOFT_PATTERNS/_NEGATION_HINTS/_line_at）
# 已收敛到 crash_signature.py（G1/S1/G2·G3 同源判定）。旧定义删除。


def classify_keyword(kw):
    """按词面特征自动分类主/次词。

    主词（primary）  — 运行时日志必定产生的 token：模块标签 [xxx]、源文件名 .c、日志消息片段
    次词（secondary）— 源码函数名，日志中不保证出现，仅作诊断参考
    """
    if kw.startswith("[") and "]" in kw:      # [mmi]
        return "primary"
    if kw.endswith(".c"):                      # mmi.c
        return "primary"
    if " " in kw and not (kw.startswith("") or kw.startswith("tl_")):  # "C25 disabled"
        return "primary"
    return "secondary"                         # mmi_init


def load_keywords(keywords_file):
    """加载关键词文件，每行一个，# 开头为注释。

    utf-8-sig：吃掉 BOM，否则首个关键词实际是 "﻿[style]…" 永不命中。
    errors="replace"：GBK 等非 UTF-8 关键词文件不再抛 UnicodeDecodeError
    （抛栈会让编排器拿不到结构化 verdict，只能当未知失败处理）。
    """
    if not os.path.exists(keywords_file):
        return []
    keywords = []
    with open(keywords_file, encoding="utf-8-sig", errors="replace") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#"):
                keywords.append(line)
    return keywords


def search_keywords(content, keywords):
    """搜索关键词，主词全部命中即 verdict=pass，次词仅诊断。

    返回:
        verdict: "pass" | "fail"
        primary:   {"matched": [...], "missing": [...]}
        secondary: {"matched": [...], "missing": [...]}
    """
    primary_kws   = [kw for kw in keywords if classify_keyword(kw) == "primary"]
    secondary_kws = [kw for kw in keywords if classify_keyword(kw) == "secondary"]

    def match_list(kw_list):
        matched, missing = [], []
        for kw in kw_list:
            pattern = re.escape(kw)
            m = re.search(pattern, content, re.IGNORECASE)
            if m:
                start = max(0, m.start() - 80)
                end = min(len(content), m.end() + 80)
                matched.append({"kw": kw, "line": content[:m.start()].count("\n") + 1,
                               "text": content[start:end].strip()})
            else:
                missing.append(kw)
        return matched, missing

    p_matched, p_missing = match_list(primary_kws)
    s_matched, s_missing = match_list(secondary_kws)

    return {
        "verdict": "pass" if not p_missing and primary_kws else "fail",
        "primary":   {"matched": p_matched, "missing": p_missing},
        "secondary": {"matched": s_matched, "missing": s_missing},
    }


def detect_crash(content):
    """检测日志中是否有 crash 证据。

    FATAL / panic 走 _SOFT_PATTERNS 否定上下文豁免：命中行若是
    "no fatal error" / "panic handler registered" 这类业务正常措辞，
    不计为崩溃证据（否则 G1 对健康进程误判 exit 2）。
    """
    evidence = crash_signature.scan_crash(content, tail_bytes=0)  # G1 全量扫描（共享判定）
    # 取日志最后 20 行
    last_lines = content.splitlines()[-20:] if content else []
    return evidence, last_lines


def make_empty_result(keywords):
    """构造空结果（日志文件不存在或为空时使用）。"""
    primary_kws   = [kw for kw in keywords if classify_keyword(kw) == "primary"]
    secondary_kws = [kw for kw in keywords if classify_keyword(kw) == "secondary"]
    return {
        "verdict": "fail",
        "primary":   {"matched": [], "missing": primary_kws},
        "secondary": {"matched": [], "missing": secondary_kws},
    }


def run_search(args):
    keywords = load_keywords(args.keywords_file)
    if not keywords:
        print(json.dumps({"status": "error", "reason": "关键词文件为空或不存在"}))
        return 2

    log_file = args.log_file
    timeout = args.timeout

    # seek-end 模式：从当前文件末尾开始搜索
    if args.seek_end:
        if os.path.exists(log_file):
            seek_pos = os.path.getsize(log_file)
        else:
            seek_pos = 0
    else:
        seek_pos = 0

    start_time = time.time()
    last_size = seek_pos if os.path.exists(log_file) else 0
    last_sr = make_empty_result(keywords)
    # 循环外预计算关键词分片（避免每轮重复 classify_keyword）
    primary_kws   = [kw for kw in keywords if classify_keyword(kw) == "primary"]
    secondary_kws = [kw for kw in keywords if classify_keyword(kw) == "secondary"]

    # 无 primary 词 = 判据缺失：verdict 恒 fail（空集守卫），但必须说清原因，
    # 否则调用方面对"关键词全命中却 fail"无从下手。classify_keyword 是词面
    # 启发式，函数名形态（mmi_init）一律归 secondary，VP 计划只给函数名时
    # 就会落到这里。
    no_primary_reason = None
    if not primary_kws:
        no_primary_reason = (
            "关键词全部被判为 secondary（无 primary 判据）：verdict 不可信。"
            " primary 词面特征见 classify_keyword()——[模块标签]、以 .c 结尾、"
            "或含空格的日志消息片段。请在 VP 计划中补充可判定的日志原文关键词。"
        )
        print(f"[pc_log_search] ⚠ {no_primary_reason}", file=sys.stderr)

    while True:
        elapsed = time.time() - start_time

        if not os.path.exists(log_file):
            if elapsed >= timeout:
                result = last_sr.copy()
                result.update({
                    "crash_evidence": [],
                    "silence_evidence": {"elapsed_s": round(elapsed, 1), "bytes_read": 0,
                                        "reason": "日志文件未创建"},
                    "elapsed_s": round(elapsed, 1),
                })
                if args.json:
                    print(json.dumps(result, ensure_ascii=False))
                return 3
            time.sleep(1)
            continue

        current_size = os.path.getsize(log_file)

        # M10 审查发现：日志轮转/截断时 current_size < last_size 且 last_size 单调不减
        # → 新内容被永久跳过。此处重置从头读。
        if current_size < last_size:
            last_size = 0

        if current_size > last_size:
            with open(log_file, "r", encoding="utf-8", errors="replace") as f:
                f.seek(last_size)
                new_content = f.read()
                # 用实际读取位置而非 getsize（getsize 与 read 之间文件增长会漏读/重复读）；
                # 必须在 with 块内取，文件关闭后 f.tell() 抛 ValueError
                last_size = f.tell()

            sr = search_keywords(new_content, keywords)
            # 合并增量结果：matched 跨块累加；missing 每轮从全量关键词重算
            # （覆盖式赋值会丢失跨块已命中词，导致多模块场景 verdict 恒 fail）
            last_sr["primary"]["matched"].extend(sr["primary"]["matched"])
            last_sr["secondary"]["matched"].extend(sr["secondary"]["matched"])
            primary_hit   = {m["kw"] for m in last_sr["primary"]["matched"]}
            secondary_hit = {m["kw"] for m in last_sr["secondary"]["matched"]}
            last_sr["primary"]["missing"]   = [kw for kw in primary_kws   if kw not in primary_hit]
            last_sr["secondary"]["missing"] = [kw for kw in secondary_kws if kw not in secondary_hit]
            # 与 search_keywords():96 同源判定——必须带 `and primary_kws` 空集守卫。
            # 缺守卫时：若所有关键词都被 classify_keyword 判为 secondary（函数名形态，
            # 如 mmi_init），primary 集为空 → missing 为空 → verdict 恒 pass，
            # G1 对任何进程无条件放行（空集恒真漏检）。
            last_sr["verdict"] = "pass" if (not last_sr["primary"]["missing"] and primary_kws) else "fail"

            if last_sr["verdict"] == "pass":
                # 早退前必须扫一次全量 crash 证据：关键词命中只说明"初始化到过这一步"，
                # 不代表之后没崩。缺这一步时「启动组关键词全中 + 随后段错误」会被判 pass。
                full_content = ""
                try:
                    with open(log_file, "r", encoding="utf-8", errors="replace") as f:
                        full_content = f.read()
                except OSError:
                    pass
                crash_evidence, last_lines = detect_crash(full_content)
                if crash_evidence:
                    result = last_sr.copy()
                    result["verdict"] = "fail"
                    result.update({
                        "crash_evidence": {"patterns": crash_evidence, "last_lines": last_lines},
                        "elapsed_s": round(elapsed, 1),
                    })
                    if args.json:
                        print(json.dumps(result, ensure_ascii=False))
                    return 2
                result = last_sr.copy()
                result.update({"crash_evidence": [], "elapsed_s": round(elapsed, 1)})
                if args.json:
                    print(json.dumps(result, ensure_ascii=False))
                return 0

        if elapsed >= timeout:
            full_content = ""
            if os.path.exists(log_file):
                with open(log_file, "r", encoding="utf-8", errors="replace") as f:
                    full_content = f.read()

            crash_evidence, last_lines = detect_crash(full_content)
            total_read = len(full_content)

            if crash_evidence:
                result = last_sr.copy()
                result.update({
                    "crash_evidence": {"patterns": crash_evidence, "last_lines": last_lines},
                    "elapsed_s": round(elapsed, 1),
                })
                if args.json:
                    print(json.dumps(result, ensure_ascii=False))
                return 2

            if total_read == 0:
                result = make_empty_result(keywords)
                result.update({
                    "crash_evidence": [],
                    "silence_evidence": {"elapsed_s": round(elapsed, 1), "bytes_read": 0,
                                        "reason": "日志文件为空"},
                    "elapsed_s": round(elapsed, 1),
                })
                if args.json:
                    print(json.dumps(result, ensure_ascii=False))
                return 3

            # 超时，部分命中
            result = last_sr.copy()
            result.update({"crash_evidence": [], "elapsed_s": round(elapsed, 1)})
            if no_primary_reason:
                result["no_primary_keywords"] = no_primary_reason
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            return 1

        time.sleep(1)

    return 0


def main():
    parser = argparse.ArgumentParser(description="PC 日志关键词搜索")
    parser.add_argument("--log-file", required=True, help="日志文件路径")
    parser.add_argument("--keywords-file", required=True, help="关键词列表文件")
    parser.add_argument("--timeout", type=int, default=30, help="最大等待时间（秒）")
    parser.add_argument("--seek-end", action="store_true",
                        help="从文件末尾开始搜索（增量模式）")
    parser.add_argument("--json", action="store_true", help="JSON 输出")
    args = parser.parse_args()
    return run_search(args)


if __name__ == "__main__":
    sys.exit(main())
