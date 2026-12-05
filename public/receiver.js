const loginOverlay = document.getElementById('loginOverlay');
const mainApp = document.getElementById('mainApp');
const loginError = document.getElementById('loginError');

const urlParams = new URLSearchParams(window.location.search);
let token = urlParams.get('token') || localStorage.getItem('edgeshare_passcode') || localStorage.getItem('textit_passcode');

let e2eeKeyPair = null;
let e2eeRoomKey = null;
let pendingHistory = null;
let pendingMessages = [];

function updateE2EEBadge() {
    const badge = document.getElementById('e2eeBadge');
    if (!badge || typeof EdgeShareE2EE === 'undefined') return;
    if (e2eeRoomKey) {
        const fp = EdgeShareE2EE.getFingerprint(e2eeRoomKey);
        badge.textContent = `🔒 E2EE (${fp})`;
        badge.title = `End-to-End Encrypted (X25519 + ChaCha20-Poly1305)\nSafety Code: ${fp}`;
        badge.style.background = 'rgba(16, 185, 129, 0.12)';
        badge.style.color = '#10b981';
        badge.style.borderColor = 'rgba(16, 185, 129, 0.3)';
    } else {
        badge.textContent = '🔒 Exchanging keys...';
        badge.style.background = 'rgba(245, 158, 11, 0.12)';
        badge.style.color = '#f59e0b';
        badge.style.borderColor = 'rgba(245, 158, 11, 0.3)';
    }
}

function initPhoneE2EE(activeToken) {
    if (!activeToken || typeof EdgeShareE2EE === 'undefined') return;
    const storageKey = `edgeshare_e2ee_phone_${activeToken}`;
    try {
        const saved = sessionStorage.getItem(storageKey);
        if (saved) {
            const parsed = JSON.parse(saved);
            e2eeKeyPair = {
                privateKey: EdgeShareE2EE.fromBase64(parsed.privateKey),
                publicKey: EdgeShareE2EE.fromBase64(parsed.publicKey)
            };
            if (parsed.roomKey) {
                e2eeRoomKey = EdgeShareE2EE.fromBase64(parsed.roomKey);
            }
            updateE2EEBadge();
            return;
        }
    } catch (e) {
        console.warn('Could not restore phone E2EE state:', e);
    }
    e2eeKeyPair = EdgeShareE2EE.generateKeyPair();
    try {
        sessionStorage.setItem(storageKey, JSON.stringify({
            privateKey: EdgeShareE2EE.toBase64(e2eeKeyPair.privateKey),
            publicKey: EdgeShareE2EE.toBase64(e2eeKeyPair.publicKey)
        }));
    } catch (e) {
        console.warn('Could not persist phone E2EE keypair:', e);
    }
    updateE2EEBadge();
}

function clearPhoneE2EE(activeToken) {
    e2eeKeyPair = null;
    e2eeRoomKey = null;
    pendingHistory = null;
    pendingMessages = [];
    if (activeToken) {
        try { sessionStorage.removeItem(`edgeshare_e2ee_phone_${activeToken}`); } catch (e) {}
    }
    updateE2EEBadge();
}

async function fetchAndDecryptFileUrl(url, mimeType) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const encBuf = await res.arrayBuffer();
    const decBytes = EdgeShareE2EE.decryptBytes(e2eeRoomKey, new Uint8Array(encBuf));
    return URL.createObjectURL(new Blob([decBytes], { type: mimeType || 'application/octet-stream' }));
}

const socket = io({ 
    transports: ['websocket'],
    autoConnect: false
});

function attemptLogin(passcode) {
    initPhoneE2EE(passcode);
    socket.auth = { token: passcode, role: 'phone' };
    socket.connect();
}

socket.on('connect', () => {
    loginOverlay.style.display = 'none';
    loginError.style.display = 'none';
    
    const waitingOverlay = document.getElementById('waitingOverlay');
    if (waitingOverlay) waitingOverlay.style.display = 'flex';

    if (e2eeKeyPair && typeof EdgeShareE2EE !== 'undefined') {
        socket.emit('e2ee_register_key', {
            publicKey: EdgeShareE2EE.toBase64(e2eeKeyPair.publicKey)
        });
    }
});

