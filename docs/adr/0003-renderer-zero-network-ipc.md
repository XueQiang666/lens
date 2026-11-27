# 渲染端零网络，统一经 Electron IPC 桥访问回环服务

Status: accepted

主界面与悬浮框需要读取本机 serve 的 HTTP/SSE 数据，但不能让渲染进程直接联网，也不能重新使用 `webSecurity:false`。项目选择两窗保持 `webSecurity:true`、CSP `connect-src 'none'`，由主进程通过白名单 IPC 桥访问回环服务并广播 SSE 帧。这样外部网页无法读取 localhost 用量，渲染端也保持零网络权限；代价是主进程必须承担路径、方法、发送者、大小与超时校验。

出处：`.keep-memory/conventions.md` 2026-11-20 渲染端零网络权限；`desktop/ipc-bridge.mjs`；`scripts/verify-m20.mjs`。
