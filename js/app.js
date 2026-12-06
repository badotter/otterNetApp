// otterNet Web Client: talks to a Meshtastic radio (Heltec V3) over Web Bluetooth.
//
// Flow (https://meshtastic.org/docs/development/device/client-api/):
//   1. Connect, find the Meshtastic service and its toRadio / fromRadio / fromNum characteristics.
//   2. Subscribe to fromNum. A notification there means "packets waiting on fromRadio".
//   3. Write ToRadio { want_config_id } to toRadio. This asks the radio for its config and node DB.
//   4. Read fromRadio repeatedly until it returns 0 bytes. Every read is one FromRadio protobuf.
//   5. FromRadio.node_info entries are the node list. config_complete_id == our id means it's done.
//
// meshtastic-protobufs.js is a local bundle of @bufbuild/protobuf + @meshtastic/protobufs,
// so the app needs no CDN and works offline. Keep it in the same folder as this file.
// It's loaded with a dynamic import() so that if it's missing, the page says so instead
// of silently doing nothing.

const LIB_URL = new URL("meshtastic-protobufs.js", document.currentScript.src).href;
let create, toBinary, fromBinary, Mesh, Portnums;
window.__otterAppLoaded = true;

const MESH_SERVICE = "6ba1b218-15a8-461f-9fa8-5dcae273eafd";
const TORADIO_UUID = "f75c76d2-129e-4dad-a1dd-7866124401e7";
const FROMRADIO_UUID = "2c55e69e-4993-11ed-b878-0242ac120002";
const FROMNUM_UUID = "ed9da18c-a800-4f66-a670-aa7547e34453";
const BROADCAST_ADDR = 0xffffffff;
// Special want_config_id for firmware 2.7+: send only node info.
const NONCE_ONLY_NODES = 69421;

const connectBtn = document.getElementById("connect-btn");
const statusEl = connectBtn; // the Connect button doubles as the status badge
const outputLog = document.getElementById("output-log");
const commandInput = document.getElementById("command-input");
const sendBtn = document.getElementById("send-btn");
const nodeTableBody = document.querySelector("#node-table tbody");
const nodeCountEl = document.getElementById("node-count");

let device;
let toRadio;
let fromRadio;
let fromNum;
let configId = 0;
let myNodeNum = 0;
let draining = false;
let drainAgain = false;
let connectedAt = 0;
let heartbeatTimer;
const nodes = new Map(); // node num -> NodeInfo

const log = (msg) => {
    const div = document.createElement("div");
    div.textContent = `> ${msg}`;
    outputLog.appendChild(div);
    outputLog.scrollTop = outputLog.scrollHeight;
};

const updateStatus = (status, message = "") => {
    statusEl.textContent = status === "Disconnected" ? "Connect to Heltec" : status;
    if (status === "Connected") statusEl.className = "status-badge connected";
    else if (status === "Disconnected" || status === "Error") statusEl.className = "status-badge disconnected";
    else statusEl.className = "status-badge";
    if (message) log(`[Status] ${message}`);
    if (status === "Error" && message && window.otterShowError) window.otterShowError(message);
};

const nodeId = (num) => "!" + (num >>> 0).toString(16).padStart(8, "0");

const hwName = (hw) => Mesh.HardwareModel[hw] ?? String(hw);

function timeAgo(epochSeconds) {
    if (!epochSeconds) return "never";
    const secs = Math.max(0, Math.floor(Date.now() / 1000) - epochSeconds);
    if (secs < 60) return `${secs}s ago`;
    if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
    if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
    return `${Math.floor(secs / 86400)}d ago`;
}

