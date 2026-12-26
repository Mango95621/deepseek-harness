# Designer MCP 配置与连通性（源 §0 / §2.1~§2.6 收编）

> 本文件是 import-assets 步的规则型附件：**首次使用**按此配置一次，之后每次开工只跑策略的 `check-env`。

---

## 0 运行环境矩阵（先读这节，源 §0）

Designer 是 **Windows 桌面应用**，其 MCP bridge **只监听 Windows 的 `127.0.0.1:39001`**（实测非 `0.0.0.0`）。这一条推导出全部平台差异：

> **MCP server 必须以「Windows 进程」身份运行。** 在 WSL 内跑 Node 连不上 bridge，唯一可行路径是 WSL 经 interop 拉起 Windows 的 `LVGL-UI-Designer.exe`（以 `ELECTRON_RUN_AS_NODE=1` 充当 Node 运行时），stdio 管道跨 WSL↔Windows，bridge 请求由 Windows 侧发出、在 Windows 侧解析 `127.0.0.1`。

| 平台 | MCP 客户端 | 支持状态 |
| --- | --- | --- |
| Windows 原生 | Claude Code / ZCode / Cursor / TRAE / TRAE CN | ✅ |
| **WSL** | **Claude Code（需 WSL 适配，见下）** | ✅ |
| WSL | WSL 内跑 Node 直连 bridge | ❌ 不可行 |
| 任意 | Designer 未启动 | ❌ 报 `DESIGNER_BRIDGE_UNAVAILABLE` |

**实测基线**（WSL + Claude Code，端到端全流程跑通）：切图 canvas 1024×600、47 层 → 素材 47→44 张（像素哈希去重 3 张）→ 44 张全部入库零失败 → 47 个 `add_component_tree` 一次 `batch_update`（8.7KB 载荷）成功率 47/47 → 合成差值 **1.292/255** 过门 → 截图目检逐元素一致。

---

## 1 定位 Designer 安装目录（源 §2.1）

安装目录形如 `<盘>:\lvgl_designer\lvgl_ui_designer_2.0.5\`，关键文件三个：

```
<安装目录>/LVGL-UI-Designer.exe                          # 主程序，兼作 MCP 运行时
<安装目录>/resources/mcp/lvgl-ui-designer-mcp.cjs        # MCP server 入口
<安装目录>/resources/ai-skill/beken-lvgl-ui-designer/    # 官方 skill 包（含 resize-image.py）
```

WSL 下同一目录是 `/mnt/<盘>/lvgl_designer/lvgl_ui_designer_2.0.5/`。**非默认路径**：设 `LVGL_DESIGNER_HOME` 显式指定（本策略 `check-env` 的 `designerHome` 等价，且它同时被 `check-env` 的官方 `resize-image.py` 诊断探测复用）。

```bash
# WSL
export LVGL_DESIGNER_HOME=/mnt/<盘>/lvgl_designer/lvgl_ui_designer_<版本>
# Windows
set LVGL_DESIGNER_HOME=F:\lvgl_designer\lvgl_ui_designer_2.0.5
```

---

## 2 配置 MCP（源 §2.2）

前提是 **Designer 正在运行**（`netstat -ano | findstr 39001` 应见 LISTENING）。三选一。

**A. Claude Code / WSL（推荐）** —— 用随 cell 自包含的 `{{%strategy.assets.launcher_wsl}}` 接管 interop 的环境变量传递，**不要把 `WSLENV` 交给客户端的 `env` 块去猜**：

```bash
claude mcp add -s user beken_lvgl_ui_designer -- bash <本 cell>/scripts/shell/wsl-launch-mcp.sh
```

**为什么不能照抄官方那份配置**（实测踩坑，勿回退）：WSL interop **默认不传递环境变量**。把 `ELECTRON_RUN_AS_NODE=1` 放在客户端 `env` 块里，它不会到达 Windows 进程，Electron 就以 **GUI 模式**启动——症状是 stdout 冒出 `[TemplateLoader] File watching enabled...` / `MicroPythonGenerator initialized` 然后进程自行退出，MCP 握手永远拿不到响应。必须把该变量**随 `WSLENV` 一起声明**：`WSLENV=ELECTRON_RUN_AS_NODE:LVGL_DESIGNER_BRIDGE` + `ELECTRON_RUN_AS_NODE=1` + `LVGL_DESIGNER_BRIDGE=http://127.0.0.1:39001`——**三个变量一个都不能少**。启动器已内置这一步（外加安装目录自动探测、路径转换、`cd` 到 Windows 盘避免 UNC 工作目录）。

