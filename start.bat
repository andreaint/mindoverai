@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
)
rem The host serves the canvas and remembers the open project (the last one
rem opened is reopened on start). Plain `npm run dev` runs without a host.
call npm start
