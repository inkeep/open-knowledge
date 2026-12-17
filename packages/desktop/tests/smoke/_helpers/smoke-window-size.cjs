const { app } = require('electron');

app.on('browser-window-created', (_event, window) => {
  process.nextTick(() => window.setSize(960, 690));
  window.once('ready-to-show', () => {
    const [width, height] = window.getSize();
    if (width !== 960 || height !== 690) {
      throw new Error(`Cloud smoke window is ${width}x${height}; expected 960x690`);
    }
    console.log(`desktop-smoke-window-size=${width}x${height}`);
  });
});