> `args` 里的 cjs 路径要用 **Windows 形式**——interop 不保证翻译 `/mnt/...` 形式的 argv。
> `WSLENV` 的 flag 别乱加：`/u` 是 **Win→WSL** 方向，用在这里正好失效；`/w` 才是 WSL→Win；不加 flag 双向都传。

**B. Claude Code / Windows 原生**：

```powershell
claude mcp add -s user beken_lvgl_ui_designer -- `
  "F:\lvgl_designer\lvgl_ui_designer_2.0.5\LVGL-UI-Designer.exe" `
  "F:\lvgl_designer\lvgl_ui_designer_2.0.5\resources\mcp\lvgl-ui-designer-mcp.cjs"
```

再补两个环境变量（Windows 侧无 interop 问题）：`ELECTRON_RUN_AS_NODE=1`、`LVGL_DESIGNER_BRIDGE=http://127.0.0.1:39001`。

**C. ZCode / Windows**：写入 `~/.zcode/cli/config.json` 的 `mcp.servers`，`command`/`args`/`env` 同上 B。

> 一键生成 A/C 两份配置：`bash <本 cell>/scripts/shell/wsl-launch-mcp.sh --print-config`
> **注意**：MCP 工具集在客户端**启动时**载入，中途 `claude mcp add` 不会热加载 `mcp__beken_lvgl_ui_designer__*`，需重启客户端会话。

---

## 3 上游规范技能包（源 §2.3）

把 Designer 安装包的 `resources/ai-skill/beken-lvgl-ui-designer/` **完整目录**（108 个文件，不能只拷 SKILL.md）复制到客户端 skill 目录：

| 客户端 | 目标目录 |
| --- | --- |
| Claude Code | `~/.claude/skills/beken-lvgl-ui-designer/` |
| ZCode | `~/.zcode/skills/beken-lvgl-ui-designer/` |

```bash
SRC=/mnt/<盘>/lvgl_designer/lvgl_ui_designer_<版本>/resources/ai-skill/beken-lvgl-ui-designer
cp -r "$SRC" ~/.claude/skills/
cp "<本 cell>/scripts/shell/wsl-launch-mcp.sh" "<本 cell>/scripts/shell/win-path.sh" \
   ~/.claude/skills/beken-lvgl-ui-designer/scripts/
```

> **更新官方包时用合并式复制**（`cp -r`）。若整目录 `rm -rf` 后重拷，上面两个适配脚本会被一并删除，导致 MCP 启动失败——重跑第二行即可恢复。

**本命令已把该包正文与资源随 build-page 步的 cell 自包含**（整目录搬运，见该 cell `references/beken-lvgl-ui-designer/`，**不含** `demo/*.bkprj`）——**装不装上游包都能用 Designer 操作规范**。本节仍保留：它是接收 Designer 安装包版本更新的通道，且 `check-env` 仍做官方 `resize-image.py` 的诊断探测（缩放本身由宿主工具内建 sharp 完成，不执行该脚本）。两者并存时以 `~/.claude/skills/beken-lvgl-ui-designer/` 的**上游原件为准**（`resize-image.py` 仅作官方参照，**勿修改**）。

**团队仓注意**：若技能装在 teamai 管理的 `.claude/skills/` 或 `.agents/skills/` 下（这两个目录被 gitignore），**本地修改会被下一次 `teamai pull` 覆盖且 git 里查不到**（实测发生过，会话进行中被抹掉一次）。要长期保留改动：把启动脚本放 `~/.claude/skills/`（非 teamai 管理），或经 teamai push / MR 回灌到团队仓当前跟踪分支。

---

## 4 工程侧准备（源 §2.4）

1. **工程工作区固定为仓库相对路径 `project/specs/mastergo-lvgl/`**——Designer 里就打开该目录下的 `.bkprj`，**生成的 C 代码也落在这里**。新机器上该目录若不存在，先 `mkdir -p`（允许为空，随首次保存落盘）。
2. 在 Designer 中打开 `.bkprj` 进入工作台 → 工具栏点 **「AI设计」** → 生成 `.ai-workspace/` 目录。
3. **推荐**：直接在 `.ai-workspace` 目录里启动客户端，如此 `aiWorkspacePath` 可由 cwd 推出，不必逐个手敲。
4. 环境：无需额外解释器或 Pillow（图像操作由宿主工具内建 sharp 完成）。

