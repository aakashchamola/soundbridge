'use strict';
// Keeps the app running in the tray when its window is closed. It really ends only
// through "Quit": in the tray menu, in the window, or in the dock / taskbar menu
// (which starts the app again with --quit; see `desktopActions` in package.json).

const { app, Tray, Menu, Notification, nativeImage } = require('electron');

const QUIT_ARG = '--quit';
const TRAY_PLACE = process.platform === 'win32' ? 'next to the clock, at the bottom right' : 'at the top right of the screen';

class Background {
  // show() opens the window; store remembers that the first-close hint was given.
  constructor({ name, icon, store, show }) {
    Object.assign(this, { name, store, show });
    this.quitting = false;
    this.status = '';
    app.on('before-quit', () => { this.quitting = true; });
    const size = process.platform === 'win32' ? 16 : 22;
    const image = nativeImage.createEmpty();
    const full = nativeImage.createFromPath(icon);
    for (const scaleFactor of [1, 2]) {
      const px = size * scaleFactor;
      image.addRepresentation({ scaleFactor, width: px, height: px, buffer: full.resize({ width: px, height: px, quality: 'best' }).toPNG() });
    }
    this.tray = new Tray(image);
    this.tray.on('click', show);
    if (process.platform === 'win32') {
      app.setUserTasks([{ program: process.execPath, arguments: app.isPackaged ? QUIT_ARG : `"${app.getAppPath()}" ${QUIT_ARG}`, iconPath: process.execPath, iconIndex: 0, title: `Quit ${name}`, description: `Stop ${name} completely` }]);
    }
    this.setStatus('Not connected');
  }

  setStatus(status) {
    if (status === this.status) return;
    this.status = status;
    this.tray.setToolTip(`${this.name}: ${status}`);
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: status, enabled: false },
      { type: 'separator' },
      { label: `Open ${this.name}`, click: this.show },
      { label: `Quit ${this.name}`, click: () => app.quit() },
    ]));
  }

  // Closing this window hides it instead.
  keep(win) {
    win.on('close', (event) => {
      if (this.quitting) return;
      event.preventDefault();
      win.hide();
      if (this.store.read('background', {})?.hinted) return;
      this.store.write('background', { hinted: true });
      if (Notification.isSupported()) {
        new Notification({ title: `${this.name} is still running`, body: `Its icon is ${TRAY_PLACE}. Use Quit there to stop it.` }).show();
      }
    });
  }
}

module.exports = { Background, QUIT_ARG };
