const express = require('express');
const http = require('http');
const https = require('https');
const { execSync } = require('child_process');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const os = require('os');
const crypto = require('crypto');
const qrcode = require('qrcode');
const UAParser = require('ua-parser-js');
const sessionManager = require('./sessionManager');
const { scanDevice, invalidateCache, inferBrandFromHints } = require('./deviceScanner');

const uploadsDir = path.join(__dirname, 'uploads');
if (fs.existsSync(uploadsDir)) {
    fs.readdirSync(uploadsDir).forEach(file => {
        if (file !== '.gitkeep' && file !== '.gitignore') {
            const filePath = path.join(uploadsDir, file);
            try {
                if (fs.lstatSync(filePath).isFile()) {
                    fs.unlinkSync(filePath);
                } else {
                    fs.rmSync(filePath, { recursive: true, force: true });
                }
            } catch (e) {
                console.warn(`Could not remove temporary file ${filePath}:`, e.message);
            }
        }
    });
} else {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadsDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const safeName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
        cb(null, uniqueSuffix + '-' + safeName);
    }
});
const upload = multer({ 
    storage: storage,
    limits: { fileSize: 50 * 1024 * 1024 * 1024 } // 50GB limit
});

const app = express();
app.use(express.json({limit: '50gb'}));
app.use(express.urlencoded({limit: '50gb', extended: true}));

function ensureTlsCredentials(localIp) {
    if (process.env.DISABLE_HTTPS === 'true') {
        return null;
    }
    const certsDir = path.join(__dirname, 'certs');
    const caKeyPath = path.join(certsDir, 'ca-key.pem');
    const caCertPath = path.join(certsDir, 'ca.crt');
    const keyPath = process.env.TLS_KEY_PATH || path.join(certsDir, 'key.pem');
    const certPath = process.env.TLS_CERT_PATH || path.join(certsDir, 'cert.pem');
    const ipMarkerPath = path.join(certsDir, '.san-ip');

    try {
        if (!process.env.TLS_KEY_PATH && !process.env.TLS_CERT_PATH) {
            if (!fs.existsSync(certsDir)) {
                fs.mkdirSync(certsDir, { recursive: true });
            }

            // 1. Generate persistent EdgeShare Root CA once
            if (!fs.existsSync(caKeyPath) || !fs.existsSync(caCertPath)) {
                const caConfPath = path.join(certsDir, 'ca-openssl.cnf');
                const caConfig = [
                    '[req]',
                    'distinguished_name=dn',
                    'x509_extensions=v3_ca',
                    'prompt=no',
                    '[dn]',
                    'CN=EdgeShare Root CA',
                    'O=EdgeShare',
                    '[v3_ca]',
                    'subjectKeyIdentifier=hash',
                    'authorityKeyIdentifier=keyid:always,issuer',
                    'basicConstraints=critical,CA:TRUE',
                    'keyUsage=critical,digitalSignature,cRLSign,keyCertSign',
                    ''
                ].join('\n');
                fs.writeFileSync(caConfPath, caConfig);
                execSync(
                    `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -keyout "${caKeyPath}" -out "${caCertPath}" -config "${caConfPath}"`,
                    { stdio: 'ignore' }
                );
                console.log('[TLS] Generated persistent EdgeShare Root CA (ca.crt)');
            }

            // 2. Generate or re-sign leaf server certificate whenever LAN IP changes
            const prevIp = fs.existsSync(ipMarkerPath) ? fs.readFileSync(ipMarkerPath, 'utf8').trim() : null;
            const needLeaf = !fs.existsSync(keyPath) || !fs.existsSync(certPath) || (localIp && prevIp !== localIp);

            if (needLeaf) {
                const sanList = ['DNS:localhost', 'IP:127.0.0.1'];
                if (localIp && localIp !== '127.0.0.1') {
                    sanList.push(`IP:${localIp}`);
                }
                const leafConfPath = path.join(certsDir, 'leaf-openssl.cnf');
                const csrPath = path.join(certsDir, 'server.csr');
                const leafConfig = [
                    '[req]',
                    'distinguished_name=dn',
                    'req_extensions=v3_req',
                    'prompt=no',
                    '[dn]',
                    'CN=EdgeShare Local',
                    '[v3_req]',
                    'basicConstraints=CA:FALSE',
                    'keyUsage=critical,digitalSignature,keyEncipherment',
                    'extendedKeyUsage=serverAuth',
                    `subjectAltName=${sanList.join(',')}`,
                    ''
                ].join('\n');
                fs.writeFileSync(leafConfPath, leafConfig);
                execSync(
                    `openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout "${keyPath}" -out "${csrPath}" -config "${leafConfPath}"`,
                    { stdio: 'ignore' }
                );
                execSync(
                    `openssl x509 -req -in "${csrPath}" -CA "${caCertPath}" -CAkey "${caKeyPath}" -CAcreateserial -out "${certPath}" -days 365 -sha256 -extensions v3_req -extfile "${leafConfPath}"`,
                    { stdio: 'ignore' }
                );
                fs.writeFileSync(ipMarkerPath, localIp || '127.0.0.1');
                console.log(`[TLS] Signed server certificate with EdgeShare Root CA for ${sanList.join(', ')}`);
            }
        }

        if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
            const leafCert = fs.readFileSync(certPath);
            const caCert = fs.existsSync(caCertPath) ? fs.readFileSync(caCertPath) : null;
            return {
                key: fs.readFileSync(keyPath),
                cert: caCert ? Buffer.concat([leafCert, Buffer.from('\n'), caCert]) : leafCert,
                caCertPath: fs.existsSync(caCertPath) ? caCertPath : null
            };
        }
    } catch (err) {
        console.warn('[TLS] Could not initialize HTTPS certificate, falling back to HTTP:', err.message);
    }
    return null;
}