function renderNodes() {
    const list = [...nodes.values()].sort((a, b) => {
        if (a.num === myNodeNum) return -1;
        if (b.num === myNodeNum) return 1;
        return (b.lastHeard || 0) - (a.lastHeard || 0);
    });
    nodeTableBody.replaceChildren(
        ...list.map((n) => {
            const tr = document.createElement("tr");
            if (n.num === myNodeNum) tr.className = "me";
            const cells = [
                nodeId(n.num),
                n.user?.shortName || "",
                n.user?.longName || "(unknown)",
                n.user ? hwName(n.user.hwModel) : "",
                n.num === myNodeNum ? "this radio" : (n.hopsAway === undefined ? "?" : String(n.hopsAway)),
                n.snr ? n.snr.toFixed(1) : "",
                n.deviceMetrics?.batteryLevel !== undefined ? `${n.deviceMetrics.batteryLevel}%` : "",
                timeAgo(n.lastHeard),
            ];
            for (const text of cells) {
                const td = document.createElement("td");
                td.textContent = text;
                tr.appendChild(td);
            }
            return tr;
        })
    );
    nodeCountEl.textContent = String(nodes.size);
}

// ---------- Bluetooth ----------

// Android allows only one GATT operation at a time. If a read starts while a write is
// still in flight, Chrome fails with "GATT operation failed for unknown reason".
// Every read, write and notification call goes through this queue so they never overlap.
let gattQueue = Promise.resolve();
function gattOp(label, fn, retries = 2) {
    const run = async () => {
        for (let attempt = 0; ; attempt++) {
            try {
                return await fn();
            } catch (err) {
                if (attempt >= retries || !device?.gatt?.connected) {
                    err.message = `${label}: ${err.message}`;
                    throw err;
                }
                log(`${label} failed (${err.message}), retrying...`);
                await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
            }
        }
    };
    const p = gattQueue.then(run);
    gattQueue = p.catch(() => {});
    return p;
}

async function writeToRadio(init) {
    const char = toRadio; // keep our own reference in case a disconnect clears toRadio
    if (!char) throw new Error("toRadio is not set. Either the radio disconnected, or connect() never looked it up.");
    const bytes = toBinary(Mesh.ToRadioSchema, create(Mesh.ToRadioSchema, init));
    await gattOp("write toRadio", () => char.writeValueWithResponse(bytes));
}

// Read fromRadio until it's empty. Only one drain runs at a time; if a fromNum
// notification arrives mid-drain, we loop once more afterwards.
async function drainFromRadio() {
    if (draining) {
        drainAgain = true;
        return;
    }
    draining = true;
    try {
        do {
            drainAgain = false;
            while (fromRadio) {
                const dv = await gattOp("read fromRadio", () => fromRadio.readValue());
                if (dv.byteLength === 0) break;
                const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
                try {
                    handleFromRadio(fromBinary(Mesh.FromRadioSchema, bytes));
                } catch (err) {
                    log(`Could not decode FromRadio (${bytes.length} bytes): ${err.message}`);
                }
            }
        } while (drainAgain);
    } catch (err) {
        if (device?.gatt?.connected) log(`Read error: ${err.name} - ${err.message}`);
    } finally {
        draining = false;
    }
}

function handleFromRadio(msg) {
    const v = msg.payloadVariant;
    switch (v.case) {
        case "myInfo":
            myNodeNum = v.value.myNodeNum;
            log(`My node: ${nodeId(myNodeNum)}`);
            break;

        case "nodeInfo":
            if (!myNodeNum) myNodeNum = v.value.num;
            nodes.set(v.value.num, v.value);
            renderNodes();
            break;

        case "configCompleteId":
            if (v.value === configId) {
                log(`Config complete. ${nodes.size} node(s) in the node list.`);
                updateStatus("Connected", "Node list loaded.");
                startHeartbeat();
            }
            break;

        case "metadata":
            log(`Firmware ${v.value.firmwareVersion} on ${hwName(v.value.hwModel)}`);
            break;

        case "packet":
            handleMeshPacket(v.value);
            break;

        case "rebooted":
            log("Radio rebooted.");
            break;

        default:
            // Not needed for the node list, but logged so we can see the last thing before a disconnect.
            log(`Received ${v.case}${v.value?.payloadVariant?.case ? ` (${v.value.payloadVariant.case})` : ""}`);
            break;
    }
}

