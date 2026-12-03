@echo off
rem step.cmd -- runs INSIDE the Windows Sandbox. Runs C:\lba-run\steps\<name>.ps1 with its output in
rem C:\results\steps\<name>.log and its exit code in C:\results\steps\<name>.exit. A step file the host has just
rem written can reach the mapped folder a moment late, so wait up to 60 s for it to appear.
setlocal
set "S=%~1"
set /a N=0
:wait
if exist "C:\lba-run\steps\%S%.ps1" goto run
set /a N+=1
if %N% geq 60 goto missing
ping -n 2 127.0.0.1 >nul
goto wait
:missing
echo no step script C:\lba-run\steps\%S%.ps1 > "C:\results\steps\%S%.log"
echo 9 > "C:\results\steps\%S%.exit"
exit /b 9
:run
rem A stale exit file from an earlier run of this name must never read as this run's result.
if exist "C:\results\steps\%S%.exit" del /f /q "C:\results\steps\%S%.exit"
C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\lba-run\steps\%S%.ps1" > "C:\results\steps\%S%.log" 2>&1
echo %ERRORLEVEL% > "C:\results\steps\%S%.exit"