const initialLocalIp = getLocalIp();
const tlsCredentials = ensureTlsCredentials(initialLocalIp);
const isHttps = Boolean(tlsCredentials);
const server = isHttps ? https.createServer({ key: tlsCredentials.key, cert: tlsCredentials.cert }, app) : http.createServer(app);
server.setTimeout(0);
server.keepAliveTimeout = 0;
server.requestTimeout = 0;
server.headersTimeout = 0;

const io = new Server(server, {
    maxHttpBufferSize: 1e8, // 100MB for Socket.IO messages
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

function isVirtualInterface(name) {
    if (!name) return true;
    const lower = name.toLowerCase();
    return (
        lower.includes('docker') ||
        lower.startsWith('br-') ||
        lower.startsWith('veth') ||
        lower.startsWith('virbr') ||
        lower.includes('vmnet') ||
        lower.startsWith('vboxnet') ||
        lower.startsWith('tailscale') ||
        lower.startsWith('wg') ||
        lower.startsWith('tun') ||
        lower.startsWith('tap') ||
        lower.startsWith('lo') ||
        lower.includes('virtual')
    );
}

function isKnownVirtualSubnet(ip) {
    if (!ip) return true;
    if (ip.startsWith('10.42.') ||       
        ip.startsWith('10.0.2.') ||      
        ip.startsWith('192.168.122.') || 
        ip.startsWith('192.168.56.') || 
        ip.startsWith('192.168.65.') ||  
        ip.startsWith('192.168.99.')) { 
        return true;
    }
    if (ip.startsWith('172.')) {
        const secondOctet = parseInt(ip.split('.')[1], 10);
        if (secondOctet >= 17 && secondOctet <= 31) {
            return true;
        }
    }
    return false;
}

function isPrivateIp(ip) {
    if (!ip) return false;
    const parts = ip.split('.');
    if (parts.length !== 4) return false;
    const octet1 = parseInt(parts[0], 10);
    const octet2 = parseInt(parts[1], 10);
    
    if (octet1 === 10) return true;
    
    if (octet1 === 172 && octet2 >= 16 && octet2 <= 31) return true;
    
    if (octet1 === 192 && octet2 === 168) return true;
    
    return false;
}

function getLocalIp() {
    if (process.env.HOST_IP) {
        return process.env.HOST_IP;
    }
    const interfaces = os.networkInterfaces();
    
    for (const name of Object.keys(interfaces)) {
        if (!isVirtualInterface(name) && (name.toLowerCase().includes('wlan') || name.toLowerCase().includes('wi-fi') || name.toLowerCase().startsWith('wl'))) {
            for (const iface of interfaces[name]) {
                if ((iface.family === 'IPv4' || iface.family === 4) && !iface.internal && isPrivateIp(iface.address) && !isKnownVirtualSubnet(iface.address)) {
                    return iface.address;
                }
            }
        }
    }
    
    for (const name of Object.keys(interfaces)) {
        if (!isVirtualInterface(name) && (name.toLowerCase().startsWith('eth') || name.toLowerCase().startsWith('en') || name.toLowerCase().includes('ethernet'))) {
            for (const iface of interfaces[name]) {
                if ((iface.family === 'IPv4' || iface.family === 4) && !iface.internal && isPrivateIp(iface.address) && !isKnownVirtualSubnet(iface.address)) {
                    return iface.address;
                }
            }
        }
    }
    
    for (const name of Object.keys(interfaces)) {
        if (!isVirtualInterface(name)) {
            for (const iface of interfaces[name]) {
                if ((iface.family === 'IPv4' || iface.family === 4) && !iface.internal && isPrivateIp(iface.address) && !isKnownVirtualSubnet(iface.address)) {
                    return iface.address;
                }
            }
        }
    }

    for (const name of Object.keys(interfaces)) {
        if (!isVirtualInterface(name)) {
            for (const iface of interfaces[name]) {
                if ((iface.family === 'IPv4' || iface.family === 4) && !iface.internal) {
                    return iface.address;
                }
            }
        }
    }

    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if ((iface.family === 'IPv4' || iface.family === 4) && !iface.internal) {
                return iface.address;
            }
        }
    }
    
    return '127.0.0.1';
}


