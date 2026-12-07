/**
 * VisAgent Electron 主进程。
 *
 * 生产模式：在进程内启动编译后的 Express + WebSocket 服务（随机 loopback 端口），
 * BrowserWindow 直接加载 http://127.0.0.1:<port>。REST、WS、静态资源都走同一服务，
 * 不需要 IPC 重写 API，也不受 file:// / app:// 下 fetch 限制影响。
 *
 * 开发模式：由 --dev-url=<url> 指定 Vite 开发服务器地址，后端由 pnpm dev 单独启动。
 */
'use strict';

const { app, BrowserWindow, shell, ipcMain, globalShortcut, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

const args = process.argv.slice(app.isPackaged ? 1 : 2);
const devUrl = args.find((a) => a.startsWith('--dev-url='))?.slice('--dev-url='.length);
const isDev = Boolean(devUrl);

let mainWindow = null;
let embeddedServer = null;
let embeddedPort = 0;
let controlEscRegistered = false;
let controlWindow = null;

app.setName('VisAgent');

function iconPath() {
  const base = path.join(__dirname, '..', 'public');
  if (process.platform === 'darwin') return path.join(base, 'favicon.icns');
  if (process.platform === 'win32') return path.join(base, 'favicon.ico');
  return path.join(base, 'favicon.png');
}

/** 生产模式：在 Electron 主进程内启动后端服务，监听 127.0.0.1 随机端口 */
function startEmbeddedServer() {
  const serverModulePath = path.join(__dirname, '..', 'dist', 'server', 'index.js');
  if (!fs.existsSync(serverModulePath)) {
    throw new Error(`找不到后端模块 ${serverModulePath}，请先执行 pnpm build`);
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const serverModule = require(serverModulePath);
  if (typeof serverModule.startServer !== 'function') {
    throw new Error('后端模块未导出 startServer()');
  }
  const server = serverModule.startServer(0);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('后端服务启动超时')), 15000);
    server.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.once('listening', () => {
      clearTimeout(timer);
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      if (!port) {
        reject(new Error('无法获取后端监听端口'));
        return;
      }
      resolve({ server, port });
    });
  });
}

/** 手动控制时最小化自身窗口，避免 screen.grab() 拍到 UI 形成递归镜像 */
function exitControl(notifyRenderer = true) {
  if (controlEscRegistered) {
    try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
    controlEscRegistered = false;
  }
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.restore();
    controlWindow.focus();
  }
  controlWindow = null;
  if (notifyRenderer && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('control:exit');
  }
}

function setupControlIPC() {
  ipcMain.handle('control:begin', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    controlWindow = win;
    if (!controlEscRegistered) {
      try {
        globalShortcut.register('Escape', () => exitControl());
        controlEscRegistered = globalShortcut.isRegistered('Escape');
      } catch {
        controlEscRegistered = false;
      }
    }
    win.minimize();
    return true;
  });

  ipcMain.handle('control:end', async (_event, notifyRenderer = true) => {
    exitControl(notifyRenderer !== false);
    return true;
  });
}

function setupAppIPC() {
  ipcMain.handle('app:info', () => ({
    isElectron: true,
    isDev,
    platform: process.platform,
    port: embeddedPort,
    version: app.getVersion(),
  }));

  // Agent 配置：弹出系统文件选择器选择应用 / 可执行文件
  ipcMain.handle('dialog:pickExecutable', async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win || win.isDestroyed()) return null;
    const properties = ['openFile', 'showHiddenFiles'];
    // macOS 的 .app 在 NSOpenPanel 中是包目录，必须允许选目录
    if (process.platform === 'darwin') properties.push('openDirectory');
    const filters = process.platform === 'darwin'
      ? [{ name: '应用程序 / 可执行文件', extensions: ['app', 'sh', 'command', '*'] }]
      : process.platform === 'win32'
        ? [{ name: '可执行文件', extensions: ['exe', 'bat', 'cmd', 'lnk', '*'] }]
        : [{ name: '所有文件', extensions: ['*'] }];
    const result = await dialog.showOpenDialog(win, {
      title: '选择应用程序',
      properties,
      filters,
    });
    if (result.canceled || !result.filePaths?.length) return null;
    return result.filePaths[0];
  });
}

function createWindow(target) {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'VisAgent',
    icon: fs.existsSync(iconPath()) ? iconPath() : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());

  // 外部链接交给系统浏览器；新窗口一律拒绝
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadURL(target).catch((err) => {
    dialog.showErrorBox('VisAgent 加载失败', String(err?.message || err));
  });

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if ((input.meta || input.control) && input.shift && input.key.toLowerCase() === 'i') {
        mainWindow?.webContents.toggleDevTools();
      }
    });
  }

  mainWindow.on('closed', () => {
    exitControl(false);
    mainWindow = null;
  });
}

async function bootstrap() {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  await app.whenReady();

  setupAppIPC();
  setupControlIPC();

  let target = devUrl;
  if (!isDev) {
    try {
      const result = await startEmbeddedServer();
      embeddedServer = result.server;
      embeddedPort = result.port;
      target = `http://127.0.0.1:${embeddedPort}/`;
      console.log(`[VisAgent] embedded server on ${target}`);
    } catch (err) {
      dialog.showErrorBox('VisAgent 启动失败', String(err?.message || err));
      app.quit();
      return;
    }
  } else {
    console.log(`[VisAgent] dev mode, loading ${devUrl}`);
  }

  createWindow(target);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(target);
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  if (controlEscRegistered) {
    try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
    controlEscRegistered = false;
  }
  if (embeddedServer) {
    try { embeddedServer.close(); } catch { /* ignore */ }
    embeddedServer = null;
  }
});

bootstrap().catch((err) => {
  console.error('[VisAgent] bootstrap failed:', err);
  dialog.showErrorBox('VisAgent 启动失败', String(err?.message || err));
  app.quit();
});
