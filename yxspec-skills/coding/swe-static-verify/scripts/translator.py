"""HTML 报告中文翻译

接受 --html-dir（源 HTML 目录）和 --output-dir（输出目录），
直接操作指定目录，无自动子目录推导逻辑。
"""
import argparse
import csv
import os
import pathlib
import re
import shutil

CONFIGS_DIR = pathlib.Path(__file__).parent.parent / 'configs'


class ReportTranslator:
    def __init__(self, html_dir, output_dir, misra_csv_path=None):
        self.html_dir = pathlib.Path(html_dir)
        self.output_dir = pathlib.Path(output_dir)
        self.misra_csv_path = misra_csv_path or str(CONFIGS_DIR / 'misra.csv')
        self.misra_dict = {}
        self.replacements = {
            'invalidscanf': '无效的scanf',
            'normalCheckLevelMaxBranches': '普通检查级别最大分支',
            'total': '总计',
            'unsignedLessThanZero': '无符号小于零',
            'syntaxError': '语法错误',
            'badBitmaskCheck': '坏位掩码校验',
            'missingInclude': '缺少头文件',
            'knownConditionTrueFalse': '已知条件为真或假',
            'duplicateConditionalAssign': '重复的条件赋值',
            'nullPointerRedundantCheck': '无用的空指针检查',
            'checkersReport': '检查报告',
            'misra-config': 'misra-配置',
            'missingIncludeSystem': '缺少系统头文件',
            'variableScope': '变量作用域',
            'unreadVariable': '未读变量',
            'redundantAssignment': '冗余分配',
            'bufferAccessOutOfBounds': '缓冲区访问越界',
            'constParameterPointer': 'const形参指针',
            'constVariablePointer': 'const变量指针',
            'constParameterCallback': 'const参数回调',
            'shadowFunction': '影子函数',
            'shadowVariable': '影子变量',
            'missingReturn': '缺失返回值',
            'invalidPrintfArgType_sint': '无效的Printf格式化字符串类型',
            'invalidPrintfArgType_uint': '无效的Printf格式化字符串类型',
            'invalidScanfArgType_int': '无效的scanf格式化字符串类型',
            'compareValueOutOfTypeRangeError': '比较值超出范围错误',
            'legacyUninitvar': '遗留未初始化的变量',
            'unusedStructMember': '未使用的结构体成员',
            'unusedLabel': '未使用的标签',
            'arrayIndexOutOfBounds': '数组索引越界',
            'identicalConditionAfterEarlyExit': '提前退出后的状态相同',
            'selfAssignment': '自赋值',
            'unusedVariable': '未使用的变量',
            'toomanyconfigs': '配置过多',
            'constParameter': 'const参数',
            'constVariable': 'const变量',
            'nullPointer': '空指针',
            'multiCondition': '多重条件',
            'memleak': '内存泄漏',
        }

    def run(self):
        self.translation_report()

    def translation_report(self):
        from bs4 import BeautifulSoup, NavigableString

        src = self.html_dir
        dst = self.output_dir
        dst.mkdir(parents=True, exist_ok=True)

        print(f'源目录: {src}')
        print(f'输出目录: {dst}')

        # 加载 MISRA 规则翻译表
        with open(self.misra_csv_path, mode='r', encoding='utf-8') as csv_file:
            csv_reader = csv.reader(csv_file)
            for row in csv_reader:
                if row[2]:
                    self.misra_dict[row[1]] = '[' + row[2] + '] ' + row[6]
                else:
                    self.misra_dict[row[1]] = row[6]

        # 复制附属文件
        files_to_copy = ['style.css', 'stats.html', 'analysis.xml',
                         'h_filelist.txt', 'c_filelist.txt']
        for file_name in files_to_copy:
            source_file = src / file_name
            if source_file.exists():
                shutil.copy2(source_file, dst / file_name)
                print(f'复制: {file_name}')
            else:
                print(f'跳过（不存在）: {file_name}')

        # 收集待翻译的 HTML 文件（数字命名页面）
        matched_files = [
            f for f in os.listdir(src)
            if f.endswith('.html') and f not in ['index.html', 'stats.html']
        ]
        matched_files.sort(key=lambda f: int(f.replace('.html', '')) if f.replace('.html', '').isdigit() else 0)
        files_count = len(matched_files)

        # 翻译 index.html
        index_src = src / 'index.html'
        if index_src.exists():
            print(f'[1/{files_count + 1}] 转译 index.html')
            try:
                with open(index_src, 'r', encoding='utf-8') as f:
                    soup = BeautifulSoup(f, 'html.parser')
                    soup = self.translation_soup_index(soup)
                with open(dst / 'index.html', 'w', encoding='utf-8') as f:
                    f.write(str(soup))
            except Exception as e:
                print(f'  警告: index.html 转译失败: {e}')
        else:
            print('  警告: index.html 不存在，跳过')

        # 翻译各详细页面
        if not matched_files:
            print('没有找到数字命名的 HTML 文件')
        else:
            for index, filename in enumerate(matched_files):
                file_path = src / filename
                save_path = dst / filename
                print(f'[{index + 2}/{files_count + 1}] 转译 {filename}')
                try:
                    with open(file_path, 'r', encoding='utf-8') as f:
                        soup = BeautifulSoup(f, 'html.parser')
                        soup = self.translation_soup_other(soup)
                    with open(save_path, 'w', encoding='utf-8') as f:
                        f.write(str(soup))
                except Exception as e:
                    print(f'  警告: {filename} 转译失败: {e}')

        print('转译完成')

    def replace_strings(self, rule, message):
        replace = message
        if rule == '缺少头文件' and 'Include file:' in message and 'not found' in message:
            start = message.find('Include file:') + len('Include file:')
            end = message.find('not found')
            replace = f'没有找到头文件{message[start:end].strip()}！'

        elif rule == '已知条件为真或假':
            if 'Condition' in message and 'is always' in message:
                start1 = message.find('Condition') + len('Condition')
                end1 = message.find('is always')
                var = message[start1:end1].strip()
                if 'is always true' in message:
                    replace = f'条件{var}总是为真!'
                elif 'is always false' in message:
                    replace = f'条件{var}总是为假!'
            elif 'The comparison' in message and 'is always' in message:
                start1 = message.find('comparison') + len('comparison')
                end1 = message.find('is always')
                var = message[start1:end1].strip()
                if 'is always true' in message:
                    replace = f'比较{var}总是为真!'
                elif 'is always false' in message:
                    replace = f'比较{var}总是为假!'

        elif rule == '重复的条件赋值':
            if 'Assignment' in message and 'is redundant with condition' in message:
                start1 = message.find('Assignment') + len('Assignment')
                end1 = message.find('is redundant with condition')
                var1 = message[start1:end1].strip()
                start2 = message.find('is redundant with condition') + len('is redundant with condition')
                end2 = message.find("'.")
                replace = f'赋值{var1}在条件{message[start2:end2].strip()}中是冗余的'

        elif rule == '无用的空指针检查':
            if 'Either the condition' in message and 'is possible null pointer' in message:
                start = message.find('the condition') + len('the condition')
                end = message.find('is redundant or')
                replace = f'条件{message[start:end].strip()}是多余的，或者可能存在空指针解引用'

        elif rule == '检查报告' and 'Active checkers:' in message and '(use' in message:
            start = message.find('Active checkers:') + len('Active checkers:')
            end = message.find('(use')
            replace = f'活动检查器:{message[start:end].strip()}(使用--checkers-report=<filename>查看详细信息)'

        elif rule == 'const参数' and 'Parameter' in message and 'can be declared' in message:
            start = message.find('Parameter') + len('Parameter')
            end = message.find('can be declared')
            replace = f'参数{message[start:end].strip()}可以声明为const数组'

        elif rule == 'const变量' and 'Variable' in message and 'can be declared' in message:
            start = message.find('Variable') + len('Variable')
            end = message.find('can be declared')
            replace = f'变量{message[start:end].strip()}可以声明为const变量'

        elif rule == 'misra-配置':
            if 'Variable' in message and 'is unknown' in message:
                start = message.find('Variable') + len('Variable')
                end = message.find('is unknown')
                replace = f'由于缺少配置,misra检查不完整,可能会出现假阴性结果！变量{message[start:end].strip()}未知！'

        elif rule == '缺少系统头文件' and 'Include file:' in message and 'not found' in message:
            start = message.find('Include file:') + len('Include file:')
            end = message.find('not found')
            replace = f'没有找到头文件:{message[start:end].strip()}！请注意：Cppcheck不需要标准库头文件来获得正确的结果'

        elif rule == '变量作用域' and 'variable' in message and 'can' in message:
            start = message.find('variable') + len('variable')
            end = message.find('can')
            replace = f'变量{message[start:end].strip()}的作用域可以缩小'

        elif rule == '未使用的结构体成员':
            if 'struct member' in message and 'is never' in message:
                start = message.find('member') + len('member')
                end = message.find('is never')
                replace = f'从未使用的结构体成员{message[start:end].strip()}'
            elif 'union member' in message and 'is never' in message:
                start = message.find('member') + len('member')
                end = message.find('is never')
                replace = f'从未使用的联合成员{message[start:end].strip()}'

        elif rule == '未读变量' and 'Variable' in message and 'is' in message:
            start = message.find('Variable') + len('Variable')
            end = message.find('is')
            replace = f'变量{message[start:end].strip()}被赋了一个永远不会使用的值'

        elif rule == '自赋值' and 'assignment of' in message and 'to itself' in message:
            start = message.find('assignment of') + len('assignment of')
            end = message.find('to itself')
            replace = f'{message[start:end].strip()}对自身的冗余赋值。'

        elif rule == '比较值超出范围错误' and 'of type' in message and 'against value' in message:
            start1 = message.find('of type') + len('of type')
            end1 = message.find('against value')
            var1 = message[start1:end1].strip()
            start2 = message.find('against value') + len('against value')
            end2 = message.find('. Condition')
            replace = f'与值{message[start2:end2].strip()}比较{var1}类型的表达式,条件总是为假。'

        elif rule == '配置过多' and 'many' in message and 'only checks' in message:
            start1 = message.find('many') + len('many')
            end1 = message.find('configurations - ')
            var1 = message[start1:end1].strip()
            start2 = message.find('only checks') + len('only checks')
            end2 = message.find('configurations.')
            replace = f'{var1}配置太多,cppcheck只检查了其中的({message[start2:end2].strip()}),使用--force检查所有配置'

        elif rule == '无效的Printf格式化字符串类型' and 'in format' in message and 'argument type' in message:
            end = message.find('in format')
            var1 = message[:end].strip()
            start2 = message.find('requires') + len('requires')
            end2 = message.find('but the argument')
            var2 = message[start2:end2].strip()
            start3 = message.find("type is '") + len("type is '")
            end3 = message.find("'.")
            replace = f'{var1}在格式字符串需要{var2},但参数类型是{message[start3:end3].strip()}'

        elif rule == '冗余分配':
            if 'Variable' in message and 'is' in message:
                start = message.find('Variable') + len('Variable')
                end = message.find('is')
                replace = f'变量{message[start:end].strip()}在旧值被使用之前被重新赋值'
            elif 'is overwritten' in message:
                end = message.find('is')
                replace = f'{message[:end].strip()}被覆盖'

        elif rule == '空指针':
            if 'Null pointer dereference' in message:
                replace = '空指针解引用'
            elif 'Possible null pointer dereference' in message:
                replace = f'可能的空指针解引用:{message.split(":")[1].strip()}'

        elif rule == '遗留未初始化的变量':
            if ':' in message:
                replace = f'未初始化变量:{message.split(":")[1].strip()}'

        elif rule == '未使用的变量':
            if ':' in message:
                replace = f'未使用的变量:{message.split(":")[1].strip()}'

        elif rule == '缓冲区访问越界':
            if ':' in message:
                replace = f'缓冲区被越界访问:{message.split(":")[1].strip()}'
            elif 'Buffer overrun' in message:
                replace = '缓冲区溢出'

        elif rule == '影子函数':
            if 'Local variable' in message and 'shadows' in message:
                start = message.find('Local variable') + len('Local variable')
                end = message.find('shadows')
                replace = f'局部变量{message[start:end].strip()}遮蔽了外部函数'

        elif rule == '影子变量':
            if 'Local variable' in message and 'shadows' in message:
                start = message.find('Local variable') + len('Local variable')
                end = message.find('shadows')
                replace = f'局部变量{message[start:end].strip()}遮蔽了外部变量'

        elif rule == 'const形参指针' and 'Parameter' in message and 'can be declared' in message:
            start = message.find('Parameter') + len('Parameter')
            end = message.find('can be declared')
            replace = f'形参{message[start:end].strip()}可以声明为指向const的指针'

        elif rule == 'const变量指针' and 'Variable' in message and 'can be declared' in message:
            start = message.find('Variable') + len('Variable')
            end = message.find('can be declared')
            replace = f'变量{message[start:end].strip()}可以声明为指向const的指针'

        elif rule == 'const参数回调':
            if 'Parameter' in message and 'can be declared' in message and 'seems that' in message:
                start1 = message.find('Parameter') + len('Parameter')
                end1 = message.find('can be declared')
                var1 = message[start1:end1].strip()
                start2 = message.find('seems that') + len('seems that')
                end2 = message.find('is a callback')
                replace = f'形参{var1}可以声明为指向const的指针。然而,似乎{message[start2:end2].strip()}是一个回调函数'
            elif 'Parameter' in message and 'seems that' not in message:
                start1 = message.find('Parameter') + len('Parameter')
                end1 = message.find('can be declared')
                replace = f'形参{message[start1:end1].strip()}可以声明为指向const的指针'

        elif rule in self.misra_dict:
            replace = self.misra_dict[rule]

        elif rule[:11] == 'misra-c2012':
            replace = f'在提供的规则文本文件中没有规则{rule}的文本'

        else:
            if rule not in ('无效的scanf', '普通检查级别最大分支', '提前退出后的状态相同'):
                print(f'  未处理规则: {rule}')

        return replace

    def replace_footer(self, soup):
        from bs4 import NavigableString
        footer = soup.find('div', class_='footer')
        if not footer:
            return
        for p in footer.find_all('p'):
            p.clear()
        p_content = NavigableString('Created by Cppcheck Skill and Powered by Cppcheck (')
        footer.p.append(p_content)
        sourceforge_link = soup.new_tag('a', href='https://cppcheck.sourceforge.io')
        sourceforge_link.string = 'Sourceforge'
        footer.p.append(sourceforge_link)
        footer.p.append(')')

    def translation_soup_index(self, soup):
        from bs4 import NavigableString
        self.replace_footer(soup)
        h1_tag = soup.find('h1')
        if h1_tag and 'Cppcheck report' in h1_tag.get_text():
            h1_tag.string = h1_tag.get_text().replace('Cppcheck report', 'Cppcheck报告')
        for key, val in [('Defect ID', '缺陷ID'), ('Severity', '严重程度'), ('Message', '信息')]:
            tag = soup.find('th', string=key)
            if tag:
                tag.string = val
        for a_tag in soup.find_all('a', string='Statistics'):
            a_tag.string = '统计信息'
        for a_tag in soup.find_all('a', string='Defect summary'):
            a_tag.string = '缺陷总结'
        for td in soup.find_all('td'):
            td_content = td.get_text(strip=True)
            if td_content in self.replacements:
                td.string = self.replacements[td_content]
        for label in soup.find_all('label'):
            for i, content in enumerate(label.contents):
                if isinstance(content, NavigableString):
                    new_content = (content.replace('File: ', '文件: ')
                                   .replace('Filter: ', '过滤: ')
                                   .replace('Toggle all', '切换所有'))
                    label.contents[i].replace_with(new_content)
        for tr in soup.find_all('tr', class_=True):
            if len(tr.find_all('td')) >= 5:
                second_td = tr.find_all('td')[1]
                fifth_td = tr.find_all('td')[4]
                fifth_td.string = self.replace_strings(second_td.string, fifth_td.string)
        return soup

    def translation_soup_other(self, soup):
        from bs4 import NavigableString
        self.replace_footer(soup)
        h1_tag = soup.find('h1')
        if h1_tag and 'Cppcheck report' in h1_tag.get_text():
            h1_tag.string = h1_tag.get_text().replace('Cppcheck report', 'Cppcheck报告')
        for a_tag in soup.find_all('a', string='Defects:'):
            a_tag.string = '缺陷:'
        menu_div = soup.find('div', id='menu')
        line_counts = {}
        if menu_div:
            for link in menu_div.find_all('a'):
                content_with_line = link.get_text(strip=True)
                if ' ' in content_with_line:
                    content, line = content_with_line.rsplit(' ', 1)
                    line = line.strip()
                    new_content = self.replacements.get(content, content)
                    if new_content != content:
                        link.string = ' ' + new_content + ' ' + line
                    line_counts.setdefault(line, []).append(new_content)
        for line, contents in line_counts.items():
            td_code = soup.find('td', class_='code')
            if not td_code or not line.isdigit() or int(line) == 0:
                continue
            a_line_tag = td_code.find('a', attrs={'id': f'line-{line}', 'name': f'line-{line}'})
            if not a_line_tag:
                continue
            if len(contents) > 1:
                hll_span = a_line_tag.find_next('span', class_='hll')
                if hll_span:
                    error_spans = [s for s in hll_span.find_all('span', class_='error2')
                                   if not s.find_parent('div', class_='content')]
                    for idx, error_span in enumerate(error_spans):
                        error_info = re.sub(r'<[^>]+>', '', error_span.decode_contents()).strip()
                        if idx < len(contents):
                            error_span.string = '<---' + self.replace_strings(contents[idx], error_info)
            else:
                error_span = a_line_tag.find_next('span', class_='error2')
                if error_span:
                    error_info = re.sub(r'<[^>]+>', '', error_span.decode_contents()).strip()
                    error_span.string = '<---' + self.replace_strings(contents[0], error_info)
        return soup


def main():
    parser = argparse.ArgumentParser(description='Cppcheck HTML 报告中文翻译')
    parser.add_argument('--html-dir', required=True, help='英文 HTML 报告目录（round-N/html/）')
    parser.add_argument('--output-dir', required=True, help='中文报告输出目录（round-N/html_zh/）')
    parser.add_argument('--misra-csv', default='', help='misra.csv 路径（可选）')
    args = parser.parse_args()

    misra_csv = args.misra_csv or None
    translator = ReportTranslator(args.html_dir, args.output_dir, misra_csv)
    translator.run()


if __name__ == '__main__':
    main()
