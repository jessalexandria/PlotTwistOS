const { ipcRenderer, ipcMain } = require("electron");

var screenshot;

async function getScreenshot(h, w, s) {
    console.log("requested screenshot")
    await ipcRenderer.invoke('getScreenshot', {h, w, s}).then((result) => {
        screenshot = result;
    })
}   