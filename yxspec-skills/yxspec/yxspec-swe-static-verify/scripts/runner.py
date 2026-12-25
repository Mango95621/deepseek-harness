"""跨平台 Cppcheck 静态分析扫描程序

支持 Windows（原生 cppcheck.exe）和 Linux/Ubuntu。
接受 --round-dir 参数，由调用方（SKILL.md）统一管理会话/轮次目录。
编码转换：非 UTF-8 源文件先复制转换到 .tmp 临时目录，执行结束后自动删除。
"""
import argparse
import json
import os
import pathlib
import platform
import shutil
import subprocess
import sys

SKILL_DIR = pathlib.Path(__file__).parent.parent
CONFIGS_DIR = SKILL_DIR / 'configs'
DEPS_DIR = SKILL_DIR / 'deps'
MISRA_TEMPLATE = CONFIGS_DIR / 'misra_template.json'
MISRA_RULES_TXT = CONFIGS_DIR / 'MISRA_C_2012.txt'


def get_cppcheck_binary():
    if platform.system() == 'Windows':
        candidates = [
            shutil.which('cppcheck'),
            r'C:\Program Files\Cppcheck\cppcheck.exe',
            r'C:\Program Files (x86)\Cppcheck\cppcheck.exe',
        ]
        for c in candidates:
            if c and os.path.exists(c):
                return c
        return 'cppcheck'
    return shutil.which('cppcheck') or '/usr/local/bin/cppcheck'


def get_misra_py():
    """查找 misra.py：优先 skill deps/，其次 cppcheck 安装目录，找不到则报错退出。"""
    # 优先：skill 自带 deps 目录（离线可用）
    bundled = DEPS_DIR / 'misra.py'
    if bundled.exists():
        return str(bundled.resolve())
    cppcheck_bin = get_cppcheck_binary()
    if os.path.exists(cppcheck_bin):
        cppcheck_dir = pathlib.Path(cppcheck_bin).parent
        candidates = [
            cppcheck_dir / 'addons' / 'misra.py',
            cppcheck_dir / 'misra.py',
            cppcheck_dir.parent / 'addons' / 'misra.py',
            cppcheck_dir.parent / 'share' / 'cppcheck' / 'addons' / 'misra.py',
        ]
        for c in candidates:
            if c.exists():
                return str(c.resolve())
    # 全局搜索
    found = shutil.which('misra.py')
    if found:
        return found
    print('错误: 未找到 misra.py（cppcheck MISRA addon）')
    print('  请确认 cppcheck 是否完整安装，addons 目录是否存在：')
    print('  Windows: C:\\Program Files\\Cppcheck\\addons\\misra.py')
    print('  Linux:   /usr/share/cppcheck/addons/misra.py')
    sys.exit(1)


def get_htmlreport_cmd():
    """查找 cppcheck-htmlreport：优先 skill deps/，其次 cppcheck 安装目录，找不到则报错退出。"""
    python = sys.executable
    # 优先：skill 自带 deps 目录（离线可用）
    bundled = DEPS_DIR / 'cppcheck-htmlreport'
    if bundled.exists():
        return [python, str(bundled.resolve())]
    cppcheck_bin = get_cppcheck_binary()
    candidates = []
    if os.path.exists(cppcheck_bin):
        cppcheck_dir = pathlib.Path(cppcheck_bin).parent
        candidates += [
            cppcheck_dir / 'htmlreport' / 'cppcheck-htmlreport',
            cppcheck_dir.parent / 'htmlreport' / 'cppcheck-htmlreport',
            cppcheck_dir.parent / 'share' / 'cppcheck' / 'htmlreport' / 'cppcheck-htmlreport',
        ]
    if platform.system() == 'Windows':
        candidates += [
            shutil.which('cppcheck-htmlreport'),
            r'C:\Program Files\Cppcheck\htmlreport\cppcheck-htmlreport',
            r'C:\Program Files (x86)\Cppcheck\htmlreport\cppcheck-htmlreport',
        ]
    else:
        candidates += [
            shutil.which('cppcheck-htmlreport'),
            '/usr/local/bin/cppcheck-htmlreport',
            '/usr/share/cppcheck/htmlreport/cppcheck-htmlreport',
        ]
    for c in candidates:
        if c and os.path.exists(str(c)):
            return [python, str(c)]
    print('错误: 未找到 cppcheck-htmlreport')
    print('  请确认 cppcheck 是否完整安装，htmlreport 目录是否存在：')
    print('  Windows: C:\\Program Files\\Cppcheck\\htmlreport\\')
    print('  Linux:   sudo apt install cppcheck  或  pip install cppcheck-htmlreport')
    sys.exit(1)


