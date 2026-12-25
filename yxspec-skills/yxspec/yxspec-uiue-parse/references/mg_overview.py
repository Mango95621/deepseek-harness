# ⚠ 已退役（2026-09-11）：产物不再生成 ui/_总览.html（用户裁决）。索引以 总览.md 为准。本脚本保留仅供历史参考，勿再调用。
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_overview.py — 生成 uiue/_总览.html（15 大屏 + 屏效果图缩略 + 对照图 + 明细链接）

用法:
  python mg_overview.py --src <uiue 目录>

输出:
  <src>/_总览.html   本地可打开的浏览页（相对路径，无需服务器）
"""
import argparse, html, io, json, os, re, sys

def clean(s):
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s or "unnamed")).strip() or "unnamed"

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    args = ap.parse_args()
    root = args.src

    bigscreens = []
    for bs in sorted(os.listdir(root)):
        bdir = os.path.join(root, bs)
        if not os.path.isdir(bdir) or not bs.strip(): continue
        if not any(os.path.isdir(os.path.join(bdir, s)) for s in os.listdir(bdir)): continue
        screens = []
        for s in sorted(os.listdir(bdir)):
            sp = os.path.join(bdir, s)
            if not os.path.isdir(sp): continue
            png = os.path.join(sp, "效果图.png")
            if not os.path.exists(png): continue   # 跳过 图标/ 等非屏子目录
            cmp = os.path.join(sp, "对照_组装vs真实.png")
            md = os.path.join(sp, f"{s}.md")
            screens.append({
                "name": s,
                "rel": f"{html.escape(bs)}/{html.escape(s)}",
                "has_png": os.path.exists(png),
                "has_cmp": os.path.exists(cmp),
                "has_md": os.path.exists(md),
                "img_count": len([f for f in os.listdir(os.path.join(sp, "图片")) if f.endswith(".png")]) if os.path.isdir(os.path.join(sp, "图片")) else 0,
                "icon_count": len([f for f in os.listdir(os.path.join(sp, "图标明细")) if f.endswith(".png")]) if os.path.isdir(os.path.join(sp, "图标明细")) else 0,
            })
        if screens:
            bigscreens.append({"name": bs, "screens": screens})

    total = sum(len(b["screens"]) for b in bigscreens)
    img_total = sum(s["img_count"] for b in bigscreens for s in b["screens"])
    icon_total = sum(s["icon_count"] for b in bigscreens for s in b["screens"])

    rows = []
    rows.append("""<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>uiue 大屏总览</title>
<style>
  body{font-family:'Microsoft YaHei',sans-serif;background:#111318;color:#e8e8e8;margin:0;padding:24px}
  h1{font-size:22px;margin:0 0 4px}h1 small{color:#888;font-weight:400;font-size:13px}
  .stat{color:#9aa;font-size:13px;margin-bottom:20px}
  .bs{margin-bottom:26px}
  .bs h2{font-size:16px;border-left:4px solid #4a7dff;padding-left:8px;margin:0 0 10px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
  .card{background:#1b1e26;border:1px solid #2a2e38;border-radius:8px;overflow:hidden}
  .card .thumb{position:relative;cursor:zoom-in}
  .card img{width:100%;display:block}
  .card .cmp{display:none}
  .card.zoom .thumb img.main{display:none}
  .card.zoom .thumb img.cmp{display:block}
  .card .meta{padding:8px 10px;font-size:12px}
  .card .name{font-weight:600;font-size:13px;margin-bottom:4px}
  .card .links a{color:#7aa2ff;text-decoration:none;margin-right:10px;font-size:12px}
  .card .links a:hover{text-decoration:underline}
  .tag{display:inline-block;background:#2a2e38;border-radius:3px;padding:0 5px;margin-left:6px;font-size:11px;color:#9aa}
  .zoomhint{color:#667;font-size:11px;margin-top:4px}
</style></head><body>
<h1>uiue 大屏总览 <small>MasterGo MCP 拉取 · 组装 vs 真实对照</small></h1>""")
    rows.append('<div class="stat">%d 大屏 · %d 屏 · %d 元素 PNG · %d 图标 PNG（点击缩略图切换 组装/对照）</div>'
                % (len(bigscreens), total, img_total, icon_total))

    for b in bigscreens:
        rows.append(f'<div class="bs"><h2>{html.escape(b["name"])}</h2><div class="grid">')
        for s in b["screens"]:
            rel = s["rel"]
            img = f'<img class="main" src="{rel}/效果图.png" loading="lazy" alt="{html.escape(s["name"])}">' if s["has_png"] else '<div style="height:60px;display:flex;align-items:center;justify-content:center;color:#667">无效果图</div>'
            cmp = f'<img class="cmp" src="{rel}/对照_组装vs真实.png" loading="lazy" alt="对照">' if s["has_cmp"] else ""
            md_link = f'<a href="{rel}/{clean(s["name"])}.md">屏.md</a>' if s["has_md"] else '<span style="color:#556">屏.md</span>'
            img_link = f'<a href="{rel}/图片/">图片({s["img_count"]})</a>' if s["img_count"] else '<span style="color:#556">图片</span>'
            ico_link = f'<a href="{rel}/图标明细/">图标({s["icon_count"]})</a>' if s["icon_count"] else '<span style="color:#556">图标</span>'
            cmp_link = f'<a href="{rel}/对照_组装vs真实.png" target="_blank">对照图</a>' if s["has_cmp"] else ""
            rows.append(f"""<div class="card"><div class="thumb">{img}{cmp}</div>
<div class="meta"><div class="name">{html.escape(s["name"])}</div>
<div class="links">{md_link} {img_link} {ico_link} {cmp_link}</div>
<div class="zoomhint">点击缩略图: 组装 ↔ 组装vs真实对照</div></div></div>""")
        rows.append("</div></div>")

    rows.append("""<script>
  document.querySelectorAll('.card .thumb').forEach(t => {
    t.addEventListener('click', () => { const c = t.parentElement; c.classList.toggle('zoom'); });
  });
</script></body></html>""")

    out = os.path.join(root, "_总览.html")
    io.open(out, "w", encoding="utf-8").write("\n".join(rows))
    print(f"[mg_overview] {len(bigscreens)} 大屏 / {total} 屏 -> {out}")
    sys.exit(0)

if __name__ == "__main__":
    main()
