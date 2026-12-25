// mg_icons_bs.js — 收集大屏级屏外独立图标（组件NN/命名图标，≤150px，不在任何屏内）
// 前置：MasterGo 文件在 CDP 9333 打开并登录
// 用法: node mg_icons_bs.js --frames <screen_frames.json> --out <大屏图标输出目录> [--cdp 9333]
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

function arg(name, dflt) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt; }
const FRAMES = arg('frames');
const OUT = arg('out');
const CDP = arg('cdp') || '9333';
if (!FRAMES || !OUT) { console.error('用法: node mg_icons_bs.js --frames <json> --out <dir>'); process.exit(2); }
function clean(s) { return String(s || 'unnamed').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'unnamed'; }

(async () => {
  const sf = JSON.parse(fs.readFileSync(FRAMES, 'utf8'));
  const frames = sf.frames || [];
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + CDP);
  const page = (await browser.contexts()[0].pages()).find(p => /\/file\//.test(p.url()));

  const result = await page.evaluate(async (frameIds) => {
    // 屏帧位置（画布绝对坐标）
    const screens = frameIds.map(id => {
      const n = mg.getNodeById(id);
      return n ? { id, x: n.x, y: n.y, w: n.width, h: n.height, name: n.name } : null;
    }).filter(Boolean);
    // 收集所有 ≤150px 的 INSTANCE/COMPONENT（组件NN/命名图标）
    const icons = [];
    function walk(n, inScreen) {
      const w = n.width || 0, h = n.height || 0;
      if (w > 150 || h > 150) { for (const c of n.children || []) walk(c, inScreen); return; }
      const nm = n.name || '';
      if ((/组件/.test(nm) || /icon/i.test(nm)) && w >= 50 && h >= 50) {
        // 该节点是否在某个屏帧内
        const absX = n.x, absY = n.y;  // 相对父；此处用近似（父容器相对其父）
        let inside = false, nearScreen = null, nearDist = Infinity;
        // 用节点绝对位置（累加父）判断屏内/最近屏
        const ancestors = [];
        let cur = n;
        while (cur.parent) { cur = cur.parent; ancestors.unshift(cur); }
        let ax = 0, ay = 0;
        for (const a of ancestors) { ax += a.x || 0; ay += a.y || 0; }
        ax += n.x || 0; ay += n.y || 0;
        for (const s of screens) {
          const sAbsX = s.x, sAbsY = s.y;
          if (ax >= sAbsX && ax < sAbsX + s.w && ay >= sAbsY && ay < sAbsY + s.h) { inside = true; break; }
          const d = Math.abs(ax - sAbsX) + Math.abs(ay - sAbsY);
          if (d < nearDist) { nearDist = d; nearScreen = s; }
        }
        if (!inside && nearScreen) {
          icons.push({ id: n.id, name: nm, type: n.type, w: Math.round(w), h: Math.round(h),
            absX: Math.round(ax), absY: Math.round(ay), nearId: nearScreen.id, nearName: nearScreen.name });
        }
      }
      for (const c of n.children || []) walk(c, inScreen);
    }
    for (const pg of mg.document.children || []) {
      for (const fr of pg.children || []) walk(fr, false);
    }
    // 去重（同名同尺寸）
    const seen = {};
    const uniq = icons.filter(i => { const k = i.name + '_' + i.w + 'x' + i.h; if (seen[k]) return false; seen[k] = 1; return true; });
    return { icons: uniq, screens };
  }, frames.map(f => f.id));

  // 按最近屏的 大屏 分组（用 screen_frames.json 的屏名前缀）
  const id2name = {};
  for (const f of frames) id2name[f.id] = f.name;
  const groups = {};
  for (const ic of result.icons) {
    const sname = id2name[ic.nearId] || '';
    const bs = sname.match(/^(\d{2})/);
    const bsKey = bs ? bs[1] + '大屏' : '未分组';
    (groups[bsKey] = groups[bsKey] || []).push(ic);
  }

  // 导出 + 写 图标说明.md
  const outRoot = path.join(OUT, 'icons_bs');
  fs.mkdirSync(outRoot, { recursive: true });
  for (const [bsKey, ics] of Object.entries(groups)) {
    const icoDir = path.join(outRoot, bsKey, '图片');
    fs.mkdirSync(icoDir, { recursive: true });
    const rows = [];
    let n = 0;
    for (const ic of ics) {
      const b64 = await page.evaluate(async (id) => {
        const node = mg.getNodeById(id);
        if (!node) return null;
        try { const bytes = await node.exportAsync({ format: 'PNG' }); let s = ''; const c = 0x8000;
          for (let i = 0; i < bytes.length; i += c) s += String.fromCharCode.apply(null, bytes.subarray(i, i + c)); return btoa(s); } catch (e) { return null; }
      }, ic.id);
      if (!b64) continue;
      n++;
      const fname = '图标_' + String(n).padStart(3, '0') + '_' + clean(ic.name) + '.png';
      fs.writeFileSync(path.join(icoDir, fname), Buffer.from(b64, 'base64'));
      rows.push(`| ${ic.name} | \`图片/${fname}\` | ${ic.w}x${ic.h} |`);
    }
    const doc = `# 【${bsKey}】· 非单屏图标\n\n> 大屏内除单屏之外、独立放在画布上的图标/组件（来源：MasterGo 图层）。\n> 元素图片均由 MasterGo 直接导出（exportAsync），未做任何修改。\n\n| 名称 | 图片 | 尺寸 |\n| --- | --- | --- |\n${rows.join('\n')}\n`;
    fs.writeFileSync(path.join(outRoot, bsKey, '图标说明.md'), doc, 'utf8');
    console.log(`[mg_icons_bs] ${bsKey}: ${rows.length} 图标`);
  }
  console.log(`[mg_icons_bs] 完成 ${Object.keys(groups).length} 个大屏分组`);
  await browser.close().catch(() => {});
  process.exit(0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