socket.on('device_paired', (data) => {
    const waitingOverlay = document.getElementById('waitingOverlay');
    if (waitingOverlay) waitingOverlay.style.display = 'none';
    
    mainApp.style.display = 'flex';
    const activeToken = data.token || socket.auth.token;
    localStorage.setItem('edgeshare_passcode', activeToken);
    if (!e2eeKeyPair) initPhoneE2EE(activeToken);
    if (e2eeKeyPair && typeof EdgeShareE2EE !== 'undefined') {
        socket.emit('e2ee_register_key', {
            publicKey: EdgeShareE2EE.toBase64(e2eeKeyPair.publicKey)
        });
    }
});

socket.on('e2ee_key_exchange', (data) => {
    if (!e2eeKeyPair || !data || !data.senderPublicKey || !data.encryptedRoomKey) return;
    try {
        const desktopPub = EdgeShareE2EE.fromBase64(data.senderPublicKey);
        const sharedKey = EdgeShareE2EE.deriveSharedKey(e2eeKeyPair.privateKey, desktopPub);
        e2eeRoomKey = EdgeShareE2EE.aeadDecrypt(sharedKey, EdgeShareE2EE.fromBase64(data.encryptedRoomKey));

        const activeToken = token || socket.auth?.token;
        if (activeToken) {
            try {
                sessionStorage.setItem(`edgeshare_e2ee_phone_${activeToken}`, JSON.stringify({
                    privateKey: EdgeShareE2EE.toBase64(e2eeKeyPair.privateKey),
                    publicKey: EdgeShareE2EE.toBase64(e2eeKeyPair.publicKey),
                    roomKey: EdgeShareE2EE.toBase64(e2eeRoomKey)
                }));
            } catch (e) {}
        }
        updateE2EEBadge();

        if (pendingHistory !== null) {
            const hist = pendingHistory;
            pendingHistory = null;
            messageList.innerHTML = '';
            hist.forEach(msg => messageList.appendChild(createMessageElement(msg)));
        }
        if (pendingMessages.length > 0) {
            const queued = pendingMessages.splice(0, pendingMessages.length);
            queued.forEach(msg => messageList.appendChild(createMessageElement(msg)));
        }
    } catch (err) {
        console.error('Failed to unwrap E2EE room key:', err);
    }
});

socket.on('request_denied', () => {
    const waitingOverlay = document.getElementById('waitingOverlay');
    if (waitingOverlay) waitingOverlay.style.display = 'none';
    
    loginOverlay.style.display = 'flex';
    loginError.style.display = 'block';
    loginError.textContent = 'Access request denied by server.';
    clearPhoneE2EE(token || socket.auth?.token);
    localStorage.removeItem('edgeshare_passcode');
    localStorage.removeItem('textit_passcode');
});

function revokeClientAccess(messageText) {
    if (mainApp) mainApp.style.display = 'none';
    const waitingOverlay = document.getElementById('waitingOverlay');
    if (waitingOverlay) waitingOverlay.style.display = 'none';
    if (loginOverlay) loginOverlay.style.display = 'none';
    
    const msgList = document.getElementById('messageList');
    if (msgList) msgList.innerHTML = '';
    
    clearPhoneE2EE(token || socket.auth?.token);
    localStorage.removeItem('edgeshare_passcode');
    localStorage.removeItem('textit_passcode');
    
    const revokedOverlay = document.getElementById('revokedOverlay');
    const revokedMessage = document.getElementById('revokedMessage');
    if (revokedMessage && messageText) revokedMessage.textContent = messageText;
    if (revokedOverlay) revokedOverlay.style.display = 'flex';
}

socket.on('access_revoked', (data) => {
    revokeClientAccess(data.message || 'Your connection access has been revoked by the desktop server.');
    socket.disconnect();
});

socket.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') {
        const revokedOverlay = document.getElementById('revokedOverlay');
        if (revokedOverlay && revokedOverlay.style.display !== 'flex') {
            revokeClientAccess('You have been disconnected by the desktop host.');
        }
    }
});