def _rmtree_safe(path):
    """Windows 安全删除目录树，处理只读文件。"""
    def _on_error(func, p, _exc):
        os.chmod(p, 0o777)
        func(p)
    shutil.rmtree(path, onerror=_on_error)


def convert_encoding(src_dirs, temp_dir):
    """检测并转换非 UTF-8 源文件到 temp 目录，返回 temp 下对应的目录列表。"""
    try:
        import chardet
        has_chardet = True
    except ImportError:
        has_chardet = False
        print('警告: chardet 未安装，将直接复制原始文件（建议: pip install chardet）')

    converted = copied = failed = total = 0
    output_dirs = []

    for src in src_dirs:
        src_path = pathlib.Path(src)
        dst_path = temp_dir / src_path.name
        dst_path.mkdir(parents=True, exist_ok=True)
        output_dirs.append(dst_path)

        for file in src_path.rglob('*'):
            if file.is_dir():
                continue
            if '.git' in file.parts:
                continue
            rel = file.relative_to(src_path)
            dst_file = dst_path / rel
            dst_file.parent.mkdir(parents=True, exist_ok=True)

            if file.suffix.lower() not in ('.c', '.cpp', '.h', '.hpp'):
                try:
                    shutil.copy2(file, dst_file)
                except Exception:
                    pass
                continue

            total += 1
            if not has_chardet:
                shutil.copy2(file, dst_file)
                copied += 1
                continue

            try:
                raw = file.read_bytes()
                detected = chardet.detect(raw)
                enc = (detected.get('encoding') or 'utf-8').lower().replace('-', '')
                if enc in ('utf8', 'utf8sig', 'ascii'):
                    shutil.copy2(file, dst_file)
                    copied += 1
                else:
                    text = raw.decode(detected['encoding'], errors='replace')
                    if text.startswith('﻿'):
                        text = text[1:]
                    dst_file.write_text(text, encoding='utf-8')
                    converted += 1
                    print(f'  转换: {file} ({detected["encoding"]} → UTF-8)')
            except Exception as e:
                print(f'  警告: 无法处理 {file}: {e}')
                shutil.copy2(file, dst_file)
                failed += 1

    print(f'编码转换: 共 {total} 个源文件，转换 {converted} 个，复制 {copied} 个，失败 {failed} 个')
    return output_dirs


def find_source_files(src_dirs):
    """递归查找 .c/.cpp 文件，收集包含 .h/.hpp 的目录。"""
    c_files = []
    h_dirs = set()
    for src in src_dirs:
        src_path = pathlib.Path(src)
        if not src_path.is_dir():
            print(f'警告: 目录 {src} 不存在，跳过')
            continue
        for ext in ('*.c', '*.cpp'):
            c_files.extend(src_path.rglob(ext))
        for ext in ('*.h', '*.hpp'):
            for f in src_path.rglob(ext):
                h_dirs.add(str(f.parent))
    return c_files, list(h_dirs)


def find_inc_dirs(inc_dirs):
    """收集额外头文件目录及其子目录。"""
    h_dirs = set()
    for inc in inc_dirs:
        inc_path = pathlib.Path(inc)
        if not inc_path.is_dir():
            print(f'警告: 头文件目录 {inc} 不存在，跳过')
            continue
        h_dirs.add(str(inc_path))
        for ext in ('*.h', '*.hpp'):
            for f in inc_path.rglob(ext):
                h_dirs.add(str(f.parent))
    return list(h_dirs)


def make_runtime_misra_json(round_dir):
    """从模板生成含绝对路径的运行时 misra.json，放在 round_dir 下。"""
    content = MISRA_TEMPLATE.read_text(encoding='utf-8')
    rules_path = str(MISRA_RULES_TXT.resolve()).replace('\\', '/')
    misra_py_path = get_misra_py().replace('\\', '/')
    content = content.replace('__MISRA_RULES_PATH__', rules_path)
    content = content.replace('__MISRA_PY_PATH__', misra_py_path)
    runtime_path = round_dir / 'misra_runtime.json'
    runtime_path.write_text(content, encoding='utf-8')
    print(f'misra.py 路径: {misra_py_path}')
    return runtime_path


