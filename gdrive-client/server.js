const express = require('express');
const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { Server } = require('socket.io');
const chokidar = require('chokidar');
const os = require('os');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = 3000;
const HOME_DIR = process.env.HOME || '/home/netiv-ai';
const DESKTOP_DIR = path.join(HOME_DIR, 'Área de trabalho');
const BASE_MOUNT_DIR = path.join(DESKTOP_DIR, 'GoogleDrive');
const METADATA_FILE = path.join(__dirname, 'metadata.json');

app.use(express.static('public'));
app.use(express.json());

// State Management
const mountProcesses = new Map(); // 'remoteName' -> { process, watcher }

// --- Helpers ---

function log(message, type = 'info', context = 'SYSTEM') {
    const timestamp = new Date().toLocaleTimeString();
    io.emit('log', { timestamp, message, type, context });
    console.log(`[${type.toUpperCase()}:${context}] ${message}`);
}

function getMetadata() {
    if (!fs.existsSync(METADATA_FILE)) return {};
    try {
        return JSON.parse(fs.readFileSync(METADATA_FILE, 'utf8'));
    } catch { return {}; }
}

function saveMetadata(data) {
    fs.writeFileSync(METADATA_FILE, JSON.stringify(data, null, 2));
}

// Ensure base dir
if (!fs.existsSync(BASE_MOUNT_DIR)) fs.mkdirSync(BASE_MOUNT_DIR, { recursive: true });

// --- APIs ---

// 1. List Accounts
app.get('/api/accounts', (req, res) => {
    exec('rclone listremotes', (err, stdout) => {
        const remotes = (stdout || '').split('\n')
            .filter(r => r.trim().endsWith(':'))
            .map(r => r.replace(':', '').trim());

        const metadata = getMetadata();

        // Build account objects
        const accounts = remotes.map(name => {
            const meta = metadata[name] || {};
            const isMounted = mountProcesses.has(name);
            return {
                name: name,
                email: meta.email || 'Unknown',
                isMounted: isMounted,
                mountPoint: path.join(BASE_MOUNT_DIR, name)
            };
        });

        res.json(accounts);
    });
});

