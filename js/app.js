const APP_VERSION = "1.0.1";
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
        
        // We use a broad name filter so we don't miss the device
        device = await navigator.bluetooth.requestDevice({
            filters: [
                { namePrefix: 'Heltec' },
                { namePrefix: 'Meshtastic' }
            ],
            optionalServices: [
    '6ba1b218-15a8-461f-9fa8-5dcae273eafd', // Mesh Service
    'f75c76d2-129e-4dad-a1dd-7866124401e7', // ToRadio
    '2c55e69e-4993-11ed-b878-0242ac120002', // FromRadio
    'ed9da18c-a800-4f66-a670-aa7547e34453', // FromNum
    '5a3d6e49-06e6-4423-9944-e9de8cdf9547'  // LogRadio
]
        });

        log(`Device selected: ${device.name}`);
        
        server = await device.gatt.connect();
        log("Connected to GATT server.");

        // Auto-discovery: Find the first service that looks like a serial port
        const services = await server.getPrimaryServices();
        let foundService = null;

        log(`Found ${services.length} primary services. Searching for Serial...`);

        for (const service of services) {
            try {
                const characteristics = await service.getCharacteristics();
                const hasWrite = characteristics.some(c => c.properties.write || c.properties.writeWithoutResponse);
                const hasNotify = characteristics.some(c => c.properties.notify);

                if (hasWrite && hasNotify) {
                    foundService = service;
                    break;
                }
            } catch (e) {
                // Some services might not be accessible, skip them
            }
        }

        if (foundService) {
            const characteristics = await foundService.getCharacteristics();
            // Pick the write characteristic
            txCharacteristic = characteristics.find(c => c.properties.write || c.properties.writeWithoutResponse);
            // Pick the notify characteristic
            rxCharacteristic = characteristics.find(c => c.properties.notify);

            log("Serial service identified automatically.");
            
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
        } else {
            log("Could not automatically find a Serial service. Logging all service UUIDs for debug:");
            services.forEach(s => log(`Service: ${s.uuid}`));
            updateStatus('Error', 'Serial service not found.');
        }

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
