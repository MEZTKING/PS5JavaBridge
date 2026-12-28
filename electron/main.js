const path = require('path');
const { app, BrowserWindow, Tray, Menu, nativeImage, shell } = require('electron');

// Single-instance lock: if user launches the .exe again, restore the existing window from tray
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Set writable data/runtime directory outside the read-only ASAR when packaged
  if (app.isPackaged) {
    process.env.PS5JB_PACKAGED = '1';
    process.env.PS5JB_DATA_DIR = app.getPath('userData');
  }

  let mainWindow = null;
  let tray = null;
  let isQuitting = false;
  let notifiedTrayOnce = false;
  let serverControl = null;

  const ICON_PATH = path.join(__dirname, '..', 'assets', 'icon.png');

  function createTray() {
    const icon = nativeImage.createFromPath(ICON_PATH).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip('PS5JavaBridge — PS5 to Java Crossplay');

    const rebuildMenu = () => {
      const running = Boolean(serverControl?.geyser?.getStatus()?.running);
      const menu = Menu.buildFromTemplate([
        {
          label: 'Open PS5JavaBridge',
          click: () => {
            if (mainWindow) {
              mainWindow.show();
              mainWindow.focus();
            }
          },
        },
        { type: 'separator' },
        {
          label: running ? 'Bridge Status: Running' : 'Bridge Status: Stopped',
          enabled: false,
        },
        {
          label: running ? 'Stop Bridge' : 'Start Bridge',
          click: async () => {
            try {
              const endpoint = running ? '/api/geyser/stop' : '/api/geyser/start';
              await fetch(`http://127.0.0.1:${serverControl.port}${endpoint}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
              });
            } catch (_) {}
            setTimeout(rebuildMenu, 500);
          },
        },
        { type: 'separator' },
        {
          label: 'Quit PS5JavaBridge',
          click: async () => {
            isQuitting = true;
            try {
              if (serverControl?.stopServer) await serverControl.stopServer();
            } catch (_) {}
            app.quit();
          },
        },
      ]);
      tray.setContextMenu(menu);
    };

    rebuildMenu();
    if (serverControl?.geyser) {
      serverControl.geyser.on('status', rebuildMenu);
    }

    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }

  function createWindow(url) {
    mainWindow = new BrowserWindow({
      width: 1160,
      height: 780,
      minWidth: 860,
      minHeight: 600,
      backgroundColor: '#080c16',
      title: 'PS5JavaBridge — Play Java Minecraft on PS5',
      icon: ICON_PATH,
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    mainWindow.setMenuBarVisibility(false);

    // Open external links (e.g. microsoft.com/link) in the user's real browser
    mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
      if (/^https?:\/\//i.test(targetUrl) && !targetUrl.startsWith(url)) {
        shell.openExternal(targetUrl);
        return { action: 'deny' };
      }
      return { action: 'allow' };
    });

    mainWindow.once('ready-to-show', () => {
      mainWindow.show();
    });

    // Minimize to Windows System Tray instead of killing the PS5 bridge on window close
    mainWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        mainWindow.hide();
        if (!notifiedTrayOnce && tray && process.platform === 'win32') {
          notifiedTrayOnce = true;
          tray.displayBalloon({
            title: 'PS5JavaBridge is still running',
            content: 'Minimized to the system tray so your PS5 stays connected. Right-click the tray icon to quit.',
          });
        }
      }
    });

    mainWindow.loadURL(url);
  }

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    const backend = require('../server/index');
    const started = await backend.startServer(backend.PORT);
    serverControl = {
      ...started,
      stopServer: backend.stopServer,
    };

    createTray();
    createWindow(started.url);
  });

  app.on('before-quit', async () => {
    isQuitting = true;
    try {
      if (serverControl?.stopServer) await serverControl.stopServer();
    } catch (_) {}
  });
}