// 2. Connect New Account
app.post('/api/connect', (req, res) => {
    const { name } = req.body;
    if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
        return res.status(400).json({ error: "Invalid name. Use alphanumeric characters only." });
    }

    log(`Starting setup for account: ${name}...`);

    // Proactive cleanup for auth port
    // Proactive cleanup for auth port
    exec('fuser -k 53682/tcp', () => {
        // Use 'authorize' to get the token first. This gives us better control.
        // --auth-no-open-browser prevents double tabs.
        const authProcess = spawn('rclone', ['authorize', 'drive', '--auth-no-open-browser']);

        let authUrlFound = false;
        let authBuffer = '';
        let stdoutBuffer = '';

        // Capture URL from stderr
        authProcess.stderr.on('data', (data) => {
            const chunk = data.toString();
            authBuffer += chunk;
            // Matches: http://127.0.0.1:53682/auth?state=...
            const urlMatch = authBuffer.match(/(http:\/\/127\.0\.0\.1:\d+\/auth\?state=[a-zA-Z0-9_-]+)/);

            if (urlMatch && !authUrlFound) {
                authUrlFound = true;
                const url = urlMatch[1];
                log(`Auth URL found for ${name}. Opening browser...`, 'warning');
                io.emit('auth_url', { url, name });
                exec(`xdg-open "${url}"`, (err) => {
                    if (err) log(`Failed to open browser: ${err.message}`, 'error');
                });
                authBuffer = ''; // Reset buffer to save memory
            }
        });

        // Capture Token from stdout
        authProcess.stdout.on('data', (data) => {
            stdoutBuffer += data.toString();
        });

        authProcess.on('close', async (code) => {
            if (code === 0) {
                log(`Auth successful for '${name}'. Token received.`, 'success');

                // Parse Token
                // Output usually contains other text, but the JSON is the main output. 
                // We'll try to find the JSON blob.
                let tokenJson = stdoutBuffer.trim();
                // Sometimes rclone prints "Paste the following..." 
                if (tokenJson.includes('{')) {
                    const firstBrace = tokenJson.indexOf('{');
                    const lastBrace = tokenJson.lastIndexOf('}');
                    if (firstBrace !== -1 && lastBrace !== -1) {
                        tokenJson = tokenJson.substring(firstBrace, lastBrace + 1);
                    }
                }

                try {
                    const tokenObj = JSON.parse(tokenJson);
                    const tokenStr = JSON.stringify(tokenObj); // Compact json

                    // Now create the config
                    // config create name drive config_is_local false token '...'
                    const createArgs = ['config', 'create', name, 'drive', 'config_is_local', 'false', 'token', tokenStr];

                    const createProc = spawn('rclone', createArgs);

                    createProc.on('close', async (createCode) => {
                        if (createCode === 0) {
                            log(`Account '${name}' configured. Fetching email...`, 'info');

                            // 2. Extract email using the token we already have!
                            try {
                                const accessToken = tokenObj.access_token;
                                const userRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
                                    headers: { Authorization: `Bearer ${accessToken}` }
                                });

                                if (!userRes.ok) throw new Error(`API Error: ${userRes.status}`);
                                const userData = await userRes.json();

                                if (!userData.user || !userData.user.emailAddress) {
                                    throw new Error("Email not found in Drive profile");
                                }

                                const email = userData.user.emailAddress;
                                log(`Identified as: ${email}`, 'success');

                                // Save metadata
                                const meta = getMetadata();
                                meta[name] = { email };
                                saveMetadata(meta);

                                res.json({ success: true, email });

                            } catch (e) {
                                log(`Failed to fetch email: ${e.message}`, 'error');
                                const meta = getMetadata();
                                meta[name] = { email: "Unknown Logged User" };
                                saveMetadata(meta);
                                res.json({ success: true, warning: "Could not fetch email" });
                            }

                        } else {
                            log(`Config creation failed (Code ${createCode})`, 'error');
                            res.status(500).json({ error: "Config creation failed" });
                        }
                    });

                } catch (e) {
                    log(`Failed to parse token: ${e.message}`, 'error');
                    res.status(500).json({ error: "Auth token parsing failed" });
                }

            } else {
                log(`Auth failed for '${name}' (Code ${code})`, 'error');
                if (!res.headersSent) res.status(500).json({ error: "Auth process failed" });
            }
        });
    });
});

// 2.5 Check Auth Status (Polling)
app.get('/api/check-auth/:name', (req, res) => {
    const { name } = req.params;
    const meta = getMetadata();
    const data = meta[name];

    if (!data) {
        return res.status(404).json({ error: "Account not found" });
    }
    res.json(data);
});

// 2.5 Check Auth Status (Polling)
app.get('/api/check-auth/:name', (req, res) => {
    const { name } = req.params;
    const meta = getMetadata();
    const data = meta[name];

    if (!data) {
        return res.status(404).json({ error: "Account not found" });
    }
    res.json(data);
});

