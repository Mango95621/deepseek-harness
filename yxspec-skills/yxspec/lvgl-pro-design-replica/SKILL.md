---
name: lvgl-pro-design-replica
description: 把 uiue-parse 产物(效果图.png + 元素表.md + manifest.json + 切图)复现为 LVGL Pro XML 工程(screens/globals/subjects),相似页合并成 ONE screen 用 subject 局部切换,PC 模拟器截图与效果图对账;对账发现的元素表/切图事实错误经返修回路回填 parsed_ui_ue。 WSL2/Linux 环境。仅在用户显式调用时使用。
principle: '零臆造:坐标/尺寸/切图只取元素表真值;设计稿没画的组合不推广;切图倍率以元素表尺寸为唯一真值(yxspec_ui_design_normalize_slices 校正,禁止阈值猜测);同名异图必须显式状态命名;机器只建议(subject 合并方案),人工拍板后动手;refcheck 清零才导出;对账差异必须归因(代码错/设计稿错),设计稿错走返修回路。'
---

# lvgl-pro-design-replica · uiue-parse 产物 → LVGL Pro 工程(Linux 版)

> 十步骨架与其验证过的经验(常见坑/完成标准/量字模型)全量继承;本环境差异:WSL2/Linux 流程 +
> 官方 CLI 可用性分支 + 元素表真值校正 + 返修回路。

## 与上游版本的差异(本环境特有,其余照十步执行)

1. **平台 = WSL2/Linux**:上游的 `.ps1` 脚本(PowerShell)不可用——`simcap.ps1`/`wait_export.ps1`/
   `diffregions.ps1`/`bingrep.ps1` 用宿主工具等价物(见宿主 UI 设计工具与第 9 步);MinGW → 原生 GCC/SDL2。
2. **编辑器 = LVGL Pro Linux 版**(~/tools/lvgl-pro,`lvgl-pro-editor` 启动);导出两条路:
   - 有 license token(环境变量 `LVGL_CLI_TOKEN`):`lved-cli validate/generate` 全自动,**无需 Ctrl+B**;
   - 无 token:按上游模式请用户在编辑器按 **Ctrl+B**(热加载预览始终可用)。
3. **切图入库必须用 `yxspec_ui_design_normalize_slices`**(见铁律①),不用 `yxspec_ui_design_downscale_2x`
   (它假设统一 @2x;实测导出倍率混杂,见返修 R4)。
4. **返修回路(上游没有)**:对账归因为「元素表/切图事实错误」→ 登记
   `project/specs/parsed_ui_ue/返修/<域>/repair-log.md` → 人工确认后回填主树。


## 架构铁律(用户 2026-09-29 指定):主骨架 + qa 分层组件,禁止大杂烩 screens

**诉求:主骨架完全不变,只切换变化区域;目录像 parsed_ui_ue 一样按 qa_ 大仓分层,直观清晰。**

```
ui/
├── screens/
│   └── main_frame.xml          # 唯一主骨架:背景 + status_bar 组件 + media_tab 组件 + 变化区挂载点
├── components/
│   ├── status_bar.xml          # 骨架件:状态栏(常驻)
│   ├── media_tab.xml           # 骨架件:顶部音源/页签栏(常驻,UE 顶层切换的点击源)
│   ├── dock_bar.xml            # 骨架件:底部 dock(有 dock 的骨架用)
│   ├── README.md               # ASCII 目录 ↔ qa_中文名大仓 映射表
│   └── qa_<ascii域名>/         # 变化区域按大仓分层(对齐 parsed_ui_ue);**目录必须 ASCII**
│       ├── <屏名>.xml          # **每个设计屏(小仓)一个组件文件,逐屏不合并**
│       └── ...                 # 映射:qa_radio/qa_music/qa_video/qa_picture/qa_engineering/
│                               # qa_manual/qa_setting/qa_btphone/qa_home/qa_ac
└── globals.xml                 # subjects=UE 切换逻辑的权威定义(路由+屏内状态)
```

- **禁止**把多屏状态用 subjects 合并进一个 screen(那是"界面切换分法",违背骨架+区域诉求);
  每个设计屏 = 一个组件文件,切换 = 换显隐的组件。
- **UE 切换逻辑三层必须做进 XML**(依据=设计稿注释/澄清 B 区,不是可选):
  ① 顶层路由 subject(如 `media_source` 0=USB/1=蓝牙/2=收音机)驱动变化区域组件组显隐;
  ② 屏内状态 subject(如 `band`/`freq_list_empty`)驱动组件内部切换;
  ③ 点击源:顶部栏/底部栏/功能钮上放透明点击层(`subject_set_int_event`),跳转用组件显隐而非 screen_load。
