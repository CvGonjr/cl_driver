const { app, BrowserWindow } = require('electron');
const path = require('path');
const { fork } = require('child_process');

let mainWindow;
let serverProcess;

function createWindow() {
    // Create the browser window.
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 900,
        backgroundColor: '#0f172a', // Matches slate-900
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
        },
        autoHideMenuBar: true,
        icon: path.join(__dirname, 'public/icon.png') // We might need to generate an icon later
    });

    // Load the local server
    // We add a small delay or retry logic, but standard is usually fine if server starts fast
    // Better approach: Wait-on or just load and reload if failed. 
    // For simplicity: Load URL.
    mainWindow.loadURL('http://localhost:3000');

    // Open the DevTools.
    // mainWindow.webContents.openDevTools();
}

function startServer() {
    // Fork the server.js process
    serverProcess = fork(path.join(__dirname, 'server.js'), [], {
        silent: false, // Let it print to parent stdout
        env: { ...process.env, PORT: 3000 }
    });
}

app.whenReady().then(() => {
    startServer();
    // Give server a moment to bind port
    setTimeout(createWindow, 1500);

    app.on('activate', function () {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
    // Kill the server process when Electron quits
    if (serverProcess) {
        serverProcess.kill();
    }
});
