import 'source-map-support/register';
import {
  app,
  BrowserWindow,
  clipboard,
  shell,
  ipcMain,
  Menu,
  Tray,
  nativeImage,
  MenuItem,
  IpcMainEvent,
  NativeImage,
} from 'electron';
import * as path from 'path';
import * as url from 'url';
import * as fixPath from 'fix-path';
import * as defaultMenu from 'electron-default-menu';
import * as fs from 'fs';
import * as os from 'os';

app.commandLine.appendSwitch(
  'disable-features',
  'HardwareMediaKeyHandling,MediaSessionService',
);

fixPath();

import { config } from './settings-file';
import { launchPlayerUrl } from './channel-play';
import { createLiveTrayIcon, rebuildIconMenu } from './tray-icon';

import { logger, crashLogPath } from './logs';
import { init } from './client-init';
import { CLIENT_NAME, CLIENT_VERSION } from './globals';
import { Channel } from './channel-class';
import { Config } from './config-class';
import { registerCompanionHandlers } from './companion';

logger(
  'info',
  'is_dev',
  process.env.NODE_ENV === 'dev',
  process.env.REACT_ENV === 'dev',
  CLIENT_VERSION,
);

registerCompanionHandlers();

let forceQuit = false;

let initDone = false;

ipcMain.on('client_ready', async (event: IpcMainEvent) => {
  if (main.mainWindow && event.sender !== main.mainWindow.webContents) {
    logger('warn', 'client_ready_blocked');

    return;
  }

  logger('info', 'client_ready');

  if (initDone) {
    main.mainWindow!.webContents.send('backend_ready');

    return;
  }

  initDone = true;

  const startTime = Date.now();

  try {
    await Promise.race([
      init(),
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]);
  } catch (error) {
    logger('warn', 'init_failed', error);
  }

  logger('info', 'init_done', Date.now() - startTime);

  main.mainWindow!.webContents.send('backend_ready');
});

const iconPath = path.normalize(
  path.join(
    app.getAppPath(),
    './api/icons',
    process.platform === 'darwin' ? 'app-icon-macos.png' : 'klpq.png',
  ),
);
let iconPathTray = path.normalize(
  path.join(app.getAppPath(), './api/icons', 'klpq.png'),
);

export const iconPathBalloon = path.normalize(
  path.join(app.getAppPath(), './api/icons', 'klpq.png'),
);

if (process.platform === 'darwin') {
  if (app.dock) {
    app.dock.setIcon(iconPath);
    app.dock.hide();
  }

  iconPathTray = path.normalize(
    path.join(app.getAppPath(), './api/icons', 'iconTemplate.png'),
  );
}

export const main: {
  mainWindow: BrowserWindow | undefined;
  createdWindows: BrowserWindow[];
} = {
  mainWindow: undefined,
  createdWindows: [],
};

app.setName(CLIENT_NAME);
app.setAppUserModelId(CLIENT_NAME);

if (process.env.NODE_ENV !== 'dev') {
  app.on('second-instance', () => {
    main.mainWindow!.show();
  });

  const lockStatus = app.requestSingleInstanceLock();

  if (!lockStatus) {
    app.quit();
  }
}

app.commandLine.appendSwitch('disable-http-cache');

