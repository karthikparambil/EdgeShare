/**
 * EdgeShare End-to-End Encryption (E2EE) Module
 *
 * Pure-JS implementation so it works in ALL browser contexts including
 * plain HTTP over LAN (e.g. http://192.168.x.x:9999) where WebCrypto
 * `crypto.subtle` is unavailable.
 *
 * Primitives:
 *  - CSPRNG: `crypto.getRandomValues` (available in non-secure contexts)
 *  - Key Exchange: X25519 (RFC 7748)
 *  - KDF / Fingerprint: SHA-256 (FIPS 180-4)
 *  - AEAD: ChaCha20-Poly1305 (RFC 8439)
 *
 * Works both in Browser (attaches `window.EdgeShareE2EE`) and Node.js (`module.exports`).
 */
(function (root) {
    'use strict';

    // ==================== Random Bytes ====================
    function randomBytes(length) {
        const buf = new Uint8Array(length);
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.getRandomValues) {
            // getRandomValues has a 65536-byte limit per call
            for (let i = 0; i < length; i += 65536) {
                globalThis.crypto.getRandomValues(buf.subarray(i, Math.min(i + 65536, length)));
            }
            return buf;
        }
        if (typeof require !== 'undefined') {
            const nodeCrypto = require('crypto');
            const rb = nodeCrypto.randomBytes(length);
            buf.set(rb);
            return buf;
        }
        throw new Error('No secure random number generator available');
    }

    // ==================== Base64 / Hex Helpers ====================
    function toBase64(bytes) {
        if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
            return Buffer.from(bytes).toString('base64');
        }
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }

    function fromBase64(str) {
        if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
            return new Uint8Array(Buffer.from(str, 'base64'));
        }
        const binary = atob(str);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    function toHex(bytes) {
        let hex = '';
        for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, '0');
        }
        return hex;
    }

    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder();

    // ==================== SHA-256 ====================
    const SHA256_K = new Uint32Array([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);

    function rotr32(x, n) {
        return (x >>> n) | (x << (32 - n));
    }

    function sha256(data) {
        const msg = data instanceof Uint8Array ? data : textEncoder.encode(String(data));
        const bitLen = msg.length * 8;
        const padLen = ((msg.length + 9 + 63) & ~63);
        const padded = new Uint8Array(padLen);
        padded.set(msg);
        padded[msg.length] = 0x80;
        const view = new DataView(padded.buffer);
        view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
        view.setUint32(padLen - 4, bitLen >>> 0, false);

        let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
        let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
        const w = new Uint32Array(64);

        for (let offset = 0; offset < padLen; offset += 64) {
            for (let i = 0; i < 16; i++) {
                w[i] = view.getUint32(offset + i * 4, false);
            }
            for (let i = 16; i < 64; i++) {
                const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
                const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
            }
            let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
            for (let i = 0; i < 64; i++) {
                const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
                const ch = (e & f) ^ (~e & g);
                const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
                const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
                const maj = (a & b) ^ (a & c) ^ (b & c);
                const temp2 = (S0 + maj) >>> 0;
                h = g; g = f; f = e; e = (d + temp1) >>> 0;
                d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
            }
            h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
            h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
        }

        const out = new Uint8Array(32);
        const outView = new DataView(out.buffer);
        outView.setUint32(0, h0, false); outView.setUint32(4, h1, false);
        outView.setUint32(8, h2, false); outView.setUint32(12, h3, false);
        outView.setUint32(16, h4, false); outView.setUint32(20, h5, false);
        outView.setUint32(24, h6, false); outView.setUint32(28, h7, false);
        return out;
    }

    // ==================== X25519 (RFC 7748) ====================
    const P25519 = (1n << 255n) - 19n;
    const A24 = 121665n;

    function modP(x) {
        const r = x % P25519;
        return r < 0n ? r + P25519 : r;
    }

    function modPow(base, exp, mod) {
        let res = 1n;
        let b = base % mod;
        let e = exp;
        while (e > 0n) {
            if (e & 1n) res = (res * b) % mod;
            b = (b * b) % mod;
            e >>= 1n;
        }
        return res;
    }

    function decodeLittleEndian255(bytes) {
        let n = 0n;
        for (let i = 31; i >= 0; i--) {
            n = (n << 8n) | BigInt(bytes[i]);
        }
        // RFC 7748: clear bit 255 for u-coordinate
        n &= (1n << 255n) - 1n;
        return n;
    }

    function encodeLittleEndian256(n) {
        const out = new Uint8Array(32);
        let v = modP(n);
        for (let i = 0; i < 32; i++) {
            out[i] = Number(v & 0xffn);
            v >>= 8n;
        }
        return out;
    }

    function clampScalar(k) {
        const c = new Uint8Array(k);
        c[0] &= 248;
        c[31] &= 127;
        c[31] |= 64;
        return c;
    }

    function x25519(scalarBytes, uBytes) {
        const k = clampScalar(scalarBytes);
        const u = decodeLittleEndian255(uBytes);

        let x_1 = u;
        let x_2 = 1n;
        let z_2 = 0n;
        let x_3 = u;
        let z_3 = 1n;
        let swap = 0n;

        for (let t = 254; t >= 0; t--) {
            const k_t = BigInt((k[t >> 3] >> (t & 7)) & 1);
            swap ^= k_t;
            if (swap) {
                [x_2, x_3] = [x_3, x_2];
                [z_2, z_3] = [z_3, z_2];
            }
            swap = k_t;

            const A = modP(x_2 + z_2);
            const AA = modP(A * A);
            const B = modP(x_2 - z_2);
            const BB = modP(B * B);
            const E = modP(AA - BB);
            const C = modP(x_3 + z_3);
            const D = modP(x_3 - z_3);
            const DA = modP(D * A);
            const CB = modP(C * B);
            const sumDACB = modP(DA + CB);
            const diffDACB = modP(DA - CB);
            x_3 = modP(sumDACB * sumDACB);
            z_3 = modP(x_1 * modP(diffDACB * diffDACB));
            x_2 = modP(AA * BB);
            z_2 = modP(E * modP(AA + modP(A24 * E)));
        }

        if (swap) {
            [x_2, x_3] = [x_3, x_2];
            [z_2, z_3] = [z_3, z_2];
        }

        const result = modP(x_2 * modPow(z_2, P25519 - 2n, P25519));
        return encodeLittleEndian256(result);
    }

    const X25519_BASEPOINT = new Uint8Array(32);
    X25519_BASEPOINT[0] = 9;

    function generateKeyPair() {
        const privateKey = clampScalar(randomBytes(32));
        const publicKey = x25519(privateKey, X25519_BASEPOINT);
        return { privateKey, publicKey };
    }

    function deriveSharedKey(privateKey, peerPublicKey) {
        const sharedSecret = x25519(privateKey, peerPublicKey);
        // Check for all-zero low-order point
        let nonZero = 0;
        for (let i = 0; i < 32; i++) nonZero |= sharedSecret[i];
        if (nonZero === 0) {
            throw new Error('Invalid peer public key (low-order point)');
        }
        const label = textEncoder.encode('edgeshare-e2ee-v1');
        const input = new Uint8Array(sharedSecret.length + label.length);
        input.set(sharedSecret, 0);
        input.set(label, sharedSecret.length);
        return sha256(input);
    }

    // ==================== ChaCha20 (RFC 8439) ====================
    function rotl32(v, n) {
        return ((v << n) | (v >>> (32 - n))) >>> 0;
    }

    function quarterRound(s, a, b, c, d) {
        s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
        s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
        s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
        s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
    }

    function readU32LE(buf, offset) {
        return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0;
    }

    function chacha20Block(key, counter, nonce) {
        const state = new Uint32Array(16);
        state[0] = 0x61707865;
        state[1] = 0x3320646e;
        state[2] = 0x79622d32;
        state[3] = 0x6b206574;
        for (let i = 0; i < 8; i++) {
            state[4 + i] = readU32LE(key, i * 4);
        }
        state[12] = counter >>> 0;
        state[13] = readU32LE(nonce, 0);
        state[14] = readU32LE(nonce, 4);
        state[15] = readU32LE(nonce, 8);

        const working = new Uint32Array(state);
        for (let i = 0; i < 10; i++) {
            quarterRound(working, 0, 4, 8, 12);
            quarterRound(working, 1, 5, 9, 13);
            quarterRound(working, 2, 6, 10, 14);
            quarterRound(working, 3, 7, 11, 15);
            quarterRound(working, 0, 5, 10, 15);
            quarterRound(working, 1, 6, 11, 12);
            quarterRound(working, 2, 7, 8, 13);
            quarterRound(working, 3, 4, 9, 14);
        }

        const out = new Uint8Array(64);
        const view = new DataView(out.buffer);
        for (let i = 0; i < 16; i++) {
            view.setUint32(i * 4, (working[i] + state[i]) >>> 0, true);
        }
        return out;
    }

    function chacha20Xor(key, counter, nonce, data) {
        const out = new Uint8Array(data.length);
        let ctr = counter >>> 0;
        for (let offset = 0; offset < data.length; offset += 64) {
            const block = chacha20Block(key, ctr, nonce);
            const end = Math.min(64, data.length - offset);
            for (let i = 0; i < end; i++) {
                out[offset + i] = data[offset + i] ^ block[i];
            }
            ctr = (ctr + 1) >>> 0;
        }
        return out;
    }

    // ==================== Poly1305 (RFC 8439) ====================
    const P1305 = (1n << 130n) - 5n;

    function leBytesToBigInt(bytes) {
        let r = 0n;
        for (let i = bytes.length - 1; i >= 0; i--) {
            r = (r << 8n) | BigInt(bytes[i]);
        }
        return r;
    }

    function poly1305Mac(oneTimeKey, data) {
        const rBytes = new Uint8Array(oneTimeKey.subarray(0, 16));
        rBytes[3] &= 15;
        rBytes[7] &= 15;
        rBytes[11] &= 15;
        rBytes[15] &= 15;
        rBytes[4] &= 252;
        rBytes[8] &= 252;
        rBytes[12] &= 252;

        const r = leBytesToBigInt(rBytes);
        const s = leBytesToBigInt(oneTimeKey.subarray(16, 32));

        let acc = 0n;
        for (let i = 0; i < data.length; i += 16) {
            const chunk = data.subarray(i, Math.min(i + 16, data.length));
            const blockVal = leBytesToBigInt(chunk) | (1n << BigInt(chunk.length * 8));
            acc = ((acc + blockVal) * r) % P1305;
        }

        acc = acc + s;
        const tag = new Uint8Array(16);
        for (let i = 0; i < 16; i++) {
            tag[i] = Number(acc & 0xffn);
            acc >>= 8n;
        }
        return tag;
    }

    function constantTimeEqual(a, b) {
        if (a.length !== b.length) return false;
        let diff = 0;
        for (let i = 0; i < a.length; i++) {
            diff |= a[i] ^ b[i];
        }
        return diff === 0;
    }

    function buildPoly1305Input(aad, ciphertext) {
        const aadPad = (16 - (aad.length % 16)) % 16;
        const ctPad = (16 - (ciphertext.length % 16)) % 16;
        const totalLen = aad.length + aadPad + ciphertext.length + ctPad + 16;
        const macData = new Uint8Array(totalLen);
        let pos = 0;
        macData.set(aad, pos); pos += aad.length + aadPad;
        macData.set(ciphertext, pos); pos += ciphertext.length + ctPad;
        const view = new DataView(macData.buffer);
        view.setUint32(pos, aad.length >>> 0, true);
        view.setUint32(pos + 4, Math.floor(aad.length / 0x100000000), true);
        view.setUint32(pos + 8, ciphertext.length >>> 0, true);
        view.setUint32(pos + 12, Math.floor(ciphertext.length / 0x100000000), true);
        return macData;
    }

    // ==================== AEAD: ChaCha20-Poly1305 ====================
    function aeadEncrypt(key, plaintext, aad) {
        const nonce = randomBytes(12);
        const aadBytes = aad || new Uint8Array(0);
        const otk = chacha20Block(key, 0, nonce).subarray(0, 32);
        const ciphertext = chacha20Xor(key, 1, nonce, plaintext);
        const macData = buildPoly1305Input(aadBytes, ciphertext);
        const tag = poly1305Mac(otk, macData);

        const packed = new Uint8Array(12 + ciphertext.length + 16);
        packed.set(nonce, 0);
        packed.set(ciphertext, 12);
        packed.set(tag, 12 + ciphertext.length);
        return packed;
    }

    function aeadDecrypt(key, packed, aad) {
        if (!packed || packed.length < 28) {
            throw new Error('Encrypted payload is too short');
        }
        const aadBytes = aad || new Uint8Array(0);
        const nonce = packed.subarray(0, 12);
        const ciphertext = packed.subarray(12, packed.length - 16);
        const tag = packed.subarray(packed.length - 16);

        const otk = chacha20Block(key, 0, nonce).subarray(0, 32);
        const macData = buildPoly1305Input(aadBytes, ciphertext);
        const expectedTag = poly1305Mac(otk, macData);

        if (!constantTimeEqual(tag, expectedTag)) {
            throw new Error('Decryption failed: authentication tag mismatch');
        }
        return chacha20Xor(key, 1, nonce, ciphertext);
    }

    // ==================== High-Level EdgeShare Helpers ====================
    function encryptJSON(key, obj) {
        const jsonBytes = textEncoder.encode(JSON.stringify(obj));
        const packed = aeadEncrypt(key, jsonBytes);
        return toBase64(packed);
    }

    function decryptJSON(key, base64Str) {
        const packed = fromBase64(base64Str);
        const plainBytes = aeadDecrypt(key, packed);
        return JSON.parse(textDecoder.decode(plainBytes));
    }

    function encryptBytes(key, bytes) {
        return aeadEncrypt(key, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    }

    function decryptBytes(key, packed) {
        return aeadDecrypt(key, packed instanceof Uint8Array ? packed : new Uint8Array(packed));
    }

    function getFingerprint(roomKey) {
        const label = textEncoder.encode('edgeshare-fingerprint-v1');
        const input = new Uint8Array(roomKey.length + label.length);
        input.set(roomKey, 0);
        input.set(label, roomKey.length);
        const hash = sha256(input);
        const hex = toHex(hash.subarray(0, 6)).toUpperCase();
        return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
    }

    const api = {
        randomBytes,
        toBase64,
        fromBase64,
        toHex,
        sha256,
        generateKeyPair,
        deriveSharedKey,
        aeadEncrypt,
        aeadDecrypt,
        encryptJSON,
        decryptJSON,
        encryptBytes,
        decryptBytes,
        getFingerprint
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.EdgeShareE2EE = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
