@echo off
rem 简化版的 Maven Wrapper（夹具专用，cmd 版）。
rem
rem 和同目录的 `mvnw`（sh 版）一一对应：真项目在 Windows 上带的是 `mvnw.cmd`，
rem 扫描器在 win32 上也只认它 —— `mvnw` 是 sh 脚本，cmd.exe 跑不了。
rem
rem 真实 mvnw.cmd 会去下载指定版本的 Maven；这里只做「找到一份 Maven 再转过去」。
setlocal

if defined MAVEN_HOME if exist "%MAVEN_HOME%\bin\mvn.cmd" (
  "%MAVEN_HOME%\bin\mvn.cmd" %*
  exit /b %ERRORLEVEL%
)
if defined DSH_FIXTURE_MVN if exist "%DSH_FIXTURE_MVN%" (
  "%DSH_FIXTURE_MVN%" %*
  exit /b %ERRORLEVEL%
)
where mvn >nul 2>nul
if %ERRORLEVEL% equ 0 (
  mvn %*
  exit /b %ERRORLEVEL%
)

echo mvnw: cannot find Maven. Set MAVEN_HOME or DSH_FIXTURE_MVN, or put mvn on PATH. 1>&2
exit /b 127
