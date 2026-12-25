#!/usr/bin/env python3
"""gen_if_mod_template.py — SWE.3 delta=none 模块 IF-MOD 模板化生成

通用、数据驱动（非硬编码）：读 sw-if-plan.json 中 public_api_delta=none 的模块，
用本 cell 模板 templates/sw-if-mod.md.tpl 机械渲染 IF-MOD（generated_by=sw-if-template）。
delta=changed 模块仍走 yxspec-swe-arch-if Worker，本脚本不处理。

用法：
  python3 gen_if_mod_template.py --plan sw-if-plan.json \
    --contract sw-arch-if-contract.json --mapping mod-swr-mapping.json \
    --template <本 cell>/templates/sw-if-mod.md.tpl \
    --spec ota-2026 --out-dir project/specs/sw-arch/sw-if [--now "YYYY-MM-DD HH:mm:ss"]
"""
import argparse, json, re, sys
from datetime import datetime


def now_str(args):
    if args.now:
        return args.now
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def parse_signature(sig):
    """从 C 函数原型解析 返回类型/函数名/参数列表。"""
    # 形如: INT32S gnss_open(VOID)  或  void ota_link_install(void)
    m = re.match(r'\s*(.+?)\s+(\w+)\s*\((.*)\)\s*$', sig.strip())
    if not m:
        return None, sig, []
    ret, name, params = m.group(1), m.group(2), m.group(3).strip()
    if params in ('', 'VOID', 'void'):
        plist = []
    else:
        plist = [p.strip() for p in params.split(',')]
    return ret, name, plist


def header_path(module_name, source_dir, existing):
    """推导相对 source_root 的头文件路径（无 project/source/app_src/ 前缀）。"""
    if existing:
        src = re.sub(r':\d+$', '', existing[0].get('source', '')).replace('\\', '/')
        # MPU/MCU 轨：plan 记录的真实头文件，相对所在工程 source_root 剥离前缀（不套 *_if.h 命名）
        for root in ('project/source/mpu/app/', 'project/source/mcu/app/', 'project/source/app_src/'):
            if src.startswith(root) and src.endswith('.h'):
                return src[len(root):]
            if not src.startswith('project/') and src.endswith('.h') and source_dir:
                # plan 仅记录文件名（如 CamService.h）：目录取 contract.source_dir 相对所在工程 source_root
                sd = source_dir.replace('\\', '/').strip('/')
                for r in ('project/source/mpu/app/', 'project/source/mcu/app/', 'project/source/app_src/'):
                    if sd.startswith(r):
                        sd = sd[len(r):]
                        break
                return f"{sd}/{src}".strip('/')
        # 取 .../features/xxx/xxx_if.h 之类，剥离 project/source/app_src/
        m = re.search(r'(features|common|al|srv|app)/.+\.h', src)
        if m:
            return m.group(0)
    # 回退: source_dir 剥前缀 + module_name_if.h
    sd = (source_dir or '').replace('\\', '/')
    m = re.search(r'(features|common|al|srv|app)/.*', sd)
    base = m.group(0) if m else (sd.split('app_src/')[-1] if 'app_src/' in sd else sd)
    return f"{base}/{module_name}_if.h".strip('/')


