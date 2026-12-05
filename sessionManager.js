const crypto = require('crypto');

class SessionManager {
    constructor() {
        this.pairToken = crypto.randomBytes(5).toString('hex');
        this.desktopSocketId = null;
        this.phoneSocketId = null;
        this.isPaired = false;
        this.connectedUsers = {};
        this.blockedIps = new Set();
        this.pendingRequests = new Map(); 
        this.approvedIps = new Set();
        this.approvedPhones = new Set();
    }

    getPairToken() {
        return this.pairToken;
    }

    getIsPaired() {
        return this.isPaired;
    }

    setPaired(status) {
        this.isPaired = status;
    }

    hasPhone() {
        return Boolean(this.phoneSocketId) || Object.values(this.connectedUsers).some(u => u.role === 'phone');
    }

    canPhoneConnect(socketId) {
        return true;
    }

    blockIp(ip) {
        this.blockedIps.add(ip);
        this.approvedIps.delete(ip); 
        
        for (const [id, req] of this.pendingRequests.entries()) {
            if (req.ip === ip) {
                this.pendingRequests.delete(id);
            }
        }
    }

    unblockIp(ip) {
        this.blockedIps.delete(ip);
    }

    isIpBlocked(ip) {
        return this.blockedIps.has(ip);
    }

    getBlockedIps() {
        return Array.from(this.blockedIps);
    }

    registerSocket(socketId, role, ip, userAgent = '', networkInfo = {}) {
        if (role === 'desktop') {
            this.desktopSocketId = socketId;
        } else if (role === 'phone') {
            this.phoneSocketId = socketId;
            if (this.approvedIps.has(ip)) {
                this.approvedPhones.add(socketId);
                this.isPaired = true;
            }
        }
        
        if (role === 'desktop' || this.approvedIps.has(ip) || this.approvedPhones.has(socketId)) {
            this.connectedUsers[socketId] = {
                id: socketId,
                role,
                ip,
                userAgent,
                mac: networkInfo.mac || null,
                hostname: networkInfo.hostname || null,
                osGuess: networkInfo.osGuess || null,
                vendor: networkInfo.vendor || null,
                brand: networkInfo.brand || networkInfo.vendor || null,
                model: networkInfo.model || null,
                isRandomizedMac: Boolean(networkInfo.isRandomizedMac),
                deviceCategory: networkInfo.deviceCategory || null,
                connectedAt: Date.now()
            };
        }
    }

    updateNetworkInfo(socketId, networkInfo = {}) {
        const user = this.connectedUsers[socketId];
        if (user) {
            user.mac = networkInfo.mac || user.mac;
            user.hostname = networkInfo.hostname || user.hostname;
            user.osGuess = networkInfo.osGuess || user.osGuess;
            user.vendor = networkInfo.vendor || user.vendor;
            user.brand = networkInfo.brand || user.brand || user.vendor;
            user.model = networkInfo.model || user.model;
            if (typeof networkInfo.isRandomizedMac === 'boolean') {
                user.isRandomizedMac = networkInfo.isRandomizedMac;
            }
            user.deviceCategory = networkInfo.deviceCategory || user.deviceCategory;
        }
        const pending = this.pendingRequests.get(socketId);
        if (pending) {
            pending.mac = networkInfo.mac || pending.mac;
            pending.hostname = networkInfo.hostname || pending.hostname;
            pending.osGuess = networkInfo.osGuess || pending.osGuess;
            pending.vendor = networkInfo.vendor || pending.vendor;
            pending.brand = networkInfo.brand || pending.brand || pending.vendor;
            pending.model = networkInfo.model || pending.model;
            if (typeof networkInfo.isRandomizedMac === 'boolean') {
                pending.isRandomizedMac = networkInfo.isRandomizedMac;
            }
            pending.deviceCategory = networkInfo.deviceCategory || pending.deviceCategory;
        }
    }

    addPendingRequest(socketId, ip, userAgent = '', networkInfo = {}) {
        this.pendingRequests.set(socketId, {
            id: socketId,
            ip,
            userAgent,
            mac: networkInfo.mac || null,
            hostname: networkInfo.hostname || null,
            osGuess: networkInfo.osGuess || null,
            vendor: networkInfo.vendor || null,
            brand: networkInfo.brand || networkInfo.vendor || null,
            model: networkInfo.model || null,
            isRandomizedMac: Boolean(networkInfo.isRandomizedMac),
            deviceCategory: networkInfo.deviceCategory || null,
            timestamp: Date.now()
        });
    }

    approveRequest(socketId) {
        const req = this.pendingRequests.get(socketId);
        if (req) {
            this.approvedIps.add(req.ip);
            this.approvedPhones.add(socketId);
            this.pendingRequests.delete(socketId);
            
            this.connectedUsers[socketId] = {
                id: socketId,
                role: 'phone',
                ip: req.ip,
                userAgent: req.userAgent,
                mac: req.mac || null,
                hostname: req.hostname || null,
                osGuess: req.osGuess || null,
                vendor: req.vendor || null,
                brand: req.brand || req.vendor || null,
                model: req.model || null,
                isRandomizedMac: Boolean(req.isRandomizedMac),
                deviceCategory: req.deviceCategory || null,
                connectedAt: Date.now()
            };
            return true;
        }
        return false;
    }

    denyRequest(socketId) {
        this.pendingRequests.delete(socketId);
    }

    isApproved(ip) {
        return this.approvedIps.has(ip);
    }

    getPendingRequests() {
        return Array.from(this.pendingRequests.values());
    }

    unregisterSocket(socketId) {
        const user = this.connectedUsers[socketId];
        delete this.connectedUsers[socketId];
        this.pendingRequests.delete(socketId);
        this.approvedPhones.delete(socketId);
        if (socketId === this.desktopSocketId) {
            this.desktopSocketId = null;
        } else if (this.phoneSocketId === socketId || (user && user.role === 'phone')) {
            if (this.phoneSocketId === socketId) {
                this.phoneSocketId = null;
            }
            const remainingPhones = Object.values(this.connectedUsers).some(u => u.role === 'phone');
            if (!remainingPhones) {
                this.isPaired = false;
            }
        }
    }

    getConnectedUsers() {
        return Object.values(this.connectedUsers);
    }
}

module.exports = new SessionManager();
