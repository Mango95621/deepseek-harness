# 实测踩坑与处置（源 §5 收编）

> 本文件是 import-assets 步的规则型附件。现象 → 根因 → 处置逐条对应源 SKILL.md §5。

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| 页面打开是空的 | AI 改动未保存被放弃 | 重放建页 batch（素材还在，秒级恢复）；完成后提醒用户保存 |
| **WSL：MCP 连不上，stdout 刷 `[TemplateLoader]` / `[MicroPythonGenerator]` 后进程退出** | **WSL interop 不传 env，`ELECTRON_RUN_AS_NODE` 丢失 → 启成了 GUI Designer** | 用 `wsl-launch-mcp.sh` 启动器，或把 `WSLENV` 一并声明（见 `mcp-setup.md` §2） |
| WSL：`DESIGNER_BRIDGE_UNAVAILABLE` | Designer 未启动；或端口非 39001 | 启动 Designer，`check-env` / `--check` 复核 |
| WSL：`NOT_IN_WORKSPACE` 但工程明明开着 | 路径形态与 Designer 打开时的不一致（传了 `/mnt/...` 而 Designer 用的是 UNC，或反之） | 两端统一形态 |
| WSL：`AI_WORKSPACE_MISMATCH` | 混用了两种路径形态 | 同上 |
| `claude mcp list` 里 Connected 但会话里没有 `mcp__beken_*` 工具 | MCP 工具集在会话启动时载入，中途 `claude mcp add` 不热加载 | 重启客户端会话 |
| 切 `alibaba_puhuiti` 后 P/数字变怪字形 | 内置字体字符集不全 | 回退 `montserrat`；要原稿字形就走贴图或导自定义字体 |
| 自定义 TTF 拷进 `resources/fonts/` 不生效 | 字体列表是工作区配置，仅 Designer「素材→字体」UI 注册 | 让用户在 UI 导入；MCP 无接口 |
| `create_image_asset` 报尺寸不匹配 | PNG 实际尺寸 ≠ target | 先把 PNG 缩到 target 尺寸后重试 |
| 暂存工具报 resize 失败 | 源 PNG 不可读，或 manifest 的 `w`/`h` 非法 | 核对切图包 PNG 与 manifest `w`/`h` 后重跑 `yxspec_mastergo_staging_mastergo`（缩放由 sharp 内建完成；`resizeScript` 仅为 CLI 兼容保留） |
| @2x 图直接入库显示大一倍 | manifest 是 1x、PNG 是 2x | 一律先缩到 1x 再入库 |
| 合成差值偏大但坐标没错 | 半透明光晕叠底色差异 | 与官方渲染同底色比对；阈值内即可 |
| 重复素材占库 | 同内容图多页/多层出现 | 导入前像素哈希去重（stage-assets 步） |
| **本地修改被还原** | 技能装在 teamai 管理的 `.claude/skills/` / `.agents/skills/`（gitignore），被 `teamai pull` 覆盖 | 把启动脚本放 `~/.claude/skills/`，或回灌团队仓（见 `mcp-setup.md` §3） |