function handleMeshPacket(pkt) {
    if (pkt.payloadVariant.case !== "decoded") return; // encrypted for someone else
    const data = pkt.payloadVariant.value;
    const from = nodes.get(pkt.from)?.user?.shortName || nodeId(pkt.from);

    switch (data.portnum) {
        case Portnums.PortNum.TEXT_MESSAGE_APP:
            log(`[Text] ${from}: ${new TextDecoder().decode(data.payload)}`);
            break;

        case Portnums.PortNum.NODEINFO_APP: {
            // Live node announcements carry a User, not a NodeInfo.
            const user = fromBinary(Mesh.UserSchema, data.payload);
            const existing = nodes.get(pkt.from) ?? create(Mesh.NodeInfoSchema, { num: pkt.from });
            existing.user = user;
            existing.lastHeard = pkt.rxTime || Math.floor(Date.now() / 1000);
            if (pkt.rxSnr) existing.snr = pkt.rxSnr;
            nodes.set(pkt.from, existing);
            renderNodes();
            log(`[NodeInfo] ${user.longName} (${nodeId(pkt.from)})`);
            break;
        }

        default: {
            const known = nodes.get(pkt.from);
            if (known) {
                known.lastHeard = pkt.rxTime || Math.floor(Date.now() / 1000);
                renderNodes();
            }
            break;
        }
    }
}

async function connect() {
    log("Connect button clicked.");
    try {
        updateStatus("Connecting...", "Requesting device...");
        device = await navigator.bluetooth.requestDevice({
            filters: [{ services: [MESH_SERVICE] }],
        });
        log(`Device selected: ${device.name}`);
        device.addEventListener("gattserverdisconnected", onDisconnected);
        userWantsConnection = true;
        nodes.clear();
        renderNodes();
        await openLink();
    } catch (err) {
        log(`CRITICAL ERROR: ${err.name} - ${err.message}`);
        updateStatus("Error", err.message);
    }
}

// Opens the link to the already-chosen radio and loads the node list.
// Used by the Connect button and by auto-reconnect.
async function openLink() {
    const server = await device.gatt.connect();
    log("Connected to GATT server.");
    connectedAt = Date.now();

    const service = await server.getPrimaryService(MESH_SERVICE);
    toRadio = await service.getCharacteristic(TORADIO_UUID);
    fromRadio = await service.getCharacteristic(FROMRADIO_UUID);
    fromNum = await service.getCharacteristic(FROMNUM_UUID);
    log("Found Meshtastic service and characteristics.");

    fromNum.addEventListener("characteristicvaluechanged", onFromNum); // same function, so never added twice
    await gattOp("subscribe fromNum", () => fromNum.startNotifications());

    myNodeNum = 0;
    configId = NONCE_ONLY_NODES;
    updateStatus("Syncing...", "Requesting node list from radio...");
    await writeToRadio({ payloadVariant: { case: "wantConfigId", value: configId } });
    await drainFromRadio();

    reconnectAttempts = 0;
    connectBtn.disabled = true;
    commandInput.disabled = false;
    sendBtn.disabled = false;
}

function onFromNum() {
    drainFromRadio();
}

// The link between this phone and the Heltec drops every so often (the official Meshtastic
// web client does the same), so we reconnect by ourselves instead of making you press Connect.
const RECONNECT_DELAYS_SECS = [1, 2, 5, 10, 20, 30];
let userWantsConnection = false;
let reconnectAttempts = 0;
let reconnectTimer;