// 3. Mount Account
app.post('/api/mount', async (req, res) => {
    const { name, mode } = req.body; // mode is 'root' (default) or 'sandbox' 
    // *Sandbox logic: mount remote:Sandbox to Local/Sandbox? 
    // To keep it simple for multi-account: We will just mount the whole root for now, 
    // or we can append /Sandbox to the remote path if requested.

    if (!name) return res.status(400).json({ error: "Name required" });
    if (mountProcesses.has(name)) return res.status(400).json({ error: "Already mounted" });

    const mountPoint = path.join(BASE_MOUNT_DIR, name);
    // Remote path: "name:" or "name:Sandbox"
    let remotePath = `${name}:`;
    if (mode === 'sandbox') {
        remotePath += 'Sandbox';
        // Ensure remote sandbox exists
        await new Promise(r => exec(`rclone mkdir ${remotePath}`, r));
    }

    if (!fs.existsSync(mountPoint)) fs.mkdirSync(mountPoint, { recursive: true });

    log(`Mounting ${remotePath} -> ${mountPoint}...`, 'info', name);

    const args = [
        'mount', remotePath, mountPoint,
        '--vfs-cache-mode', 'full',
        '--no-checksum', '--no-modtime', '--network-mode'
    ];

    const child = spawn('rclone', args);

    // Setup Chokidar Watcher
    log(`Starting file monitor for ${name}...`, 'info', name);
    // FUSE mounts often don't support inotify events reliably. Polling is required.
    const watcher = chokidar.watch(mountPoint, {
        ignoreInitial: true,
        depth: 5,
        usePolling: true,
        interval: 2000,
        binaryInterval: 2000
    });

    watcher.on('all', (event, filePath) => {
        // Pretty print event
        const relativePath = path.relative(mountPoint, filePath);
        if (!relativePath) return; // Ignore root

        let msg = `${event.toUpperCase()}: ${relativePath}`;
        let type = 'info';

        if (event === 'add' || event === 'addDir') type = 'success';
        if (event === 'unlink' || event === 'unlinkDir') type = 'error'; // Red for delete
        if (event === 'change') type = 'warning';

        io.emit('file_event', { account: name, event, path: relativePath, type });
        // Also log to main terminal
        // log(`${event}: ${relativePath}`, type, name); 
    });

    mountProcesses.set(name, { process: child, watcher });

    child.stderr.on('data', d => {
        const s = d.toString();
        if (s.includes('NOTICE') || s.includes('INFO')) return; // Ignore noise
        // log(`Rclone: ${s}`, 'warning', name);
    });

    child.on('close', (code) => {
        log(`Mount ended (Code ${code})`, 'warning', name);
        if (mountProcesses.get(name)?.watcher) mountProcesses.get(name).watcher.close();
        mountProcesses.delete(name);
        io.emit('status_change', { name, isMounted: false });
    });

    setTimeout(() => {
        if (mountProcesses.has(name)) {
            log(`Mounted Successfully!`, 'success', name);
            exec(`xdg-open "${mountPoint}"`, () => { });
            res.json({ success: true });
        } else {
            res.status(500).json({ error: "Mount failed early" });
        }
    }, 2000);
});

// 4. Unmount Account
app.post('/api/unmount', (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: "Name required" });

    log(`Unmounting ${name}...`, 'info', name);
    const mountPoint = path.join(BASE_MOUNT_DIR, name);

    exec(`fusermount -uz "${mountPoint}"`, (err) => {
        const procData = mountProcesses.get(name);
        if (procData) {
            procData.process.kill();
            procData.watcher.close();
            mountProcesses.delete(name);
        }
        res.json({ success: true });
    });
});

// 5. Logout (Delete Config)
app.post('/api/logout', (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: "Name required" });

    // Force unmount first
    const mountPoint = path.join(BASE_MOUNT_DIR, name);
    exec(`fusermount -uz "${mountPoint}"`, () => {
        // Kill if exists
        const procData = mountProcesses.get(name);
        if (procData) {
            procData.process.kill();
            procData.watcher.close();
            mountProcesses.delete(name);
        }

        // Delete Remote
        exec(`rclone config delete "${name}"`, () => {
            // Clean metadata
            const meta = getMetadata();
            delete meta[name];
            saveMetadata(meta);

            log(`Account ${name} removed.`, 'success');
            res.json({ success: true });
        });
    });
});

// -- Phase 4: Dashboard APIs --

// 6. Get Drive Stats (Quota)
app.get('/api/about/:name', (req, res) => {
    const { name } = req.params;
    exec(`rclone about "${name}:" --json`, (err, stdout) => {
        if (err) return res.status(500).json({ error: "Failed to fetch stats (Drive might not support it)" });
        try {
            res.json(JSON.parse(stdout));
        } catch (e) {
            res.status(500).json({ error: "Invalid JSON from rclone" });
        }
    });
});

// 7. Get File List (Root)
app.get('/api/files/:name', (req, res) => {
    const { name } = req.params;
    // lsjson is fast and provides metadata
    exec(`rclone lsjson "${name}:/" --max-depth 1 --no-modtime`, (err, stdout) => {
        if (err) return res.status(500).json({ error: "Failed to list files" });
        try {
            res.json(JSON.parse(stdout));
        } catch (e) {
            res.status(500).json({ error: "Bad list output" });
        }
    });
});