- 组件语法:`components/x.xml` = `<component><view extends="lv_obj" ...>…</view></component>`;
  实例引用 `<x x= y=>` + 子元素 `<bind_flag_if_not_eq subject= flag="hidden" ref_value=>`;
  组件生成 `<x>_create(parent, props)`,props 经 `<api><prop>` 声明。
- 命名:组件文件名 = 交付屏名(qb_ 去前缀);同名状态图 _on/_off 见切图铁律②。
- **路径铁律(打样实证):LVGL Pro Ctrl+B 校验全部文件/文件夹路径只能含字母/数字/下划线,
  中文目录(qa_收音机 等)整批被拒——组件目录一律 ASCII 域名,README.md 放映射表。**
- 对账:render_preview/diffregions 按组件文件对照该屏效果图;main_frame 整体对账在终验。


## 切图铁律(打样实证 R2/R4,违反必翻车)

- **① 倍率**:导出切图 1x/2x 混杂(状态栏图标 120x120=2x,qt_bg 1024x600=1x 同域并存)。
  唯一正确做法:`yxspec_ui_design_normalize_slices { uiue: '<域>', out: '<images>' }` 以**元素表尺寸为真值**逐张校正;
  禁止 `if w>=160` 之类的阈值猜测。
- **② 同名异图**:`qt_radio_FM_btn` 等同名切图跨屏 md5 不同 = 状态语义(选中/未选中),
  必须 `_on/_off` 后缀显式命名并都登记 globals;同名同图只登记一份。
- **③ 文件名**:元素名带空格(`qt_radio_collected list_btn`)→ 下划线改名后才可登记 globals。
- **④ 文本 vs 切图**:元素表 `图片/None` 的 TEXT 元素(频率数字/频道值/时间)一律 label+样式,
  不从效果图抠图;数字 label 的 height 取 refcheck 报的行高(36 号→53,88 号→132),宽度取其字宽。

## 验证(Linux)

- **对账闭环铁律(用户 2026-09-29 指定):禁止"改一处→用户肉眼看→再改"的人肉循环。**
  每轮 XML 修改后必须自动走完整对账,清零才汇报:
  ```
  改 XML → yxspec_ui_design_refcheck → 导出(Ctrl+B 或 lved-cli generate)
    → cmake --build build/sim → 运行模拟器 → 截图(ImageMagick import -window 或 LVGL snapshot)
    → yxspec_ui_design_diffregions { base: '效果图.png', comp: '截图.png', out: 'diff.png' }
    → 差异归因:XML错改XML / 元素表错走返修 → 循环直到"no differences 或 仅预期差异(文字字形)"
  ```
  用户只看最终对账报告(差异清单+归因),不当传声筒。
  token 缺失时"导出"是唯一人工闸口(按 Ctrl+B),其余全自动;拿到 `LVGL_CLI_TOKEN` 后全链无人化。
- 静态:`yxspec_ui_design_refcheck { ui: '<ui目录>' }` ERROR 清零才导出,WARNING 逐条确认。
- 动态:模拟器 = `<工程>/ui/sim/`(SDL2),`cmake -B build/sim -S ui/sim && cmake --build build/sim`;
  截图用 ImageMagick `import -window <id>` 或 LVGL snapshot;与效果图跑
  `yxspec_ui_design_diffregions`(输出 bbox+热点网格)——差异只允许出现在有意修改区。
- AI 视觉预审(增量 D):截图+效果图喂多模态做差异分类,人只看 flagged 项。

## 教训库(执行前必读,双向同步)

`project/runtime/uiue-parse/lessons.md` = 三节点共享的踩坑规则库(XML 语法/切图/元素表陷阱)。
**本 skill 第 1 步(摸清环境)之前先通读它**;调试中踩到新坑(现象→根因→规则)**当场追加**,
不许只修不留痕。导出报错(refcheck 查不出)优先对照教训库 X 节,仍无解再用 bingrep 思路查 schema。

## 返修回路(即时回填,用户 2026-09-29 指定)

对账差异归因三选一:XML 错(改 XML)/编辑器行为(查 bingrep 等)/**元素表或切图事实错**。
事实错的处理**不攒批、不等确认——修好即回填**:
1. 登记返修条目 `project/specs/parsed_ui_ue/返修/<域>/repair-log.md`(元素id|问题|证据|修正值);
2. **同轮直接回填 parsed_ui_ue 主树**(元素表行内加 `[返修R#]` 标注,git 管历史);
3. repair-log 状态标 fixed。replica 读数优先级:返修版 > 原版。
(仅"影响面不明/需设计侧补图"的条目才保持 open 等人工,如缺切图。)