function scheduleReconnect() {
    if (!userWantsConnection || !device) return;
    if (reconnectAttempts >= RECONNECT_DELAYS_SECS.length) {
        updateStatus("Disconnected", "Gave up reconnecting. Press Connect to try again.");
        return;
    }
    const delay = RECONNECT_DELAYS_SECS[reconnectAttempts++];
    log(`Reconnecting in ${delay}s (attempt ${reconnectAttempts} of ${RECONNECT_DELAYS_SECS.length})...`);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(async () => {
        if (device.gatt.connected) return;
        try {
            updateStatus("Connecting...", "Reconnecting to the radio...");
            await openLink();
        } catch (err) {
            log(`Reconnect failed: ${err.message}`);
            if (!device.gatt.connected) scheduleReconnect();
        }
    }, delay * 1000);
}

// Heartbeat: a tiny keepalive message to the radio, every HEARTBEAT_SECS seconds (0 = off).
const HEARTBEAT_SECS = 15;
function startHeartbeat() {
    clearInterval(heartbeatTimer);
    if (!HEARTBEAT_SECS) {
        log("Heartbeat is off.");
        return;
    }
    log(`Heartbeat every ${HEARTBEAT_SECS}s.`);
    heartbeatTimer = setInterval(() => {
        writeToRadio({ payloadVariant: { case: "heartbeat", value: {} } })
            .then(() => log("Heartbeat sent."))
            .catch((err) => log(`Heartbeat failed: ${err.message}`));
    }, HEARTBEAT_SECS * 1000);
}

function onDisconnected() {
    clearInterval(heartbeatTimer);
    toRadio = fromRadio = fromNum = undefined;
    const secs = connectedAt ? Math.round((Date.now() - connectedAt) / 1000) : 0;
    updateStatus("Disconnected", `Connection lost after ${secs}s.`);
    connectBtn.disabled = false;
    commandInput.disabled = true;
    sendBtn.disabled = true;
    scheduleReconnect();
}

async function sendText() {
    const text = commandInput.value.trim();
    if (!text || !toRadio) {
        log("Error: Cannot send. Not connected or message empty.");
        return;
    }
    try {
        await writeToRadio({
            payloadVariant: {
                case: "packet",
                value: {
                    to: BROADCAST_ADDR,
                    channel: 0,
                    wantAck: true,
                    id: crypto.getRandomValues(new Uint32Array(1))[0],
                    payloadVariant: {
                        case: "decoded",
                        value: {
                            portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
                            payload: new TextEncoder().encode(text),
                        },
                    },
                },
            },
        });
        log(`[Text] me: ${text}`);
        commandInput.value = "";
    } catch (err) {
        log(`Error sending: ${err.name} - ${err.message}`);
    }
}

// ---------- UI wiring ----------

log(`otterNet loaded from ${location.origin}`);
if (location.protocol === "file:") {
    updateStatus("Error", "The page was opened as a file (file://). Serve it from a web server over https:// instead, e.g. GitHub Pages or Netlify.");
    connectBtn.disabled = true;
} else if (!window.isSecureContext) {
    updateStatus("Error", `This page isn't a secure context (${location.protocol}//${location.host}). Web Bluetooth only works over https:// or on localhost.`);
    connectBtn.disabled = true;
} else if (!("bluetooth" in navigator)) {
    updateStatus("Unsupported", "Web Bluetooth is not available in this browser. On Android use Chrome (not Firefox, Samsung Internet or an in-app browser).");
    connectBtn.disabled = true;
} else {
    updateStatus("Disconnected", "Web Bluetooth detected. Loading protobuf library...");
    connectBtn.disabled = true;
    import(LIB_URL)
        .then((m) => {
            ({ create, toBinary, fromBinary, Mesh, Portnums } = m);
            log("Protobuf library loaded. Ready to connect.");
            connectBtn.disabled = false;
        })
        .catch((err) => {
            updateStatus("Error", `Could not load ${LIB_URL}. Put meshtastic-protobufs.js in the same folder as app.js. (${err.message})`);
        });
}

connectBtn.addEventListener("click", connect);
sendBtn.addEventListener("click", sendText);
commandInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendText();
});
document.getElementById("clear-btn").addEventListener("click", () => {
    outputLog.replaceChildren();
});
setInterval(renderNodes, 30000); // keep "last heard" fresh