---

## 5 WSL 适配要点（源 §2.5）

**① `aiWorkspacePath` 必须是 Windows 侧能识别的路径形式。** Designer 是 Windows 进程，该参数被原样送去做匹配。传 Linux 形式（`/mnt/...` 或 `/home/...`）一律报 `NOT_IN_WORKSPACE`。两种可用形态：

| 工程位置 | `aiWorkspacePath` 形态 | 说明 |
| --- | --- | --- |
| Windows 盘（`/mnt/f/...`） | `F:\proj\.ai-workspace` | 走 `wslpath -w` 即得 |
| WSL 文件系统（`/home/...`） | `\\wsl.localhost\<发行版>\home\...\.ai-workspace` | **实测可用** |

转换用随 cell 自包含的 `{{%strategy.assets.win_path}}`（Windows 原生 shell 下等价于恒等函数，同一份文档两平台都能抄）：`AI_WS="$(bash <本 cell>/scripts/shell/win-path.sh "$PWD")"`。

**② 工程放哪都行，但两端必须用同一种形式。** 实测结论：工程位于 WSL 文件系统时，只要 **Designer 是从 `\\wsl.localhost\...` 打开该工程的**，把同样形态的 UNC 路径作为 `aiWorkspacePath` 传入即可（`get_editor_state` 返回 `ok:true`，44 张素材经 UNC 的 `imagePath` 入库、47 层一次 `batch_update` 建页全部成功）。**不要混用**（Designer 用 Windows 盘打开、却传 UNC，或反之），混用必然 `AI_WORKSPACE_MISMATCH`。（早期版本曾断言"工程必须放 Windows 盘"，该断言**过严**，已按实测更正。）

**③ 宿主工具在会话侧运行，只有 MCP 通信那一环跨到 Windows。** 暂存/验收/对照表宿主工具按调用 agent 的工作目录（WSL 或 Windows 路径）解析文件；MCP 握手与调用仍由 Windows 侧 Designer bridge 承载。

---

## 6 连通性自检与错误对照（源 §2.6）

```
yxspec_mastergo_asset_import_mcp { op: 'check-env', designerHome: '', bridgePort: 39001, bridgeTimeout: 2.0, resizeScript: '', snapshot: '<preflight.json>', json: true }
```

```bash
# 或（WSL 原生体检）：bash <本 cell>/scripts/shell/wsl-launch-mcp.sh --check
```

逐项体检 interop / 安装目录 / Designer 进程 / bridge 端口 / 图像能力（sharp）/ 官方 `resize-image.py` 诊断探测，全绿才继续。客户端的连通性判据：Claude Code 看 `claude mcp list` 里该项显示 `✔ Connected`；ZCode / Cursor / TRAE 看 设置 → MCP 列表已连接。

| errorCode | 原因 | 处理 |
| --- | --- | --- |
| `DESIGNER_BRIDGE_UNAVAILABLE` | bridge 不可达：Designer 没启动 / 端口不对 / **WSL 侧 env 没穿透** | 启动 Designer；`check-env` 复核；确认 `WSLENV` 已声明 |
| `NO_PROJECT_OPEN` | Designer 未打开工程/未进工作台 | 打开工程 → 点「AI设计」 |
| `AI_WORKSPACE_PATH_REQUIRED` / `NOT_IN_WORKSPACE` | 未传 `aiWorkspacePath`，或路径形态与 Designer 打开时的不一致 | 用 `win-path.sh` 转成对应形态 |
| `AI_WORKSPACE_MISMATCH` | 路径与 Designer 当前打开的工程不一致 | 两边对齐到同一工程、同一形态 |
| `IMAGE_SIZE_MISMATCH` | 入库 PNG 实际尺寸 ≠ target | 先把 PNG 缩到 target 尺寸后重试 |
| 工具列表里没有 `mcp__beken_lvgl_ui_designer__*` | MCP 未加载 | 重启客户端；查上文配置 |
| 端口 39001 未监听 | Designer 未启动 | 先启动 Designer |
