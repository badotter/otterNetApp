const connectBtn = document.getElementById('connect-btn');
const statusEl = document.getElementById('connection-status');
const outputLog = document.getElementById('output-log');
const commandInput = document.getElementById('command-input');
const sendBtn = document.getElementById('send-btn');

let port;
let reader;
let writer;

const log = (msg) => {
    const div = document.createElement('div');
    div.textContent = `> ${msg}`;
    outputLog.appendChild(div);
    outputLog.scrollTop = outputLog.scrollHeight;
};

const updateStatus = (status, message = "") => {
    statusEl.textContent = status;
    if (status === 'Connected') {
        statusEl.className = 'connected';
    } else if (status === 'Disconnected') {
        statusEl.className = 'disconnected';
    } else {
        statusEl.className = ''; 
    }
    if (message) log(`[Status] ${message}`);
};

// Check for WebSerial support on load
window.onload = () => {
    log("App initialized. Checking WebSerial support...");
    if (!('serial' in navigator)) {
        updateStatus('Unsupported', 'WebSerial API is not supported in this browser.');
        connectBtn.disabled = true;
    } else {
        updateStatus('Ready', 'WebSerial detected. Ready to connect.');
    }
};

connectBtn.addEventListener('click', async () => {
    log("Connect button clicked.");
    try {
        updateStatus('Connecting...', 'Requesting port...');
        log("Requesting serial port from browser...");
        
        port = await navigator.serial.requestPort();
        log("Port requested successfully. Opening...");

        await port.open({ baudRate: 115200 });
        log("Port opened successfully.");
        
        updateStatus('Connected', 'Connected to Heltec.');
        connectBtn.disabled = true;
        commandInput.disabled = false;
        sendBtn.disabled = false;

        log("Starting read loop...");
        readLoop();
    } catch (err) {
        log(`CRITICAL ERROR: ${err.name} - ${err.message}`);
        updateStatus('Error', err.message);
    }
});

async function readLoop() {
    try {
        while (port && port.readable) {
            reader = port.readable.getReader();
            log("Reader active.");
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                
                const text = new TextDecoder().decode(value);
                if (text.trim().length > 0) {
                    log(text);
                }
            }
            break;
        }
    } catch (err) {
        log(`Read Loop Error: ${err.name} - ${err.message}`);
    } finally {
        if (reader) {
            try { await reader.releaseLock(); } catch(e) {}
            log("Reader lock released.");
        }
        updateStatus('Disconnected', 'Connection lost.');
        connectBtn.disabled = false;
        commandInput.disabled = true;
        sendBtn.disabled = true;
    }
}

sendBtn.addEventListener('click', async () => {
    const msg = commandInput.value;
    if (!msg || !port || !port.writable) {
        log("Error: Cannot send. Port not ready or message empty.");
        return;
    }

    try {
        log(`Attempting to send: ${msg}`);
        const encoder = new TextEncoder();
        writer = port.writable.getWriter();
        await writer.write(encoder.encode(msg + '\n'));
        await writer.releaseLock();
        
        log(`Sent: ${msg}`);
        commandInput.value = '';
    } catch (err) {
        log(`Error sending: ${err.name} - ${err.message}`);
    }
});

commandInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        sendBtn.click();
    }
});

// Added a clear button for easier debugging
const clearBtn = document.createElement('button');
clearBtn.textContent = "Clear Log";
clearBtn.style.marginTop = "10px";
clearBtn.style.display = "block";
clearBtn.style.padding = "10px";
clearBtn.style.backgroundColor = "#444";
clearBtn.style.color = "white";
clearBtn.style.border = "none";
clearBtn.style.borderRadius = "4px";
clearBtn.style.cursor = "pointer";
clearBtn.onclick = () => { outputLog.innerHTML = ""; };
document.getElementById('connection-area').appendChild(clearBtn);