def run_cppcheck(c_filelist, h_dirs, output_xml, addon_path):
    cppcheck = get_cppcheck_binary()
    include_args = []
    for hd in h_dirs:
        include_args.extend(['-I', hd])

    cmd = [
        cppcheck,
        '--force',
        f'--file-list={c_filelist}',
        *include_args,
        '--xml',
        '--enable=all,style,performance,portability,information',
        '--xml-version=2',
        '-j', '16',
        '--platform=unix32',
        '--check-level=exhaustive',
        f'--addon={addon_path}',
        '--suppress=missingInclude',
        '--suppress=missingIncludeSystem',
        '--suppress=unusedFunction',
        '--suppress=unusedStructMember',
        '--suppress=misra-config',
    ]

    print(f'cppcheck 路径: {cppcheck}')
    print(f'扫描命令（前5项）: {" ".join(str(c) for c in cmd[:5])} ...')
    env = os.environ.copy()
    # 确保 misra.py 所在目录的 cppcheckdata.py 可被 import
    misra_dir = str(pathlib.Path(get_misra_py()).parent.resolve())
    existing_pythonpath = env.get('PYTHONPATH', '')
    env['PYTHONPATH'] = f'{misra_dir}{os.pathsep}{existing_pythonpath}' if existing_pythonpath else misra_dir
    with open(output_xml, 'w', encoding='utf-8') as xmlout:
        result = subprocess.run(cmd, stderr=xmlout, text=True, encoding='utf-8', errors='replace', env=env)
    if result.returncode != 0:
        print(f'警告: cppcheck 退出码 {result.returncode}')
    return result.returncode


def run_htmlreport(output_xml, html_dir, title):
    cmd = get_htmlreport_cmd() + [
        f'--file={output_xml}',
        f'--title={title}',
        f'--report-dir={html_dir}',
        '--source-dir=.',
        '--source-encoding=UTF-8',
    ]
    print(f'htmlreport 命令: {" ".join(str(c) for c in cmd[:3])} ...')
    result = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace')
    if result.returncode != 0:
        print(f'警告: htmlreport 退出码 {result.returncode}')
        if result.stderr:
            print(result.stderr[:500])
    return result.returncode


def main():
    parser = argparse.ArgumentParser(description='Cppcheck 跨平台静态分析扫描')
    parser.add_argument('--src', required=True, help='源码目录，逗号分隔多个')
    parser.add_argument('--inc', default='', help='额外头文件目录，逗号分隔多个')
    parser.add_argument('--round-dir', required=True, help='本轮输出目录（由 SKILL.md 创建）')
    parser.add_argument('--title', default='CHECK REPORT', help='报告标题')
    args = parser.parse_args()

    src_dirs = [s.strip() for s in args.src.split(',') if s.strip()]
    inc_dirs = [s.strip() for s in args.inc.split(',') if s.strip()]
    round_dir = pathlib.Path(args.round_dir)
    round_dir.mkdir(parents=True, exist_ok=True)

    html_dir = round_dir / 'html'
    html_dir.mkdir(parents=True, exist_ok=True)

    analysis_xml = round_dir / 'analysis.xml'

    # 编码转换到临时目录（执行结束后自动删除）
    temp_dir = round_dir / '.tmp'
    if temp_dir.exists():
        print(f'清理旧临时目录: {temp_dir}')
        _rmtree_safe(temp_dir)
    temp_dir.mkdir(parents=True)

    try:
        print('\n=== 编码转换 ===')
        converted_src_dirs = convert_encoding(src_dirs, temp_dir)

        print('\n=== 查找源文件 ===')
        c_files, src_h_dirs = find_source_files(converted_src_dirs)
        inc_h_dirs = find_inc_dirs(inc_dirs)
        all_h_dirs = list(set(src_h_dirs + inc_h_dirs))
        print(f'找到 {len(c_files)} 个 .c/.cpp 文件，{len(all_h_dirs)} 个头文件目录')

        if not c_files:
            print('错误: 未找到任何 .c/.cpp 文件')
            sys.exit(1)

        # 写文件列表（放在 round_dir 根，便于追溯）
        c_filelist = round_dir / 'c_filelist.txt'
        c_filelist.write_text('\n'.join(str(f) for f in c_files) + '\n', encoding='utf-8')

        # 生成运行时 misra.json
        addon_path = make_runtime_misra_json(round_dir)

        print('\n=== 运行 cppcheck ===')
        run_cppcheck(c_filelist, all_h_dirs, analysis_xml, addon_path)

        print('\n=== 生成 HTML 报告 ===')
        run_htmlreport(analysis_xml, html_dir, args.title)

    finally:
        # 无论成功或失败，始终清理临时目录
        if temp_dir.exists():
            print(f'\n清理临时目录: {temp_dir}')
            _rmtree_safe(temp_dir)

    print('\n=== 完成 ===')
    print(f'HTML 报告: {html_dir / "index.html"}')
    print(f'原始 XML:  {analysis_xml}')
    # 供 SKILL.md 解析的标准输出行
    print(f'ROUND_DIR={round_dir}')
    print(f'ANALYSIS_XML={analysis_xml}')
    print(f'FILE_COUNT={len(c_files)}')


if __name__ == '__main__':
    main()
