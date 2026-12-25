#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — pat-link（uiue-parse A2 凭证校验）

源：SKILL.md §2 A2「用 AskUserQuestion 向用户同时索 PAT 与文件链接；FILE_ID 从 file/ 段解析；
PAT 立即写 .mg_token（gitignore，不进对话回显）；复用前必确认（≤24h）；试连拉元素树，失败立即报错」
+ §5 故障行（invite 号误用 / mg 未定义 / 多标签选页）+ §0.9（PAT 不复用 raw 旧 token）。

    python3 run.py --link <url> --token-file <path> --context <credentials.json> --cdp-port 9333 --json

rc=0 → 链接可解析 + 凭据文件非空 + CDP /file/ 页命中该 fileId，放行进入 scan-screens；
rc=2 → 链接不可用（无 file 段 / invite 号 / 空链接）或凭据文件缺失/空；
rc=3 → CDP 不可达 / 无 /file/ 页 / 页面 fileId 不匹配（未登录、未打开或选错标签）。

安全纪律：本脚本**从不读取或打印 PAT 值**——只判「文件存在且非空」，上下文只记事实与长度档；
PAT 由主 agent 在提问后直接写入 gitignored 凭据文件（不进终端、不进对话、不进 git）。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_LINK = 2
EXIT_CDP = 3

FILE_RE = re.compile(r"/file/(\d+)")
INVITE_RE = re.compile(r"files/invite-member/(\d+)")


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def parse_file_id(link: str) -> tuple[str, str]:
    """(file_id, 错误说明)。invite 号显式拒绝（源 §5：用错会报「获取文件key异常」）。"""
    s = (link or "").strip()
    if not s:
        return "", "链接为空"
    if INVITE_RE.search(s):
        return "", "链接是邀请号（files/invite-member/<数字>），非文件号——请给 mastergo.com/file/<fileId> 链接"
    m = FILE_RE.search(s)
    if not m:
        return "", "链接里找不到 file/<fileId> 段——请给文件本身的链接"
    return m.group(1), ""


def token_state(p: Path) -> tuple[bool, str]:
    """只判存在与长度档，绝不返回内容。"""
    if not p.is_file():
        return False, "凭据文件不存在"
    try:
        n = len(p.read_text(encoding="utf-8", errors="replace").strip())
    except OSError as e:
        return False, f"凭据文件不可读（{type(e).__name__}）"
    if n == 0:
        return False, "凭据文件为空"
    return True, ("短" if n < 40 else "正常档")


def probe_cdp(port: int, file_id: str) -> tuple[bool, str, list[str]]:
    url = f"http://127.0.0.1:{port}/json/list"
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except (urllib.error.URLError, OSError, ValueError) as e:
        return False, f"{url} 不可达（{type(e).__name__}: {e}）", []
    pages = [str(p.get("url") or "") for p in (data if isinstance(data, list) else [])
             if p.get("type") == "page"]
    hits = [u for u in pages if "/file/" in u]
    if not hits:
        return False, "无 /file/ 页（未打开文件页或未登录 → mg 未定义）", pages
    if file_id and not any(file_id in u for u in hits):
        return False, f"/file/ 页的 fileId 与链接不符（页 {hits[0][:90]}）", pages
    return True, "就绪", pages


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A2 凭证校验（PAT 值永不落盘进上下文）")
    ap.add_argument("--link", required=True, help="用户提供的 MasterGo 文件链接")
    ap.add_argument("--token-file", required=True, help="PAT 凭据文件（gitignored；本步只判非空）")
    ap.add_argument("--context", required=True, help="会话上下文输出 credentials.json")
    ap.add_argument("--cdp-port", required=True, type=int, help="CDP 调试端口")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    file_id, link_err = parse_file_id(a.link)
    tok_p = Path(a.token_file)
    tok_ok, tok_note = token_state(tok_p)
    cdp_ok, cdp_note, pages = (False, "未试连（链接或凭据未过）", [])
    if file_id and tok_ok:
        cdp_ok, cdp_note, pages = probe_cdp(a.cdp_port, file_id)

    fails = []
    if link_err:
        fails.append(("link", EXIT_LINK))
    if not tok_ok:
        fails.append(("token", EXIT_LINK))
    if fails == [] and not cdp_ok:
        fails.append(("cdp", EXIT_CDP))
    rc = fails[0][1] if fails else EXIT_OK

    payload = {
        "ok": not fails, "rc": rc, "failed": [k for k, _ in fails],
        "counts": {"checks": 3, "passed": 3 - len(fails), "cdp_pages": len(pages)},
        "detail": {
            "file_id": file_id, "link_sha_hint": (a.link or "")[:32], "link_error": link_err,
            "token_file": str(tok_p), "token_present": tok_ok, "token_len_class": tok_note,
            "cdp_port": a.cdp_port, "cdp_ok": cdp_ok, "cdp_note": cdp_note,
            "file_pages": [u[:120] for u in pages if "/file/" in u],
            "checked_at": _now(),
        },
    }
    ctx = Path(a.context)
    try:
        ctx.parent.mkdir(parents=True, exist_ok=True)
        ctx.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError as e:
        print(f"[credential] 上下文落盘失败 {ctx}: {e}", file=sys.stderr)
    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        for k, v in payload["detail"].items():
            print(f"[credential] {k}: {v}")
    if fails:
        why = {"link": link_err, "token": f"PAT 未就绪（{tok_note}）→ 向用户索取并写入 {tok_p}",
               "cdp": cdp_note}[fails[0][0]]
        print(f"[credential] 停步：{why}", file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main())
