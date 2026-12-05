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
    const [numOut, hostOut] = await Promise.all([
        run(`arp -n ${ip}`, 2000),
        run(`arp -a ${ip}`, 2000)
    ]);
    const mac = extractMac(numOut) || extractMac(hostOut);

    let hostname = null;
    if (hostOut) {
        // `arp -a <ip>` format: "hostname (192.168.1.5) at aa:bb:cc:dd:ee:ff [ether] on wlan0"
        const match = hostOut.match(/^([^\s?(]+)\s+\(/);
        if (match && match[1] && !/^\d+\.\d+\.\d+\.\d+$/.test(match[1]) && match[1] !== '?') {
            hostname = match[1];
        }
    }
    if (!hostname && numOut) {
        const lines = numOut.split('\n');
        for (const line of lines) {
            if (line.includes(ip) || (mac && line.toLowerCase().includes(mac.split(':')[0]))) {
                const tokens = line.split(/\s+/);
                const first = tokens[0];
                if (first && !/^\d+\.\d+/.test(first) && first !== 'Address' && first !== '?') {
                    hostname = first;
                }
                break;
            }
        }
    }

    return { mac, hostname };
}

async function getentLookup(ip) {
    const out = await run(`getent hosts ${ip}`, 2000);
    if (!out) return null;
    const parts = out.split(/\s+/);
    if (parts.length >= 2 && parts[1] && !/^\d+\.\d+\.\d+\.\d+$/.test(parts[1])) {
        return parts[1];
    }
    return null;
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

function isRandomizedMac(mac) {
    if (!mac || mac === 'localhost') return false;
    const firstOctet = parseInt(mac.split(/[:-]/)[0], 16);
    return !Number.isNaN(firstOctet) && (firstOctet & 0x02) !== 0;
}

function normalizeVendorName(raw) {
    if (!raw) return null;
    const lower = raw.toLowerCase();
    const known = [
        ['apple', 'Apple'],
        ['samsung', 'Samsung'],
        ['xiaomi', 'Xiaomi'],
        ['redmi', 'Xiaomi'],
        ['poco', 'Xiaomi'],
        ['google', 'Google'],
        ['oneplus', 'OnePlus'],
        ['oppo', 'OPPO'],
        ['realme', 'Realme'],
        ['vivo', 'vivo'],
        ['motorola', 'Motorola'],
        ['huawei', 'Huawei'],
        ['honor', 'Honor'],
        ['nothing', 'Nothing'],
        ['sony', 'Sony'],
        ['nokia', 'Nokia'],
        ['hmd global', 'Nokia'],
        ['asus', 'ASUS'],
        ['lenovo', 'Lenovo'],
        ['lg electronics', 'LG'],
        ['zte', 'ZTE'],
        ['tecno', 'TECNO'],
        ['infinix', 'Infinix'],
        ['transsion', 'Transsion']
    ];
    for (const [needle, brand] of known) {
        if (lower.includes(needle)) return brand;
    }
    return raw;
}

function inferBrandFromHints({ vendor, model, hostname, userAgent } = {}) {
    if (vendor) {
        const norm = normalizeVendorName(vendor);
        if (norm) return norm;
    }

    const modelStr = (model || '').trim();
    if (modelStr) {
        const m = modelStr.toLowerCase();
        if (m.includes('iphone') || m.includes('ipad') || m.includes('ipod')) return 'Apple';
        if (m.startsWith('sm-') || m.startsWith('gt-') || m.startsWith('sch-') || m.includes('galaxy')) return 'Samsung';
        if (m.includes('pixel')) return 'Google';
        if (m.includes('redmi') || m.includes('poco') || m.startsWith('mi ') || /^m\d{4}/.test(m) || /^2[1-9]\d{3}[a-z0-9]{4,}/.test(m)) return 'Xiaomi';
        if (m.includes('oneplus') || /^(le|in|ne|kb|gm|dn|ac|be)\d{4}/.test(m)) return 'OnePlus';
        if (m.startsWith('cph')) return 'OPPO';
        if (m.startsWith('rmx') || m.includes('realme')) return 'Realme';
        if (m.startsWith('v2') || m.includes('vivo')) return 'vivo';
        if (m.includes('moto') || m.startsWith('xt')) return 'Motorola';
        if (m.includes('nothing') || /^a0\d{2}/.test(m)) return 'Nothing';
        if (m.startsWith('xq-')) return 'Sony';
        if (m.startsWith('ta-') || m.includes('nokia')) return 'Nokia';
    }

    const hostStr = (hostname || '').toLowerCase();
    if (hostStr) {
        if (hostStr.includes('iphone') || hostStr.includes('ipad') || hostStr.includes('macbook')) return 'Apple';
        if (hostStr.includes('galaxy') || hostStr.includes('samsung')) return 'Samsung';
        if (hostStr.includes('pixel')) return 'Google';
        if (hostStr.includes('oneplus')) return 'OnePlus';
        if (hostStr.includes('xiaomi') || hostStr.includes('redmi') || hostStr.includes('poco')) return 'Xiaomi';
        if (hostStr.includes('oppo')) return 'OPPO';
        if (hostStr.includes('realme')) return 'Realme';
        if (hostStr.includes('vivo')) return 'vivo';
        if (hostStr.includes('motorola') || hostStr.includes('moto-')) return 'Motorola';
        if (hostStr.includes('nothing')) return 'Nothing';
        if (hostStr.includes('huawei')) return 'Huawei';
        if (hostStr.includes('honor')) return 'Honor';
    }

    const ua = (userAgent || '').toLowerCase();
    if (ua.includes('iphone') || ua.includes('ipad')) return 'Apple';

    return null;
}

function vendorFromMac(mac) {
    if (!mac) return null;
    const cleanPrefix = mac.replace(/[:-]/g, '').substring(0, 6).toUpperCase();
    return ouiDatabase.get(cleanPrefix) || null;
}

function simplifyOsName(rawOs) {
    if (!rawOs) return null;
    const lower = rawOs.toLowerCase();
    if (lower.includes('android')) return 'Android';
    if (lower.includes('ios') || lower.includes('iphone') || lower.includes('ipad')) return 'iOS';
    if (lower.includes('mac os') || lower.includes('macos') || lower.includes('darwin')) return 'macOS';
    if (lower.includes('windows')) return 'Windows';
    if (lower.includes('linux')) return 'Linux';
    if (lower.includes('chrome os') || lower.includes('cros')) return 'ChromeOS';
    if (lower.includes('bsd')) return 'BSD';
    return rawOs.split(/\s+/)[0];
}

async function scanDevice(ip) {
    if (!ip) return emptyResult();

    const cleanIp = ip.replace(/^::ffff:/, '');

    if (cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp.startsWith('127.')) {
        return { mac: 'localhost', hostname: os.hostname(), osGuess: simplifyOsName(os.type()), vendor: null, brand: null, isRandomizedMac: false, deviceCategory: 'desktop' };
    }

    const cached = scanCache.get(cleanIp);
    if (cached && (Date.now() - cached.scannedAt) < CACHE_TTL_MS) {
        return cached;
    }

    const [arpResult, nmapResult, rdns, getentHost] = await Promise.all([
        arpLookup(cleanIp),
        nmapLookup(cleanIp),
        reverseDns(cleanIp),
        getentLookup(cleanIp),
    ]);

    const mac = arpResult.mac || nmapResult.mac || null;
    const hostname = arpResult.hostname || nmapResult.hostname || getentHost || rdns || null;
    const osGuess = simplifyOsName(nmapResult.osGuess);
    const rawVendor = vendorFromMac(mac) || nmapResult.nmapVendor || null;
    const randomizedMac = isRandomizedMac(mac);
    const brand = inferBrandFromHints({ vendor: rawVendor, hostname });
    const vendor = brand || rawVendor;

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
        brand,
        isRandomizedMac: randomizedMac,
        deviceCategory,
        scannedAt: Date.now(),
    };

    scanCache.set(cleanIp, result);
    return result;
}

function emptyResult() {
    return { mac: null, hostname: null, osGuess: null, vendor: null, brand: null, isRandomizedMac: false, deviceCategory: null };
}

function invalidateCache(ip) {
    if (!ip) return;
    scanCache.delete(ip.replace(/^::ffff:/, ''));
}

module.exports = { scanDevice, invalidateCache, inferBrandFromHints };
