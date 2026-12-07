'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/**
 * 最小 API 面：UI 只需要知道是否处于 Electron 中，以及在手动控制桌面时
 * 通知主进程最小化窗口 / 恢复窗口。所有业务 API 仍走同源 HTTP + WebSocket。
 */
function onControlExit(callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = () => callback();
  ipcRenderer.on('control:exit', listener);
  return () => ipcRenderer.removeListener('control:exit', listener);
}

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  getInfo: () => ipcRenderer.invoke('app:info'),
  /** 弹出系统文件选择器；返回可执行文件/ .app 路径，取消返回 null */
  pickExecutable: () => ipcRenderer.invoke('dialog:pickExecutable'),
  beginControl: () => ipcRenderer.invoke('control:begin'),
  endControl: (notifyRenderer = true) => ipcRenderer.invoke('control:end', notifyRenderer),
  onControlExit,
});
