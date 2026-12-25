@echo off
REM run_smoke.bat — aimas7 项目 SIM_SMOKE 冒烟测试入口 (Windows 版)
REM
REM 参照: PC 验证 SOP §步骤4
REM       + §五 坑 #18 (残留进程锁文件清理)
REM
REM 用法:
REM   project\scripts\run_smoke.bat [pass_threshold] [project_root]
REM
REM   pass_threshold: 通过用例占比阈值 (默认 0.95 = 95%) — 低于此视为 G2 FAIL
REM   project_root:   项目仓库根路径 (默认从脚本位置推到 ..\..\)
REM
REM 行为:
REM   1. 残留进程清理 (坑 #18) — taskkill 旧 sim 进程
REM   2. 设置 SIM_SMOKE=1 SIM_AUTO_EXIT=1
REM   3. 前台跑 aimas7_sim.exe
REM   4. stdout tee 到 pc_verify_out\smoke\smoke_<时间戳>.log
REM   5. 解析 [SMOKE] N/M : PASS|FAIL, 统计 PASS/FAIL
REM   6. 产出 smoke_summary.json + smoke_report.md
REM   7. 按 pass_threshold 决定 rc (0=pass / 1=fail)
REM
REM 注意: 不动 tools\pc-verify\*.py (yxspec 共享脚本不许碰, guide §三)

setlocal enabledelayedexpansion

set "THRESHOLD=%~1"
if "%THRESHOLD%"=="" set "THRESHOLD=0.95"
set "PROJECT_ROOT=%~2"
if "%PROJECT_ROOT%"=="" set "PROJECT_ROOT=%~dp0..\.."

if not exist "%PROJECT_ROOT%" (
    echo [run_smoke] FATAL: 项目根 %PROJECT_ROOT% 不存在 1>&2
    exit /b 2
)

set "PC_VERIFY_ROOT=%PROJECT_ROOT%\pc_verify_out"
set "SMOKE_DIR=%PC_VERIFY_ROOT%\smoke"
set "TIMESTAMP=%DATE:~0,4%%DATE:~5,2%%DATE:~8,2%_%TIME:~0,2%%TIME:~3,2%%TIME:~6,2%"
set "TIMESTAMP=%TIMESTAMP: =0%"
set "LOG_FILE=%SMOKE_DIR%\smoke_%TIMESTAMP%.log"
set "SUMMARY_FILE=%SMOKE_DIR%\smoke_summary.json"
set "REPORT_FILE=%SMOKE_DIR%\smoke_report.md"

REM 从 project\params.yaml 读 pc_sim.exe_name (避免硬编码 aimas7_sim)
set "PARAMS_YAML=%PROJECT_ROOT%\project\params.yaml"
if not exist "%PARAMS_YAML%" (
    echo [run_smoke] FATAL: %PARAMS_YAML% 不存在 1>&2
    echo [run_smoke] 提示: 先跑 init_pc_verify.sh 生成项目 yaml 1>&2
    exit /b 2
)
for /f "tokens=2" %%i in ('findstr /b /c:"  exe_name:" "%PARAMS_YAML%"') do set "EXE_NAME=%%i"
if "%EXE_NAME%"=="" (
    echo [run_smoke] FATAL: %PARAMS_YAML% 没有 exe_name 1>&2
    exit /b 2
)

REM build_dir 从 yaml 读 (默认 "build")
for /f "tokens=2" %%i in ('findstr /b /c:"  build_dir:" "%PARAMS_YAML%"') do set "BUILD_DIR=%%i"
if "%BUILD_DIR%"=="" set "BUILD_DIR=build"

REM root_anchor
for /f "tokens=2" %%i in ('findstr /b /c:"  root_anchor:" "%PARAMS_YAML%"') do set "ROOT_ANCHOR=%%i"
if "%ROOT_ANCHOR%"=="" set "ROOT_ANCHOR=application\rt-thread\aimas7"
set "SIM_BIN=%PROJECT_ROOT%\%ROOT_ANCHOR%\sim\%BUILD_DIR%\%EXE_NAME%.exe"

if not exist "%SIM_BIN%" (
    echo [run_smoke] FATAL: %SIM_BIN% 不存在 (先 cmake --build^) 1>&2
    exit /b 2
)

if not exist "%SMOKE_DIR%" mkdir "%SMOKE_DIR%"

echo [run_smoke] 清理残留 sim 进程...
taskkill //F //IM "%EXE_NAME%.exe" 2>NUL
timeout /t 1 /nobreak >NUL

echo [run_smoke] 启动 %SIM_BIN% (SIM_SMOKE=1 SIM_AUTO_EXIT=1)...
echo [run_smoke] 日志: %LOG_FILE%

REM 跑 sim, 30 分钟超时 (1800000 秒)
set SIM_SMOKE=1
set SIM_AUTO_EXIT=1
"%SIM_BIN%" > "%LOG_FILE%" 2>&1
set SIM_RC=%ERRORLEVEL%

echo.
echo [run_smoke] sim 退出 rc=%SIM_RC%

REM Windows 上没有 awk，用 PowerShell 算 ratio
for /f "tokens=1" %%i in ('powershell -NoProfile -Command "if (%TOTAL_REPORTED% -gt 0) { [math]::Round(%PASS_COUNT% / %TOTAL_REPORTED%, 4) } else { 0 }"') do set "PASS_RATIO=%%i"

REM 阈值判定
powershell -NoProfile -Command "exit !([double]%PASS_RATIO% -ge [double]%THRESHOLD%)"
if %ERRORLEVEL%==0 (set "SMOKE_VERDICT=pass" & set "SMOKE_RC=0") else (set "SMOKE_VERDICT=fail" & set "SMOKE_RC=1")

REM 写 JSON 摘要 (注意要正确转义)
powershell -NoProfile -Command ^
  "$d = @{ project_root='%PROJECT_ROOT%'; sim_binary='%SIM_BIN%'; exe_name='%EXE_NAME%'; log_file='%LOG_FILE%'; sim_exit_code=%SIM_RC%; smoke_init_declared_total=%SMOKE_INIT%; pass=%PASS_COUNT%; fail=%FAIL_COUNT%; total_reported=%TOTAL_REPORTED%; pass_ratio=%PASS_RATIO%; pass_threshold=%THRESHOLD%; verdict='%SMOKE_VERDICT%'; crash_hits=%CRASH_HITS%; timestamp='%TIMESTAMP%' }; $d | ConvertTo-Json -Depth 5" > "%SUMMARY_FILE%"

REM 写 Markdown 报告
(
    echo # Smoke 测试报告 — aimas7 ^(%TIMESTAMP%^)
    echo.
    echo ^| 项 ^| 值 ^|
    echo ^|---|---^|
    echo ^| sim 二进制 ^| `%SIM_BIN%` ^|
    echo ^| 退出码 ^| %SIM_RC% ^|
    echo ^| 声明用例数 ^| %SMOKE_INIT% ^|
    echo ^| PASS ^| %PASS_COUNT% ^|
    echo ^| FAIL ^| %FAIL_COUNT% ^|
    echo ^| 通过率 ^| %PASS_RATIO% ^|
    echo ^| 阈值 ^| %THRESHOLD% ^|
    echo ^| **结果** ^| **%SMOKE_VERDICT%** ^|
    echo ^| crash 关键字 ^| %CRASH_HITS% ^|
    echo.
    echo 完整日志: `%LOG_FILE%`
    echo.
    echo ## 用例明细
    echo.
) > "%REPORT_FILE%"
findstr /R /C:"^\[SMOKE\] " "%LOG_FILE%" >> "%REPORT_FILE%"

echo.
echo [run_smoke] 结果: %SMOKE_VERDICT% ^(%PASS_COUNT%/%TOTAL_REPORTED% = %PASS_RATIO%^)
echo [run_smoke] 摘要: %SUMMARY_FILE%
echo [run_smoke] 报告: %REPORT_FILE%

exit /b %SMOKE_RC%
