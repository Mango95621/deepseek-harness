#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UF-20260914-006 (b) 修复回归：gen_rte_stub 「勿覆盖生成版」保护闩。

根因（判据本体 6 行，`:119-120` 旧文）：
    if ("RTW_HEADER_" in existing and STUB_MARK not in existing) and not force:
        return "skipped_generated"
`STUB_MARK not in existing` 是**全文子串**匹配 ⇒ 语义成了单向闩，且**任何一处提及**
该字面量都会把它重新打开。**09-11 的收尾版溯源注释块写了「移除原 GENERATED-STUB 标记」
——提及了字面量——于是该版从未真正受保护**（实测：把 HEAD~1 那版放回临时目录、跑不带
`--force` 的常规调用 → 返回 written）。保护因此依赖「谁都没提过这个字面量」这一
无人守护的约定，而**构建照样绿**。

修法（L5-c）：
  ① 判据由**子串**改**行级前缀**匹配（`^[ \\t]*/\\*\\s*<MARK>\\s*:`）；
  ② 新增**显式收尾标记行** `/* FINALIZED-GENERATED: <date> */`，与 STUB_MARK 语义分开；
  ③ **向后兼容**：无新标记的既有生成版仍返回 `skipped_generated`（判错会把已落地的
     生成版打回 stub）——本条有真实文件实测（见 commit message）。
