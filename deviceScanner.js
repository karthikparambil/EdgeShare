const { exec } = require('child_process');
const dns = require('dns').promises;
const os = require('os');
const fs = require('fs');

const scanCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const ouiDatabase = new Map();

function run(cmd, timeoutMs = 5000) {
    return new Promise((resolve) => {
        const child = exec(cmd, { timeout: timeoutMs }, (err, stdout) => {
            resolve(err ? '' : (stdout || '').trim());
        });
        setTimeout(() => {
            try { child.kill(); } catch (_) {}
            resolve('');
        }, timeoutMs + 200);
    });
}

function extractMac(text) {
    const match = text.match(/([0-9a-fA-F]{2}[:\-]){5}[0-9a-fA-F]{2}/);
    return match ? match[0].replace(/-/g, ':').toLowerCase() : null;
}

async function arpLookup(ip) {
    const output = await run(`arp -n ${ip}`, 2000);
    const mac = extractMac(output);

    let hostname = null;
    if (output) {
        const lines = output.split('\n');
        for (const line of lines) {
            if (line.includes(ip) || (mac && line.toLowerCase().includes(mac.split(':')[0]))) {
                const tokens = line.split(/\s+/);
                const first = tokens[0];
                if (first && !/^\d+\.\d+/.test(first) && first !== 'Address') {
                    hostname = first;
                }
                break;
            }
        }
    }

    return { mac, hostname };
}

async function nmapLookup(ip) {
    const pingOut = await run(`nmap -sn --host-timeout 4s ${ip}`, 7000);

    let mac = extractMac(pingOut);
    let hostname = null;
    let osGuess = null;
    let nmapVendor = null;

    const nmapVendorMatch = pingOut.match(/MAC Address:\s*[0-9a-fA-F:-]+\s*\(([^)]+)\)/i);
    if (nmapVendorMatch) {
        nmapVendor = nmapVendorMatch[1].trim();
    }

    const hostMatch = pingOut.match(/Nmap scan report for (.+?)(?:\s*\(|$)/i);
    if (hostMatch) {
        const candidate = hostMatch[1].trim();
        if (!/^\d+\.\d+\.\d+\.\d+$/.test(candidate)) {
            hostname = candidate;
        }
    }

    const osOut = await run(`nmap -O --osscan-guess --host-timeout 5s ${ip} 2>/dev/null`, 8000);
    if (osOut) {
        if (!mac) mac = extractMac(osOut);

        const osDetailMatch = osOut.match(/OS details:\s*(.+)/i) ||
                              osOut.match(/Running(?:\s+\(JUST GUESSING\))?:\s*(.+)/i);
        if (osDetailMatch) {
            osGuess = osDetailMatch[1].split(',')[0].trim();
        }
    }

    return { mac, hostname, osGuess, nmapVendor };
}

async function reverseDns(ip) {
    try {
        const hostnames = await dns.reverse(ip);
        return hostnames && hostnames.length > 0 ? hostnames[0] : null;
    } catch (_) {
        return null;
    }
}

function initOuiDatabase() {
    const candidatePaths = [
        '/usr/share/nmap/nmap-mac-prefixes',
        '/usr/share/ieee-data/oui.txt',
        '/var/lib/ieee-data/oui.txt'
    ];

    for (const filePath of candidatePaths) {
        if (fs.existsSync(filePath)) {
            try {
                const lines = fs.readFileSync(filePath, 'utf8').split('\n');
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i].trim();
                    if (!line || line.startsWith('#')) continue;
                    if (filePath.includes('nmap-mac-prefixes')) {
                        const prefix = line.substring(0, 6).toUpperCase();
                        const vendor = line.substring(7).trim();
                        if (prefix && vendor) ouiDatabase.set(prefix, vendor);
                    } else if (line.includes('(hex)')) {
                        const match = line.match(/^([0-9A-Fa-f]{2})[-:]([0-9A-Fa-f]{2})[-:]([0-9A-Fa-f]{2})\s+\(hex\)\s+(.+)$/);
                        if (match) {
                            const prefix = (match[1] + match[2] + match[3]).toUpperCase();
                            ouiDatabase.set(prefix, match[4].trim());
                        }
                    }
                }
                if (ouiDatabase.size > 0) {
                    console.log(`[deviceScanner] Loaded ${ouiDatabase.size} hardware vendor prefixes from ${filePath}`);
                    break;
                }
            } catch (err) {
                console.warn(`[deviceScanner] Warning reading ${filePath}:`, err.message);
            }
        }
    }
}
initOuiDatabase();

function vendorFromMac(mac) {
    if (!mac) return null;
    const cleanPrefix = mac.replace(/[:-]/g, '').substring(0, 6).toUpperCase();
    return ouiDatabase.get(cleanPrefix) || null;
}

async function scanDevice(ip) {
    if (!ip) return emptyResult();

    const cleanIp = ip.replace(/^::ffff:/, '');

    if (cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp.startsWith('127.')) {
        return { mac: 'localhost', hostname: os.hostname(), osGuess: `${os.type()} ${os.release()}`, vendor: null, deviceCategory: 'desktop' };
    }

    const cached = scanCache.get(cleanIp);
    if (cached && (Date.now() - cached.scannedAt) < CACHE_TTL_MS) {
        return cached;
    }

    const [arpResult, nmapResult, rdns] = await Promise.all([
        arpLookup(cleanIp),
        nmapLookup(cleanIp),
        reverseDns(cleanIp),
    ]);

    const mac = arpResult.mac || nmapResult.mac || null;
    const hostname = arpResult.hostname || nmapResult.hostname || rdns || null;
    const osGuess = nmapResult.osGuess || null;
    const vendor = vendorFromMac(mac) || nmapResult.nmapVendor || null;

    let deviceCategory = null;
    if (osGuess) {
        const og = osGuess.toLowerCase();
        if (og.includes('android') || og.includes('ios') || og.includes('iphone') || og.includes('ipad')) {
            deviceCategory = 'mobile';
        } else if (og.includes('windows') || og.includes('linux') || og.includes('mac os') || og.includes('macos') || og.includes('bsd')) {
            deviceCategory = 'desktop';
        } else if (og.includes('raspberry') || og.includes('openwrt') || og.includes('router') || og.includes('embedded')) {
            deviceCategory = 'iot';
        }
    }
    if (!deviceCategory && vendor) {
        const v = vendor.toLowerCase();
        const mobileKeywords = [
            'apple', 'samsung', 'huawei', 'xiaomi', 'oppo', 'vivo', 'realme', 
            'oneplus', 'google', 'motorola', 'transsion', 'infinix', 'tecno', 
            'sony mobile', 'lg electronics', 'nokia', 'honor', 'zte', 'meizu', 'asus'
        ];
        const desktopKeywords = ['dell', 'hp', 'lenovo', 'acer', 'msi', 'intel', 'asustek', 'gigabyte'];
        if (mobileKeywords.some(m => v.includes(m))) {
            deviceCategory = 'mobile';
        } else if (desktopKeywords.some(d => v.includes(d))) {
            deviceCategory = 'desktop';
        }
    }

    const result = {
        mac,
        hostname,
        osGuess,
        vendor,
        deviceCategory,
        scannedAt: Date.now(),
    };

    scanCache.set(cleanIp, result);
    return result;
}

function emptyResult() {
    return { mac: null, hostname: null, osGuess: null, vendor: null, deviceCategory: null };
}

function invalidateCache(ip) {
    if (!ip) return;
    scanCache.delete(ip.replace(/^::ffff:/, ''));
}

module.exports = { scanDevice, invalidateCache };