socket.on("connect_error", (err) => {
    if (err.message === "invalid_passcode") {
        loginError.style.display = 'block';
        loginError.textContent = 'Invalid or expired connection token.';
        localStorage.removeItem('edgeshare_passcode');
        localStorage.removeItem('textit_passcode');
        socket.disconnect();
    } else if (err.message === "device_limit_reached") {
        loginError.style.display = 'block';
        loginError.textContent = 'Another device is already connected.';
        localStorage.removeItem('edgeshare_passcode');
        localStorage.removeItem('textit_passcode');
        socket.disconnect();
    } else if (err.message === "ip_blocked") {
        revokeClientAccess('Your device IP has been blocked by the administrator.');
        socket.disconnect();
    }
});

if (token) {
    attemptLogin(token);
} else {
    loginError.style.display = 'block';
    loginError.textContent = 'No connection token provided.';
}
const messageList = document.getElementById('messageList');

function createMessageElement(message) {
    const div = document.createElement('div');
    div.className = 'message-item phone-message-item';
    div.setAttribute('data-id', message.id);

    let resolvedText = message.text;
    let resolvedName = message.name;
    let resolvedMimeType = message.mimeType;
    let isEncrypted = false;
    let decryptError = false;

    if (message.e2ee) {
        isEncrypted = true;
        if (e2eeRoomKey && typeof EdgeShareE2EE !== 'undefined') {
            try {
                const dec = EdgeShareE2EE.decryptJSON(e2eeRoomKey, message.e2ee);
                resolvedText = dec.text || '';
                resolvedName = dec.name || 'file';
                resolvedMimeType = dec.mimeType || 'application/octet-stream';
            } catch (err) {
                console.error('Failed to decrypt message:', err);
                decryptError = true;
                resolvedText = '🔒 Unable to decrypt message (key mismatch)';
                resolvedName = 'Encrypted File (locked)';
            }
        } else {
            decryptError = true;
            resolvedText = '🔒 Waiting for E2EE key...';
            resolvedName = 'Encrypted File (locked)';
        }
    }
    
    const contentDiv = document.createElement('div');
    contentDiv.className = 'message-content';
    
    if (message.type === 'file' && !decryptError) {
        if (resolvedMimeType && resolvedMimeType.startsWith('image/')) {
            const wrapper = document.createElement('div');
            wrapper.className = 'privacy-wrapper';
            wrapper.addEventListener('click', (e) => {
                if (!wrapper.classList.contains('revealed')) {
                    e.preventDefault();
                    wrapper.classList.add('revealed');
                }
            });

            const placeholder = document.createElement('div');
            placeholder.className = 'privacy-placeholder';
            placeholder.innerHTML = `<svg viewBox="0 0 24 24"><path d="M11.83 9L15 12.16V12a3 3 0 0 0-3-3h-.17zm-4.3.8l1.55 1.55c-.05.21-.08.42-.08.65a3 3 0 0 0 3 3c.22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7z"/></svg><span>Hidden</span>`;
            wrapper.appendChild(placeholder);

            const img = document.createElement('img');
            img.className = 'message-image';
            img.alt = resolvedName;
            if (isEncrypted) {
                fetchAndDecryptFileUrl(message.url, resolvedMimeType)
                    .then(blobUrl => { img.src = blobUrl; })
                    .catch(err => {
                        console.error('Failed to decrypt image:', err);
                        img.alt = 'Failed to decrypt image';
                    });
            } else {
                img.src = message.url;
            }
            wrapper.appendChild(img);
            contentDiv.appendChild(wrapper);
        } else {
            const fileLink = document.createElement('a');
            fileLink.href = isEncrypted ? '#' : message.url;
            if (!isEncrypted) {
                fileLink.target = '_blank';
                fileLink.download = resolvedName;
            }
            fileLink.className = 'message-file';
            const iconSvg = `<svg class="message-file-icon" viewBox="0 0 24 24"><path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>`;
            const nameSpan = document.createElement('span');
            nameSpan.textContent = (isEncrypted ? '🔒 ' : '') + resolvedName;
            fileLink.innerHTML = iconSvg;
            fileLink.appendChild(nameSpan);
            if (isEncrypted) {
                fileLink.addEventListener('click', async (e) => {
                    e.preventDefault();
                    try {
                        const blobUrl = await fetchAndDecryptFileUrl(message.url, resolvedMimeType);
                        const a = document.createElement('a');
                        a.href = blobUrl;
                        a.download = resolvedName;
                        document.body.appendChild(a);
                        a.click();
                        document.body.removeChild(a);
                        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
                    } catch (err) {
                        alert('Failed to decrypt file: ' + err.message);
                    }
                });
            }
            contentDiv.appendChild(fileLink);
        }
    } else {
        contentDiv.textContent = resolvedText;
    }
    
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'message-actions';
    
    if (message.type === 'file' && !decryptError) {
        const downloadBtn = document.createElement('button');
        downloadBtn.className = 'primary';
        downloadBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Download File';
        downloadBtn.addEventListener('click', async () => {
            if (isEncrypted) {
                try {
                    const blobUrl = await fetchAndDecryptFileUrl(message.url, resolvedMimeType);
                    const a = document.createElement('a');
                    a.href = blobUrl;
                    a.download = resolvedName;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
                } catch (err) {
                    alert('Failed to decrypt file: ' + err.message);
                }
            } else {
                const a = document.createElement('a');
                a.href = message.url;
                a.download = resolvedName;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
            }
        });
        actionsDiv.appendChild(downloadBtn);
    } else if (!decryptError) {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'primary';
        copyBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg> Copy to Clipboard';
        
        copyBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(resolvedText);
                const originalText = copyBtn.innerHTML;
                copyBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg> Copied!';
                copyBtn.style.backgroundColor = 'var(--success-color)';
                copyBtn.style.color = '#fff';
                setTimeout(() => {
                    copyBtn.innerHTML = originalText;
                    copyBtn.style.backgroundColor = '';
                    copyBtn.style.color = '';
                }, 2000);
            } catch (err) {
                console.error('Failed to copy text: ', err);
                const textArea = document.createElement("textarea");
                textArea.value = resolvedText;
                document.body.appendChild(textArea);
                textArea.focus();
                textArea.select();
                try {
                    document.execCommand('copy');
                    const originalText = copyBtn.innerHTML;
                    copyBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg> Copied!';
                    copyBtn.style.backgroundColor = 'var(--success-color)';
                    copyBtn.style.color = '#fff';
                    setTimeout(() => {
                        copyBtn.innerHTML = originalText;
                        copyBtn.style.backgroundColor = '';
                        copyBtn.style.color = '';
                    }, 2000);
                } catch (err) {
                    console.error('Fallback: Oops, unable to copy', err);
                }
                document.body.removeChild(textArea);
            }
        });
        
        actionsDiv.appendChild(copyBtn);
    }
    
    div.appendChild(contentDiv);
    div.appendChild(actionsDiv);
    
    return div;
}