const expressAuth = (req, res, next) => {
    if (sessionManager.isIpBlocked(req.ip)) {
        return res.status(403).json({ error: "Blocked" });
    }
    const token = req.headers.authorization || req.query.token;

    if (token === sessionManager.getPairToken()) {
        return next();
    }
    return res.status(401).json({ error: "Unauthorized" });
};

function isLocalhost(ip) {
    if (!ip) return false;
    if (ip === '127.0.0.1' || 
        ip === '::1' || 
        ip === '::ffff:127.0.0.1' || 
        ip.startsWith('127.') || 
        ip.startsWith('::ffff:127.')) {
        return true;
    }
    if (process.env.DOCKER === 'true') {
        const strictGateways = [
            '172.17.0.1', '::ffff:172.17.0.1',
            '172.18.0.1', '::ffff:172.18.0.1',
            '192.168.65.1', '::ffff:192.168.65.1'
        ];
        return strictGateways.includes(ip);
    }
    return false;
}

app.get('/ca.crt', (req, res) => {
    if (!tlsCredentials || !tlsCredentials.caCertPath || !fs.existsSync(tlsCredentials.caCertPath)) {
        return res.status(404).send('Root CA certificate not available.');
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="edgeshare-ca.crt"');
    res.sendFile(tlsCredentials.caCertPath);
});

app.get('/api/qr', async (req, res) => {
    if (!isLocalhost(req.ip)) {
        return res.status(403).json({ error: "Access denied: Server controls can only be accessed via localhost/127.0.0.1." });
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    
    try {
        const ip = getLocalIp();
        const port = req.socket.localPort || PORT;
        const protocol = isHttps ? 'https' : 'http';
        const url = `${protocol}://${ip}:${port}/connect/${sessionManager.getPairToken()}`;
        
        const svgString = await qrcode.toString(url, { type: 'svg' });
        const dynamicQrCode = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgString)}`;
        
        res.json({ qr: dynamicQrCode, isPaired: sessionManager.getIsPaired(), token: sessionManager.getPairToken() });
    } catch (err) {
        console.error('Failed to generate QR code dynamically', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.get('/connect/:token', (req, res) => {
    if (sessionManager.isIpBlocked(req.ip)) {
        return res.status(403).send('Your IP is blocked.');
    }
    if (req.params.token === sessionManager.getPairToken()) {
        sessionManager.setPaired(true);
        io.emit('device_paired', { token: sessionManager.getPairToken() });
        res.redirect(`/phone.html?token=${sessionManager.getPairToken()}`);
    } else {
        res.status(403).send('Invalid or expired pairing token.');
    }
});

app.get('/sender.js', (req, res, next) => {
    if (!isLocalhost(req.ip)) {
        return res.status(403).send('// Access Denied: only localhost can access desktop scripts.');
    }
    next();
});

app.get(['/', '/index.html'], (req, res) => {
    if (!isLocalhost(req.ip)) {
        return res.status(403).send('<h2>Access Denied</h2><p>The server desktop dashboard is restricted and can only be accessed via localhost/127.0.0.1.</p>');
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

app.post('/upload', expressAuth, upload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
    }
    res.json({ 
        url: `/uploads/${req.file.filename}`, 
        name: req.file.originalname,
        mimeType: req.file.mimetype 
    });
});

app.use('/uploads', expressAuth, express.static(uploadsDir));

const messageHistory = [];
const HISTORY_LIMIT = 50;
io.use((socket, next) => {
    const ip = socket.handshake.address;
    if (sessionManager.isIpBlocked(ip)) {
        return next(new Error("ip_blocked"));
    }

    const clientToken = socket.handshake.auth.token;
    const role = socket.handshake.auth.role;

    if (role === 'desktop' && !isLocalhost(ip)) {
        console.warn(`[SECURITY] Rejected remote connection attempt for desktop role from IP: ${ip}`);
        return next(new Error("access_denied: desktop role restricted to localhost"));
    }

    if (clientToken === sessionManager.getPairToken()) {
        socket.role = role;
        return next();
    }
    
    return next(new Error("invalid_passcode"));
});

io.on('connection', (socket) => {
    const ip = socket.handshake.address;
    const userAgent = socket.handshake.headers['user-agent'] || '';
    
    const parser = new UAParser(userAgent);
    const parsedUa = parser.getResult();
    
    const deviceType = parsedUa.device.type || (parsedUa.os.name === 'iOS' || parsedUa.os.name === 'Android' ? 'mobile' : 'desktop');
    const browser = parsedUa.browser.name || 'Unknown Browser';
    const os = parsedUa.os.name || 'Unknown OS';
    const deviceInfoStr = `${deviceType}|${browser}|${os}`;

    const secChModelRaw = socket.handshake.headers['sec-ch-ua-model'] || '';
    const secChModel = secChModelRaw.replace(/^"|"$/g, '').trim() || null;
    const deviceModel = parsedUa.device.model || secChModel || null;
    const uaVendor = parsedUa.device.vendor || null;
    const initialBrand = inferBrandFromHints({ vendor: uaVendor, model: deviceModel, userAgent });

    const initialNetworkInfo = {
        vendor: initialBrand || uaVendor || null,
        brand: initialBrand || null,
        model: deviceModel,
        deviceCategory: deviceType,
        osGuess: os
    };

    console.log('A user connected:', socket.id, 'Role:', socket.role, 'IP:', ip, 'Device:', deviceInfoStr);

    const broadcastUsersUpdate = () => {
        io.emit('users_update', {
            active: sessionManager.getConnectedUsers(),
            blocked: sessionManager.getBlockedIps(),
            pending: sessionManager.getPendingRequests()
        });
    };

    let isApproved = sessionManager.approvedIps.has(ip);
    if (socket.role === 'phone' && !isApproved && sessionManager.approvedIps.size === 0 && !sessionManager.hasPhone()) {
        sessionManager.approvedIps.add(ip);
        sessionManager.approvedPhones.add(socket.id);
        sessionManager.setPaired(true);
        isApproved = true;
        console.log(`[AUTO-APPROVE] First phone client automatically allowed from IP: ${ip}`);
    }

    if (socket.role === 'phone' && !isApproved) {
        sessionManager.addPendingRequest(socket.id, ip, deviceInfoStr, initialNetworkInfo);
        broadcastUsersUpdate();
    } else {
        sessionManager.registerSocket(socket.id, socket.role, ip, deviceInfoStr, initialNetworkInfo);
        broadcastUsersUpdate();
        
        if (socket.role === 'phone') {
            io.to(socket.id).emit('device_paired', { token: sessionManager.getPairToken() });
            socket.emit('history', messageHistory);
        }
    }

    scanDevice(ip).then(networkInfo => {
        const resolvedBrand = inferBrandFromHints({
            vendor: networkInfo.brand || networkInfo.vendor || uaVendor,
            model: deviceModel,
            hostname: networkInfo.hostname,
            userAgent
        });
        const mergedInfo = {
            ...networkInfo,
            brand: resolvedBrand || networkInfo.brand || initialNetworkInfo.brand,
            vendor: resolvedBrand || networkInfo.vendor || initialNetworkInfo.vendor,
            model: deviceModel
        };
        sessionManager.updateNetworkInfo(socket.id, mergedInfo);
        console.log(`[SCAN] ${ip} → Brand: ${mergedInfo.brand || 'N/A'}, Model: ${mergedInfo.model || 'N/A'}, Host: ${mergedInfo.hostname || 'N/A'}, MAC: ${mergedInfo.mac || 'N/A'}, OS: ${mergedInfo.osGuess || 'N/A'}`);
        broadcastUsersUpdate();
    }).catch(err => {
        console.warn(`[SCAN] Failed for ${ip}:`, err.message);
    });
    
    if (socket.role === 'desktop') {
        socket.emit('history', messageHistory);
    }

    socket.on('send_message', (data) => {
        if (socket.role === 'phone' && !sessionManager.approvedPhones.has(socket.id)) {
            return;
        }
        
        const messageObj = {
            id: Date.now().toString(),
            type: data.type || 'text',
            text: data.text,
            url: data.url,
            name: data.name,
            mimeType: data.mimeType,
            timestamp: new Date().toISOString()
        };

        messageHistory.push(messageObj);
        if (messageHistory.length > HISTORY_LIMIT) {
            messageHistory.shift();
        }
        io.emit('receive_message', messageObj);
    });

    socket.on('typing', () => {
        const user = sessionManager.connectedUsers[socket.id];
        const deviceInfo = user ? user.userAgent : 'Unknown Device';
        socket.broadcast.emit('user_typing', { role: socket.role, id: socket.id, deviceInfo });
    });
    
    socket.on('stop_typing', () => {
        socket.broadcast.emit('user_stop_typing', { role: socket.role, id: socket.id });
    });

    socket.on('uploading', (data) => {
        const user = sessionManager.connectedUsers[socket.id];
        const deviceInfo = user ? user.userAgent : 'Unknown Device';
        socket.broadcast.emit('user_uploading', { role: socket.role, id: socket.id, deviceInfo, count: data?.count || 1 });
    });

    socket.on('stop_uploading', () => {
        socket.broadcast.emit('user_stop_uploading', { role: socket.role, id: socket.id });
    });


    socket.on('delete_message', (messageId) => {
        if (socket.role !== 'desktop') return;
        
        const msgIndex = messageHistory.findIndex(m => m.id === messageId);
        if (msgIndex !== -1) {
            const msg = messageHistory[msgIndex];
            if (msg.type === 'file' && msg.url) {
                try {
                    const urlObj = new URL(msg.url, 'http://localhost');
                    const filename = path.basename(urlObj.pathname);
                    const filePath = path.join(uploadsDir, filename);
                    if (fs.existsSync(filePath)) {
                        fs.unlinkSync(filePath);
                        console.log(`[DELETED] File removed by host: ${filename}`);
                    }
                } catch (err) {
                    console.error('Error deleting file:', err);
                }
            }
            messageHistory.splice(msgIndex, 1);
            io.emit('message_deleted', messageId);
        }
    });

    socket.on('clear_messages', () => {
        // Option to also delete all files on clear_messages? The user just asked for specific files right now.
        messageHistory.length = 0;
        io.emit('messages_cleared'); 
    });

    socket.on('admin_action', (data) => {
        if (socket.role !== 'desktop') return;
        
        const targetSocket = io.sockets.sockets.get(data.targetId);
        
        if (data.action === 'kick' && targetSocket) {
            targetSocket.emit('access_revoked', { reason: 'kicked', message: 'You have been kicked and disconnected by the desktop host.' });
            setTimeout(() => targetSocket.disconnect(true), 150);
        } else if (data.action === 'block') {
            const targetIp = data.targetId ? sessionManager.connectedUsers[data.targetId]?.ip : null;
            if (targetIp) {
                sessionManager.blockIp(targetIp);
                if (targetSocket) {
                    targetSocket.emit('access_revoked', { reason: 'blocked', message: 'Your device IP has been blocked from accessing the EdgeShare server.' });
                    setTimeout(() => targetSocket.disconnect(true), 150);
                }
            }
        } else if (data.action === 'unblock' && data.targetIp) {
            sessionManager.unblockIp(data.targetIp);
        } else if (data.action === 'approve_request' && data.targetId) {
            if (sessionManager.approveRequest(data.targetId)) {
                if (targetSocket) {
                    targetSocket.emit('device_paired', { token: sessionManager.getPairToken() });
                    targetSocket.emit('history', messageHistory);
                }
            }
        } else if (data.action === 'deny_request' && data.targetId) {
            sessionManager.denyRequest(data.targetId);
            if (targetSocket) {
                targetSocket.emit('request_denied');
                targetSocket.disconnect(true);
            }
        } else if (data.action === 'restart') {
            console.log('[SYSTEM] Service restart requested from desktop dashboard...');
            io.emit('service_restarting', { message: 'Server is restarting...' });
            
            setTimeout(() => {
                if (process.env.DOCKER === 'true') {
                    process.exit(1);
                } else {
                    const { spawn } = require('child_process');
                    const child = spawn(process.argv[0], process.argv.slice(1), {
                        env: process.env,
                        detached: true,
                        stdio: 'inherit'
                    });
                    child.unref();
                    process.exit(0);
                }
            }, 700);
            return;
        }
        
        broadcastUsersUpdate();
    });

    socket.on('request_users', () => {
        if (socket.role === 'desktop') {
            socket.emit('users_update', {
                active: sessionManager.getConnectedUsers(),
                blocked: sessionManager.getBlockedIps(),
                pending: sessionManager.getPendingRequests()
            });
        }
    });

    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);
        invalidateCache(ip);
        sessionManager.unregisterSocket(socket.id);
        broadcastUsersUpdate();
        
        socket.broadcast.emit('user_stop_typing', { role: socket.role, id: socket.id });
        socket.broadcast.emit('user_stop_uploading', { role: socket.role, id: socket.id });

        if (socket.role === 'phone') {
            io.emit('device_disconnected');
        }
    });
});

const PORT = process.env.PORT || 9999;
server.listen(PORT, '0.0.0.0', async () => {
    const ip = getLocalIp();
    const protocol = isHttps ? 'https' : 'http';
    console.log(`Server is running on port ${PORT} (${protocol.toUpperCase()})`);
    console.log(`Access on desktop: ${protocol}://localhost:${PORT}`);
    console.log(`[DEBUG] Detected network IP for phone: ${ip}`);
    
    try {
        const open = (await import('open')).default;
        await open(`${protocol}://localhost:${PORT}`);
    } catch (err) {
        console.error('Failed to open browser automatically:', err);
    }
});
