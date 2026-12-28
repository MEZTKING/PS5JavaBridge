@echo off
title PS5JavaBridge - PS5 Bedrock to Java Edition Gateway
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
)
echo Starting PS5JavaBridge dashboard on http://localhost:3855 ...
start "" http://localhost:3855
node server/index.js
pause