socket.on('history', (messages) => {
    if (!e2eeRoomKey && messages.some(m => m.e2ee)) {
        pendingHistory = messages;
        return;
    }
    messageList.innerHTML = '';
    messages.forEach(msg => {
        messageList.appendChild(createMessageElement(msg));
    });
    const historySection = document.querySelector('.history-section');
    if (historySection) historySection.scrollTop = historySection.scrollHeight;
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
});

socket.on('receive_message', (message) => {
    if (message.e2ee && !e2eeRoomKey) {
        pendingMessages.push(message);
        return;
    }
    messageList.appendChild(createMessageElement(message));
    const historySection = document.querySelector('.history-section');
    if (historySection) historySection.scrollTop = historySection.scrollHeight;
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
});

socket.on('messages_cleared', () => {
    messageList.innerHTML = '';
});

socket.on('message_deleted', (messageId) => {
    const el = document.querySelector(`.message-item[data-id="${messageId}"]`);
    if (el) el.remove();
});

const messageInput = document.getElementById('messageInput');
const sendBtn = document.getElementById('sendBtn');
const attachBtn = document.getElementById('attachBtn');
const fileInput = document.getElementById('fileInput');
const uploadProgressContainer = document.getElementById('uploadProgressContainer');
const uploadFileName = document.getElementById('uploadFileName');
const uploadPercent = document.getElementById('uploadPercent');
const uploadProgressBar = document.getElementById('uploadProgressBar');

