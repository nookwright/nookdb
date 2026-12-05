// Preload for the capture: hands the nook:port MessagePort to the page.
const { ipcRenderer } = require('electron');
ipcRenderer.on('nook:port', (event) => {
  const port = event.ports[0];
  if (port === undefined) return;
  window.postMessage('nook:port', '*', [port]);
});
