# LVGL PC 模拟器（lvgl_vscode_project 模板，Windows 驱动）

## 构建和运行

- 编译：`cmake --build build -j 8`。PATH 里要有 MinGW 和 CMake，具体目录看 `build/CMakeCache.txt` 里的 `CMAKE_C_COMPILER` 和 `CMAKE_COMMAND`。
- 新增的 `src/*.c` 要加到根 `CMakeLists.txt` 的 `add_executable(...)`。
- `ui/file_list_gen.cmake` 变了之后，CMake 会自动重新配置。
- 运行时工作目录必须是工程根目录（资源路径是 `A:ui`）：`build\bin\lvgl_simulator.exe`。

## 死锁：窗口永远不出现

**症状：** 进程在跑，但没有窗口，CPU 几乎为 0，stdout 也没输出。

**确认方法：** 用 gdb 附加，打出所有线程的调用栈。PowerShell 传参会拆开带空格的参数，所以把命令写进文件：

```
# cmds.txt
set pagination off
thread apply all bt 15
detach
quit
```

`gdb -q -batch -p <PID> -x cmds.txt`

**调用栈特征：**
- 主线程停在 `lv_windows_create_display`，等窗口线程；
- 窗口线程停在 `CreateWindowExW → lv_windows_window_message_callback → lv_mutex_lock`。

**原因：** 模板 `main.c` 在 `hal_init()` 之前就调了 `lv_lock()`。`LV_OS_WINDOWS` 下窗口线程处理每条消息都要拿这把锁，而创建窗口时主线程还持有它，两边互相等。

**修复：**

```c
/* main.c */
lv_init();
hal_init(800, 480);   /* 必须在 lv_lock() 之前：窗口线程创建窗口时要拿 LVGL 锁 */
lv_lock();
... ui_init / 创建并加载屏幕 ...
lv_unlock();

/* hal.c（Windows 分支）*/
lv_display_t * disp = lv_windows_create_display(L"LVGL Simulator", hor_res, ver_res, 100, false, false);
lv_lock();            /* 窗口线程已经在跑了，后面的 LVGL 调用要加锁 */
lv_group_t * group = lv_group_create();
lv_group_set_default(group);
... acquire pointer / keypad / encoder indev, lv_indev_set_group ...
lv_unlock();
return disp;
```

## 卡住的旧进程

链接时报 `cannot open output file bin\lvgl_simulator.exe: Permission denied`，说明有旧的模拟器进程占着 exe（通常就是上面那个死锁的实例）。

```powershell
Get-Process lvgl_simulator | Select Id, StartTime, MainWindowHandle
```

`MainWindowHandle` 为 0 表示没有窗口。确认后 `Stop-Process -Id <id>`，并告诉用户。

## 键盘到 LVGL 键码（lv_windows_input.c）

| 键盘 | LVGL |
|---|---|
| ↑ ↓ ← → | `LV_KEY_UP/DOWN/LEFT/RIGHT` |
| Enter | `LV_KEY_ENTER`（先以 `LV_EVENT_KEY` 发出，再发 PRESSED/CLICKED） |
| Esc | `LV_KEY_ESC`（先 KEY，再 CANCEL） |
| Backspace / Del | `LV_KEY_BACKSPACE` / `LV_KEY_DEL` |
| Tab、PgDn / PgUp | `LV_KEY_NEXT` / `LV_KEY_PREV`（会被 group 用来切换焦点） |
| Home / End | `LV_KEY_HOME` / `LV_KEY_END` |
| 其他可打印字符 | 通过 WM_CHAR，以 Unicode 码作为 key |

- 对象必须在 group 里并且有焦点，才会收到 `LV_EVENT_KEY`。第一个加进 group 的对象自动获得焦点；模板的 `hal_init` 已经创建了默认 group，并把 keypad 挂了上去。
- 长按会重复触发 `LV_EVENT_KEY`。
- indev 级的 `LV_EVENT_KEY`（`lv_indev_add_event_cb`）每次读输入都触发，不适合做"按一下切一次"。

## 截图和注入按键（scripts/simcap.ps1）

```powershell
# 在工程根目录执行
& <skill>\scripts\simcap.ps1 -OutPrefix <临时目录>\run -Keys ENTER,DOWN,ESC,CHAR_c,WAIT3000
```

- 启动 exe，等主窗口出现，用 `PrintWindow(PW_CLIENTONLY | PW_RENDERFULLCONTENT)` 截客户区（800x480）。
- 按键用 `PostMessage` 发 `WM_KEYDOWN` / `WM_KEYUP`：驱动里有队列，不需要窗口有焦点。`CHAR_x` 发 `WM_CHAR`，`WAITn` 只等待 n 毫秒。
- 输出 `<前缀>_0.png`（启动后）以及每一步之后的 `<前缀>_<n>.png`，结束时自动关掉进程。
- 本机需要在沙箱外运行（`dangerouslyDisableSandbox`）。
- 合成按键偶尔会丢一次或重复一次（约 1/15），原因没查清，可能是这种注入方式本身。只要收到的按键行为都对，就不是界面逻辑的问题。
- 一段不超过 14 个按键；分几段跑，每段开始前 `Get-Process lvgl_simulator | Stop-Process`（残留进程会把按键收走）。
- **按截图内容识别状态**（图标行哪个高亮、标题是什么、挡位 / 模式图标），不要按按键序列推算。
- 拼成总览图一次看完：`yxspec_ui_design_contact_sheet { prefix: '<前缀>', keys: 'ENTER,DOWN,ESC' }`，生成 `<前缀>_sheet.png`，每张标了步骤号和按键，再用 Read 打开。

## 回归比对

- 改动前的基准图和改动后同一状态比：`diffregions.ps1 新.png 旧.png`。
- 如果这次改了页面底色，用 `-Tol` 屏蔽底色差（例：#101014 → #181818 最大差 8，用 `-Tol 8`）。
- 差异只允许出现在这次有意修改的区域；只统计左侧面板等"不该变"的区域时，按坐标过滤 diffregions 的输出。

## 基准图

改动前：在 `main.c` 里临时把加载的屏幕换成要对比的旧屏幕，编译、截图，再改回来。逐个屏幕都截一张。

## lv_timer 单次定时器

`lv_timer_set_repeat_count(t, 1)` 并且 `auto_delete` 为默认的 true 时，回调执行完 LVGL 会自动删除这个定时器。回调开头先把保存的指针置 NULL，避免之后又去 `lv_timer_delete` 一次。