if (attachBtn && fileInput) {
    attachBtn.addEventListener('click', () => {
        fileInput.click();
    });

    fileInput.addEventListener('change', (e) => {
        const filesToUpload = Array.from(e.target.files);
        uploadFiles(filesToUpload);
        fileInput.value = ''; 
    });
}

let currentUploadXhr = null;
let isUploadCancelled = false;

const cancelUploadBtn = document.getElementById('cancelUploadBtn');
if (cancelUploadBtn) {
    cancelUploadBtn.addEventListener('click', () => {
        if (typeof window.cancelCurrentUpload === 'function') {
            window.cancelCurrentUpload();
        } else {
            isUploadCancelled = true;
            if (currentUploadXhr) {
                currentUploadXhr.abort();
            }
            uploadProgressContainer.style.display = 'none'; if(typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
            socket.emit('stop_uploading');
        }
    });
}

let uploadQueue = [];
let batchFiles = [];
let isUploading = false;
let currentUploadIndex = 0;
let totalUploadCount = 0;
let totalBytesToUpload = 0;
let bytesUploadedSoFar = 0;

window.cancelCurrentUpload = function() {
    const batchFileIndex = batchFiles.findIndex(f => f.status === 'uploading');
    if (batchFileIndex === -1) {
        // If nothing is uploading, we just cancel everything
        isUploadCancelled = true;
        uploadProgressContainer.style.display = 'none'; if(typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
        socket.emit('stop_uploading');
        resetQueueState();
        return;
    }

    const batchFile = batchFiles[batchFileIndex];
    if (currentUploadXhr) {
        currentUploadXhr.abort();
    }
    totalBytesToUpload -= batchFile.file.size;
    batchFiles.splice(batchFileIndex, 1);
    renderQueueList();
};

function renderQueueList() {
    const container = document.getElementById('queueListContainer');
    if (!container) return;
    if (batchFiles.length <= 1) {
        container.style.display = 'none';
        container.innerHTML = '';
        return;
    }
    container.style.display = 'flex';
    container.innerHTML = '';
    
    batchFiles.forEach(f => {
        const chip = document.createElement('div');
        let bg = 'rgba(255,255,255,0.05)';
        let border = 'var(--border-color)';
        let opacity = '1';
        let iconTxt = '🕒';
        
        if (f.status === 'done') {
            iconTxt = '✅';
            opacity = '0.5';
            border = '#10b981';
        } else if (f.status === 'uploading') {
            iconTxt = '⏳';
            border = '#3b82f6';
            bg = 'rgba(59, 130, 246, 0.1)';
            chip.id = 'current-uploading-chip';
        }
        
        chip.style.cssText = `background: ${bg}; border-radius: 16px; padding: 4px 10px; font-size: 0.75rem; white-space: nowrap; border: 1px solid ${border}; display: flex; align-items: center; gap: 6px; flex-shrink: 0; opacity: ${opacity}; transition: all 0.3s ease;`;
        
        const name = document.createElement('span');
        name.textContent = f.file.name;
        name.style.maxWidth = '100px';
        name.style.overflow = 'hidden';
        name.style.textOverflow = 'ellipsis';
        
        const icon = document.createElement('span');
        icon.textContent = iconTxt;
        
        chip.appendChild(name);
        chip.appendChild(icon);
        container.appendChild(chip);
    });
    
    setTimeout(() => {
        const uploadingChip = document.getElementById('current-uploading-chip');
        if (uploadingChip) {
            uploadingChip.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        }
    }, 50);
}

async function processQueue() {
    if (isUploading) return;
    if (uploadQueue.length === 0) {
        uploadProgressContainer.style.display = 'none'; if(typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
        uploadProgressBar.style.width = '0%';
        socket.emit('stop_uploading');
        resetQueueState();
        return;
    }

    isUploading = true;
    uploadProgressContainer.style.display = 'block'; if(typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
    const currentToken = token || socket.auth?.token;

    if (totalUploadCount === 0) {
        totalUploadCount = uploadQueue.length;
    }
    
    socket.emit('uploading', { count: totalUploadCount - currentUploadIndex }); 

    while (uploadQueue.length > 0) {
        if (isUploadCancelled) {
            uploadQueue = [];
            break;
        }

        const fileObj = uploadQueue.shift();
        const file = fileObj.file;
        fileObj.status = 'uploading';
        currentUploadIndex++;
        renderQueueList();
        
        let fileToUpload = file;
        let encryptedMeta = null;
        if (e2eeRoomKey && typeof EdgeShareE2EE !== 'undefined') {
            try {
                uploadFileName.textContent = `Encrypting: ${file.name}`;
                const plainBuf = await file.arrayBuffer();
                const encBytes = EdgeShareE2EE.encryptBytes(e2eeRoomKey, new Uint8Array(plainBuf));
                fileToUpload = new File([encBytes], 'encrypted.bin', { type: 'application/octet-stream' });
                encryptedMeta = EdgeShareE2EE.encryptJSON(e2eeRoomKey, {
                    name: file.name,
                    mimeType: file.type || 'application/octet-stream'
                });
            } catch (encErr) {
                console.error('File encryption failed:', encErr);
                alert('Failed to encrypt file: ' + encErr.message);
                continue;
            }
        }

        if (totalUploadCount > 1) {
            uploadFileName.textContent = `Uploading (${currentUploadIndex}/${totalUploadCount}): ${file.name}`;
        } else {
            uploadFileName.textContent = `Uploading: ${file.name}`;
        }
        
        await new Promise((resolve, reject) => {
            const formData = new FormData();
            formData.append('file', fileToUpload);
            
            const xhr = new XMLHttpRequest();
            currentUploadXhr = xhr;
            xhr.open('POST', '/upload');
            xhr.setRequestHeader('Authorization', currentToken);
            
            let lastLoaded = 0;
            let lastTime = Date.now();

            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                    const percentComplete = Math.round(((bytesUploadedSoFar + event.loaded) / totalBytesToUpload) * 100);
                    uploadProgressBar.style.width = `${percentComplete}%`;
                    const ssFrame = document.getElementById('ssFrame');
                    if (ssFrame && ssFrame.contentWindow) {
                        ssFrame.contentWindow.postMessage({ type: 'progress', progress: percentComplete }, '*');
                    }
                    
                    const now = Date.now();
                    const timeDiff = (now - lastTime) / 1000;
                    
                    if (timeDiff >= 0.5 || event.loaded === event.total) {
                        const bytesDiff = event.loaded - lastLoaded;
                        const speedBps = timeDiff > 0 ? bytesDiff / timeDiff : 0;
                        
                        let speedText = '';
                        if (speedBps > 1024 * 1024) {
                            speedText = (speedBps / (1024 * 1024)).toFixed(1) + ' MB/s';
                        } else if (speedBps > 1024) {
                            speedText = (speedBps / 1024).toFixed(1) + ' KB/s';
                        } else {
                            speedText = Math.round(speedBps) + ' B/s';
                        }
                        
                        uploadPercent.textContent = `${percentComplete}% - ${speedText}`;
                        lastLoaded = event.loaded;
                        lastTime = now;
                    } else if (!uploadPercent.textContent.includes('-')) {
                        uploadPercent.textContent = `${percentComplete}%`;
                    }
                }
            };
            
            xhr.onload = () => {
                bytesUploadedSoFar += file.size;
                fileObj.status = 'done';
                renderQueueList();
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const data = JSON.parse(xhr.responseText);
                        if (encryptedMeta) {
                            socket.emit('send_message', { 
                                type: 'file',
                                url: data.url + '?token=' + encodeURIComponent(currentToken),
                                e2ee: encryptedMeta
                            });
                        } else {
                            socket.emit('send_message', { 
                                type: 'file',
                                text: '', 
                                url: data.url + '?token=' + encodeURIComponent(currentToken),
                                name: data.name,
                                mimeType: data.mimeType 
                            });
                        }
                        resolve();
                    } catch (err) {
                        console.error('Invalid JSON response:', err);
                        reject(err);
                    }
                } else {
                    console.error('Upload failed', xhr.responseText);
                    alert('Upload failed: ' + xhr.statusText);
                    reject(new Error(xhr.statusText));
                }
            };
            
            xhr.onerror = () => {
                if (!isUploadCancelled) {
                    console.error('Error uploading file');
                    alert('Error uploading file. Check connection.');
                }
                reject(new Error('Network error'));
            };
            
            xhr.onabort = () => {
                resolve();
            };
            
            xhr.send(formData);
        }).catch(err => {
            if (!isUploadCancelled) console.error(err);
        });
    }
    
    currentUploadXhr = null;
    isUploading = false;
    
    if (isUploadCancelled) {
        uploadProgressContainer.style.display = 'none'; if(typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
        uploadProgressBar.style.width = '0%';
        socket.emit('stop_uploading');
        resetQueueState();
    } else {
        setTimeout(() => {
            if (uploadQueue.length === 0 && !isUploading) {
                uploadProgressContainer.style.display = 'none'; if(typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
                uploadProgressBar.style.width = '0%';
                socket.emit('stop_uploading');
                resetQueueState();
            }
        }, 1000);
    }
}

function resetQueueState() {
    currentUploadIndex = 0;
    totalUploadCount = 0;
    totalBytesToUpload = 0;
    bytesUploadedSoFar = 0;
    batchFiles = [];
    renderQueueList();
}

function uploadFiles(files) {
    if (!files || files.length === 0) return;
    if (isUploadCancelled) isUploadCancelled = false;
    for (let i = 0; i < files.length; i++) {
        const fileObj = { file: files[i], status: 'queued', id: Date.now() + i };
        uploadQueue.push(fileObj);
        batchFiles.push(fileObj);
        totalBytesToUpload += files[i].size;
        totalUploadCount++;
    }
    renderQueueList();
    processQueue();
}

function sendMessage() {
    if (!messageInput) return;
    const text = messageInput.value.trim();
    if (text) {
        if (e2eeRoomKey && typeof EdgeShareE2EE !== 'undefined') {
            const encryptedPayload = EdgeShareE2EE.encryptJSON(e2eeRoomKey, { text });
            socket.emit('send_message', { type: 'text', e2ee: encryptedPayload });
        } else {
            socket.emit('send_message', { type: 'text', text });
        }
        socket.emit('stop_typing');
        messageInput.value = '';
        messageInput.focus();
    }
}

if (sendBtn) {
    sendBtn.addEventListener('click', sendMessage);
}

if (messageInput) {
    messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });
}