另含 L5-d：`--force` 覆盖前备份 `.bak.<ts>` 并打印路径与将丢失行数。
"""

import sys

import pytest

import gen_rte_stub as G

HDR = '#ifndef RTW_HEADER_ASW_RTE_h_\n#define RTW_HEADER_ASW_RTE_h_\n\n#include "rtwtypes.h"\n'


def _stub_text(body="extern uint8_T LightCtrl_S_LightState_Dsc;"):
    """本生成器产出的 stub 形态（含标记**行**）。"""
    return (HDR + f"/* {G.STUB_MARK}: 契约冻结版（swe-coding-do-freeze 产出），"
            "生成代码落地后以生成版替换，勿手改 */\n\n" + body + "\n")


def _generated_text(note=""):
    """生成版形态：有 RTW_HEADER_、**无** stub 标记行。"""
    return HDR + note + "/* 生成版（mbd-dev-codegen 步骤 3.1 分支 (b) 收尾） */\n"


# ---------- is_generated_version：判据本体 ----------

def test_stub_with_marker_line_is_not_protected():
    assert G.is_generated_version(_stub_text()) is False


def test_generated_without_any_marker_is_protected():
    """向后兼容的核心：无标记行的既有生成版必须仍受保护。"""
    assert G.is_generated_version(_generated_text()) is True


def test_finalized_marker_line_is_protected():
    assert G.is_generated_version(HDR + f"/* {G.FINALIZED_MARK}: 2026-09-14 */\n") is True


def test_mention_in_prose_no_longer_flips_the_latch():
    """**本次回归关键**：注释块里「提一句」字面量，不得让保护失效。

    旧实现是子串匹配 ⇒ 下面这段（09-11 首版的真实形态）会让保护失效、返回 written。
    """
    note = ("/* 2026-09-11：移除原 stub 冻结标记（原字面量：GENERATED-STUB）——"
            "生成代码已落地，标记语义失效；\n"
            " * 历史上曾出现「就地改类型却保留该标记」的半成品态（UF-20260911-006）。 */\n")
    text = _generated_text(note)
    assert G.STUB_MARK in text          # 确实「提及了」字面量
    assert G.is_generated_version(text) is True   # 但不再翻转闩


def test_mention_without_colon_is_not_a_marker_line():
    assert G.is_generated_version(HDR + f"/* 说明：{G.STUB_MARK} 是什么 */\n") is True


def test_non_header_file_is_writable():
    # 注意：本串**不得**含 `RTW_HEADER_`（含它即满足旧判据的前半，会被判受保护）
    assert G.is_generated_version("随便一段文本，无该头的保护标记\n") is False


# ---------- write_rte_stub：三态 ----------

def test_write_generates_when_absent(tmp_path):
    p = tmp_path / "ASW_RTE.h"
    status, backup, lost = G.write_rte_stub(str(p), _stub_text())
    assert status == "written" and backup is None and lost == 0
    assert p.read_text(encoding="utf-8") == _stub_text()


def test_write_unchanged_when_identical(tmp_path):
    p = tmp_path / "ASW_RTE.h"
    p.write_text(_stub_text(), encoding="utf-8")
    assert G.write_rte_stub(str(p), _stub_text())[0] == "unchanged"


def test_write_skips_generated_version(tmp_path):
    p = tmp_path / "ASW_RTE.h"
    before = _generated_text("/* 手写溯源注释块 */\n")
    p.write_text(before, encoding="utf-8")
    assert G.write_rte_stub(str(p), _stub_text())[0] == "skipped_generated"
    assert p.read_text(encoding="utf-8") == before      # 逐字节未动


def test_write_overwrites_stub(tmp_path):
    p = tmp_path / "ASW_RTE.h"
    p.write_text(_stub_text("extern uint8_T Old;"), encoding="utf-8")
    status, backup, lost = G.write_rte_stub(str(p), _stub_text("extern uint8_T New;"))
    assert status == "written" and backup is None       # 非 --force 路径不留备份
    assert "New" in p.read_text(encoding="utf-8")


# ---------- L5-d：--force 备份 ----------

def test_force_backs_up_and_counts_lost_lines(tmp_path, capsys):
    p = tmp_path / "ASW_RTE.h"
    handwritten = _generated_text("/* 手写注释 A */\n/* 手写注释 B */\n")
    p.write_text(handwritten, encoding="utf-8")
    status, backup, lost = G.write_rte_stub(str(p), _stub_text(), force=True)
    assert status == "written"
    assert backup and backup.endswith(".bak." + backup.rsplit(".bak.", 1)[1])  # 含时间戳
    bak = G.Path(backup)
    assert bak.is_file() and bak.read_text(encoding="utf-8") == handwritten
    assert lost >= 2                                    # 至少那两行手写注释将丢失
    err = capsys.readouterr().err
    assert "备份" in err and str(lost) in err           # 留痕：打印路径 + 丢失行数


# ---------- --finalize：就地声明，不重渲染 ----------

def test_finalize_marks_without_touching_other_bytes(tmp_path):
    p = tmp_path / "ASW_RTE.h"
    # 模拟 bcm-10 复原的那份：生成版 + 手写溯源注释块
    body_note = ("/* RTE 总线头——**生成版**（收尾）\n"
                 " * 契约源：project/traceability/spawn/rte_contract.json\n"
                 " * ⚠️ 重出须知：本文件受保护，重出须显式 --force */\n")
    original = _generated_text(body_note)
    p.write_text(original, encoding="utf-8")
    status, _, _ = G.finalize_rte_stub(str(p))
    assert status == "finalized"
    after = p.read_text(encoding="utf-8")
    assert f"/* {G.FINALIZED_MARK}:" in after
    # 其余每一行都在（只多了一行标记，未重渲染）
    for line in original.splitlines():
        assert line in after
    assert len(after.splitlines()) == len(original.splitlines()) + 1


def test_finalize_is_idempotent(tmp_path):
    p = tmp_path / "ASW_RTE.h"
    p.write_text(_generated_text(), encoding="utf-8")
    assert G.finalize_rte_stub(str(p))[0] == "finalized"
    stamp = p.read_text(encoding="utf-8")
    assert G.finalize_rte_stub(str(p))[0] == "finalize_unchanged"
    assert p.read_text(encoding="utf-8") == stamp


def test_finalize_missing_file_raises(tmp_path):
    with pytest.raises(FileNotFoundError):
        G.finalize_rte_stub(str(tmp_path / "nope.h"))


def test_finalized_file_then_regular_call_skips(tmp_path):
    """收尾后的文件：常规调用必须 skipped_generated（与保护语义闭环）。"""
    p = tmp_path / "ASW_RTE.h"
    p.write_text(_generated_text(), encoding="utf-8")
    G.finalize_rte_stub(str(p))
    assert G.write_rte_stub(str(p), _stub_text())[0] == "skipped_generated"


# ---------- CLI 层 ----------

def test_cli_force_and_finalize_are_mutually_exclusive():
    with pytest.raises(SystemExit):
        G.main(["--force", "--finalize", "--out-dir", "x"])


def test_cli_generate_without_contract_errors(tmp_path, capsys):
    assert G.main(["--out-dir", str(tmp_path)]) == 2
    assert "--rte-contract" in capsys.readouterr().err


def test_cli_finalize_reports_json(tmp_path, capsys):
    p = tmp_path / "ASW_RTE.h"
    p.write_text(_generated_text(), encoding="utf-8")
    assert G.main(["--finalize", "--out-dir", str(tmp_path), "--json"]) == 0
    import json
    out = json.loads(capsys.readouterr().out)
    assert out["status"] == "finalized" and out["path"].endswith("ASW_RTE.h")


def test_cli_full_generate_writes_and_reports(tmp_path, capsys):
    contract = tmp_path / "c.json"
    contract.write_text('{"modules": [{"module": "light_ctrl", '
                        '"signals": [{"name": "X_Y", "ctype": "uint8"}], '
                        '"tasks": [{"period_ms": 10}]}]}', encoding="utf-8")
    assert G.main(["--rte-contract", str(contract), "--out-dir", str(tmp_path),
                   "--json"]) == 0
    import json
    out = json.loads(capsys.readouterr().out)
    assert out["status"] == "written" and out["signals"] == 1


def test_cli_still_accepts_legacy_single_string_status_consumers(tmp_path, capsys):
    """状态字符串取值与旧版一致（外部可能按字符串判）：written/unchanged/skipped_generated。"""
    contract = tmp_path / "c.json"
    contract.write_text('{"modules": [{"module": "m", "signals": [], "tasks": []}]}',
                        encoding="utf-8")
    assert G.main(["--rte-contract", str(contract), "--out-dir", str(tmp_path),
                   "--json"]) == 0
    import json
    assert json.loads(capsys.readouterr().out)["status"] == "written"
    assert G.main(["--rte-contract", str(contract), "--out-dir", str(tmp_path),
                   "--json"]) == 0
    import json as _j
    assert _j.loads(capsys.readouterr().out)["status"] == "unchanged"


assert sys.version_info >= (3, 8)
