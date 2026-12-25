#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cdp_browser.py — 以浏览器（Chrome / Edge）作为 MasterGo CDP 会话来源：启动 + 就绪检查。

什么时候用：MasterGo 桌面客户端与浏览器都可以作为 CDP 来源；客户端不可用/未登录/渲染卡死时用本脚本起一个独立浏览器会话。
⚠ 无论哪种来源，导出时页面必须可见（document.visibilityState=visible）：窗口被遮挡/最小化时渲染停摆，exportAsync 永不返回
（2026-10-23 实测：hidden 时整屏/背景图导出全部挂住，切前台后 ~200ms 即成功；mg_exportapi.js 已内置 bringToFront 与探针）。

做法：用**独立用户目录**启动（新版 Chrome 不允许在默认用户目录上开调试端口；也不碰用户日常浏览器的数据），
首次需在弹出的窗口里登录 MasterGo 一次，之后同一用户目录免登。本脚本不输入任何账号/验证码。

用法（workspace 根目录）：
  python3 cdp_browser.py --port 9334 --file-id 205960283432332        # 未开则启动并打开文件页；已开则只检查
  python3 cdp_browser.py --port 9334 --check                         # 只检查
退出码：0 = 文件编辑页就绪 / 3 = 浏览器已开但未登录或未打开文件页（按提示操作后重跑 --check）/
        2 = 找不到 Chrome/Edge 或启动失败
后续步一律带 `--cdp <port>`（gatecheck / credential / 枚举 / 拓扑 / 导出）。
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

CANDIDATES = {
    'chrome': [r'%ProgramFiles%\Google\Chrome\Application\chrome.exe',
               r'%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe',
               r'%LocalAppData%\Google\Chrome\Application\chrome.exe',
               '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'],
    'edge': [r'%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe',
             r'%ProgramFiles%\Microsoft\Edge\Application\msedge.exe',
             '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge'],
}


def find_browser(pref):
    order = [pref] if pref in CANDIDATES else ['chrome', 'edge']
    for name in order:
        for c in CANDIDATES[name]:
            p = os.path.expandvars(c)
            if os.path.isfile(p):
                return name, p
    return None, None


def pages(port):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/json/list', timeout=3) as r:
            return [p for p in json.loads(r.read().decode('utf-8', 'replace')) if p.get('type') == 'page']
    except (urllib.error.URLError, OSError, ValueError):
        return None


def status(port, file_id):
    ps = pages(port)
    if ps is None:
        return {'port_up': False}
    files = [p for p in ps if '/file/' in (p.get('url') or '') and (not file_id or file_id in p.get('url', ''))]
    # 已登录的编辑页标题形如「<文件名> - 设计文件」；未登录时标题只有「MasterGo」（停在注册/登录页）
    ready = [p for p in files if '设计文件' in (p.get('title') or '')]
    return {'port_up': True, 'file_pages': [(p.get('title'), p.get('url', '')[:100]) for p in files],
            'ready': bool(ready), 'other_pages': [p.get('url', '')[:80] for p in ps if p not in files]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9334)
    ap.add_argument('--file-id', default='')
    ap.add_argument('--url', default='', help='缺省 = https://mastergo.com/file/<file-id>')
    ap.add_argument('--profile', default=os.path.join(os.path.expanduser('~'), 'mg-cdp-profile'),
                    help='独立用户目录（首次登录后免登；放在仓外）')
    ap.add_argument('--browser', default='auto', choices=['auto', 'chrome', 'edge'])
    ap.add_argument('--check', action='store_true', help='只检查，不启动')
    ap.add_argument('--wait', type=int, default=20, help='启动后等端口就绪的秒数')
    a = ap.parse_args()

    st = status(a.port, a.file_id)
    launched = None
    if not st['port_up'] and not a.check:
        name, exe = find_browser(a.browser)
        if not exe:
            print(json.dumps({'ok': False, 'rc': 2, 'error': '找不到 Chrome / Edge'}, ensure_ascii=False))
            return 2
        url = a.url or (f'https://mastergo.com/file/{a.file_id}' if a.file_id else 'https://mastergo.com/files/home')
        args = [exe, f'--remote-debugging-port={a.port}', f'--user-data-dir={a.profile}', '--no-first-run', url]
        flags = (subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name == 'nt' else 0
        try:
            subprocess.Popen(args, creationflags=flags, close_fds=True,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as e:
            print(json.dumps({'ok': False, 'rc': 2, 'error': f'启动失败：{e}'}, ensure_ascii=False))
            return 2
        launched = {'browser': name, 'exe': exe, 'profile': a.profile, 'url': url}
        for _ in range(a.wait * 2):
            time.sleep(0.5)
            st = status(a.port, a.file_id)
            if st['port_up'] and st.get('file_pages'):
                break
        time.sleep(3)
        st = status(a.port, a.file_id)

    rc = 0 if st.get('ready') else (3 if st['port_up'] else 2)
    hint = ''
    if rc == 3:
        hint = ('浏览器已开但文件编辑页未就绪：在该调试窗口里点「在浏览器打开」→ 登录 MasterGo → 打开设计稿'
                f'（https://mastergo.com/file/{a.file_id or "<fileId>"}），画布加载后重跑 --check')
    elif rc == 2:
        hint = f'端口 {a.port} 未起：确认没有同端口的其它进程，或不带 --check 重跑以启动浏览器'
    print(json.dumps({'ok': rc == 0, 'rc': rc, 'port': a.port, 'launched': launched, **st, 'hint': hint},
                     ensure_ascii=False, indent=1))
    return rc


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass
    sys.exit(main())