const dragOverlay = document.getElementById('dragOverlay');
let dragCounter = 0;

window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragCounter++;
    if (dragOverlay) dragOverlay.style.display = 'flex';
});

window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragCounter--;
    if (dragCounter === 0) {
        if (dragOverlay) dragOverlay.style.display = 'none';
    }
});

window.addEventListener('dragover', (e) => {
    e.preventDefault();
});

window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    if (dragOverlay) dragOverlay.style.display = 'none';
    
    if (e.dataTransfer && e.dataTransfer.files) {
        uploadFiles(e.dataTransfer.files);
    }
});

// Activity Indicator Logic
let activityIndicator = document.getElementById('activityIndicator');
if (!activityIndicator) {
    activityIndicator = document.createElement('div');
    activityIndicator.id = 'activityIndicator';
    activityIndicator.className = 'activity-indicator';
    const historySection = document.querySelector('.history-section');
    if (historySection) {
        historySection.appendChild(activityIndicator);
    }
}

const activeUsers = new Map();

function updateActivityIndicator() {
    if(!activityIndicator) return;
    
    if (activeUsers.size === 0) {
        activityIndicator.classList.remove('active');
        if (typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
        return;
    }
    
    let textParts = [];
    for (const [id, data] of activeUsers.entries()) {
        const role = data.role === 'phone' ? 'Phone' : 'Desktop';
        let devName = role;
        if (data.deviceInfo && data.deviceInfo !== 'Unknown Device') {
            const parts = data.deviceInfo.split('|');
            if (parts.length === 3) {
                const b = parts[1];
                const o = parts[2];
                if (b !== 'Unknown Browser' && o !== 'Unknown OS') {
                    devName = `${b} on ${o}`;
                } else if (o !== 'Unknown OS') {
                    devName = o;
                } else if (b !== 'Unknown Browser') {
                    devName = b;
                } else {
                    devName = parts[0] === 'mobile' ? 'Mobile' : 'Desktop';
                }
            }
        }
        
        if (data.type === 'uploading') {
            textParts.push(`${devName} is sharing ${data.count > 1 ? data.count + ' files' : 'a file'}`);
        } else if (data.type === 'typing') {
            textParts.push(`${devName} is typing`);
        }
    }
    
    activityIndicator.innerHTML = `<span>${textParts.join(', ')}</span><div class="typing-dots"><span></span><span></span><span></span></div>`;
    activityIndicator.classList.add('active');
    const historySection = document.querySelector('.history-section');
    if (historySection) historySection.scrollTop = historySection.scrollHeight;
    if (typeof toggleScreensaverBtn === 'function') toggleScreensaverBtn();
    const ssFrame = document.getElementById('ssFrame');
    if (ssFrame && ssFrame.contentWindow) {
        ssFrame.contentWindow.postMessage({ type: 'remote_uploading' }, '*');
    }
}

socket.on('user_typing', (data) => {
    const existing = activeUsers.get(data.id);
    if (!existing || existing.type !== 'uploading') {
        activeUsers.set(data.id, { type: 'typing', role: data.role, deviceInfo: data.deviceInfo });
        updateActivityIndicator();
    }
});

socket.on('user_stop_typing', (data) => {
    const existing = activeUsers.get(data.id);
    if (existing && existing.type === 'typing') {
        activeUsers.delete(data.id);
        updateActivityIndicator();
    }
});

socket.on('user_uploading', (data) => {
    activeUsers.set(data.id, { type: 'uploading', role: data.role, deviceInfo: data.deviceInfo, count: data.count });
    updateActivityIndicator();
});

socket.on('user_stop_uploading', (data) => {
    const existing = activeUsers.get(data.id);
    if (existing && existing.type === 'uploading') {
        activeUsers.delete(data.id);
        updateActivityIndicator();
    }
});

let typingTimeout = null;
if (typeof messageInput !== 'undefined' && messageInput) {
    messageInput.addEventListener('input', () => {
        socket.emit('typing');
        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => {
            socket.emit('stop_typing');
        }, 1500);
    });
}