function createWindow(): void {
  // Match splash background to chosen theme to avoid white flash before the app renders.
  const backgroundColor = config.settings.nightMode ? '#282e33' : '#d8d8d8';

  const mainWindow = new BrowserWindow({
    title: CLIENT_NAME,
    minWidth: 300,
    minHeight: 400,
    width: config.settings.size[0],
    height: config.settings.size[1],
    resizable: true,
    fullscreenable: false,
    icon: iconPath,
    backgroundColor,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: 'nopersist',
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  main.mainWindow = mainWindow;

  mainWindow.setMenu(null);

  if (process.env.REACT_ENV === 'dev') {
    mainWindow.loadURL('http://localhost:10000');
  } else {
    mainWindow.loadURL(
      url.format({
        pathname: path.join(app.getAppPath(), './app/dist', 'index.html'),
        protocol: 'file:',
        slashes: true,
      }),
    );
  }

  if (process.env.NODE_ENV === 'dev') {
    mainWindow.webContents.openDevTools({
      mode: 'detach',
    });
  }

  mainWindow.on('minimize', () => {
    logger('info', 'minimize', mainWindow.isVisible());

    mainWindow.hide();
  });

  mainWindow.on('close', (e) => {
    e.preventDefault();

    logger('info', 'close', 'force_quit', forceQuit, mainWindow.isDestroyed());

    config.saveFile();

    if (forceQuit) {
      app.exit(0);

      return;
    }

    if (['darwin', 'linux'].includes(process.platform)) {
      mainWindow.hide();

      return;
    }

    const childWindows = main.createdWindows;

    logger('info', 'close', childWindows.length);

    for (const childWindow of childWindows) {
      if (!childWindow.isDestroyed()) {
        childWindow.close();
      }
    }

    app.exit(0);
  });

  mainWindow.on('resize', () => {
    config.settings.size = mainWindow.getSize();
  });

  mainWindow.on('closed', () => {
    logger('info', 'closed', forceQuit, mainWindow.isDestroyed());

    main.mainWindow = undefined;
  });
}

app.on('ready', createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (!main.mainWindow) {
    createWindow();
  }
});

app.on('ready', () => {
  if (!config.settings.minimizeAtStart) {
    return;
  }

  main.mainWindow!.hide();
});

ipcMain.handle(
  'show_edit_menu',
  (event: IpcMainEvent, template: Electron.MenuItemConstructorOptions[]) => {
    if (main.mainWindow && event.sender !== main.mainWindow.webContents) {
      logger('warn', 'show_edit_menu_blocked');

      return;
    }

    const window = BrowserWindow.fromWebContents(event.sender);
    const menu = Menu.buildFromTemplate(template);

    menu.popup({ window: window ?? undefined });
  },
);

ipcMain.handle(
  'open_channel_menu',
  (event: IpcMainEvent, channelId: string) => {
    if (main.mainWindow && event.sender !== main.mainWindow.webContents) {
      logger('warn', 'open_channel_menu_blocked');

      return;
    }

    const channel = config.findById(channelId);

    const window = BrowserWindow.fromWebContents(event.sender);

    const menu = Menu.buildFromTemplate([
      {
        label: 'Play (Ctrl - Low Quality, Shift - Auto-Restart)',
        click: (_menuItem, _browserWindow, menuEvent) => {
          ipcMain.emit(
            'channel_play',
            event,
            channelId,
            !!menuEvent?.ctrlKey,
            menuEvent?.shiftKey ? true : null,
          );
        },
      },
      {
        label: 'Open Page',
        click: () => ipcMain.emit('channel_openPage', event, channelId),
      },
      {
        label: 'Open Chat',
        click: () => ipcMain.emit('channel_openChat', event, channelId),
      },
      {
        label: 'Rename Channel',
        click: () => event.sender.send('channel_rename', channelId),
      },
      {
        label: 'Copy to Clipboard',
        click: () => ipcMain.emit('channel_copyClipboard', event, channel?.url),
      },
      {
        label: 'Remove Channel',
        click: () => ipcMain.emit('channel_remove', event, channelId),
      },
    ]);

    menu.popup({ window: window ?? undefined });
  },
);

export const contextMenuTemplate: Electron.MenuItemConstructorOptions[] = [
  {
    label: 'Play from Clipboard',
    type: 'normal',
    visible: true,
    click: async (menuItem: MenuItem, browserWindow: BrowserWindow, event) => {
      await launchPlayerUrl(clipboard.readText('clipboard'), !!event.ctrlKey);
    },
  },
  {
    label: 'Notifications',
    type: 'checkbox',
    visible: true,
    click: async (menuItem: MenuItem) => {
      await config.changeSetting('showNotifications', menuItem.checked);
    },
    checked: config.settings.showNotifications,
  },
  {
    label: 'Quit Client',
    type: 'normal',
    visible: true,
    click: (): void => {
      forceQuit = true;

      app.quit();
    },
  },
];

export function toggleHideClient(): void {
  const window = main.mainWindow;

  if (!window || window.isDestroyed()) {
    return;
  }

  window.isVisible() ? window.hide() : window.show();
}

export function refreshTray() {
  if (!appIcon || appIcon.isDestroyed()) {
    return;
  }

  const liveFavoriteCount = config.channels.filter(
    (channel) => channel.isPinned && channel.isLive,
  ).length;

  if (liveFavoriteCount !== showingLiveFavoriteCount) {
    appIcon.setImage(createLiveTrayIcon(regularTrayIcon, liveFavoriteCount));
    appIcon.setToolTip(
      liveFavoriteCount > 0
        ? `${CLIENT_NAME} — ${liveFavoriteCount} live favorite${liveFavoriteCount === 1 ? '' : 's'}`
        : CLIENT_NAME,
    );
    showingLiveFavoriteCount = liveFavoriteCount;
  }

  if (process.platform === 'linux') {
    appIcon.setContextMenu(rebuildIconMenu());
  }
}

function showTrayContextMenu(): void {
  const contextMenu = rebuildIconMenu();

  appIcon.popUpContextMenu(contextMenu);
}

let appIcon: Tray;
let regularTrayIcon: NativeImage;
let showingLiveFavoriteCount = 0;

app.on('ready', () => {
  regularTrayIcon = nativeImage.createFromPath(iconPathTray);
  appIcon = new Tray(regularTrayIcon);
  appIcon.setToolTip(CLIENT_NAME);
  appIcon.setIgnoreDoubleClickEvents(true);

  refreshTray();

  appIcon.on('middle-click', () => {
    logger('info', 'middle_click_event');
  });

  appIcon.on('double-click', () => {
    logger('info', 'double_click_event');
  });

  appIcon.on('click', () => {
    logger('info', 'left_click_event');

    switch (process.platform) {
      case 'win32':
        toggleHideClient();

        break;
      case 'linux':
        toggleHideClient();

        break;
      case 'darwin':
        showTrayContextMenu();

        break;
      default:
        toggleHideClient();

        break;
    }
  });

  appIcon.on('right-click', () => {
    logger('info', 'right_click_event');

    switch (process.platform) {
      case 'win32':
        showTrayContextMenu();

        break;
      case 'linux':
        break;
      case 'darwin':
        toggleHideClient();

        break;
      default:
        showTrayContextMenu();

        break;
    }
  });

  if (['darwin'].includes(process.platform)) {
    const menu = defaultMenu(app, shell);

    Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
  }
});

process.on('unhandledRejection', (err) => {
  logger('fatal', 'unhandledRejection', err);

  throw err;
});

process.on('uncaughtException', (err) => {
  logger('fatal', 'uncaughtException', err);

  fs.appendFileSync(
    crashLogPath,
    `${new Date().toISOString()} ${err.stack}${os.EOL}`,
  );

  throw err;
});