// 8. Get Cache Usage
app.get('/api/cache/:name', (req, res) => {
    const { name } = req.params;
    // Default location for rclone VFS cache on Linux
    const cachePath = path.join(os.homedir(), '.cache/rclone/vfs', name);

    if (!fs.existsSync(cachePath)) return res.json({ bytes: 0 });

    exec(`du -sb "${cachePath}"`, (err, stdout) => {
        if (err) return res.json({ bytes: 0 }); // Ignore error, maybe empty
        const size = parseInt(stdout.split('\t')[0]);
        res.json({ bytes: size });
    });
});

// 8.5. Clear Cache
app.post('/api/cache/clear/:name', (req, res) => {
    const { name } = req.params;
    const cachePath = path.join(os.homedir(), '.cache/rclone/vfs', name);

    if (!fs.existsSync(cachePath)) return res.json({ success: true, message: "Cache empty" });

    exec(`rm -rf "${cachePath}"`, (err) => {
        if (err) {
            log(`Failed to clear cache for ${name}: ${err.message}`, 'error');
            return res.status(500).json({ error: "Failed to clear cache" });
        }
        log(`Cache cleared for ${name}`, 'success');
        res.json({ success: true });
    });
});


// 8.6. Rename Account
app.post('/api/rename', (req, res) => {
    const { oldName, newName } = req.body;

    if (!oldName || !newName) return res.status(400).json({ error: "Missing name" });

    // 1. Rename in rclone.conf
    const configPath = path.join(os.homedir(), '.config/rclone/rclone.conf');
    if (!fs.existsSync(configPath)) return res.status(500).json({ error: "Config not found" });

    let configContent = fs.readFileSync(configPath, 'utf8');

    // Check if new name exists
    if (configContent.includes(`[${newName}]`)) return res.status(400).json({ error: "Name already taken" });

    // Replace [oldName] with [newName]
    // Use regex to ensure we match the header exactly
    const regex = new RegExp(`^\\[${oldName}\\]`, 'm');
    if (!regex.test(configContent)) return res.status(404).json({ error: "Account config not found" });

    configContent = configContent.replace(regex, `[${newName}]`);
    fs.writeFileSync(configPath, configContent);

    // 2. Update Metadata
    const meta = getMetadata();
    if (meta[oldName]) {
        meta[newName] = meta[oldName];
        meta[newName].name = newName; // Ensure name property is updated
        delete meta[oldName];
        saveMetadata(meta);
    }

    // 3. Rename Cache Directory (Optional but good for cleanliness)
    const oldCache = path.join(os.homedir(), '.cache/rclone/vfs', oldName);
    const newCache = path.join(os.homedir(), '.cache/rclone/vfs', newName);
    if (fs.existsSync(oldCache)) {
        try {
            fs.renameSync(oldCache, newCache);
        } catch (e) {
            log("Failed to rename cache folder, ignoring.", "warning");
        }
    }

    log(`Renamed account ${oldName} to ${newName}`, 'success');
    res.json({ success: true });
});

// 9. Upload File (Stream directly to Remote)
app.post('/api/upload/:name', (req, res) => {
    const { name } = req.params;
    const fileName = req.query.filename || `upload_${Date.now()}.bin`;

    log(`Starting upload: ${fileName} to ${name}...`, 'info');

    const rcat = spawn('rclone', ['rcat', `${name}:/${fileName}`]);

    req.pipe(rcat.stdin);

    rcat.on('close', (code) => {
        if (code === 0) {
            log(`Upload complete: ${fileName}`, 'success');
            res.json({ success: true });
        } else {
            log(`Upload failed: ${fileName}`, 'error');
            res.status(500).json({ error: "Upload failed" });
        }
    });
});

// 10. Empty Trash / Cleanup
app.post('/api/cleanup/:name', (req, res) => {
    const { name } = req.params;
    log(`Cleaning trash for ${name}...`, 'warning');

    exec(`rclone cleanup "${name}:"`, (err) => {
        if (err) {
            log(`Cleanup failed: ${err.message}`, 'error');
            return res.status(500).json({ error: "Cleanup failed" });
        }
        log(`Trash emptied for ${name}`, 'success');
        res.json({ success: true });
    });
});

server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});