const screensaverBtn = document.getElementById('screensaverBtn');
if (screensaverBtn) {
    screensaverBtn.addEventListener('click', () => {
        let ssFrame = document.getElementById('ssFrame');
        if (!ssFrame) {
            ssFrame = document.createElement('iframe');
            ssFrame.id = 'ssFrame';
            ssFrame.src = 'screensaver.html';
            ssFrame.allow = 'fullscreen; screen-wake-lock';
            ssFrame.style.cssText = 'position:fixed; top:0; left:0; width:100vw; height:100vh; border:none; z-index:999999; background:#000;';
            document.body.appendChild(ssFrame);
            
            try {
                if (ssFrame.requestFullscreen) {
                    ssFrame.requestFullscreen().catch(e => console.log(e));
                } else if (ssFrame.webkitRequestFullscreen) {
                    ssFrame.webkitRequestFullscreen();
                }
            } catch(e) {}
            
            const closeHandler = (e) => {
                if (e.data === 'close_screensaver') {
                    if (ssFrame && ssFrame.parentNode) {
                        ssFrame.parentNode.removeChild(ssFrame);
                    }
                    window.removeEventListener('message', closeHandler);
                }
            };
            window.addEventListener('message', closeHandler);
        }
    });
}

function toggleScreensaverBtn() {
    const btn = document.getElementById('screensaverBtn');
    if (!btn) return;
    
    let isRemoteUploading = false;
    if (typeof activeUsers !== 'undefined') {
        for (const data of activeUsers.values()) {
            if (data.type === 'uploading') {
                isRemoteUploading = true;
                break;
            }
        }
    }
    
    if (isUploading || isRemoteUploading) {
        btn.style.display = 'flex';
    } else {
        btn.style.display = 'none';
    }
}