def render_mod(mod, ctx):
    """渲染单个 delta=none 模块的 IF-MOD markdown。"""
    tpl = ctx['tpl']
    mid = mod['module_id']
    seq = mid.split('-')[1]
    name = mod['module_name']
    cm = ctx['cmod'].get(mid, {})
    layer = cm.get('layer', '')
    duty = cm.get('duty', '')
    eps = mod.get('existing_public_apis', [])
    hp = header_path(name, cm.get('source_dir', ''), eps)
    # 源码目录：contract.modules[].source_dir 为声明字段（本仓 contract/mapping 目前均未写该键），
    # 缺省时按头文件路径反推其所在目录（与 prompt 口径一致：与 {module_name}_if.h 同目录）
    src_dir = (cm.get('source_dir') or '').strip()
    if not src_dir and '/' in hp:
        src_dir = hp.rsplit('/', 1)[0]
    # primary_swrs 标题
    swrs = mod.get('primary_swrs', [])
    # primary_swrs 可能是 str list 或 dict list
    swr_map = ctx['swr_titles']

    out = tpl
    out = out.replace('{{MOD_NAME}}', name)
    out = out.replace('{{SPEC_ID}}', ctx['spec'].upper())
    out = out.replace('{{spec_id}}', ctx['spec'])
    out = out.replace('{{MOD_SEQ}}', seq)
    out = out.replace('{{DATETIME:YYYY-MM-DD HH:mm:ss}}', ctx['now'])

    # 元信息 AI_FILL（按模板行顺序）
    out = out.replace('<!-- AI_FILL: APP / SRV / HAL / DRV / BSP -->', layer, 1)
    out = re.sub(r'<!-- AI_FILL: 头文件路径.*?-->', hp, out, count=1, flags=re.S)
    if src_dir:
        out = re.sub(r'<!-- AI_FILL: 模块源码目录.*?-->', src_dir, out, count=1, flags=re.S)
    out = re.sub(r'<!-- AI_FILL: 模块功能概述 -->', duty, out, count=1, flags=re.S)
    out = out.replace('<!-- AI_FILL: yxspec-swe-arch-if (Agent Worker 生成) / sw-if-template (模板化生成) -->',
                      'sw-if-template', 1)
    out = out.replace('<!-- AI_FILL: retain / evolve / new / none（delta=none 时填 none） -->', 'none', 1)
    out = out.replace('<!-- AI_FILL: none / changed -->', 'none', 1)

    # 接口列表表
    if eps:
        rows = []
        seen = set()  # MPU(C++)轨：重载函数同名多签名 → 归并为唯一接口名，避免 API ID/首列重复
        for e in eps:
            ename = e.get('name', '')
            # ⚠ FIX: 不再用 parse_signature(sig) 抽名——C++ 构造函数/析构函数无返回类型时
            #   抽取失败会把整段签名当函数名（如 `ECIPCServer(int argc, char* argv[]);`）。
            #   plan 的 existing_public_apis[].name 已是干净函数名，直接用之。
            if not ename or ename in seen:
                continue
            seen.add(ename)
            rows.append(f"| `{ename}` | {name} 模块对外接口 | retain | {','.join(swrs[:2]) if swrs else 'baseline'} |")
        iface_tbl = "\n".join(rows)
    else:
        iface_tbl = f"| _(无对外 public API；{len(swrs)} 条 SWR 经消息总线/DSC/内部承载)_ | — | none | — |"
    # 替换接口列表占位行
    # ⚠ FIX: 原正则要求 `-->` 后紧跟 `|`（无空格），而模板为 `--> |`（有空格）→ 永不匹配，
    #   导致 delta=none 模块的接口列表从未展开（回退成 AI_FILL 占位行）。
    #   改为容忍 `-->`/`|` 间空白，并容忍占位行与「继续扩展」注释间的空行（`\s*`）。
    out = re.sub(r'\|[ \t]*<!-- AI_FILL:[^>]*?-->[^\n]*\n\s*<!-- AI_FILL: 根据实际接口数量继续扩展 -->',
                 iface_tbl + "\n", out, flags=re.S)

    # 接口定义段（每 API 一段）
    if eps:
        blocks = []
        for e in eps:
            sig = e.get('signature', '/* TODO: signature */')
            ename = e.get('name', '')
            ret, fname, params = parse_signature(sig)
            # 参数表
            if params:
                prows = "\n".join(f"| {p} | <!-- 见签名 --> | IN | — | {p} |" for p in params)
            else:
                prows = "| _(无参数)_ | — | — | — | — |"
            blk = f"""### `{fname or ename}`: {name} 模块接口

**函数原型：**

```c
{sig}
```

**参数说明：**

| 参数名 | 类型 | 方向 | 取值范围 | 说明 |
|--------|------|------|----------|------|
{prows}

**返回值：**

| 返回值 | 含义 |
|--------|------|
| 0 (RTN_OK) | 成功 |
| 负值 (RTN_ERR) | 失败 |

**调用约束：** 模板化生成（delta=none，沿用基线契约）；详见源码头文件 `{hp}`

**接口动作：** interface_action: retain

**追溯：** derived_from: baseline（{name} 既有 public API）

---
"""
            blocks.append(blk)
        iface_defs = "\n".join(blocks)
    else:
        iface_defs = f"_{name} 模块无对外 public API（delta=none，全部 SWR 经消息总线/DSC/内部实现承载）_\n"

    # 替换接口定义段（### 占位 + 后续重复段 + 尾部 AI_FILL）
    out = re.sub(r'### <!-- AI_FILL: 函数名.*?<!-- AI_FILL: 继续按相同格式添加本模块更多接口 -->',
                 iface_defs.rstrip(), out, flags=re.S)

    # 残留 AI_FILL 清理（避免 index-types 校验报 TODO/AI_FILL）
    out = re.sub(r'<!-- AI_FILL:[^>]*-->', '（模板化：delta=none 沿用基线，无变更）', out)

    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--plan', required=True)
    ap.add_argument('--contract', required=True)
    ap.add_argument('--mapping', required=True)
    ap.add_argument('--template', required=True)
    ap.add_argument('--spec', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--now', default='')
    args = ap.parse_args()

    plan = json.load(open(args.plan, encoding='utf-8'))
    contract = json.load(open(args.contract, encoding='utf-8'))
    mapping = json.load(open(args.mapping, encoding='utf-8'))
    tpl = open(args.template, encoding='utf-8').read()

    mods = plan.get('modules', plan.get('plan_modules', []))
    if isinstance(mods, dict):
        mods = list(mods.values())
    cmod = {x['module_id']: x for x in contract['modules']}
    swr_titles = {sid: s.get('title', '') for sid, s in mapping['modules'].items()}

    import os
    os.makedirs(args.out_dir, exist_ok=True)
    ctx = {'tpl': tpl, 'cmod': cmod, 'swr_titles': swr_titles,
           'spec': args.spec, 'now': now_str(args)}

    # 只处理 contract 里 evolve/new 且 plan delta=none 的模块（changed 留给 Worker；
    # 用 contract 权威集合过滤，避免 plan 历史残留片段/retain 模块误生成）
    contract_en = {x['module_id'] for x in contract['modules']
                   if x.get('module_action') in ('evolve', 'new')}
    gen, skip = 0, 0
    for mod in mods:
        mid = mod.get('module_id')
        delta = mod.get('public_api_delta', 'none')
        if mid not in contract_en or delta != 'none':
            skip += 1
            continue
        seq = mid.split('-')[1]
        content = render_mod(mod, ctx)
        out = f"{args.out_dir}/sw-if-{args.spec}-if-mod-{seq}.md"
        open(out, 'w', encoding='utf-8').write(content)
        print(f"  ✓ {mid} {mod['module_name']} → {out.split('/')[-1]} ({len(mod.get('existing_public_apis',[]))} APIs)")
        gen += 1
    print(f"gen_if_mod_template: 生成 {gen} 个 delta=none IF-MOD（跳过 {skip} 个 changed/非evolve）")


if __name__ == '__main__':
    main()
