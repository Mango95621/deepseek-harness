// extract_ue_from_mastergo.js — 递归扫描79 帧，提取含"触发/反应/状态/输入/按键/选择"等关键词的 TEXT/INSTANCE/FRAME 节点及其完整上下文
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

// 输入/输出路径一律经 CLI 参数提供（基线不内置机器路径）：
//   node mg_extract_ue.js <screen_frames.json> <screens 目录> <输出 ue_extract.json>
const [_frames, _src, _out] = process.argv.slice(2);
if (!_frames || !_src || !_out) {
  console.error('用法: node mg_extract_ue.js <screen_frames.json> <screens目录> <输出json>');
  process.exit(2);
}
const FRAMES = JSON.parse(fs.readFileSync(_frames, 'utf8'));
const SRC = _src;
const OUT = _out;

const KEYWORDS = /触发|反应|跳转|按下|松开|长按|条件|协议|状态|登录|输入|按键|选择|链路|交互|点按|轻触|点选|滑动|超速|告警|升级|恢复|异常|故障|倒计时|警告|失败|成功|注意|说明|即将|提示|密码|蓝牙|连接|配对|验证|默认|开启|关闭|密码输入|成功|关机|开机|解P|进入P|当\+键|自检|静默|复位|重试|跳页|翻页|操作|界面|动画|延时|延后|瞬间|弹出|弹窗/;

function safeId(id) { return String(id).replace(/[:]/g, '_'); }

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
  let page = null;
  for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (p.url().includes('/file/')) page = p;
  if (!page) { console.error('no file page'); process.exit(1); }

  const result = await page.evaluate(async (frames) => {
    const K = /触发|反应|跳转|按下|松开|长按|条件|协议|状态|登录|输入|按键|选择|链路|交互|点按|轻触|点选|滑动|超速|告警|升级|恢复|异常|故障|倒计时|警告|失败|成功|注意|说明|即将|提示|密码|蓝牙|连接|配对|验证|默认|开启|关闭|解P|进入P|自检|静默|复位|重试|跳页|翻页|延时|延后|瞬间|弹出|弹窗/;
    const out = {};
    for (const f of frames) {
      const frame = mg.getNodeById(f.id);
      if (!frame) continue;
      const hits = [];
      function walk(n, depth, path) {
        const nm = String(n.name || '');
        const p = path + '/' + nm.slice(0, 16);
        // 文本节点含关键词
        if (n.type === 'TEXT' && n.characters) {
          const txt = String(n.characters);
          if (K.test(txt)) {
            hits.push({
              kind: 'TEXT',
              text: txt,
              depth,
              x: Math.round(n.x || 0),
              y: Math.round(n.y || 0),
              w: Math.round(n.width || 0),
              h: Math.round(n.height || 0),
            });
          }
        }
        // INSTANCE/FRAME 节点名含关键词（如"状态切换"）
        if ((n.type === 'INSTANCE' || n.type === 'FRAME') && K.test(nm)) {
          hits.push({
            kind: n.type,
            name: nm,
            depth,
            x: Math.round(n.x || 0),
            y: Math.round(n.y || 0),
            w: Math.round(n.width || 0),
            h: Math.round(n.height || 0),
          });
        }
        for (const c of n.children || []) walk(c, depth + 1, p);
      }
      walk(frame, 0, '');
      out[f.id] = { name: f.name, hitCount: hits.length, hits };
    }
    return out;
  }, FRAMES.frames);

  // 写 JSON + 统计
  fs.writeFileSync(OUT, JSON.stringify(result, null, 1), 'utf8');

  let tot = 0, totScr = 0;
  for (const [fid, d] of Object.entries(result)) {
    if (d.hitCount > 0) { totScr++; tot += d.hitCount; }
  }
  console.log(`扫描 ${FRAMES.frames.length} 屏，含 ue 线索 ${totScr} 屏，共 ${tot} 条`);
  console.log('产物:', OUT);
  await browser.close().catch(() => {});
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
