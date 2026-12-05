const connectBtn = document.getElementById('connect-btn');
const statusEl = document.getElementById('connection-status');
const outputLog = document.getElementById('output-log');
const commandInput = document.getElementById('command-input');
const sendBtn = document.getElementById('send-btn');

let device;
let server;
let txCharacteristic;
let rxCharacteristic;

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

// Check for Web Bluetooth support on load
window.onload = () => {
    log("App initialized. Checking Web Bluetooth support...");
    if (!('bluetooth' in navigator)) {
        updateStatus('Unsupported', 'Web Bluetooth API is not supported in this browser.');
        connectBtn.disabled = true;
    } else {
        updateStatus('Ready', 'Web Bluetooth detected. Ready to connect.');
    }
};

connectBtn.addEventListener('click', async () => {
    log("Connect button clicked.");
    try {
        updateStatus('Connecting...', 'Requesting device...');
        log("Requesting Bluetooth device...");
        
        // Filter for common Heltec/Bluetooth serial devices
        // We use a name prefix filter and a service UUID for the Nordic UART Service (NUS)
        device = await navigator.bluetooth.requestDevice({
            filters: [
                { namePrefix: 'Heltec' },
                { namePrefix: 'Meshtastic' },
                { services: ['6e400001-b5a3-483e-a1f7-10c999222893'] }
            ],
            optionalServices: ['6e400001-b5a3-483e-a1f7-10c999222893']
        });

        log(`Device selected: ${device.name}`);
        
        server = await device.gatt.connect();
        log("Connected to GATT server.");

        // Nordic UART Service UUID
        const NUS_SERVICE_UUID = '6e400001-b5a3-483e-a1f7-10c999222893';
        const service = await server.getPrimaryService(NUS_SERVICE_UUID);
        
        // Characteristic UUIDs for NUS
        // TX (Write) is usually 0x2802, RX (Notify) is 0x2803
        txCharacteristic = await service.getCharacteristic('6e400001-b5a3-0000-b5a3-000000000000'); 
        rxCharacteristic = await service.getCharacteristic('6e400001-b5a3-0000-b5a3-000000000001');

        log("Found UART characteristics.");

        // Setup notifications for RX (reading data)
        await rxCharacteristic.startNotifications();
        rxCharacteristic.addEventListener('characteristicvaluechanged', (event) => {
            const value = new TextDecoder().decode(event.target.value);
            if (value.trim().length > 0) {
                log(value);
            }
        });

        log("Notifications started. Receiving data...");
        
        updateStatus('Connected', 'Connected via Bluetooth.');
        connectBtn.disabled = true;
        commandInput.disabled = false;
        sendBtn.disabled = false;

        // Handle unexpected disconnection
        device.addEventListener('gattserverdisconnected', onDisconnected);

    } catch (err) {
        log(`CRITICAL ERROR: ${err.name} - ${err.message}`);
        updateStatus('Error', err.message);
    }
});

async function onDisconnected() {
    log("Connection lost.");
    updateStatus('Disconnected', 'Connection lost.');
    connectBtn.disabled = false;
    commandInput.disabled = true;
    sendBtn.disabled = true;
}

sendBtn.addEventListener('click', async () => {
    const msg = commandInput.value;
    if (!msg || !txCharacteristic) {
        log("Error: Cannot send. Bluetooth characteristic not ready or message empty.");
        return;
    }

    try {
        log(`Attempting to send: ${msg}`);
        const encoder = new TextEncoder();
        const data = encoder.encode(msg + '\n');
        
        // Write data to the TX characteristic
        await txCharacteristic.writeValue(data);
        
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

// Clear log button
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
