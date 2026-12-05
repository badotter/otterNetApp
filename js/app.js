const APP_VERSION = "1.0.4";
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

/**
 * Helper to read a varint from a Uint8Array at a specific offset.
 * Returns the value and the number of bytes read.
 */
function readVarint(buffer, offset) {
    let value = 0;
    let shift = 0;
    let bytesRead = 0;
    while (true) {
        const byte = buffer[offset + bytesRead];
        value |= (byte & 0x7F) << shift;
        bytesRead++;
        if ((byte & 0x80) === 0) break;
        shift += 7;
    }
    return { value, bytesRead };
}

/**
 * Parses a Meshtastic Data protobuf envelope.
 * Returns { portnum, payload, want_response, dest, source }
 */
function parseDataPacket(buffer) {
    let offset = 0;
    const result = {};

    while (offset < buffer.length) {
        const tag = buffer[offset];
        const fieldNumber = tag >> 3;
        const wireType = tag & 0x07;
        offset++;

        if (fieldNumber === 1) { // portnum
            const { value, bytesRead } = readVarint(buffer, offset);
            result.portnum = value;
            offset += bytesRead;
        } else if (fieldNumber === 2) { // payload
            const length = (buffer[offset] << 8) | buffer[offset + 1];
            offset += 2;
            result.payload = buffer.slice(offset, offset + length);
            offset += length;
        } else if (fieldNumber === 3) { // want_response
            const { value, bytesRead } = readVarint(buffer, offset);
            result.want_response = value !== 0;
            offset += bytesRead;
        } else if (fieldNumber === 4) { // dest
            const { value, bytesRead } = readVarint(buffer, offset);
            result.dest = value;
            offset += bytesRead;
        } else if (fieldNumber === 5) { // source
            const { value, bytesRead } = readVarint(buffer, offset);
            result.source = value;
            offset += bytesRead;
        } else {
            // Skip unknown fields
            if (wireType === 0) {
                const { bytesRead } = readVarint(buffer, offset);
                offset += bytesRead;
            } else {
                const length = (buffer[offset] << 8) | buffer[offset + 1];
                offset += 2 + length;
            }
        }
    }
    return result;
}

/**
 * Parses the NodeInfo payload to extract the Node Number.
 * Port 4 messages contain a NodeInfo message.
 */
function parseNodeInfo(payload) {
    // In the NodeInfo message, the 'num' field is the first field (varint).
    const { value: nodeNum, bytesRead } = readVarint(payload, 0);
    return nodeNum;
}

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

        const SERVICE_UUID = '6ba1b218-15a8-461f-9fa8-5dcae273eafd';
        const TO_RADIO_UUID = 'f75c76d2-129e-4dad-a1dd-7866124401e7';
        const FROM_RADIO_UUID = '2c55e69e-4993-11ed-b878-0242ac120002';
        const FROM_NUM_UUID = 'ed9da18c-a800-4f66-a670-aa7547e34453';
        const LOG_RADIO_UUID = '5a3d6e49-06e6-4423-9944-e9de8cdf9547';

        log(`Searching for Meshtastic Service: ${SERVICE_UUID}...`);
        const services = await server.getPrimaryServices();
        let foundService = null;

        for (const service of services) {
            if (service.uuid === SERVICE_UUID) {
                foundService = service;
                break;
            }
        }

        if (foundService) {
            const characteristics = await foundService.getCharacteristics();
            
            txCharacteristic = characteristics.find(c => c.uuid === TO_RADIO_UUID);
            rxCharacteristic = characteristics.find(c => c.uuid === FROM_RADIO_UUID);
            const fromNumChar = characteristics.find(c => c.uuid === FROM_NUM_UUID);
            const logChar = characteristics.find(c => c.uuid === LOG_RADIO_UUID);

            if (!txCharacteristic || !rxCharacteristic) {
                log(`Error: Could not find required characteristics in service ${SERVICE_UUID}`);
                log(`ToRadio: ${txCharacteristic ? 'Found' : 'NOT FOUND'}`);
                log(`FromRadio: ${rxCharacteristic ? 'Found' : 'NOT FOUND'}`);
                log(`FromNum: ${fromNumChar ? 'Found' : 'NOT FOUND'}`);
                log(`LogRadio: ${logChar ? 'Found' : 'NOT FOUND'}`);
                updateStatus('Error', 'Required characteristics missing.');
                return;
            }

            log("Meshtastic Service and characteristics identified.");
            
            await rxCharacteristic.startNotifications();
            rxCharacteristic.addEventListener('characteristicvaluechanged', (event) => {
                const buffer = new Uint8Array(event.target.value);
                const data = parseDataPacket(buffer);

                if (data && data.portnum === 4) {
                    const nodeNum = parseNodeInfo(data.payload);
                    log(`[Node Info] Found Node #${nodeNum}`);
                } else if (data && data.portnum === 1) {
                    const decoder = new TextDecoder();
                    log(`[Text Msg] ${decoder.decode(data.payload)}`);
                } else if (data && data.portnum === 6) {
                    log(`[Admin] Received admin packet`);
                } else {
                    const decoder = new TextDecoder();
                    try {
                        const raw = decoder.decode(buffer);
                        if (raw.trim().length > 0 && !raw.includes("Node Info")) {
                            log(raw);
                        }
                    } catch (e) {
                        // Handle binary data that can't be decoded as text
                    }
                }
            });

            if (fromNumChar) {
                fromNumChar.addEventListener('characteristicvaluechanged', (event) => {
                    log(`[FromNum Notification] Value: ${new Uint8Array(event.target.value).toString()}`);
                });
            }

            log("Notifications started. Receiving data...");
            updateStatus('Connected', 'Connected via Bluetooth.');
            connectBtn.disabled = true;
            commandInput.disabled = false;
            sendBtn.disabled = false;
        } else {
            log(`Could not find Meshtastic Service (${SERVICE_UUID}).`);
            services.forEach(s => log(`Found Service: ${s.uuid}`));
            updateStatus('Error', 'Meshtastic Service not found.');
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
