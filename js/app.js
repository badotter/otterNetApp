// otterNet Web Client: talks to a Meshtastic radio (Heltec V3) over Web Bluetooth.
//
// Flow (https://meshtastic.org/docs/development/device/client-api/):
//   1. Connect, find the Meshtastic service and its toRadio / fromRadio / fromNum characteristics.
//   2. Subscribe to fromNum. A notification there means "packets waiting on fromRadio".
//   3. Write ToRadio { want_config_id } to toRadio. This asks the radio for its config and node DB.
//   4. Read fromRadio repeatedly until it returns 0 bytes. Every read is one FromRadio protobuf.
//   5. config_complete_id == our id means that request is done.
//
// We ask in two small steps (firmware 2.7+): first config only (gets the channel list),
// then nodes only (gets the node list). Older firmware treats both as a full request,
// which also works, just with more data.
//
// meshtastic-protobufs.js is a local bundle of @bufbuild/protobuf + @meshtastic/protobufs,
// so the app needs no CDN and works offline. Keep it in the same folder as this file.
// It's loaded with a dynamic import() so that if it's missing, the page says so instead
// of silently doing nothing.
//
// Page layout: three tabs.
//   Chats - channels and DMs, with a conversation view. Messages are saved in localStorage.
//   Nodes - every node the radio knows. Tap one to open its edit form, where you can give it
//           a private name (shown everywhere in this app, never sent to the mesh), notes,
//           and a favorite star, or start a DM.
//   Log   - the console log.
//
// otterNet DMs (1.8.0): in a DM with an otterNet server, the DM menu lists the nodes you
// have given private names. Picking one opens your normal chat with them with "via otterNet"
// switched on: messages then go to the server as "/dm !<node> <text>", which stores them
// and passes them on (now, or when the other person checks their inbox). DMs arriving that
// way ("#dm <id> !<from> <unix time> <text>" batch lines from the server) land in the chat
// with the person who wrote them. The app checks the inbox by itself on connecting.
//
// Private rooms (1.9.0): every key in the Keys tab is a room chat ("room:<key id>"). Posts
// are encrypted here with AES-GCM under the room key and sent to the room's otterNet server
// as "/post <key id> <payload>"; the server stores them without being able to read them.
// Opening the room asks the server for new posts ("/fetch <key id> <last id>"), and while it
// stays open the app asks again every ROOM_POLL_MS (1.9.1), never while the server is still
// sending us a multi-part reply. Protocol: docs/protocol_spec.md, "Private Rooms".
// 1.9.2: a Refresh button (↻) next to the room name checks at once, and the subtitle
// shows when the room last checked, so you can see the polling working.
// 1.9.3: each room has a server picker under its name. A room with no server chosen uses the
// first one that answers it (and then stays with it); before that it uses the default server,
// which now prefers the otterNet server that most recently replied to us.
// 1.9.6: polling is gentler on the mesh. The wait is counted from the server's reply, not from
// our request (a reply plus its ack takes 10-15 s, so the old way asked again almost at once),
// and each "#empty" doubles it, from ROOM_POLL_MS up to ROOM_POLL_MAX_MS. New posts, our own
// post, opening the room or the Refresh button set it back to ROOM_POLL_MS.
// 1.9.7: no more polling. The server (Pico 1.2.8+) pushes each new post to the room's members
// as a one-part "#room" reply. The app fetches only to catch up: every room once after
// connecting (which also keeps us a member on the server), when you open a room or tap
// Refresh, when a post arrives with ids missing before it, and as a safety check every
// ROOM_SAFETY_POLL_MS while a room is open. Fetches wait in roomCatchUp until the server is
// free (never mid-reply), so one server gets one at a time.

// 1.9.8: shared lists. Rooms and channels get a Lists menu: make a list, add items, edit or
// delete your own (the list's owner can change anything), and set who may add. Stored blind
// on the otterNet server (Pico 1.2.13+), "/lnew", "/lists", "/lget", "/ladd" and so on; see
// the "Shared lists" section below and docs/protocol_spec.md, "Shared Lists".

// 1.0.9 (renumbered from 1.9.9; the 1.x.x numbers above are the old numbering): list fixes. The radio throws away a text sent within 2 s of the one before, so a
// command sent right after an ack was lost: all texts now go through one paced queue (see
// writeToRadio). Create can't be tapped twice, only one list change is in flight at a time,
// a repeated "#ldone"/"#lend" no longer empties what's shown, and a change that fails or gets
// no answer reloads from the server.

// 1.0.10: faster lists. Your changes go ahead of reloads and room checks; a list isn't fetched
// when the index shows we already have it (or that it's empty); a deleted list shows as
// "deleting" at once; the Lists menu says when it was last updated. Understands the Pico
// 1.2.16 replies that pack several lines into one part, joined by " ~ ".

// 1.0.11: less radio traffic. New posts and DMs are pushed to us, so going back to a room or
// the server chat only checks for missed ones every 5 minutes (was 15 s / 60 s). Opening the
// Lists menu reloads the index after 2 minutes (was 1), and only if the menu stays open.

// 1.0.12: votes. A Vote menu next to Lists in every room and channel: questions by topic, on a
// -2 to +2 scale, true/false or multiple choice, with live totals. Needs Pico 1.2.22.

// 1.0.13: a question says how old its totals are, and whether a reload is running or got no
// answer (it used to just keep showing the old ones). It also reloads when we connect.

// 1.0.14: buttons that send a request are grayed out until its reply comes back (or it times
// out). Making a list or a question goes back to the Lists or Vote menu, with the new one in it.

// 1.0.15: a question shows its number of votes at the top, and for a -2 to +2 one the score: all
// the votes added up.

// 1.0.16: delegates. "My delegates" in the Vote menu sets who votes for you, by topic, out of the
// people you've given a private name. Questions show delegated votes apart, and how your own
// delegate voted. Needs Pico 1.2.26.

// 1.0.17: delegates are set once and count in every room and channel you share with them. A topic
// with the same name is the same topic everywhere. Needs Pico 1.2.27.

// 1.0.18: Calendar and For Sale, next to Lists in every room and channel. Every event and every
// item for sale has a button to message the person who put it there. No Pico change needed.

// 1.0.19: the Lists menu is now "Other", after Vote, and For Sale is now "Trade". Menus near the
// right edge open further left, to stay on the screen.

// 1.0.20: Trade has two buttons: "Lose Something" (to sell) and "Find Something" (to buy).

// 1.0.21: a connection error at the top of the page goes away on the next try.

// 1.0.22: it also goes away by itself after 10 seconds, and isn't shown if we are connected.

// 1.0.23: those Trade buttons are now "Sell" and "Buy", and fill the width of the page.

// 1.0.24: Calendar, Trade, Vote and Other all open the same way: a dropdown that fills the page
// below the buttons, until you tap its button again. Going back from what you opened in it returns
// to it.

// 1.0.25: closing a menu, or going back to one, no longer asks the server for new room posts.

// 1.0.26: updates show up on a reload, without clearing browsing data (see sw.js).

// 1.0.27: long lists in the menus stop at half a screen and get a scroll bar, and tapping a heading
// in Trade or Calendar closes that part (remembered on this device).

const APP_VERSION = "1.0.27";
const LIB_URL = new URL("meshtastic-protobufs.js", document.currentScript.src).href;
let create, toBinary, fromBinary, Mesh, Portnums;
window.__otterAppLoaded = true;

const MESH_SERVICE = "6ba1b218-15a8-461f-9fa8-5dcae273eafd";
const TORADIO_UUID = "f75c76d2-129e-4dad-a1dd-7866124401e7";
const FROMRADIO_UUID = "2c55e69e-4993-11ed-b878-0242ac120002";
const FROMNUM_UUID = "ed9da18c-a800-4f66-a670-aa7547e34453";
const BROADCAST_ADDR = 0xffffffff;
// Special want_config_id values for firmware 2.7+.
const NONCE_ONLY_CONFIG = 69420; // config and channels, no node list
const NONCE_ONLY_NODES = 69421; // node list only
const MAX_TEXT_BYTES = 200; // Meshtastic text messages are limited to about 200 bytes
// Meshtastic firmware drops a text from the app within 2 s of the previous one (PhoneAPI.cpp,
// RATE_LIMIT_EXCEEDED), acks included. Leave a bit more than that between texts.
const TEXT_GAP_MS = 2500;
const MAX_MESSAGES_PER_CHAT = 300;
// "/dm !xxxxxxxx " takes 14 bytes; the server caps the text itself at 180.
const DM_MAX_TEXT_BYTES = 180;
// Private room posts: plaintext limit (keeps a full post inside one server reply part).
const ROOM_MAX_TEXT_BYTES = 96;
// Opening a room asks the server for new posts unless it did so this recently.
const ROOM_REFETCH_MS = 5 * 60 * 1000;
// New posts are pushed by the server; while a room is open (and the page is showing) the app
// still checks this often, in case a push was lost.
const ROOM_SAFETY_POLL_MS = 15 * 60 * 1000;
// After connecting, wait this long (for the inbox check) before catching up on rooms.
const ROOM_CATCHUP_DELAY_MS = 20 * 1000;
// A server that is mid-way through a multi-part reply to us must not get a new command:
// the Pico would drop the rest of that reply. Wait this long for the next part at most.
const SERVER_BATCH_WAIT_MS = 60 * 1000;
// Log every mesh packet the radio hands us, and why any is dropped (added in 1.7.1 to
// debug replies that reached the radio but not the app). Set false once it's quiet.
const LOG_PACKETS = true;

// otterNet batch replies: the server sends a multi-part reply one part at a time as
// "^i/N text" (or "^ text" for a single part) and waits for "/ack i of N" before sending
// the next. If no ack arrives it resends the same part (every 20 s, up to 3 tries).
// "^3/7 hello" -> index 3, total 7. "^ hello" -> 1 of 1.
const BATCH_RE = /^\^(?:(\d+)\/(\d+))?(?:\s|$)/;
// A resent part with the same number and text within this window is a repeat, not a new message.
const BATCH_REPEAT_WINDOW_MS = 5 * 60 * 1000;

// Command menus, shown above the messages in a DM with an otterNet server
// (a node whose own long name starts with "otterNet", any case). Each menu drops down
// over the messages; tapping an item sends its text like a typed message.
// `confirm` asks first, for commands that disrupt the server. Add, remove or reorder here.
// `items` may be a function (rebuilt each time the menu opens), and an item may have an
// `action(serverNum)` instead of `text`, or be `disabled` (shown greyed out, as a note).
// Items with `text` (but no `confirm`), or marked `request`, wait for each other's replies.
const SERVER_MENUS = [
    {
        label: "System",
        items: [
            { label: "Ping", text: "/ping" },
            { label: "Telemetry", text: "/telemetry" },
            { label: "Reboot Pico", text: "/rebootPico", confirm: "Reboot the server's Pico? It will be offline for a few seconds." },
        ],
    },
    {
        label: "Messages",
        items: [
            { label: "Stats", text: "/stats" },
            { label: "Msgs", text: "/msgs" },
        ],
    },
    {
        label: "DM",
        items: () => {
            const named = namedNodes();
            const list = named.map((num) => ({ label: metaFor(num).alias, action: (server) => startOtterDM(num, server) }));
            if (!named.length) list.push({ label: "No named nodes yet. Give one a private name in the Nodes tab.", disabled: true });
            list.push({ label: "Check inbox", request: true, action: (server) => checkInbox(server, true) });
            return list;
        },
    },
];

const DEVICE_ROLES = ["Client", "Client mute", "Router", "Router client", "Repeater", "Tracker",
    "Sensor", "TAK", "Client hidden", "Lost and found", "TAK tracker", "Router late", "Client base"];

// ---------- Elements ----------

const $ = (id) => document.getElementById(id);
const connectBtn = $("connect-btn");
const statusEl = connectBtn; // the Connect button doubles as the status badge
const outputLog = $("output-log");
const commandInput = $("command-input");
const sendBtn = $("send-btn");
const nodeCountEl = $("node-count");
const unreadCountEl = $("unread-count");
const chatListEl = $("chat-list");
const chatListView = $("chat-list-view");
const chatView = $("chat-view");
const messagesEl = $("messages");
const nodeListEl = $("node-list");
const nodeSearch = $("node-search");
const byteCountEl = $("byte-count");
const commandBar = $("server-commands");
const viaBtn = $("via-btn");

$("app-version").textContent = `v${APP_VERSION}`;

// ---------- Saved data (localStorage) ----------

const store = {
    get(key, fallback) {
        try {
            const raw = localStorage.getItem(`otternet.${key}`);
            return raw ? JSON.parse(raw) : fallback;
        } catch {
            return fallback;
        }
    },
    set(key, value) {
        try {
            localStorage.setItem(`otternet.${key}`, JSON.stringify(value));
        } catch (err) {
            log(`Could not save ${key}: ${err.message}`);
        }
    },
};

// Private per-node info: { "<node num>": { alias, notes, favorite } }. Never sent to the radio.
const nodeMeta = store.get("nodeMeta", {});
// Conversations: { "ch:0" or "dm:<node num>": { messages: [...], lastRead: ms } }
const conversations = store.get("conversations", {});
// Channel list from the radio, cached so Chats shows names before you connect.
const channels = new Map(store.get("channels", []).map((c) => [c.index, c]));
// Last known node list, cached for names and DM titles before you connect.
const cachedNodes = store.get("nodeNames", {});

// Messages that were still sending when the page closed will never get an answer.
for (const conv of Object.values(conversations)) {
    for (const m of conv.messages) if (m.status === "sending") m.status = "unknown";
}

const saveConversations = () => store.set("conversations", conversations);
const saveNodeMeta = () => store.set("nodeMeta", nodeMeta);

// ---------- Bluetooth state ----------

let device;
let toRadio;
let fromRadio;
let fromNum;
let configId = 0;
let myNodeNum = store.get("myNodeNum", 0);
let draining = false;
let drainAgain = false;
let connectedAt = 0;
let heartbeatTimer;
let pollTimer;
let notifyCount = 0; // fromNum notifications received since connecting
let ready = false; // true once the node list has loaded and we can send
const nodes = new Map(); // node num -> NodeInfo
const pendingAcks = new Map(); // packet id -> conversation key

// ---------- Helpers ----------

function log(msg) {
    const div = document.createElement("div");
    div.textContent = `> ${msg}`;
    outputLog.appendChild(div);
    outputLog.scrollTop = outputLog.scrollHeight;
}

let statusErrorEl; // the last status error in the red box at the top

function clearStatusError() {
    if (!statusErrorEl) return;
    const box = statusErrorEl.parentElement;
    statusErrorEl.remove();
    statusErrorEl = null;
    if (box && !box.children.length) box.hidden = true;
}

const updateStatus = (status, message = "") => {
    statusEl.textContent = status === "Disconnected" ? "Connect to Heltec" : status;
    if (status === "Connected") statusEl.className = "status-badge connected";
    else if (status === "Disconnected" || status === "Error") statusEl.className = "status-badge disconnected";
    else statusEl.className = "status-badge";
    if (message) log(`[Status] ${message}`);
    // A failed connection is old news once we try again. Other errors in the box stay.
    if (["Connecting...", "Connected", "Error"].includes(status)) clearStatusError();
    if (status === "Error" && message && window.otterShowError) statusErrorEl = window.otterShowError(message);
};

const nodeId = (num) => "!" + (num >>> 0).toString(16).padStart(8, "0");
const hwName = (hw) => Mesh?.HardwareModel[hw] ?? String(hw);
const metaFor = (num) => nodeMeta[num] || {};

// The name shown everywhere in the app: private name first, then the node's own names.
function displayName(num) {
    const user = nodes.get(num)?.user;
    return metaFor(num).alias || user?.longName || cachedNodes[num]?.longName || user?.shortName || nodeId(num);
}

function shortLabel(num) {
    const short = nodes.get(num)?.user?.shortName || cachedNodes[num]?.shortName;
    if (short) return short;
    const alias = metaFor(num).alias;
    if (alias) return alias.slice(0, 4);
    return (num >>> 0).toString(16).slice(-4);
}

function timeAgo(epochSeconds) {
    if (!epochSeconds) return "never";
    const secs = Math.max(0, Math.floor(Date.now() / 1000) - epochSeconds);
    if (secs < 60) return `${secs}s ago`;
    if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
    if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
    return `${Math.floor(secs / 86400)}d ago`;
}

function clockTime(ms) {
    const d = new Date(ms);
    const sameDay = d.toDateString() === new Date().toDateString();
    const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return sameDay ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
}

// ---------- Tabs ----------

let currentTab = "chats";
function switchTab(name) {
    currentTab = name;
    for (const btn of document.querySelectorAll("#tabs .tab")) {
        btn.classList.toggle("active", btn.dataset.tab === name);
    }
    for (const panel of document.querySelectorAll(".tab-panel")) {
        panel.hidden = panel.id !== `tab-${name}`;
    }
    if (name === "log") outputLog.scrollTop = outputLog.scrollHeight;
    if (name === "chats" && openChatKey) markRead(openChatKey);
}

// ---------- Chats ----------

let openChatKey = null;

function channelName(index) {
    const ch = channels.get(index);
    if (ch?.name) return ch.name;
    return index === 0 ? "Primary" : `Channel ${index}`;
}

function chatTitle(key) {
    const [kind, id] = key.split(":");
    if (kind === "room") return `🔒 ${roomKey(id)?.name || `Room ${id}`}`;
    return kind === "ch" ? `# ${channelName(Number(id))}` : displayName(Number(id));
}

function getConversation(key) {
    if (!conversations[key]) conversations[key] = { messages: [], lastRead: Date.now() };
    return conversations[key];
}

function unreadCount(key) {
    const conv = conversations[key];
    if (!conv) return 0;
    return conv.messages.filter((m) => !m.mine && m.time > conv.lastRead).length;
}

function markRead(key) {
    const conv = conversations[key];
    if (!conv) return;
    conv.lastRead = Date.now();
    saveConversations();
    renderChatList();
}

// Channels first, in index order, then DMs with the most recent first.
function chatKeys() {
    const chKeys = new Set(["ch:0"]);
    for (const ch of channels.values()) if (ch.role !== 0) chKeys.add(`ch:${ch.index}`);
    const dmKeys = [];
    for (const key of Object.keys(conversations)) {
        if (key.startsWith("ch:")) chKeys.add(key);
        else if (!key.startsWith("room:")) dmKeys.push(key);
    }
    // Every key is a room; a room whose key was deleted is hidden (its messages are kept).
    for (const k of keys) dmKeys.push(`room:${k.id}`);
    const lastTime = (k) => conversations[k]?.messages.at(-1)?.time || 0;
    return [
        ...[...chKeys].sort((a, b) => Number(a.slice(3)) - Number(b.slice(3))),
        ...dmKeys.sort((a, b) => lastTime(b) - lastTime(a)),
    ];
}

function renderChatList() {
    let totalUnread = 0;
    chatListEl.replaceChildren(
        ...chatKeys().map((key) => {
            const isChannel = key.startsWith("ch:");
            const isRoom = key.startsWith("room:");
            const num = Number(key.slice(3));
            const last = conversations[key]?.messages.at(-1);
            const unread = unreadCount(key);
            totalUnread += unread;

            const li = el("li", "row");
            const avatar = isRoom ? el("div", "avatar room", "🔒")
                : el("div", isChannel ? "avatar channel" : "avatar", isChannel ? "#" : shortLabel(num));
            const main = el("div", "row-main");
            const title = el("div", "row-title", chatTitle(key));
            if (!isChannel && !isRoom && metaFor(num).favorite) title.appendChild(el("span", "star", "★"));
            let preview = isRoom ? "Private room, no posts yet" : "No messages yet";
            if (last) {
                const who = last.mine ? "You" : isChannel || isRoom ? displayName(last.from) : "";
                preview = who ? `${who}: ${last.text}` : last.text;
            }
            main.append(title, el("div", "row-sub", preview));
            const side = el("div", "row-side", last ? clockTime(last.time) : "");
            if (unread) {
                side.appendChild(document.createElement("br"));
                side.appendChild(el("span", "badge", String(unread)));
            }
            li.append(avatar, main, side);
            li.addEventListener("click", () => openChat(key));
            return li;
        })
    );
    unreadCountEl.hidden = totalUnread === 0;
    unreadCountEl.textContent = String(totalUnread);
}

function openChat(key, { push = true } = {}) {
    closeMenus();
    getConversation(key);
    const returning = openChatKey === key; // from a menu, or a page opened in one
    openChatKey = key;
    hideListView();
    hideVoteView();
    hideBoard();
    switchTab("chats");
    chatListView.hidden = true;
    chatView.hidden = false;
    $("chat-title").textContent = chatTitle(key);
    renderChatSubtitle();
    renderMessages();
    markRead(key);
    updateComposer();
    if (push) history.pushState({ chat: key }, "");
    const num = Number(key.slice(3));
    if (key.startsWith("dm:") && isOtterNetServer(num) && Date.now() - (lastInboxCheck.get(num) || 0) > INBOX_RECHECK_MS) {
        checkInbox(num);
    }
    if (!returning && key.startsWith("room:") && Date.now() - (lastRoomFetch.get(key) || 0) > ROOM_REFETCH_MS) {
        queueRoomFetch(key.slice(5), 0);
    }
    chatScope(key); // works out a channel's list scope ahead of its Lists menu
}

function closeChat() {
    closeMenus();
    openChatKey = null;
    hideListView();
    hideVoteView();
    hideBoard();
    chatView.hidden = true;
    chatListView.hidden = false;
    renderChatList();
}

function renderChatSubtitle() {
    if (!openChatKey) return;
    const [kind, id] = openChatKey.split(":");
    let sub;
    if (kind === "ch") {
        sub = id === "0" ? "Primary channel, everyone on the mesh" : `Channel ${id}`;
    } else if (kind === "room") {
        const server = roomServer(id);
        const last = lastRoomFetch.get(openChatKey);
        const checked = last ? ` · checked ${Math.max(0, Math.round((Date.now() - last) / 1000))}s ago` : "";
        sub = `Private room${server ? "" : " · no otterNet server known yet"}${checked}`;
    } else {
        const num = Number(id);
        const n = nodes.get(num);
        const parts = [nodeId(num)];
        if (metaFor(num).alias && n?.user?.longName) parts.push(n.user.longName);
        if (n) parts.push(`heard ${timeAgo(n.lastHeard)}`);
        sub = parts.join(" · ");
    }
    $("chat-subtitle").textContent = sub;
    roomRefreshBtn.hidden = kind !== "room";
    renderRoomServerPicker(kind === "room" ? id : null);
    // Grayed out while a check is waiting its turn, or the server is still answering us.
    const checking = kind === "room" && (roomCatchUp.some((e) => e.id === id) ||
        Date.now() < (serverBusyUntil.get(roomServer(id)) || 0));
    roomRefreshBtn.disabled = !ready || checking;
    renderCommandBar();
}

// ---------- otterNet server commands ----------

function isOtterNetServer(num) {
    const longName = nodes.get(num)?.user?.longName || cachedNodes[num]?.longName || "";
    return /^otternet/i.test(longName);
}

// Two sorts of dropdown: the server menus in a DM float over the messages, and those of a room or
// channel (Calendar, Trade, Vote, Other) are panels, which fill the page below the buttons. An open
// panel has its own browser history entry, { chat, menu: id }: back closes it, and going back from
// a page opened in it returns to it.
let openMenu = null; // the .menu element that's open
const menuParts = new Map(); // .menu element -> { def, body: what opens }
const panelMenus = {}; // id -> .menu element
const menuPanel = $("menu-panel");

const isPanelMenu = (menu) => menu?.dataset.kind === "lists";

// Only hides it: see leavePanel for closing a panel by hand.
function closeMenus() {
    if (!openMenu) return;
    const { def, body } = menuParts.get(openMenu);
    openMenu.querySelector(".menu-btn").setAttribute("aria-expanded", "false");
    openMenu = null;
    body.hidden = true;
    menuPanel.hidden = true;
    def.close?.();
}

function showMenu(menu) {
    closeMenus();
    const { def, body } = menuParts.get(menu);
    openMenu = menu;
    menu.querySelector(".menu-btn").setAttribute("aria-expanded", "true");
    body.hidden = false;
    menuPanel.hidden = !isPanelMenu(menu);
    if (def.open) def.open();
    else fillMenu(def, body);
    if (isPanelMenu(menu)) {
        menuPanel.scrollTop = 0;
        sizeMenuPanel();
    }
}

function openPanel(menu, { push = true } = {}) {
    if (push) history[history.state?.menu ? "replaceState" : "pushState"]({ chat: openChatKey, menu: menuParts.get(menu).def.id }, "");
    showMenu(menu);
}

// Back to the messages.
function leavePanel() {
    closeMenus();
    if (history.state?.menu) history.back(); // popstate opens the chat
    else openChat(openChatKey, { push: false });
}

// From below the buttons to the bottom of the screen.
function sizeMenuPanel() {
    if (menuPanel.hidden) return;
    const top = menuPanel.getBoundingClientRect().top + window.scrollY;
    menuPanel.style.height = `${Math.max(240, window.innerHeight - top - 12)}px`;
}
window.addEventListener("resize", sizeMenuPanel);

// Server menus open below the left edge of their button; near the right edge of the screen,
// further left.
function keepMenuOnScreen(list) {
    list.style.left = "0";
    const over = list.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) list.style.left = `${-over}px`;
}

// The command a server menu last sent, until its reply is in: server num -> { text, at }. A second
// one meanwhile would make the server drop the first one's reply.
const serverCommands = new Map();

function serverCommandWaiting(server) {
    const c = serverCommands.get(server);
    return c && Date.now() - c.at < SERVER_BATCH_WAIT_MS ? c.text : null;
}

function noteServerCommand(server, text) {
    serverCommands.set(server, { text, at: Date.now() });
    serverBusyUntil.set(server, Date.now() + SERVER_BATCH_WAIT_MS); // no fetches on top of it
}

// A text came from this server. "#" lines answer other requests (or are pushes), except the
// ones for /inbox.
function noteServerReply(server, body, isLast) {
    const c = serverCommands.get(server);
    if (!c) return;
    if (body.startsWith("#") && !body.startsWith("#dberror") && !(c.text === "/inbox" && /^#(inbox|dm|more) /.test(body))) return;
    c.at = Date.now();
    if (!isLast) return;
    serverCommands.delete(server);
    serverBusyUntil.set(server, 0);
    const def = SERVER_MENUS.find((d) => d.el === openMenu);
    if (def) fillMenu(def, menuParts.get(openMenu).body);
}

function fillMenu(def, list) {
    let items = typeof def.items === "function" ? def.items() : def.items;
    const waiting = openChatKey?.startsWith("dm:") ? serverCommandWaiting(Number(openChatKey.slice(3))) : null;
    if (waiting) {
        items = [{ label: `Waiting for the reply to ${waiting}…`, disabled: true },
            ...items.map((i) => ((i.text && !i.confirm) || i.request ? { ...i, disabled: true } : i))];
    }
    const oldScroll = list.querySelector(".scroll-box")?.scrollTop || 0;
    const box = el("div", "scroll-box"); // for the items marked `row`, which come first
    list.replaceChildren(box,
        ...items.map((item) => {
            const itemBtn = el("button", "menu-item", item.label);
            itemBtn.type = "button";
            itemBtn.setAttribute("role", "menuitem");
            if (item.disabled) {
                itemBtn.disabled = true;
                return itemBtn;
            }
            if (item.text) itemBtn.title = `Send ${item.text}`;
            itemBtn.addEventListener("click", () => {
                if (!item.stay) closeMenus();
                if (!openChatKey) return;
                if (item.confirm && !confirm(item.confirm)) return;
                if (item.action) item.action(Number(openChatKey.slice(3)));
                else if (sendMessage(openChatKey, item.text)) noteServerCommand(Number(openChatKey.slice(3)), item.text);
            });
            return itemBtn;
        })
    );
    box.append(...[...list.children].filter((_, i) => items[i - 1]?.row));
    if (box.children.length) box.scrollTop = oldScroll;
    else box.remove();
    if (openMenu?.contains(list)) keepMenuOnScreen(list); // not for panels, which aren't inside their menu
}

// Builds one dropdown into the command bar. `kind` is "server" (DMs with an otterNet server)
// or "lists" (room and channel chats, a panel); renderCommandBar shows the ones for the open chat.
// It has `items`, or its own element `body`, with `open` and `close` called as it opens and closes.
function buildMenu(def, kind) {
    const menu = el("div", "menu");
    menu.dataset.kind = kind;
    const btn = el("button", "chip menu-btn", `${def.label} ▾`);
    btn.type = "button";
    btn.setAttribute("aria-expanded", "false");

    const body = def.body || el("div", "menu-list");
    if (!def.body) {
        btn.setAttribute("aria-haspopup", "menu");
        body.setAttribute("role", "menu");
    }
    body.hidden = true;
    menuParts.set(menu, { def, body });
    btn.addEventListener("click", () => {
        if (isPanelMenu(menu)) {
            if (openMenu === menu) leavePanel();
            else openPanel(menu);
        } else if (openMenu === menu) closeMenus();
        else showMenu(menu);
    });
    menu.appendChild(btn);
    if (isPanelMenu(menu)) {
        panelMenus[def.id] = menu;
        menuPanel.appendChild(body);
    } else menu.appendChild(body);
    commandBar.appendChild(menu);
    return menu;
}

for (const def of SERVER_MENUS) def.el = buildMenu(def, "server");

// A tap anywhere outside an open server menu closes it, and Escape closes any menu.
document.addEventListener("click", (e) => {
    if (openMenu && !isPanelMenu(openMenu) && !openMenu.contains(e.target)) closeMenus();
});
document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (isPanelMenu(openMenu)) leavePanel();
    else closeMenus();
});

// Server menus show in a DM with an otterNet server, enabled only when we can send. The
// Lists menu shows in rooms and channels, and works offline too (it shows saved lists).
function renderCommandBar() {
    const server = !!openChatKey?.startsWith("dm:") && isOtterNetServer(Number(openChatKey.slice(3)));
    const lists = !!openChatKey && (openChatKey.startsWith("room:") || openChatKey.startsWith("ch:"));
    commandBar.hidden = !server && !lists;
    for (const menu of commandBar.querySelectorAll(".menu")) {
        const isLists = menu.dataset.kind === "lists";
        menu.hidden = isLists ? !lists : !server;
        menu.querySelector(".menu-btn").disabled = !isLists && !ready;
    }
    if (commandBar.hidden || (!ready && openMenu?.dataset.kind !== "lists")) closeMenus();
}

function statusText(m) {
    switch (m.status) {
        case "sending": return "sending…";
        case "sent": return "✓ sent";
        case "relayed": return "✓ heard by mesh";
        case "server": return "✓ reached otterNet";
        case "saved": return "✓ saved on otterNet";
        case "delivered": return "✓✓ delivered";
        case "failed": return `✗ failed${m.error ? ` (${m.error})` : ""}`;
        case "unknown": return "? no answer";
        default: return "";
    }
}

function messageEl(key, m) {
    const div = el("div", m.mine ? "msg mine" : "msg");
    div.dataset.id = String(m.id);
    if (!m.mine && (key.startsWith("ch:") || key.startsWith("room:"))) div.appendChild(el("div", "msg-from", displayName(m.from)));
    div.appendChild(document.createTextNode(m.text));
    const metaText = m.batch ? `${m.batch.index}/${m.batch.total} · ${clockTime(m.time)}` : clockTime(m.time);
    const meta = el("div", m.status === "failed" ? "msg-meta failed" : "msg-meta", metaText);
    if (m.via) meta.textContent += " · via otterNet";
    if (m.mine) meta.textContent += `  ${statusText(m)}`;
    div.appendChild(meta);
    return div;
}

function renderMessages() {
    if (!openChatKey) return;
    const conv = getConversation(openChatKey);
    messagesEl.replaceChildren(...conv.messages.map((m) => messageEl(openChatKey, m)));
    messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addMessage(key, msg) {
    const conv = getConversation(key);
    if (conv.messages.some((m) => m.id === msg.id && m.from === msg.from)) return; // duplicate
    conv.messages.push(msg);
    if (conv.messages.length > MAX_MESSAGES_PER_CHAT) conv.messages.splice(0, conv.messages.length - MAX_MESSAGES_PER_CHAT);
    const visible = openChatKey === key && currentTab === "chats" && !chatView.hidden && !isPanelMenu(openMenu);
    if (visible) {
        const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
        messagesEl.appendChild(messageEl(key, msg));
        if (atBottom || msg.mine) messagesEl.scrollTop = messagesEl.scrollHeight;
        conv.lastRead = Date.now();
    }
    saveConversations();
    renderChatList();
}

function updateMessageStatus(key, id, status, error) {
    const m = conversations[key]?.messages.find((x) => x.mine && x.id === id);
    if (!m) return;
    // Never downgrade "delivered" to a weaker status.
    if (m.status === "delivered" && status !== "failed") return;
    // A late radio ack ("relayed") must not undo "reached/saved on otterNet".
    if ((m.status === "server" || m.status === "saved") && !["saved", "delivered", "failed"].includes(status)) return;
    m.status = status;
    m.error = error;
    saveConversations();
    if (openChatKey === key) {
        const old = messagesEl.querySelector(`[data-id="${id}"]`);
        if (old) old.replaceWith(messageEl(key, m));
    }
}

function updateComposer() {
    renderViaButton();
    const via = viaServerFor(openChatKey);
    const isRoom = !!openChatKey?.startsWith("room:");
    const limit = isRoom ? ROOM_MAX_TEXT_BYTES : via ? DM_MAX_TEXT_BYTES : MAX_TEXT_BYTES;
    commandInput.disabled = !ready;
    commandInput.placeholder = ready
        ? `Message ${openChatKey ? chatTitle(openChatKey) : ""}${via ? " via otterNet" : ""}${isRoom ? " (encrypted)" : ""}`
        : "Connect to send messages";
    const bytes = new TextEncoder().encode(commandInput.value).length;
    byteCountEl.textContent = bytes ? `${bytes} / ${limit} bytes` : "";
    byteCountEl.classList.toggle("over", bytes > limit);
    sendBtn.disabled = !ready || bytes === 0 || bytes > limit;
    renderCommandBar();
    renderListView(); // connect/disconnect enables or disables its buttons too
    renderBoard();
    renderVoteView();
}

// Send what's in the message box to the open chat.
function sendText() {
    const text = commandInput.value.trim();
    if (!openChatKey || !text) return;
    const sent = openChatKey.startsWith("room:") ? sendRoomPost(openChatKey.slice(5), text)
        : viaServerFor(openChatKey) ? sendViaServer(openChatKey, text) : sendMessage(openChatKey, text);
    if (!sent) return;
    commandInput.value = "";
    updateComposer();
}

// Send `text` to the chat `key`. Returns false if it couldn't be sent at all
// (not connected or too long); otherwise the message shows in the chat right away
// and its status updates as the radio reports back.
function sendMessage(key, text) {
    if (!toRadio || !ready) {
        log("Error: Cannot send. Not connected.");
        return false;
    }
    if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) {
        log(`Error: Message is longer than ${MAX_TEXT_BYTES} bytes.`);
        return false;
    }
    const [kind, idStr] = key.split(":");
    const to = kind === "ch" ? BROADCAST_ADDR : Number(idStr);
    const channel = kind === "ch" ? Number(idStr) : 0;
    const id = crypto.getRandomValues(new Uint32Array(1))[0];

    addMessage(key, { id, from: myNodeNum, to, text, time: Date.now(), mine: true, status: "sending" });
    pendingAcks.set(id, key);

    writeToRadio({
        payloadVariant: {
            case: "packet",
            value: {
                to,
                channel,
                wantAck: true,
                id,
                payloadVariant: {
                    case: "decoded",
                    value: {
                        portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
                        payload: new TextEncoder().encode(text),
                    },
                },
            },
        },
    })
        .then(() => {
            updateMessageStatus(key, id, "sent");
            log(`[Text] me -> ${chatTitle(key)}: ${text}`);
        })
        .catch((err) => {
            pendingAcks.delete(id);
            updateMessageStatus(key, id, "failed", "not sent to radio");
            log(`Error sending: ${err.name} - ${err.message}`);
        });
    return true;
}

// ---------- Batch replies ----------

function parseBatch(text) {
    const m = BATCH_RE.exec(text);
    if (!m) return null;
    const index = m[1] ? Number(m[1]) : 1;
    const total = m[2] ? Number(m[2]) : 1;
    return { index, total, body: text.slice(m[0].length) };
}

// Tell the server we got part `index` of `total`, so it sends the next one.
// Sent as a DM on channel 0, like the old client firmware did. Not shown in the chat.
function sendBatchAck(to, index, total) {
    sendHiddenText(to, `/ack ${index} of ${total}`, "[Batch]");
}

// Send `text` as a DM that is not shown in any chat (protocol chatter), and log it.
function sendHiddenText(to, text, tag) {
    writeToRadio({
        payloadVariant: {
            case: "packet",
            value: {
                to,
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
    })
        .then(() => log(`${tag} me -> ${displayName(to)}: ${text}`))
        .catch((err) => log(`${tag} Could not send "${text}": ${err.message}`));
}

// ---------- otterNet DMs (store and forward through a server) ----------

const lastInboxCheck = new Map(); // server num -> ms
const INBOX_RECHECK_MS = 5 * 60 * 1000; // opening the server chat checks again after this long

// otterNet servers that have sent us a reply this session: server num -> ms. A server that
// answers is on; one we only heard of may have been switched off since.
const lastServerReply = new Map();

// The server to send through when a chat has none chosen: the otterNet server that replied
// to us most recently, else the one heard most recently.
function defaultServer() {
    if (lastServerReply.size) {
        return [...lastServerReply.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    const servers = [...nodes.values()].filter((n) => n.num !== myNodeNum && isOtterNetServer(n.num));
    servers.sort((a, b) => (b.lastHeard || 0) - (a.lastHeard || 0));
    if (servers.length) return servers[0].num;
    const cached = Object.keys(cachedNodes).map(Number).find((num) => isOtterNetServer(num));
    return cached ?? null;
}

// Nodes with a private name, for the DM menu: not ourselves, not servers, sorted by name.
function namedNodes() {
    return Object.keys(nodeMeta)
        .map(Number)
        .filter((num) => metaFor(num).alias && num !== myNodeNum && !isOtterNetServer(num))
        .sort((a, b) => metaFor(a).alias.localeCompare(metaFor(b).alias));
}

// The server a DM chat sends through, or null for a normal radio DM.
function viaServerFor(key) {
    if (!key?.startsWith("dm:")) return null;
    return conversations[key]?.via || null;
}

function startOtterDM(num, server) {
    const key = `dm:${num}`;
    getConversation(key).via = server;
    saveConversations();
    openChat(key);
}

// The "via otterNet" button in the composer: shown in DM chats with people (not with a
// server) whenever there is a server to send through. Tap to switch.
function renderViaButton() {
    const key = openChatKey;
    const num = key?.startsWith("dm:") ? Number(key.slice(3)) : null;
    const server = num === null || isOtterNetServer(num) ? null : viaServerFor(key) || defaultServer();
    viaBtn.hidden = server === null;
    if (server === null) return;
    const on = !!viaServerFor(key);
    viaBtn.setAttribute("aria-pressed", String(on));
    viaBtn.title = on
        ? `Sending through ${displayName(server)}: stored there if ${displayName(num)} is out of reach. Tap for a direct radio DM.`
        : `Sending straight to ${displayName(num)}'s radio. Tap to send through ${displayName(server)} instead.`;
}

viaBtn.addEventListener("click", () => {
    if (!openChatKey) return;
    const conv = getConversation(openChatKey);
    conv.via = conv.via ? null : defaultServer();
    saveConversations();
    updateComposer();
});

// Send `text` to the person in chat `key` through their chat's otterNet server.
// Shown in that person's chat right away; the server's "dm saved" reply marks it saved.
function sendViaServer(key, text) {
    if (!toRadio || !ready) {
        log("Error: Cannot send. Not connected.");
        return false;
    }
    if (new TextEncoder().encode(text).length > DM_MAX_TEXT_BYTES) {
        log(`Error: otterNet DMs are limited to ${DM_MAX_TEXT_BYTES} bytes.`);
        return false;
    }
    const server = viaServerFor(key);
    const to = Number(key.slice(3));
    const id = crypto.getRandomValues(new Uint32Array(1))[0];
    const command = `/dm ${nodeId(to)} ${text}`;

    addMessage(key, { id, from: myNodeNum, to, text, time: Date.now(), mine: true, status: "sending", via: server });
    pendingAcks.set(id, key);

    writeToRadio({
        payloadVariant: {
            case: "packet",
            value: {
                to: server,
                channel: 0,
                wantAck: true,
                id,
                payloadVariant: {
                    case: "decoded",
                    value: {
                        portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
                        payload: new TextEncoder().encode(command),
                    },
                },
            },
        },
    })
        .then(() => {
            updateMessageStatus(key, id, "sent");
            log(`[otterNet] me -> ${displayName(server)}: ${command}`);
        })
        .catch((err) => {
            pendingAcks.delete(id);
            updateMessageStatus(key, id, "failed", "not sent to radio");
            log(`Error sending: ${err.name} - ${err.message}`);
        });
    return true;
}

function checkInbox(server, manual = false) {
    if (!server || !ready) return;
    lastInboxCheck.set(server, Date.now());
    noteServerCommand(server, "/inbox");
    sendHiddenText(server, "/inbox", "[otterNet]");
    if (manual) log(`[otterNet] Checking inbox on ${displayName(server)}...`);
}

// How long to stop polling rooms on a server that says its database is broken.
const SERVER_DB_ERROR_PAUSE_MS = 2 * 60 * 1000;

// The server says its database isn't working (Pico 1.2.2+ "#dberror ..."): anything we sent
// through it that it hasn't confirmed will not be saved, so mark it failed, and stop polling
// its rooms for a while instead of adding traffic it can't answer.
function handleServerDbError(server, body) {
    log(`[otterNet] ${displayName(server)}: ${body.slice(1)}`);
    serverDbErrorUntil.set(server, Date.now() + SERVER_DB_ERROR_PAUSE_MS);
    for (const [key, conv] of Object.entries(conversations)) {
        for (const m of conv.messages) {
            if (m.mine && m.via === server && (m.status === "sending" || m.status === "sent" ||
                m.status === "relayed" || m.status === "server")) {
                pendingAcks.delete(m.id);
                updateMessageStatus(key, m.id, "failed", "server database error");
            }
        }
    }
}

const DM_LINE_RE = /^#dm (\d+) !([0-9a-f]{8}) (\d+) ([\s\S]*)$/;
const DM_SAVED_RE = /^dm saved (\d+) !([0-9a-f]{8})$/;

// Batch lines from a server that belong to the otterNet DM protocol rather than the
// server chat. Returns true if handled (then it isn't shown in the server chat).
function handleServerLine(server, body, time) {
    if (body.startsWith("#dberror")) {
        handleServerDbError(server, body);
        return false; // also shown in the server's chat
    }
    if (handleRoomLine(server, body, time)) return true;
    if (handleListLine(server, body)) return true;
    if (handleVoteLine(server, body)) return true;
    let m = DM_LINE_RE.exec(body);
    if (m) {
        const from = parseInt(m[2], 16);
        const key = `dm:${from}`;
        const conv = getConversation(key);
        if (conv.via === undefined) conv.via = server; // reply the way it came
        const sent = Number(m[3]);
        addMessage(key, {
            id: `otterdm:${server}:${m[1]}`, // the same DM again (push, then /inbox) is a duplicate
            from,
            to: myNodeNum,
            text: m[4],
            time: sent ? sent * 1000 : time,
            mine: false,
            via: server,
        });
        log(`[otterNet] DM ${m[1]} from ${displayName(from)} via ${displayName(server)}: ${m[4]}`);
        return true;
    }
    m = DM_SAVED_RE.exec(body);
    if (m) {
        const key = `dm:${parseInt(m[2], 16)}`;
        const msg = conversations[key]?.messages.findLast(
            (x) => x.mine && x.via === server && x.dmId === undefined && x.status !== "failed");
        if (msg) {
            msg.dmId = Number(m[1]);
            pendingAcks.delete(msg.id);
            updateMessageStatus(key, msg.id, "saved");
        }
        log(`[otterNet] ${displayName(server)} saved DM ${m[1]} for ${chatTitle(key)}`);
        return true;
    }
    if (body === "#inbox empty") {
        log(`[otterNet] No DMs waiting on ${displayName(server)}.`);
        return true;
    }
    m = /^#more (\d+)$/.exec(body);
    if (m) {
        log(`[otterNet] ${m[1]} more DM(s) waiting on ${displayName(server)}, fetching...`);
        setTimeout(() => checkInbox(server), 3000); // after our ack for this part has gone out
        return true;
    }
    return false;
}


// ---------- Private rooms (shared-key posts, stored blind on a server) ----------

const lastRoomFetch = new Map(); // "room:<id>" -> ms of our last request, then of its reply
const roomCatchUp = []; // fetches waiting for their server to be free: { id, due }
const roomGapSeenAt = new Map(); // "room:<id>" -> ms the server last said "#gap" (don't refetch for it)
const serverBusyUntil = new Map(); // server num -> ms; don't send it room polls before then
const serverDbErrorUntil = new Map(); // server num -> ms; its database was broken, so no polls
const roomCryptoKeys = new Map(); // key id -> CryptoKey

function roomKey(id) {
    return keys.find((k) => k.id === id) || null;
}

// The server a room's posts live on: the one chosen for it, else the default server.
function roomServer(id) {
    return conversations[`room:${id}`]?.via || defaultServer();
}

async function roomCryptoKey(id) {
    if (roomCryptoKeys.has(id)) return roomCryptoKeys.get(id);
    const k = roomKey(id);
    if (!k) throw new Error(`no key ${id}`);
    const ck = await crypto.subtle.importKey("raw", b64ToBytes(k.key), "AES-GCM", false, ["encrypt", "decrypt"]);
    roomCryptoKeys.set(id, ck);
    return ck;
}

// Additional authenticated data: the 4 key-ID bytes, then the sender's node number (big-endian).
// A post only decrypts under the sender the server reports for it.
function roomAad(id, sender) {
    const aad = new Uint8Array(8);
    for (let i = 0; i < 4; i++) aad[i] = parseInt(id.slice(i * 2, i * 2 + 2), 16);
    new DataView(aad.buffer).setUint32(4, sender >>> 0);
    return aad;
}

async function encryptRoomPost(id, text) {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: roomAad(id, myNodeNum), tagLength: 128 },
        await roomCryptoKey(id), new TextEncoder().encode(text)));
    const out = new Uint8Array(12 + ct.length);
    out.set(nonce);
    out.set(ct, 12);
    return b64url(out);
}

async function decryptRoomPost(id, sender, payload) {
    const bytes = b64ToBytes(payload);
    const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: roomAad(id, sender), tagLength: 128 },
        await roomCryptoKey(id), bytes.slice(12));
    return new TextDecoder().decode(pt);
}

// Encrypt `text` and post it to room `id`. Shown in the room at once; "#posted" marks it saved.
function sendRoomPost(id, text) {
    if (!toRadio || !ready) {
        log("Error: Cannot send. Not connected.");
        return false;
    }
    if (new TextEncoder().encode(text).length > ROOM_MAX_TEXT_BYTES) {
        log(`Error: Room posts are limited to ${ROOM_MAX_TEXT_BYTES} bytes.`);
        return false;
    }
    const server = roomServer(id);
    if (!server) {
        log("Error: No otterNet server known to post to.");
        return false;
    }
    const key = `room:${id}`;
    const msgId = crypto.getRandomValues(new Uint32Array(1))[0];
    addMessage(key, { id: msgId, from: myNodeNum, to: server, text, time: Date.now(), mine: true, status: "sending", via: server });
    pendingAcks.set(msgId, key);

    encryptRoomPost(id, text)
        .then((payload) => writeToRadio({
            payloadVariant: {
                case: "packet",
                value: {
                    to: server,
                    channel: 0,
                    wantAck: true,
                    id: msgId,
                    payloadVariant: {
                        case: "decoded",
                        value: {
                            portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
                            payload: new TextEncoder().encode(`/post ${id} ${payload}`),
                        },
                    },
                },
            },
        }))
        .then(() => {
            updateMessageStatus(key, msgId, "sent");
            log(`[Room] me -> ${chatTitle(key)} on ${displayName(server)}: ${text}`);
        })
        .catch((err) => {
            pendingAcks.delete(msgId);
            updateMessageStatus(key, msgId, "failed", "not sent");
            log(`[Room] Could not post to ${chatTitle(key)}: ${err.message}`);
        });
    return true;
}

// Ask the room's server for posts newer than the last one we have from it.
function fetchRoom(id) {
    const server = roomServer(id);
    if (!server || !ready) return;
    const key = `room:${id}`;
    for (let i = roomCatchUp.length - 1; i >= 0; i--) if (roomCatchUp[i].id === id) roomCatchUp.splice(i, 1);
    lastRoomFetch.set(key, Date.now());
    serverBusyUntil.set(server, Date.now() + SERVER_BATCH_WAIT_MS); // until its reply starts
    const after = conversations[key]?.lastIds?.[server];
    sendHiddenText(server, after ? `/fetch ${id} ${after}` : `/fetch ${id}`, "[Room]");
}

const ROOM_POSTED_RE = /^#posted ([0-9a-f]{8}) (\d+)$/;
const ROOM_GAP_RE = /^#gap ([0-9a-f]{8}) (\d+)$/;
const ROOM_EMPTY_RE = /^#empty ([0-9a-f]{8})$/;

// Fetch a room's new posts in `delayMs`, once its server is free (see the timer below).
function queueRoomFetch(id, delayMs) {
    const due = Date.now() + delayMs;
    const queued = roomCatchUp.find((e) => e.id === id);
    if (queued) queued.due = Math.min(queued.due, due);
    else roomCatchUp.push({ id, due });
}

// May we send this room's server a fetch now? Not mid-reply, not while its database is down.
function roomCanAsk(id, now) {
    const server = roomServer(id);
    return !!server && !!roomKey(id) &&
        now >= (serverBusyUntil.get(server) || 0) && now >= (serverDbErrorUntil.get(server) || 0) &&
        !listChangeInFlight(server) &&
        !listOutbox.some((e) => e.server === server && now >= e.notBefore); // lists go first
}

// Every 2 s: send the next due catch-up fetch, else the open room's safety check.
setInterval(() => {
    const key = openChatKey;
    if (key?.startsWith("room:")) renderChatSubtitle(); // keeps "checked Ns ago" current
    if (!ready) return;
    const now = Date.now();
    const next = roomCatchUp.findIndex((e) => now >= e.due && roomCanAsk(e.id, now));
    if (next >= 0) {
        fetchRoom(roomCatchUp[next].id); // also takes it off the queue
        return;
    }
    if (!key?.startsWith("room:") || document.hidden || currentTab !== "chats" || chatView.hidden || isPanelMenu(openMenu)) return;
    const id = key.slice(5);
    if (now - (lastRoomFetch.get(key) || 0) >= ROOM_SAFETY_POLL_MS && roomCanAsk(id, now)) fetchRoom(id);
}, 2000);

// ---------- Room server picker ----------

const roomServerRow = $("room-server-row");
const roomServerSelect = $("room-server");
let roomServerPickerFor = null; // room id the picker is showing

// A room with no server chosen keeps the first server that answers it.
function pinRoomServer(id, server) {
    const conv = getConversation(`room:${id}`);
    if (conv.via) return;
    conv.via = server;
    saveConversations();
    log(`[Room] ${chatTitle(`room:${id}`)} now uses ${displayName(server)}.`);
    if (openChatKey === `room:${id}`) renderChatSubtitle();
}

// Every otterNet server we know of, the room's current one included.
function knownServers(current) {
    const nums = new Set();
    for (const n of nodes.values()) if (n.num !== myNodeNum && isOtterNetServer(n.num)) nums.add(n.num);
    for (const num of Object.keys(cachedNodes).map(Number)) if (num !== myNodeNum && isOtterNetServer(num)) nums.add(num);
    if (current) nums.add(current);
    return [...nums];
}

function renderRoomServerPicker(id) {
    roomServerRow.hidden = id === null;
    if (id === null) {
        roomServerPickerFor = null;
        return;
    }
    if (roomServerSelect === document.activeElement && roomServerPickerFor === id) return; // don't redraw while open
    roomServerPickerFor = id;
    const current = roomServer(id);
    const servers = knownServers(current);
    if (!servers.length) {
        roomServerSelect.replaceChildren(el("option", "", "none heard yet"));
        roomServerSelect.disabled = true;
        return;
    }
    roomServerSelect.disabled = false;
    roomServerSelect.replaceChildren(...servers.map((num) => {
        const replied = lastServerReply.has(num);
        const heard = nodes.get(num)?.lastHeard;
        const opt = el("option", "", `${displayName(num)} · ${replied ? "answering" : `heard ${timeAgo(heard)}`}`);
        opt.value = String(num);
        opt.selected = num === current;
        return opt;
    }));
}

roomServerSelect.addEventListener("change", () => {
    if (!roomServerPickerFor) return;
    const id = roomServerPickerFor;
    const server = Number(roomServerSelect.value);
    const conv = getConversation(`room:${id}`);
    if (conv.via === server) return;
    conv.via = server;
    saveConversations();
    log(`[Room] ${chatTitle(`room:${id}`)} switched to ${displayName(server)}.`);
    roomServerSelect.blur();
    renderChatSubtitle();
    if (ready && Date.now() >= (serverBusyUntil.get(server) || 0)) fetchRoom(id);
});

// Refresh button (↻) next to the room name: check for new posts now.
const roomRefreshBtn = $("room-refresh");
roomRefreshBtn.addEventListener("click", () => {
    const key = openChatKey;
    if (!key?.startsWith("room:") || !ready) return;
    const id = key.slice(5);
    const server = roomServer(id);
    if (!server) {
        log("[Room] No otterNet server known to ask.");
        return;
    }
    if (Date.now() < (serverBusyUntil.get(server) || 0)) {
        log(`[Room] ${displayName(server)} is busy sending a reply; will check as soon as it's done.`);
        queueRoomFetch(id, 0);
        renderChatSubtitle();
        return;
    }
    fetchRoom(id);
    renderChatSubtitle();
});

// Room lines from a server ("#room", "#posted", "#gap", "#empty"). Returns true if handled.
function handleRoomLine(server, body, time) {
    let m = ROOM_POSTED_RE.exec(body);
    if (m) {
        const key = `room:${m[1]}`;
        const msg = conversations[key]?.messages.findLast(
            (x) => x.mine && x.via === server && x.postId === undefined && x.status !== "failed");
        pinRoomServer(m[1], server);
        // A resent "#posted" (our ack was slow) finds no unmatched post: nothing more to do.
        if (!msg) return true;
        const postId = Number(m[2]);
        msg.postId = postId;
        pendingAcks.delete(msg.id);
        updateMessageStatus(key, msg.id, "saved");
        log(`[Room] ${displayName(server)} saved post ${postId} in ${chatTitle(key)}`);
        // If ours is the very next post, we've seen everything up to it: don't fetch it back.
        const conv = getConversation(key);
        conv.lastIds = conv.lastIds || {};
        if (postId === (conv.lastIds[server] || 0) + 1) {
            conv.lastIds[server] = postId;
            saveConversations();
        } else {
            // Others posted in between: fetch them a few seconds from now (after our ack).
            queueRoomFetch(m[1], 3000);
        }
        return true;
    }
    m = ROOM_EMPTY_RE.exec(body);
    if (m) {
        pinRoomServer(m[1], server);
        const key = `room:${m[1]}`;
        lastRoomFetch.set(key, Date.now());
        log(`[Room] No new posts in ${chatTitle(key)} on ${displayName(server)}.`);
        return true;
    }
    m = ROOM_GAP_RE.exec(body);
    if (m) {
        const key = `room:${m[1]}`;
        roomGapSeenAt.set(key, Date.now());
        addMessage(key, {
            id: `roomgap:${server}:${m[1]}:${time}`,
            from: server,
            to: myNodeNum,
            text: `⋯ ${m[2]} older post(s) not loaded`,
            time,
            mine: false,
        });
        return true;
    }
    if (!body.startsWith("#room ")) return false;

    const tok = body.split(" ");
    const id = tok[1];
    if (!/^[0-9a-f]{8}$/.test(id) || (tok.length - 2) % 4 !== 0) {
        log(`[Room] Bad #room line from ${displayName(server)}: ${body.slice(0, 60)}`);
        return true;
    }
    if (!roomKey(id)) {
        log(`[Room] ${displayName(server)} sent posts for key ${id}, which we don't have.`);
        return true;
    }
    const key = `room:${id}`;
    pinRoomServer(id, server);
    lastRoomFetch.set(key, Date.now());
    const posts = [];
    for (let i = 2; i < tok.length; i += 4) {
        posts.push({ postId: Number(tok[i]), from: parseInt(tok[i + 1], 16), sent: Number(tok[i + 2]), payload: tok[i + 3] });
    }
    // Posts missing before these (a lost push, or pushes we got while not connected): fetch
    // them. Not right after a "#gap", where the server chose to leave older ones out.
    const had = conversations[key]?.lastIds?.[server];
    if (had && posts.length && posts[0].postId > had + 1 &&
        Date.now() - (roomGapSeenAt.get(key) || 0) > SERVER_BATCH_WAIT_MS) {
        log(`[Room] Posts ${had + 1}-${posts[0].postId - 1} in ${chatTitle(key)} missing; fetching them.`);
        queueRoomFetch(id, 3000);
    }
    // Decrypt them all, then add them in order.
    Promise.all(posts.map((p) => decryptRoomPost(id, p.from, p.payload).then(
        (text) => ({ ...p, text }),
        () => ({ ...p, text: "🔒 (can't decrypt this post)" }))))
        .then((done) => {
            const conv = getConversation(key);
            conv.lastIds = conv.lastIds || {};
            for (const p of done) {
                conv.lastIds[server] = Math.max(conv.lastIds[server] || 0, p.postId);
                // Our own post comes back too: it's already shown (matched by its id from "#posted").
                if (conv.messages.some((x) => x.mine && x.via === server && x.postId === p.postId)) continue;
                addMessage(key, {
                    id: `room:${server}:${p.postId}`,
                    from: p.from,
                    to: server,
                    text: p.text,
                    time: p.sent ? p.sent * 1000 : time,
                    mine: p.from === myNodeNum,
                    status: p.from === myNodeNum ? "saved" : undefined,
                    via: server,
                    postId: p.postId,
                });
            }
            saveConversations();
            log(`[Room] ${done.length} post(s) in ${chatTitle(key)} from ${displayName(server)}`);
        });
    return true;
}

// ---------- Shared lists (stored blind on a server, scoped to a room or a channel) ----------
// Protocol: docs/protocol_spec.md, "Shared Lists". Every room and every channel has an "Other"
// menu. A room's lists use the room key; a channel's use a key made from its name and PSK, so
// everyone on that channel (and nobody else) can read them. The server can't read titles or
// items, but knows who wrote each one and enforces the list's edit mode: the owner can change
// anything, others only their own items.

const LIST_TITLE_MAX_BYTES = 64;
const LIST_ITEM_MAX_BYTES = 84;
const LIST_REFETCH_MS = 60 * 1000;   // opening a list reloads it unless it did so this recently
const LISTS_WAIT_MS = 100 * 1000;    // how long the menu says "Reloading" (the server's 3 tries take 90 s)
const LISTS_MENU_WAIT_MS = 2000;     // ...if the menu is still open then (not just passing through it)
const LISTS_REFETCH_MS = 2 * 60 * 1000;  // opening the Lists menu reloads the index after this long
// A change with no answer by then has failed. Shorter than SERVER_BATCH_WAIT_MS, so the next
// change is never sent while this one could still be matched to its reply.
const LIST_REPLY_TIMEOUT_MS = 55 * 1000;
// Items can have fields (price, date...): text, then each field after this character. Calendar and
// Trade use them.
const LIST_FIELD_SEP = "\u001f";
const LIST_MODES = {
    open: "anyone can add",
    owner: "only the owner adds",
    locked: "locked",
};

// Cache, saved in this browser: { "<scope>": { server, listedAt, lists: { "<id>": { id, owner,
// mode, rev, count, title, items: [{ id, author, editor, time (s), text }], fetchedAt } } } }
const listStore = store.get("lists", {});
const saveLists = () => store.set("lists", listStore);

const scopes = new Map();       // scope id -> { chatKey, cryptoKey: Promise<CryptoKey> }
const chatScopeIds = new Map(); // "ch:<n>" -> { sig, id }: the scope id worked out for that channel
const listOutbox = [];          // commands waiting for their server to be free: { server, scope, text, op, notBefore }
const listPending = new Map();  // scope -> changes sent and not yet answered, oldest first
const listIndexIncoming = new Map(); // scope -> Map(list id -> Promise<entry>) from "#lists" parts
const listItemsIncoming = new Map(); // "<scope>:<id>" -> { head: Promise|null, items: Map(id -> Promise) }
const listsAskedAt = new Map(); // scope -> ms we last sent "/lists"

const listAskedAt = new Map();  // "<scope>:<list id>" -> ms we asked for it (or last got a part); gone when it's in

let openList = null;            // { chatKey, scope, id } (id null = the new-list form)
let openBoard = null;           // { chatKey, scope, type, form }, see "Calendar and Trade"
let listSettingsOpen = false;

const listView = $("list-view");
const listItemsEl = $("list-items");
const listAddInput = $("list-add-input");
const listAddBtn = $("list-add-btn");
const listStatusEl = $("list-status");
const listSettingsForm = $("list-settings");
const listSetTitle = $("list-set-title");
const listSetMode = $("list-set-mode");

const utf8Len = (s) => new TextEncoder().encode(s).length;
const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const listItemText = (t) => t.split(LIST_FIELD_SEP)[0];

// The scope id of a chat, if it's already known (rooms always; channels once worked out).
function knownScope(chatKey) {
    if (!chatKey) return null;
    const [kind, ref] = chatKey.split(":");
    if (kind === "room") {
        if (!roomKey(ref)) return null;
        if (!scopes.has(ref)) scopes.set(ref, { chatKey, cryptoKey: roomCryptoKey(ref) });
        return ref;
    }
    if (kind !== "ch") return null;
    const ch = channels.get(Number(ref));
    const cached = chatScopeIds.get(chatKey);
    return ch?.psk !== undefined && cached?.sig === `${ch.name}\n${ch.psk}` ? cached.id : null;
}

// Works out a chat's scope id (and its list key). Null if the chat has no scope, or it's a
// channel whose PSK the app hasn't seen yet (that comes from the radio on connecting).
async function chatScope(chatKey) {
    const known = knownScope(chatKey);
    if (known || !chatKey?.startsWith("ch:")) return known;
    const ch = channels.get(Number(chatKey.slice(3)));
    if (!ch || ch.psk === undefined) return null;
    const enc = new TextEncoder();
    const psk = b64ToBytes(ch.psk);
    const hash = async (label) => {
        const head = enc.encode(`${label}\n${ch.name}\n`);
        const buf = new Uint8Array(head.length + psk.length);
        buf.set(head);
        buf.set(psk, head.length);
        return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    };
    const id = hexOf((await hash("otterNet channel list")).slice(0, 4));
    const keyBytes = await hash("otterNet list key");
    scopes.set(id, {
        chatKey,
        cryptoKey: crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt", "decrypt"]),
    });
    chatScopeIds.set(chatKey, { sig: `${ch.name}\n${ch.psk}`, id });
    return id;
}

function scopeData(scope) {
    if (!listStore[scope]) listStore[scope] = { lists: {} };
    return listStore[scope];
}

// The server a scope's lists live on: a room's own server; for a channel, the first server
// that answered it, else the default server.
function scopeServer(scope) {
    const info = scopes.get(scope);
    if (info?.chatKey.startsWith("room:")) return roomServer(scope);
    return listStore[scope]?.server || defaultServer();
}

function pinScopeServer(scope, server) {
    if (scopes.get(scope)?.chatKey.startsWith("room:")) {
        pinRoomServer(scope, server);
        return;
    }
    const d = scopeData(scope);
    if (d.server) return;
    d.server = server;
    saveLists();
}

// AAD: scope id (4) | node that encrypted it (4, BE) | list id (4, BE) | "T" title or "I" item.
// Votes use it too: "P" for a topic name (id 0), "Q" for a question (id = its topic).
function listAad(scope, sender, listId, kind) {
    const aad = new Uint8Array(13);
    for (let i = 0; i < 4; i++) aad[i] = parseInt(scope.slice(i * 2, i * 2 + 2), 16);
    const dv = new DataView(aad.buffer);
    dv.setUint32(4, sender >>> 0);
    dv.setUint32(8, listId >>> 0);
    aad[12] = kind.charCodeAt(0);
    return aad;
}

async function encryptListText(scope, listId, kind, text) {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: listAad(scope, myNodeNum, listId, kind), tagLength: 128 },
        await scopes.get(scope).cryptoKey, new TextEncoder().encode(text)));
    const out = new Uint8Array(12 + ct.length);
    out.set(nonce);
    out.set(ct, 12);
    return b64url(out);
}

async function decryptListText(scope, sender, listId, kind, payload) {
    try {
        const bytes = b64ToBytes(payload);
        const pt = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: listAad(scope, sender, listId, kind), tagLength: 128 },
            await scopes.get(scope).cryptoKey, bytes.slice(12));
        return new TextDecoder().decode(pt);
    } catch {
        return { T: "🔒 (can't read title)", P: "🔒 (can't read topic)", Q: "🔒 (can't read this question)" }[kind] ||
            "🔒 (can't read this item)";
    }
}

// ----- Sending: one command at a time per server, never while it's mid-reply to us -----

function queueListCommand(scope, text, op = null, delayMs = 0) {
    const server = scopeServer(scope);
    if (!server) {
        setListStatus("No otterNet server known yet.", true);
        return false;
    }
    if (!op && listOutbox.some((e) => e.text === text)) return true; // that read is already waiting
    listOutbox.push({ server, scope, text, op, notBefore: Date.now() + delayMs });
    return true;
}

// `whileMenuOpen`: only worth sending if the Lists menu is still open when its turn comes.
function queueListsFetch(scope, delayMs = 0, force = false, whileMenuOpen = false) {
    if (!force && Date.now() - (listsAskedAt.get(scope) || 0) < 30 * 1000) return;
    listsAskedAt.set(scope, Date.now());
    queueListCommand(scope, `/lists ${scope}`, null, delayMs);
    const e = listOutbox.find((x) => x.text === `/lists ${scope}`);
    if (e && !whileMenuOpen) e.whileMenuOpen = false;
    else if (e && e.whileMenuOpen === undefined) e.whileMenuOpen = true;
}

function queueListFetch(scope, id, delayMs = 0) {
    const list = listStore[scope]?.lists[id];
    if (list) list.fetchedAt = Date.now(); // asked; the reply sets it again
    if (queueListCommand(scope, `/lget ${scope} ${id}`, null, delayMs)) listAskedAt.set(`${scope}:${id}`, Date.now());
}

// Is this list being fetched (waiting its turn, or for the server's reply)?
function listLoading(scope, id) {
    return listOutbox.some((e) => e.text === `/lget ${scope} ${id}`) ||
        Date.now() - (listAskedAt.get(`${scope}:${id}`) || 0) < LISTS_WAIT_MS;
}

setInterval(() => {
    if (!openList || openList.id === null) return;
    const k = `${openList.scope}:${openList.id}`;
    if (!listAskedAt.has(k) || listLoading(openList.scope, openList.id)) return;
    listAskedAt.delete(k);
    setListStatus("✗ No answer to the last reload. Tap ↻ to try again.", true);
    renderListView();
}, 5000);

// Is a change sent to this server still unanswered? A new command would make the server drop
// its reply. (A room push arriving meanwhile clears serverBusyUntil, so that isn't enough.)
function listChangeInFlight(server) {
    for (const ops of listPending.values()) if (ops.some((o) => o.server === server)) return true;
    return false;
}

setInterval(() => {
    const now = Date.now();
    // Changes the server never answered have failed (or its reply was lost: reload to see).
    for (const [scope, ops] of listPending) {
        while (ops.length && now - ops[0].sentAt > LIST_REPLY_TIMEOUT_MS) {
            listOpFailed(scope, ops.shift(), "no answer from the server. Reloading to check.");
        }
    }
    if (!ready) return;
    // A queued reload of a list that's no longer open can wait until it's opened again.
    for (let k = listOutbox.length - 1; k >= 0; k--) {
        const votes = listOutbox[k].votes;
        if (listOutbox[k].whileMenuOpen && openMenu !== (votes ? voteMenuEl : listsMenuEl)) {
            (votes ? votesAskedAt : listsAskedAt).delete(listOutbox[k].scope); // ask next time the menu opens
            listOutbox.splice(k, 1);
            continue;
        }
        const m = /^\/lget (\S+) (\d+)$/.exec(listOutbox[k].text);
        if (!m || (openList?.scope === m[1] && openList.id === Number(m[2]))) continue;
        const l = listStore[m[1]]?.lists[m[2]];
        if (openBoard?.scope === m[1] && l && boardType(l) === openBoard.type) continue;
        if (l) l.fetchedAt = 0;
        listAskedAt.delete(`${m[1]}:${m[2]}`);
        listOutbox.splice(k, 1);
    }
    const canSend = (e) => (now >= e.notBefore &&
        now >= (serverBusyUntil.get(e.server) || 0) && now >= (serverDbErrorUntil.get(e.server) || 0) &&
        !listChangeInFlight(e.server));
    let i = listOutbox.findIndex((e) => e.op && canSend(e)); // changes before reloads
    if (i < 0) i = listOutbox.findIndex(canSend);
    if (i < 0) return;
    const [e] = listOutbox.splice(i, 1);
    serverBusyUntil.set(e.server, now + SERVER_BATCH_WAIT_MS); // until its reply comes in
    if (e.op) {
        e.op.sentAt = now;
        e.op.server = e.server;
        if (!listPending.has(e.scope)) listPending.set(e.scope, []);
        listPending.get(e.scope).push(e.op);
    }
    if (e.text === `/lists ${e.scope}`) listIndexIncoming.delete(e.scope); // start clean
    if (e.votes && !e.more) voteIncoming.delete(e.scope);
    sendHiddenText(e.server, e.text, e.text.startsWith("/v") ? "[Vote]" : "[Lists]");
}, 1000);

// The oldest change of this kind (any kind if null) waiting for an answer in this scope.
function takeListOp(scope, kind) {
    const ops = listPending.get(scope);
    if (!ops) return null;
    const i = kind ? ops.findIndex((o) => o.kind === kind) : 0;
    return i >= 0 && i < ops.length ? ops.splice(i, 1)[0] : null;
}

// Changes not yet answered (queued or sent) for one list, for showing them greyed out.
function pendingListOps(scope, listId) {
    const queued = listOutbox.filter((e) => e.scope === scope && e.op).map((e) => e.op);
    return [...(listPending.get(scope) || []), ...queued].filter((o) => o.listId === listId);
}

const LIST_OP_NAMES = { new: "Making the list", add: "Adding", edit: "Saving the change", del: "Deleting",
    set: "Saving settings", drop: "Deleting the list" };

function listOpFailed(scope, op, why) {
    if (op && op.kind in VOTE_OP_NAMES) {
        voteOpFailed(scope, op, why);
        return;
    }
    const what = op ? LIST_OP_NAMES[op.kind] : "A list change";
    log(`[Lists] ${what} failed: ${why}`);
    if (op?.kind === "drop") {
        const l = listStore[scope]?.lists[op.listId];
        if (l) l.dropFailed = true; // the Lists menu says so
        refreshListsMenu();
    }
    // What we show may be out of date (or the change went through after all): ask the server.
    if (op && scopes.has(scope)) {
        if (op.kind === "new" || op.kind === "drop") queueListsFetch(scope, 3000, true);
        else queueListFetch(scope, op.listId, 3000);
    }
    if (openList?.scope === scope) {
        setListStatus(`✗ ${what} failed: ${why}`, true);
        renderListView();
    }
    if (openBoard?.scope === scope) {
        if (op?.board) setBoardStatus(`✗ ${op.kind === "new" ? LIST_OP_NAMES.add : what} failed: ${why}`, true);
        renderBoard();
    }
}

// Every change replies with the list's new rev. If it jumped by more than one, somebody else
// changed the list meanwhile: reload it.
function noteListRev(scope, list, rev) {
    const expected = list.rev === undefined ? null : list.rev + 1;
    if (expected === rev && list.itemsRev === list.rev) list.itemsRev = rev; // still complete
    list.rev = rev;
    if (expected !== rev) queueListFetch(scope, list.id, 3000);
}

// ----- Replies -----

const LIST_LINE_RE = /^#(lnew|lists|ldone|lhead|li|lend|lmore|lgone|ladded|ledited|ldeleted|lset|ldropped|lerr) /;
const LIST_WRITE_REPLIES = new Set(["lnew", "ladded", "ledited", "ldeleted", "lset", "ldropped"]);
const recentListReplies = new Map(); // write reply text -> ms first seen

// Forget queued changes to a list that no longer exists.
function dropQueuedListOps(scope, listId) {
    for (let i = listOutbox.length - 1; i >= 0; i--) {
        if (listOutbox[i].scope === scope && listOutbox[i].op?.listId === listId) listOutbox.splice(i, 1);
    }
}

// List lines from a server. Returns true if handled.
function handleListLine(server, body) {
    // Pico 1.2.16+ packs several lines into one part. Payloads are base64url, so never contain "~".
    if (/^#(lists|lhead|li) /.test(body) && body.includes(" ~ ")) {
        for (const line of body.split(" ~ ")) handleListLine(server, line);
        return true;
    }
    const m = LIST_LINE_RE.exec(body);
    if (!m) return false;
    const kind = m[1];
    const tok = body.split(" ");
    const scope = tok[1];
    // A write reply resent by the server (our ack was lost) must not be applied twice. Each one
    // carries a new rev or id, so the same text again is always a repeat. (Fetch parts can
    // legitimately repeat and are harmless to apply again.)
    if (LIST_WRITE_REPLIES.has(kind)) {
        const t = Date.now();
        for (const [b, at] of recentListReplies) if (t - at > BATCH_REPEAT_WINDOW_MS) recentListReplies.delete(b);
        if (recentListReplies.has(body)) {
            log(`[Lists] ${displayName(server)} resent "${body.slice(0, 40)}", already applied`);
            return true;
        }
        recentListReplies.set(body, t);
    }
    if (kind === "lerr") {
        const op = /^[0-9a-f]{8}$/.test(scope) ? takeListOp(scope, null) : null;
        if (!op) listAskedAt.delete(`${scope}:${tok[2]}`); // it was about loading the list
        listOpFailed(scope, op, tok.slice(3).join(" ") || "refused");
        return true;
    }
    if (!scopes.has(scope)) {
        log(`[Lists] ${displayName(server)} sent lists for scope ${scope}, which isn't one of our chats.`);
        return true;
    }
    pinScopeServer(scope, server);
    const d = scopeData(scope);
    const me = myNodeNum;
    const listId = Number(tok[2]);
    const list = d.lists[listId];
    const now = Date.now();
    if (listAskedAt.has(`${scope}:${listId}`) && (kind === "lhead" || kind === "li" || kind === "lmore")) {
        listAskedAt.set(`${scope}:${listId}`, now); // more to come
    }

    switch (kind) {
        case "lnew": {
            const op = takeListOp(scope, "new");
            d.lists[listId] = { id: listId, owner: me, mode: op?.mode || "open", rev: 0, itemsRev: 0, count: 0,
                title: op?.title || "(untitled)", items: [], fetchedAt: now };
            if (!op) queueListsFetch(scope, 3000, true); // a late reply: get the real title
            log(`[Lists] Made list ${listId} "${listItemText(d.lists[listId].title)}" in ${chatTitle(scopes.get(scope).chatKey)}`);
            if (op?.board) queueBoardAdd(scope, op.board, listId, op.firstItem); // a new calendar: now the event
            if (openList?.scope === scope && openList.id === null) {
                backToMenu(openList.chatKey, "list", listsMenuEl); // the list of lists, with the new one
            }
            break;
        }
        case "lists": {
            if (!listIndexIncoming.has(scope)) listIndexIncoming.set(scope, new Map());
            const incoming = listIndexIncoming.get(scope);
            for (let i = 2; i + 5 < tok.length; i += 6) {
                const entry = { id: Number(tok[i]), owner: parseInt(tok[i + 1], 16), mode: tok[i + 2],
                    rev: Number(tok[i + 3]), count: Number(tok[i + 4]) };
                incoming.set(entry.id, decryptListText(scope, entry.owner, 0, "T", tok[i + 5])
                    .then((title) => ({ ...entry, title })));
            }
            break;
        }
        case "ldone": {
            const incoming = listIndexIncoming.get(scope) || new Map();
            listIndexIncoming.delete(scope);
            // The same "#ldone" again (our ack was lost) comes without its lists: keep what we have.
            if (incoming.size < Number(tok[2])) {
                log(`[Lists] "${body}" came with ${incoming.size} list(s), a repeat or a lost part: ignored`);
                return true;
            }
            Promise.all(incoming.values()).then((entries) => {
                const old = d.lists;
                d.lists = {};
                for (const e of entries) {
                    const had = old[e.id];
                    // Items are up to date if we loaded them at this rev, or there are none.
                    const itemsRev = e.count === 0 ? e.rev : had?.itemsRev;
                    d.lists[e.id] = { ...e, items: e.count === 0 ? [] : had?.items || [], itemsRev,
                        fetchedAt: itemsRev === e.rev ? Date.now() : 0, dropFailed: had?.dropFailed };
                }
                d.listedAt = Date.now();
                saveLists();
                log(`[Lists] ${entries.length} list(s) in ${chatTitle(scopes.get(scope).chatKey)}` +
                    (Number(tok[2]) < Number(tok[3]) ? ` (newest ${tok[2]} of ${tok[3]})` : ""));
                refreshListsMenu();
                if (openList?.scope === scope) renderListView();
                if (openBoard?.scope === scope) {
                    loadBoardItems();
                    renderBoard();
                }
            });
            break;
        }
        case "lhead": {
            const head = { owner: parseInt(tok[3], 16), mode: tok[4], rev: Number(tok[5]) };
            listItemsIncoming.set(`${scope}:${listId}`, {
                head: decryptListText(scope, head.owner, 0, "T", tok[6] || "").then((title) => ({ ...head, title })),
                items: new Map(),
            });
            break;
        }
        case "li": {
            const k = `${scope}:${listId}`;
            if (!listItemsIncoming.has(k)) listItemsIncoming.set(k, { head: null, items: new Map() });
            const acc = listItemsIncoming.get(k);
            for (let i = 3; i + 4 < tok.length; i += 5) {
                const item = { id: Number(tok[i]), author: parseInt(tok[i + 1], 16), time: Number(tok[i + 3]) };
                item.editor = tok[i + 2] === "=" ? item.author : parseInt(tok[i + 2], 16);
                acc.items.set(item.id, decryptListText(scope, item.editor, listId, "I", tok[i + 4])
                    .then((text) => ({ ...item, text })));
            }
            break;
        }
        case "lmore":
            // That reply was full: ask for the rest once our ack for this part has gone out.
            queueListCommand(scope, `/lget ${scope} ${listId} ${tok[3]}`, null, 3000);
            break;
        case "lend": {
            const k = `${scope}:${listId}`;
            const acc = listItemsIncoming.get(k);
            listAskedAt.delete(k);
            if (openList?.scope === scope && openList.id === listId && listStatusEl.textContent === "Reloading…") setListStatus("");
            if (!acc) { // the same "#lend" again (our ack was lost): already applied
                log(`[Lists] "${body}" is a repeat, ignored`);
                return true;
            }
            listItemsIncoming.delete(k);
            Promise.all([acc.head, Promise.all(acc.items.values())]).then(([head, items]) => {
                const l = d.lists[listId] || (d.lists[listId] = { id: listId, owner: 0, mode: "open", title: "📋 List" });
                if (head) Object.assign(l, head);
                l.items = items.sort((a, b) => a.id - b.id);
                l.count = l.items.length;
                l.rev = l.itemsRev = Number(tok[3]);
                l.fetchedAt = Date.now();
                saveLists();
                log(`[Lists] "${listItemText(l.title)}": ${l.count} item(s)`);
                refreshListsMenu();
                if (openList?.scope === scope && openList.id === listId) renderListView();
                if (openBoard?.scope === scope) renderBoard();
            });
            break;
        }
        case "lgone":
            listAskedAt.delete(`${scope}:${listId}`);
            delete d.lists[listId];
            dropQueuedListOps(scope, listId);
            saveLists();
            refreshListsMenu();
            if (openList?.scope === scope && openList.id === listId) {
                setListStatus("This list has been deleted.", true);
                renderListView();
            }
            break;
        case "ladded": {
            const op = takeListOp(scope, "add");
            if (list && op) {
                list.items.push({ id: Number(tok[3]), author: me, editor: me, time: Math.floor(now / 1000), text: op.text });
                list.count = list.items.length;
                noteListRev(scope, list, Number(tok[4]));
            } else queueListFetch(scope, listId, 3000); // a late reply: get the item itself
            if (op?.board) boardSaved(scope, op);
            break;
        }
        case "ledited": {
            const op = takeListOp(scope, "edit");
            const item = list?.items.find((x) => x.id === Number(tok[3]));
            if (item && op) Object.assign(item, { text: op.text, editor: me, time: Math.floor(now / 1000) });
            if (list && op) noteListRev(scope, list, Number(tok[4]));
            else queueListFetch(scope, listId, 3000);
            if (op?.board) boardSaved(scope, op);
            break;
        }
        case "ldeleted": {
            takeListOp(scope, "del");
            if (list) {
                list.items = list.items.filter((x) => x.id !== Number(tok[3]));
                list.count = list.items.length;
                noteListRev(scope, list, Number(tok[4]));
            }
            break;
        }
        case "lset": {
            const op = takeListOp(scope, "set");
            if (list) {
                list.mode = tok[3];
                if (op?.title) list.title = op.title;
                noteListRev(scope, list, Number(tok[4]));
            }
            if (openList?.scope === scope && openList.id === listId) setListStatus("✓ Settings saved.");
            break;
        }
        case "ldropped":
            takeListOp(scope, "drop");
            delete d.lists[listId];
            dropQueuedListOps(scope, listId);
            log(`[Lists] Deleted list ${listId}.`);
            if (openList?.scope === scope && openList.id === listId) backToMenu(openList.chatKey, "list", listsMenuEl);
            break;
    }
    saveLists();
    refreshListsMenu();
    if (openList?.scope === scope) renderListView();
    if (openBoard?.scope === scope) renderBoard();
    return true;
}

// ----- Lists menu (in room and channel chats, labelled "Other") -----

function listsMenuItems(chatKey) {
    const scope = knownScope(chatKey);
    if (!scope) {
        const ch = chatKey?.startsWith("ch:") ? channels.get(Number(chatKey.slice(3))) : null;
        if (chatKey?.startsWith("ch:") && ch?.psk === undefined) {
            return [{ label: "Connect to the radio once, so the app learns this channel's key.", disabled: true }];
        }
        chatScope(chatKey).then(refreshListsMenu);
        return [{ label: "Working out this chat's lists…", disabled: true }];
    }
    const d = listStore[scope];
    const lists = Object.values(d?.lists || {}).filter((l) => !boardType(l)).sort((a, b) => a.title.localeCompare(b.title));
    const items = lists.map((l) => (listOpWaiting(scope, l.id, "drop")
        ? { row: true, label: `🗑 ${l.title}: deleting…`, disabled: true }
        : { row: true, label: `📋 ${l.title} (${l.count ?? l.items.length})${l.dropFailed ? " ⚠ not deleted" : ""}`,
            action: () => showListView(chatKey, scope, l.id) }));
    if (!lists.length) items.push({ label: d?.listedAt ? "No lists here yet." : "Checking for lists…", disabled: true });
    items.push({ label: "＋ New list", action: () => showListView(chatKey, scope, null) });
    if (ready && Date.now() - (d?.listedAt || 0) > LISTS_REFETCH_MS) queueListsFetch(scope, LISTS_MENU_WAIT_MS, false, true);
    const asked = listsAskedAt.get(scope) || 0;
    if (ready && asked > (d?.listedAt || 0) && Date.now() - asked < LISTS_WAIT_MS) {
        items.push({ label: "↻ Reloading… can take a minute", disabled: true });
    } else {
        const age = d?.listedAt ? ` (updated ${timeAgo(Math.floor(d.listedAt / 1000))})` : "";
        items.push({ label: `↻ Reload lists${age}`, stay: true, action: () => {
            if (!ready) return;
            queueListsFetch(scope, 0, true);
            refreshListsMenu();
        } });
    }
    return items;
}

const LISTS_MENU = { id: "lists", label: "Other", items: () => listsMenuItems(openChatKey) };
const listsMenuEl = buildMenu(LISTS_MENU, "lists");

// If the Lists menu is showing, redraw it (new lists arrived).
function refreshListsMenu() {
    if (openMenu === listsMenuEl) fillMenu(LISTS_MENU, menuParts.get(listsMenuEl).body);
}

// ----- List view -----

// Is a change of this kind to this list (null = a new list) still on its way?
const listOpWaiting = (scope, listId, kind) => pendingListOps(scope, listId).some((o) => o.kind === kind);

function setListStatus(text, isError = false) {
    listStatusEl.textContent = text;
    listStatusEl.classList.toggle("error", isError);
}

// Leaves a list or a question, or the form for a new one (`kind` "list" or "vote"), for the menu
// it was opened from.
let menuAfterBack = null; // the menu to open once history.back() has brought the chat back

function backToMenu(chatKey, kind, menuEl) {
    if (history.state?.[kind]) {
        menuAfterBack = menuEl;
        history.back(); // popstate does the rest
        return;
    }
    openChat(chatKey, { push: false });
    openPanel(menuEl);
}

function showListView(chatKey, scope, id, { push = true, replace = false } = {}) {
    closeMenus();
    hideVoteView();
    hideBoard();
    openChatKey = chatKey;
    openList = { chatKey, scope, id };
    listSettingsOpen = id === null;
    switchTab("chats");
    chatListView.hidden = true;
    chatView.hidden = true;
    listView.hidden = false;
    setListStatus("");
    const state = { chat: chatKey, list: { scope, id } };
    if (replace) history.replaceState(state, "");
    else if (push) history.pushState(state, "");
    if (id === null) {
        listSetTitle.value = "";
        listSetMode.value = "open";
    } else {
        const list = listStore[scope]?.lists[id];
        if (ready && Date.now() - (list?.fetchedAt || 0) > LIST_REFETCH_MS) queueListFetch(scope, id);
    }
    renderListView();
    if (id === null) listSetTitle.focus();
}

function hideListView() {
    openList = null;
    listSettingsOpen = false;
    listView.hidden = true;
}

function renderListView() {
    if (!openList) return;
    const { chatKey, scope, id } = openList;
    const me = myNodeNum;
    const isNew = id === null;
    const list = isNew ? null : listStore[scope]?.lists[id];
    const isOwner = !!list && list.owner === me;

    $("list-title").textContent = isNew ? "New list" : `📋 ${list?.title || "List"}`;
    $("list-subtitle").textContent = isNew ? `in ${chatTitle(chatKey)}`
        : list ? `${LIST_MODES[list.mode] || list.mode} · by ${list.owner === me ? "you" : displayName(list.owner)} · ` +
            `${list.items.length} item(s) · in ${chatTitle(chatKey)}`
        : `Loading… · in ${chatTitle(chatKey)}`;
    $("list-settings-btn").hidden = !isOwner;
    $("list-refresh").hidden = isNew;
    $("list-refresh").disabled = !ready || (!isNew && listLoading(scope, id));

    listSettingsForm.hidden = !(isNew || (isOwner && listSettingsOpen));
    // One change at a time: everything that would send another waits for the reply.
    const ops = pendingListOps(scope, id);
    const idle = ready && ops.length === 0;
    $("list-set-save").textContent = !isNew ? "Save" : ops.length ? "Creating…" : "Create";
    $("list-set-delete").hidden = isNew;
    $("list-set-save").disabled = !idle;
    $("list-set-delete").disabled = !idle;
    renderListSettingsBytes();

    listItemsEl.hidden = isNew;
    $("list-add-form").hidden = isNew;
    $("list-add-bytes").hidden = isNew;
    if (isNew) return;

    const items = list?.items || [];
    const canAdd = !!list && (isOwner || list.mode === "open");
    const canChange = (item) => isOwner || (item.author === me && list.mode !== "locked");
    const rows = items.map((item) => {
        const edit = ops.findLast((o) => o.kind === "edit" && o.itemId === item.id);
        const del = ops.some((o) => o.kind === "del" && o.itemId === item.id);
        const li = el("li", edit || del ? "row list-item pending" : "row list-item");
        const main = el("div", "row-main");
        main.appendChild(el("div", "row-title", listItemText(edit ? edit.text : item.text)));
        let sub = `${item.author === me ? "you" : displayName(item.author)} · ${clockTime(item.time * 1000)}`;
        if (item.editor !== item.author) sub += ` · edited by ${item.editor === me ? "you" : displayName(item.editor)}`;
        if (edit) sub += " · saving…";
        if (del) sub += " · deleting…";
        main.appendChild(el("div", "row-sub", sub));
        li.appendChild(main);
        if (canChange(item) && !del) {
            const side = el("div", "row-side");
            const editBtn = el("button", "icon-btn", "✎");
            editBtn.type = "button";
            editBtn.title = "Edit";
            editBtn.disabled = !idle;
            editBtn.addEventListener("click", () => editListItem(item));
            const delBtn = el("button", "icon-btn", "✕");
            delBtn.type = "button";
            delBtn.title = "Delete";
            delBtn.disabled = !idle;
            delBtn.addEventListener("click", () => deleteListItem(item));
            side.append(editBtn, delBtn);
            li.appendChild(side);
        }
        return li;
    });
    for (const o of ops) {
        if (o.kind !== "add") continue;
        const li = el("li", "row list-item pending");
        const main = el("div", "row-main");
        main.append(el("div", "row-title", listItemText(o.text)), el("div", "row-sub", "you · adding…"));
        li.appendChild(main);
        rows.push(li);
    }
    listItemsEl.replaceChildren(...rows);

    listAddInput.disabled = !ready || !canAdd;
    listAddInput.placeholder = !list ? "Loading the list…" : !canAdd ? "Only the list owner can add items"
        : ready ? "Add an item" : "Connect to add items";
    renderListAddBytes();
}

function renderListAddBytes() {
    const bytes = utf8Len(listAddInput.value.trim());
    const out = $("list-add-bytes");
    out.textContent = bytes ? `${bytes} / ${LIST_ITEM_MAX_BYTES} bytes` : "";
    out.classList.toggle("over", bytes > LIST_ITEM_MAX_BYTES);
    const waiting = !!openList && pendingListOps(openList.scope, openList.id).length > 0;
    listAddBtn.disabled = listAddInput.disabled || waiting || bytes === 0 || bytes > LIST_ITEM_MAX_BYTES;
}

function renderListSettingsBytes() {
    const bytes = utf8Len(listSetTitle.value.trim());
    const out = $("list-set-bytes");
    out.textContent = bytes ? `${bytes} / ${LIST_TITLE_MAX_BYTES} bytes` : "";
    out.classList.toggle("over", bytes > LIST_TITLE_MAX_BYTES);
}

listAddInput.addEventListener("input", renderListAddBytes);
listSetTitle.addEventListener("input", renderListSettingsBytes);

$("list-add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!openList || openList.id === null || !ready || listAddBtn.disabled) return;
    const text = listAddInput.value.trim();
    if (!text || utf8Len(text) > LIST_ITEM_MAX_BYTES) return;
    const { scope, id } = openList;
    listAddBtn.disabled = true; // at once; renderListView keeps it so until the reply
    const payload = await encryptListText(scope, id, "I", text);
    if (!queueListCommand(scope, `/ladd ${scope} ${id} ${payload}`, { kind: "add", listId: id, text })) {
        renderListAddBytes();
        return;
    }
    listAddInput.value = "";
    setListStatus("");
    renderListView();
});

async function editListItem(item) {
    if (!openList || !ready || pendingListOps(openList.scope, openList.id).length) return;
    const { scope, id } = openList;
    const shown = listItemText(item.text);
    const rest = item.text.slice(shown.length); // typed fields, kept as they are
    const answer = prompt("Edit item", shown);
    if (answer === null) return;
    const text = answer.trim() + rest;
    if (!answer.trim() || text === item.text) return;
    if (utf8Len(text) > LIST_ITEM_MAX_BYTES) {
        setListStatus(`Items are limited to ${LIST_ITEM_MAX_BYTES} bytes.`, true);
        return;
    }
    const payload = await encryptListText(scope, id, "I", text);
    queueListCommand(scope, `/ledit ${scope} ${item.id} ${payload}`, { kind: "edit", listId: id, itemId: item.id, text });
    setListStatus("");
    renderListView();
}

function deleteListItem(item) {
    if (!openList || !ready || pendingListOps(openList.scope, openList.id).length) return;
    if (!confirm(`Delete "${listItemText(item.text)}"?`)) return;
    const { scope, id } = openList;
    queueListCommand(scope, `/ldel ${scope} ${item.id}`, { kind: "del", listId: id, itemId: item.id });
    setListStatus("");
    renderListView();
}

listSettingsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!openList || !ready || $("list-set-save").disabled) return;
    const { scope, id } = openList;
    const title = listSetTitle.value.trim();
    const mode = listSetMode.value;
    if (!title) {
        setListStatus("Give the list a title.", true);
        return;
    }
    if (utf8Len(title) > LIST_TITLE_MAX_BYTES) {
        setListStatus(`Titles are limited to ${LIST_TITLE_MAX_BYTES} bytes.`, true);
        return;
    }
    $("list-set-save").disabled = true; // at once; renderListView keeps it so until the reply
    const payload = await encryptListText(scope, 0, "T", title);
    if (id === null) {
        if (listOpWaiting(scope, null, "new")) return; // a second tap would make a second list
        if (queueListCommand(scope, `/lnew ${scope} ${mode} ${payload}`, { kind: "new", listId: null, title, mode })) {
            setListStatus("Making the list… this can take a minute over the radio.");
        }
        renderListView();
        return;
    }
    const list = listStore[scope]?.lists[id];
    const newTitle = !list || list.title !== title;
    const text = newTitle ? `/lset ${scope} ${id} ${mode} ${payload}` : `/lset ${scope} ${id} ${mode}`;
    queueListCommand(scope, text, { kind: "set", listId: id, mode, title: newTitle ? title : undefined });
    listSettingsOpen = false;
    setListStatus("Saving settings…");
    renderListView();
});

$("list-settings-btn").addEventListener("click", () => {
    if (!openList) return;
    listSettingsOpen = !listSettingsOpen;
    const list = listStore[openList.scope]?.lists[openList.id];
    if (listSettingsOpen && list) {
        listSetTitle.value = list.title;
        listSetMode.value = list.mode;
    }
    renderListView();
});

$("list-set-cancel").addEventListener("click", () => {
    if (!openList) return;
    if (openList.id === null) $("list-back").click();
    else {
        listSettingsOpen = false;
        renderListView();
    }
});

$("list-set-delete").addEventListener("click", () => {
    if (!openList || openList.id === null || !ready) return;
    const { scope, id } = openList;
    if (pendingListOps(scope, id).length) return;
    const list = listStore[scope]?.lists[id];
    if (!confirm(`Delete the list "${list?.title || id}" and everything in it, for everyone?`)) return;
    dropQueuedListOps(scope, id); // no point saving changes to it first
    if (list) delete list.dropFailed;
    if (!queueListCommand(scope, `/ldrop ${scope} ${id}`, { kind: "drop", listId: id })) return;
    $("list-back").click(); // the Lists menu shows it as "deleting" until the server confirms
});

$("list-refresh").addEventListener("click", () => {
    if (!openList || openList.id === null || !ready) return;
    if (listLoading(openList.scope, openList.id)) return;
    queueListFetch(openList.scope, openList.id);
    if (listLoading(openList.scope, openList.id)) setListStatus("Reloading…");
    renderListView();
});

$("list-back").addEventListener("click", () => {
    if (!openList) return;
    if (history.state?.list) history.back();
    else openChat(openList.chatKey, { push: false });
});

// ---------- Calendar and Trade ----------
// Two menus in every room and channel, each kept as a shared list ("Shared Lists" in the spec) with
// extra fields in its items. The list's title says which it is, and it's made when the first item
// is added. If two people did that at the same time, there are two lists: the page shows both as
// one. The contact person or seller is the node that added the item, which the server vouches for.

const BOARDS = {
    // Item: text, start (minutes since 1970, base 36), location
    cal: { icon: "📅", label: "Calendar", add: "＋ New event", formTitle: "Event", textLabel: "What",
        placeholder: "e.g. Potluck dinner", empty: "No events yet.", contact: "Contact" },
    // Item: text, date listed (as start), category, price for each, quantity, and FIND_CODE if it's
    // something the author wants to buy, not sell (`find` has the texts for those)
    sale: { icon: "🏷", label: "Trade", add: "Sell", formTitle: "Sell", textLabel: "What are you selling?",
        placeholder: "e.g. Tomato seedlings", empty: "Nothing here yet.", contact: "Seller", priceLabel: "Price for each, in $ (0 = free)",
        find: { add: "Buy", formTitle: "Buy", textLabel: "What do you want to buy?",
            placeholder: "e.g. Canning jars", contact: "Buyer", priceLabel: "Most you'd pay for each, in $ (can be blank)" } },
};
const FIND_CODE = "f";
const NEW_FIND = -1; // `form` for a new item to buy; 0 = any other new item
// The codes are saved in items: don't reuse or change them, only add new ones.
const SALE_CATEGORIES = { f: "Food", g: "Garden & animals", h: "Home & furniture", t: "Tools", e: "Electronics",
    c: "Clothing", v: "Vehicles", s: "Services", o: "Other" };
const EVENT_PAST_MS = 3 * 60 * 60 * 1000; // an event moves to "Past" this long after it starts

const boardView = $("board-view");
const boardForm = $("board-form");
const closedSections = new Set(store.get("closedSections", [])); // keys of the parts closed by a tap on their heading
let boardShown = ""; // the HTML of the rows on the page, to redraw them only if they changed
let boardFlash = ""; // status to show on the page the form goes back to

$("board-category").replaceChildren(...[["", "Choose…"], ...Object.entries(SALE_CATEGORIES)].map(([code, name]) => {
    const o = el("option", "", name);
    o.value = code;
    return o;
}));

// "cal", "sale", or null for an ordinary list.
function boardType(list) {
    const type = list.title?.split(LIST_FIELD_SEP)[1];
    return type && Object.hasOwn(BOARDS, type) ? type : null;
}

const boardLists = (scope, type) => Object.values(listStore[scope]?.lists || {})
    .filter((l) => boardType(l) === type).sort((a, b) => a.id - b.id);

// Changes to this page not yet answered (queued or sent).
function pendingBoardOps(scope, type) {
    const queued = listOutbox.filter((e) => e.scope === scope && e.op).map((e) => e.op);
    return [...(listPending.get(scope) || []), ...queued].filter((o) => o.board === type);
}

// An item's text as an object: { name, when (ms), place } or { name, when, category, price, quantity, find }.
// `price` is NaN if a buyer left it blank.
function readBoardItem(type, text) {
    const [name, when, ...rest] = text.split(LIST_FIELD_SEP);
    const item = { name, when: parseInt(when, 36) * 60000 };
    if (type === "cal") return { ...item, place: rest[0] || "" };
    return { ...item, category: Object.hasOwn(SALE_CATEGORIES, rest[0]) ? rest[0] : "o", price: rest[1] ? Number(rest[1]) : NaN,
        quantity: Number(rest[2]), find: rest[3] === FIND_CODE };
}

const packMinutes = (ms) => Math.floor(ms / 60000).toString(36);

function boardDate(ms, withTime) {
    if (!Number.isFinite(ms)) return "no date";
    const d = new Date(ms);
    const year = d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" };
    const day = d.toLocaleDateString([], { ...(withTime ? { weekday: "short" } : {}), month: "short", day: "numeric", ...year });
    return withTime ? `${day}, ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : day;
}

const priceText = (n, find) => (!Number.isFinite(n) ? (find ? "Any price" : "no price") : n === 0 ? "Free"
    : `${find ? "Up to " : ""}$${n.toFixed(2)} each`);

// The texts for an item or a form: those of `find` if it's something to buy.
const boardWords = (type, find) => (find ? BOARDS[type].find : BOARDS[type]);

// ----- The page -----

function setBoardStatus(text, isError = false) {
    const out = $(openBoard?.form === undefined ? "board-page-status" : "board-status");
    out.textContent = text;
    out.classList.toggle("error", isError);
}

// Fills the page in the open menu. `scope` is null for a channel whose key the app doesn't have yet.
function openBoardPage(type) {
    const chatKey = openChatKey;
    const board = { chatKey, scope: knownScope(chatKey), type, form: undefined };
    openBoard = board;
    setBoardStatus(boardFlash);
    boardFlash = "";
    renderBoard();
    refreshBoard();
    if (board.scope) return;
    chatScope(chatKey).then((scope) => {
        if (!scope || openBoard !== board) return;
        board.scope = scope;
        renderBoard();
        refreshBoard();
    });
}

// Opens the form. `form`: 0 or NEW_FIND = a new item, else the id of the item to edit. In
// `openBoard`, undefined = the page.
function showBoard(chatKey, scope, type, form, { push = true } = {}) {
    closeMenus();
    hideListView();
    hideVoteView();
    openChatKey = chatKey;
    openBoard = { chatKey, scope, type, form };
    if (scope) knownScope(chatKey);
    switchTab("chats");
    chatListView.hidden = true;
    chatView.hidden = true;
    boardView.hidden = false;
    setBoardStatus("");
    if (push) history.pushState({ chat: chatKey, board: { scope, type, form } }, "");
    fillBoardForm();
    renderBoard();
    refreshBoard();
    if (form <= 0) $("board-text").focus();
}

function hideBoard() {
    openBoard = null;
    boardView.hidden = true;
}

// Reloads the page if it's old: when it's opened, and when we connect. The index of lists comes
// first (short); items only if they changed.
function refreshBoard() {
    if (!ready || !openBoard?.scope) return;
    const { scope } = openBoard;
    if (Date.now() - (listStore[scope]?.listedAt || 0) > LISTS_REFETCH_MS) queueListsFetch(scope);
    else loadBoardItems();
    renderBoard();
}

const boardListOld = (l) => l.itemsRev === undefined || l.itemsRev !== l.rev;

function loadBoardItems() {
    const { scope, type } = openBoard;
    for (const l of boardLists(scope, type)) if (boardListOld(l) && !listLoading(scope, l.id)) queueListFetch(scope, l.id);
}

function boardLoading(scope, type) {
    const asked = listsAskedAt.get(scope) || 0;
    return listOutbox.some((e) => e.text === `/lists ${scope}`) ||
        (asked > (listStore[scope]?.listedAt || 0) && Date.now() - asked < LISTS_WAIT_MS) ||
        boardLists(scope, type).some((l) => boardListOld(l) && listLoading(scope, l.id));
}

function renderBoard() {
    if (!openBoard) return;
    const { chatKey, scope, type, form } = openBoard;
    const board = BOARDS[type];
    const listedAt = listStore[scope]?.listedAt || 0;
    const ops = scope ? pendingBoardOps(scope, type) : [];
    const idle = ready && !!scope && listedAt > 0 && ops.length === 0;
    if (form !== undefined) {
        $("board-title").textContent = `${board.icon} ${boardWords(type, boardFormFind()).formTitle}`;
        $("board-subtitle").textContent = `in ${chatTitle(chatKey)}`;
        const saving = ops.some((o) => o.kind !== "del");
        $("board-save").textContent = saving ? "Saving…" : form > 0 ? "Save" : "Add";
        $("board-save").disabled = !idle;
        renderBoardBytes();
        return;
    }
    const loading = !!scope && boardLoading(scope, type);
    const lists = scope ? boardLists(scope, type) : [];
    const unanswered = (listsAskedAt.get(scope) || 0) > listedAt || lists.some(boardListOld);
    const age = listedAt ? `Updated ${timeAgo(Math.floor(listedAt / 1000))}.` : "Not loaded yet.";
    $("board-add").textContent = board.add;
    $("board-add").disabled = !idle;
    $("board-find").hidden = !board.find;
    $("board-buttons").classList.toggle("pair", !!board.find);
    $("board-find").textContent = board.find?.add || "";
    $("board-find").disabled = !idle;
    $("board-refresh").disabled = !ready || !scope || loading;
    $("board-age").textContent = !scope ? "Connect to the radio once, so the app learns this channel's key."
        : !ready ? `${age} Not connected.`
        : loading ? `↻ Loading… can take a minute. ${age}`
        : unanswered ? `✗ The last reload got no answer. ${age} Tap ↻ to try again.` : age;

    const items = lists.flatMap((l) => l.items.map((item) => {
        const edit = ops.findLast((o) => o.kind === "edit" && o.itemId === item.id);
        const state = edit ? "saving…" : ops.some((o) => o.kind === "del" && o.itemId === item.id) ? "deleting…" : "";
        const canChange = l.owner === myNodeNum || (item.author === myNodeNum && l.mode !== "locked");
        return { ...readBoardItem(type, edit ? edit.text : item.text), id: item.id, listId: l.id, author: item.author, canChange, state };
    }));
    const rows = [];
    const section = (key, heading, some, past = false) => {
        if (!some.length) return;
        const closed = !!heading && closedSections.has(key);
        const li = el("li");
        if (heading) {
            const btn = el("button", "board-heading", `${closed ? "▸" : "▾"} ${heading} (${some.length})`);
            btn.type = "button";
            btn.setAttribute("aria-expanded", String(!closed));
            btn.addEventListener("click", () => {
                if (!closedSections.delete(key)) closedSections.add(key);
                store.set("closedSections", [...closedSections]);
                renderBoard();
            });
            li.appendChild(btn);
        }
        if (!closed) {
            const ul = el("ul", "list scroll-box");
            ul.dataset.key = key;
            ul.append(...some.map((item) => boardRow(type, item, idle, past)));
            li.appendChild(ul);
        }
        rows.push(li);
    };
    if (type === "cal") {
        const isPast = (e) => e.when < Date.now() - EVENT_PAST_MS;
        section("cal", "", items.filter((e) => !isPast(e)).sort((a, b) => a.when - b.when));
        section("cal:past", "Past", items.filter(isPast).sort((a, b) => b.when - a.when), true);
    } else {
        for (const find of [false, true]) {
            for (const [code, name] of Object.entries(SALE_CATEGORIES)) {
                const some = items.filter((x) => x.find === find && x.category === code).sort((a, b) => b.when - a.when);
                section(`${find ? "find" : "sale"}:${code}`, `${find ? "Looking for: " : ""}${name}`, some);
            }
        }
    }
    if (!rows.length && listedAt && !lists.some(boardListOld)) rows.push(el("li", "hint", board.empty));
    // Drawn every few seconds: leave the rows alone if nothing changed, and keep them scrolled as they were.
    const html = rows.map((li) => li.outerHTML).join("");
    if (html === boardShown) return;
    boardShown = html;
    const out = $("board-items");
    const scrolled = new Map([...out.querySelectorAll(".scroll-box")].map((ul) => [ul.dataset.key, ul.scrollTop]));
    out.replaceChildren(...rows);
    for (const ul of out.querySelectorAll(".scroll-box")) ul.scrollTop = scrolled.get(ul.dataset.key) || 0;
}

function boardRow(type, item, idle, past) {
    const li = el("li", `row board-item${item.state ? " pending" : ""}${past ? " past" : ""}`);
    li.dataset.id = item.id;
    const main = el("div", "row-main");
    main.appendChild(el("div", "row-title", item.name));
    if (type === "cal") {
        main.appendChild(el("div", "row-sub", `🕒 ${boardDate(item.when, true)}`));
        if (item.place) main.appendChild(el("div", "row-sub", `📍 ${item.place}`));
    } else {
        const left = !Number.isFinite(item.quantity) ? ""
            : item.quantity === 0 ? (item.find ? " · bought" : " · sold out")
            : ` · ${item.quantity} ${item.find ? "wanted" : "available"}`;
        main.appendChild(el("div", "row-sub", `${priceText(item.price, item.find)}${left} · listed ${boardDate(item.when, false)}`));
    }
    const mine = item.author === myNodeNum;
    main.appendChild(el("div", "row-sub", `${boardWords(type, item.find).contact}: ${mine ? "you" : displayName(item.author)}${item.state ? ` · ${item.state}` : ""}`));
    if (!mine) {
        const message = el("button", "btn", `💬 Message ${displayName(item.author)}`);
        message.type = "button";
        message.addEventListener("click", () => openChat(`dm:${item.author}`));
        main.appendChild(message);
    }
    li.appendChild(main);
    if (item.canChange && !item.state) {
        const side = el("div", "row-side");
        const button = (icon, title, action) => {
            const b = el("button", "icon-btn", icon);
            b.type = "button";
            b.title = title;
            b.disabled = !idle;
            b.addEventListener("click", action);
            side.appendChild(b);
        };
        button("✎", "Edit", () => openBoard && showBoard(openBoard.chatKey, openBoard.scope, type, item.id));
        button("✕", "Delete", () => deleteBoardItem(item));
        li.appendChild(side);
    }
    return li;
}

setInterval(() => {
    if (openBoard?.form === undefined) renderBoard(); // how old it is, and events that are over
}, 5000);

// ----- The form -----

// The item being edited: { list, item }, or null (a new one, or it's gone).
function boardFormItem() {
    const { scope, type, form } = openBoard;
    for (const list of boardLists(scope, type)) {
        const item = list.items.find((x) => x.id === form);
        if (item) return { list, item };
    }
    return null;
}

// Is the form for something to buy?
function boardFormFind() {
    const old = boardFormItem();
    return old ? !!readBoardItem(openBoard.type, old.item.text).find : openBoard.form === NEW_FIND;
}

function fillBoardForm() {
    const { type } = openBoard;
    const words = boardWords(type, boardFormFind());
    const old = boardFormItem();
    const v = old ? readBoardItem(type, old.item.text) : null;
    const two = (n) => String(n).padStart(2, "0");
    const d = v && Number.isFinite(v.when) ? new Date(v.when) : null;
    $("board-cal-fields").hidden = type !== "cal";
    $("board-sale-fields").hidden = type !== "sale";
    $("board-text-label").textContent = words.textLabel;
    $("board-text").placeholder = words.placeholder;
    $("board-price-label").textContent = words.priceLabel || "";
    $("board-text").value = v?.name || "";
    $("board-date").value = d ? `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}` : "";
    $("board-time").value = d ? `${two(d.getHours())}:${two(d.getMinutes())}` : "";
    $("board-place").value = v?.place || "";
    $("board-category").value = v?.category || "";
    $("board-price").value = Number.isFinite(v?.price) ? String(v.price) : "";
    $("board-quantity").value = Number.isFinite(v?.quantity) ? String(v.quantity) : "1";
}

// What the form holds: { text (packed, for saving), bytes, problem }.
function readBoardForm() {
    const { type } = openBoard;
    const clean = (id) => $(id).value.replaceAll(LIST_FIELD_SEP, " ").trim();
    const name = clean("board-text");
    let fields;
    let problem = "";
    if (type === "cal") {
        const start = new Date(`${$("board-date").value}T${$("board-time").value}`).getTime();
        const place = clean("board-place");
        problem = !Number.isFinite(start) ? "Choose a date and a time." : !place ? "Fill in the location." : "";
        fields = [Number.isFinite(start) ? packMinutes(start) : "", place];
    } else {
        const category = $("board-category").value;
        const price = clean("board-price").replace("$", "").trim().replace(",", ".");
        const quantity = clean("board-quantity");
        const find = boardFormFind();
        problem = !category ? "Choose a category."
            : !(find && !price) && !/^\d{1,6}(\.\d{1,2})?$/.test(price) ? "Fill in the price for each, like 5 or 2.50 (0 = free)."
            : !/^\d{1,4}$/.test(quantity) ? "Fill in how many there are, as a whole number." : "";
        // The date listed stays the same when it's edited.
        const old = boardFormItem();
        const listed = old ? readBoardItem(type, old.item.text).when : NaN;
        fields = [packMinutes(Number.isFinite(listed) ? listed : Date.now()), category,
            price && String(Number(price)), String(Number(quantity)), ...(find ? [FIND_CODE] : [])];
    }
    const text = [name, ...fields].join(LIST_FIELD_SEP);
    const bytes = utf8Len(text);
    if (!name) problem = "Fill in what it is.";
    else if (!problem && bytes > LIST_ITEM_MAX_BYTES) problem = `Too long by ${bytes - LIST_ITEM_MAX_BYTES} characters. Shorten it a bit.`;
    return { text, bytes, problem };
}

function renderBoardBytes() {
    const { bytes } = readBoardForm();
    const out = $("board-bytes");
    out.textContent = $("board-text").value ? `${bytes} / ${LIST_ITEM_MAX_BYTES} bytes, all fields together` : "";
    out.classList.toggle("over", bytes > LIST_ITEM_MAX_BYTES);
}

boardForm.addEventListener("input", () => openBoard && renderBoardBytes());

boardForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (openBoard?.form === undefined || !ready || $("board-save").disabled) return;
    const { scope, type, form } = openBoard;
    const { text, problem } = readBoardForm();
    if (problem) {
        setBoardStatus(problem, true);
        return;
    }
    const old = boardFormItem();
    if (form > 0 && !old) {
        setBoardStatus("This has been deleted meanwhile.", true);
        return;
    }
    if (old?.item.text === text) {
        $("board-back").click();
        return;
    }
    $("board-save").disabled = true; // at once; renderBoard keeps it so until the reply
    setBoardStatus("Saving… this can take a minute over the radio.");
    const list = boardLists(scope, type)[0];
    let queued = true;
    if (old) {
        const payload = await encryptListText(scope, old.list.id, "I", text);
        queued = queueListCommand(scope, `/ledit ${scope} ${old.item.id} ${payload}`,
            { kind: "edit", board: type, listId: old.list.id, itemId: old.item.id, text });
    } else if (list) queued = await queueBoardAdd(scope, type, list.id, text);
    else {
        // The first one here: the list first, then the item goes in it (see "lnew").
        const title = BOARDS[type].label + LIST_FIELD_SEP + type;
        const payload = await encryptListText(scope, 0, "T", title);
        queued = queueListCommand(scope, `/lnew ${scope} open ${payload}`,
            { kind: "new", board: type, listId: null, title, mode: "open", firstItem: text });
    }
    if (!queued) setBoardStatus("No otterNet server known yet.", true);
    renderBoard();
});

async function queueBoardAdd(scope, type, listId, text) {
    const payload = await encryptListText(scope, listId, "I", text);
    const queued = queueListCommand(scope, `/ladd ${scope} ${listId} ${payload}`, { kind: "add", board: type, listId, text });
    renderBoard();
    return queued;
}

// The server has saved an item: leave the form for the page, which shows it.
function boardSaved(scope, op) {
    if (openBoard?.scope !== scope || openBoard.type !== op.board || openBoard.form === undefined) return;
    boardFlash = op.kind === "add" ? "✓ Added." : "✓ Saved.";
    $("board-back").click();
}

function deleteBoardItem(item) {
    if (!openBoard || !ready) return;
    const { scope, type } = openBoard;
    if (pendingBoardOps(scope, type).length || !confirm(`Delete "${item.name}"?`)) return;
    queueListCommand(scope, `/ldel ${scope} ${item.id}`, { kind: "del", board: type, listId: item.listId, itemId: item.id });
    setBoardStatus("");
    renderBoard();
}

// ----- Buttons -----

// In the command bar.
for (const [type, board] of Object.entries(BOARDS)) {
    buildMenu({ id: type, label: board.label, body: $("board-page"), open: () => openBoardPage(type),
        close: () => { if (openBoard?.form === undefined) openBoard = null; } }, "lists");
}

$("board-add").addEventListener("click", () => openBoard && showBoard(openBoard.chatKey, openBoard.scope, openBoard.type, 0));

$("board-find").addEventListener("click", () => openBoard && showBoard(openBoard.chatKey, openBoard.scope, openBoard.type, NEW_FIND));

$("board-refresh").addEventListener("click", () => {
    if (!openBoard?.scope || !ready || boardLoading(openBoard.scope, openBoard.type)) return;
    setBoardStatus("");
    queueListsFetch(openBoard.scope, 0, true);
    renderBoard();
});

$("board-cancel").addEventListener("click", () => $("board-back").click());

$("board-back").addEventListener("click", () => {
    if (!openBoard) return;
    const { chatKey, type } = openBoard;
    backToMenu(chatKey, "board", panelMenus[type]);
});

// ---------- Votes (questions stored on a server, scoped to a room or a channel) ----------
// Protocol: docs/protocol_spec.md, "Votes". Every room and channel has a "Vote" menu next to
// "Lists". Questions, options and topic names are encrypted like lists and never change once
// asked, so each is downloaded once; after that a reload only brings the totals. The votes
// themselves are plain numbers, so the server can count them. It sends out totals, your own vote
// and your own delegate's, never who else voted what. Commands share the lists' queue
// (listOutbox, listPending).

const VOTE_TEXT_MAX_BYTES = 92;  // question and options together
const VOTE_TOPIC_MAX_BYTES = 32;
const VOTE_OPTIONS_MAX = 6;
const VOTES_REFETCH_MS = 2 * 60 * 1000; // opening the menu or a question reloads after this long
const VOTE_SCALE = [[2, "Strongly for"], [1, "For"], [0, "Neutral"], [-1, "Against"], [-2, "Strongly against"]];
const VOTE_KINDS = { s: "-2 to +2", b: "true / false", c: "multiple choice" };

// Cache, saved in this browser: { "<scope>": { listedAt, topics: { "<id>": { id, creator, name, tag } },
// stale (reload when next shown),
// qs: { "<id>": { id, owner, topic, kind, slots, time (s), text, options, open, counts, delegated,
// mine, theirs } } } }
// `counts` (people's own votes) and `delegated` (cast by delegates) go from the lowest value to the
// highest; `mine` is null if we haven't voted; `theirs` is our delegate's vote on this question:
// { value (null = none), by (node num, only if that isn't our delegate now) }, null = no delegate.
const voteStore = store.get("votes", {});
const saveVotes = () => store.set("votes", voteStore);
// Who votes for us, the same in every chat: { "<server num>": { "<topic tag, 0 = everything>": node num } }
const voteDelegates = store.get("voteDelegates", {});
const saveDelegates = () => store.set("voteDelegates", voteDelegates);
const voteTagsSent = new Set();  // "<scope>:<topic id>" whose missing tag we've sent
const voteIncoming = new Map();  // scope -> { topics, qs, totals, delegates, untagged } from the reply being received
const votesAskedAt = new Map();  // scope -> ms we last asked for "/votes"

let openVote = null;             // { chatKey, scope, id } (id null = the new-question form, "delegates" = My delegates)

const voteView = $("vote-view");
const voteForm = $("vote-form");
const voteTextInput = $("vote-text");
const voteKindSelect = $("vote-kind");
const voteOptionsInput = $("vote-options");
const voteTopicSelect = $("vote-topic");
const voteNewTopicInput = $("vote-new-topic");
const voteStatusEl = $("vote-status");

function voteData(scope) {
    if (!voteStore[scope]) voteStore[scope] = { topics: {}, qs: {} };
    return voteStore[scope];
}

const voteSlots = (kind, options) => (kind === "s" ? 5 : kind === "b" ? 2 : options);
// Votes per answer, delegated ones included; and all of them together.
const voteCounts = (q) => (q.counts || []).map((n, i) => n + (q.delegated?.[i] || 0));
const voteTotal = (q) => voteCounts(q).reduce((a, b) => a + b, 0);
const voteDelegatedTotal = (q) => (q.delegated || []).reduce((a, b) => a + b, 0);
// Who votes for us on this topic: its own delegate, or else the one for everything.
const myDelegates = (scope) => voteDelegates[scopeServer(scope)] || {};
const voteDelegateFor = (scope, topic) => myDelegates(scope)[voteStore[scope]?.topics[topic]?.tag] || myDelegates(scope)[0] || null;
const votesOld = (scope) => !!voteStore[scope]?.stale || Date.now() - (voteStore[scope]?.listedAt || 0) > VOTES_REFETCH_MS;
const voteTopicName = (scope, id) => (id ? voteStore[scope]?.topics[id]?.name || "…" : "General");

// A topic's tag: 8 hex characters worked out from its name, so that the server (which can't read
// the name) can tell it's the same topic in another chat. Capitals and extra spaces don't matter.
async function voteTopicTag(name) {
    const plain = name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`otterNet topic:${plain}`)));
    const tag = [...hash.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return tag === "00000000" ? "00000001" : tag; // 0 means everything
}

// Adds the tag to a topic whose name we can read.
async function tagTopic(t) {
    if (t.name && !t.tag && !t.name.startsWith("🔒 (can't read")) t.tag = await voteTopicTag(t.name);
    return t;
}

// Topics saved by an older version have none yet.
if (globalThis.crypto?.subtle) {
    for (const d of Object.values(voteStore)) for (const t of Object.values(d.topics || {})) tagTopic(t).then(saveVotes);
}

// Sends the server the tags it's missing, for topics made before there were tags.
function sendTopicTags(scope, ids) {
    const topics = ids.map((id) => voteStore[scope].topics[id]).filter((t) => t?.tag && !voteTagsSent.has(`${scope}:${t.id}`));
    if (!topics.length) return;
    for (const t of topics) voteTagsSent.add(`${scope}:${t.id}`);
    queueVoteChange(scope, `/vtag ${scope} ${topics.map((t) => `${t.id} ${t.tag}`).join(" ")}`, { kind: "vtag" });
}

// A question's answers in the order shown: [{ value, slot (index in counts), label }].
function voteAnswers(q) {
    if (q.kind === "s") return VOTE_SCALE.map(([v, name]) => ({ value: v, slot: v + 2, label: `${v > 0 ? "+" : ""}${v} ${name}` }));
    if (q.kind === "b") return [{ value: 1, slot: 1, label: "True" }, { value: 0, slot: 0, label: "False" }];
    return Array.from({ length: q.slots }, (_, i) => ({ value: i, slot: i, label: q.options?.[i] || `Option ${i + 1}` }));
}

// ----- Sending -----

// Asks for questions and topics we don't have yet, and everybody's totals. `more` continues a
// reply that was too long for one go.
function queueVotesFetch(scope, { delayMs = 0, force = false, whileMenuOpen = false, more = null } = {}) {
    const waiting = listOutbox.find((e) => e.votes && e.scope === scope);
    if (waiting) {
        if (!whileMenuOpen) waiting.whileMenuOpen = false;
        return;
    }
    if (!force && Date.now() - (votesAskedAt.get(scope) || 0) < 30 * 1000) return;
    const d = voteData(scope);
    const last = (o) => Math.max(0, ...Object.keys(o).map(Number));
    const [q, t] = more || [d.healQ ?? last(d.qs), d.healT ?? last(d.topics)];
    if (!queueListCommand(scope, `/votes ${scope} ${q} ${t}`, null, delayMs)) {
        setVoteStatus("No otterNet server known yet.", true);
        return;
    }
    votesAskedAt.set(scope, Date.now());
    Object.assign(listOutbox[listOutbox.length - 1], { votes: true, more: !!more, whileMenuOpen });
}

function queueVoteChange(scope, text, op) {
    if (queueListCommand(scope, text, op)) return true;
    setVoteStatus("No otterNet server known yet.", true);
    return false;
}

// Changes in this scope not yet answered (queued or sent).
function pendingVoteOps(scope) {
    const queued = listOutbox.filter((e) => e.scope === scope && e.op).map((e) => e.op);
    return [...(listPending.get(scope) || []), ...queued].filter((o) => o.kind in VOTE_OP_NAMES);
}

function takeVoteOp(scope, match) {
    const ops = listPending.get(scope) || [];
    const i = ops.findIndex((o) => o.kind in VOTE_OP_NAMES && match(o));
    return i >= 0 ? ops.splice(i, 1)[0] : null;
}

const VOTE_OP_NAMES = { vtopic: "Making the topic", vnew: "Asking the question", vote: "Voting",
    vdeleg: "Saving your delegate", vtag: "Updating the topics", vclose: "Closing the question", vdrop: "Deleting the question" };

function voteOpFailed(scope, op, why) {
    const what = op ? VOTE_OP_NAMES[op.kind] : "A vote";
    log(`[Vote] ${what} failed: ${why}`);
    if (scopes.has(scope)) queueVotesFetch(scope, { delayMs: 3000, force: true }); // it may have gone through
    if (openVote?.scope === scope) {
        setVoteStatus(`✗ ${what} failed: ${why}`, true);
        renderVoteView();
    }
}

// Sends a new question. The topic's id is part of the encryption, so it must exist by now.
async function askQuestion(scope, { text, options, kind, topic }) {
    const payload = await encryptListText(scope, topic, "Q", [text, ...options].join(LIST_FIELD_SEP));
    const type = kind === "c" ? `c${options.length}` : kind;
    queueVoteChange(scope, `/vnew ${scope} ${topic} ${type} ${payload}`, { kind: "vnew", q: { text, options, kind, topic } });
    renderVoteView();
}

// ----- Replies -----

const VOTE_LINE_RE = /^#(vtopics|vqs|vts|vuntagged|vdelegs|vdeleg|vtagged|vdone|vmore|vtopic|vnew|voted|vclosed|vdropped|verr) /;

// Vote lines from a server. Returns true if handled. Every one is harmless to apply twice, so a
// resent reply (our ack was lost) needs no special care, except an "#vdone" without its totals.
function handleVoteLine(server, body) {
    if (/^#(vtopics|vqs|vts|vuntagged|vdelegs) /.test(body) && body.includes(" ~ ")) {
        for (const line of body.split(" ~ ")) handleVoteLine(server, line);
        return true;
    }
    const m = VOTE_LINE_RE.exec(body);
    if (!m) return false;
    const kind = m[1];
    const tok = body.split(" ");
    const scope = tok[1];
    if (kind === "verr") {
        voteOpFailed(scope, takeVoteOp(scope, () => true), tok.slice(3).join(" ") || "refused");
        return true;
    }
    if (!scopes.has(scope)) {
        log(`[Vote] ${displayName(server)} sent votes for scope ${scope}, which isn't one of our chats.`);
        return true;
    }
    pinScopeServer(scope, server);
    const d = voteData(scope);
    const id = Number(tok[2]);
    // "<own votes>" or "<own votes>+<delegated votes>", each "<n>,<n>,..."
    const parseCounts = (s) => {
        const [counts, delegated] = (s || "").split("+").map((part) => part.split(",").map(Number));
        return { counts, delegated: delegated || null };
    };
    // "<our vote>[@<our delegate's vote>[:<delegate, if not our delegate now>]]", votes "x" = none
    const parseMine = (s) => {
        const [votes, by] = (s || "x").split(":");
        const [mine, theirs] = votes.split("@").map((v) => (v === "x" ? null : Number(v)));
        return { mine, theirs: theirs === undefined ? null : { value: theirs, by: by ? parseInt(by, 16) : null } };
    };
    if (!voteIncoming.has(scope)) voteIncoming.set(scope, { topics: new Map(), qs: new Map(), totals: new Map(), delegates: {}, untagged: [] });
    const incoming = voteIncoming.get(scope);

    switch (kind) {
        case "vtopics":
            for (let i = 2; i + 2 < tok.length; i += 3) {
                const t = { id: Number(tok[i]), creator: parseInt(tok[i + 1], 16) };
                incoming.topics.set(t.id, decryptListText(scope, t.creator, 0, "P", tok[i + 2]).then((name) => tagTopic({ ...t, name })));
            }
            return true;
        case "vqs":
            for (let i = 2; i + 5 < tok.length; i += 6) {
                const q = { id: Number(tok[i]), owner: parseInt(tok[i + 1], 16), topic: Number(tok[i + 2]),
                    kind: tok[i + 3][0], slots: voteSlots(tok[i + 3][0], Number(tok[i + 3].slice(1))), time: Number(tok[i + 4]) };
                incoming.qs.set(q.id, decryptListText(scope, q.owner, q.topic, "Q", tok[i + 5]).then((plain) => {
                    const [text, ...options] = plain.split(LIST_FIELD_SEP);
                    return { ...q, text, options };
                }));
            }
            return true;
        case "vts":
            for (let i = 2; i + 3 < tok.length; i += 4) {
                incoming.totals.set(Number(tok[i]), { open: tok[i + 1] === "o", ...parseCounts(tok[i + 2]), ...parseMine(tok[i + 3]) });
            }
            return true;
        case "vdelegs":
            for (let i = 2; i + 1 < tok.length; i += 2) incoming.delegates[tok[i]] = parseInt(tok[i + 1], 16);
            return true;
        case "vuntagged":
            incoming.untagged.push(...tok.slice(2).map(Number));
            return true;
        case "vmore":
        case "vdone": {
            if (kind === "vdone" && incoming.totals.size < Number(tok[2])) {
                log(`[Vote] "${body}" came with ${incoming.totals.size} total(s), a repeat or a lost part: ignored`);
                voteIncoming.delete(scope);
                return true;
            }
            voteIncoming.delete(scope);
            if (kind === "vmore") queueVotesFetch(scope, { delayMs: 3000, force: true, more: [Number(tok[2]), Number(tok[3])] });
            Promise.all([Promise.all(incoming.topics.values()), Promise.all(incoming.qs.values())]).then(([topics, qs]) => {
                for (const t of topics) d.topics[t.id] = t;
                for (const q of qs) d.qs[q.id] = { ...d.qs[q.id], ...q };
                if (kind === "vdone") {
                    voteDelegates[server] = incoming.delegates; // the last reply always has them all
                    saveDelegates();
                    delete d.stale;
                    applyVoteTotals(scope, d, incoming.totals);
                    sendTopicTags(scope, incoming.untagged);
                }
                saveVotes();
                refreshVoteMenu();
                if (openVote?.scope === scope) renderVoteView();
            });
            return true;
        }
        case "vtopic": {
            const op = takeVoteOp(scope, (o) => o.kind === "vtopic");
            if (op) {
                d.topics[id] = { id, creator: myNodeNum, name: op.name, tag: op.tag };
                askQuestion(scope, { ...op.then, topic: id });
            } else queueVotesFetch(scope, { delayMs: 3000, force: true }); // a late reply: get its name
            break;
        }
        case "vnew": {
            const op = takeVoteOp(scope, (o) => o.kind === "vnew");
            if (!op) {
                queueVotesFetch(scope, { delayMs: 3000, force: true });
                break;
            }
            const slots = voteSlots(op.q.kind, op.q.options.length);
            d.qs[id] = { ...op.q, id, owner: myNodeNum, slots, time: Math.floor(Date.now() / 1000), open: true,
                counts: Array(slots).fill(0), mine: null };
            log(`[Vote] Asked question ${id} "${op.q.text}"`);
            if (openVote?.scope === scope && openVote.id === null) {
                backToMenu(openVote.chatKey, "vote", voteMenuEl); // the list of questions, with the new one
            }
            break;
        }
        case "voted": {
            const { mine, theirs } = parseMine(tok[3]);
            const op = takeVoteOp(scope, (o) => o.kind === "vote" && o.id === id && o.value === mine);
            if (d.qs[id]) Object.assign(d.qs[id], { mine, theirs, ...parseCounts(tok[4]), countedAt: Date.now() });
            if (op && openVote?.scope === scope && openVote.id === id) setVoteStatus(mine === null ? "✓ Vote taken back." : "✓ Vote counted.");
            break;
        }
        case "vtagged":
            takeVoteOp(scope, (o) => o.kind === "vtag");
            d.stale = true; // delegates for these topics count from now on
            votesAskedAt.delete(scope);
            break;
        case "vdeleg": {
            const tag = tok[2];
            const delegate = tok[3] === "x" ? null : parseInt(tok[3], 16);
            const op = takeVoteOp(scope, (o) => o.kind === "vdeleg" && o.tag === tag && o.delegate === delegate);
            const mine = (voteDelegates[server] ??= {});
            if (delegate) mine[tag] = delegate;
            else delete mine[tag];
            saveDelegates();
            // Totals and our delegate's votes have changed, in every chat: reload each when it's
            // next shown, even if we asked just now.
            for (const other of Object.values(voteStore)) other.stale = true;
            votesAskedAt.clear();
            if (op && openVote?.scope === scope && openVote.id === "delegates") setVoteStatus("✓ Saved.");
            break;
        }
        case "vclosed":
            takeVoteOp(scope, (o) => o.kind === "vclose" && o.id === id);
            if (d.qs[id]) Object.assign(d.qs[id], { open: false, ...parseCounts(tok[3]), countedAt: Date.now() });
            if (openVote?.scope === scope && openVote.id === id) setVoteStatus("✓ Voting closed.");
            break;
        case "vdropped":
            takeVoteOp(scope, (o) => o.kind === "vdrop" && o.id === id);
            delete d.qs[id];
            log(`[Vote] Deleted question ${id}.`);
            if (openVote?.scope === scope && openVote.id === id) backToMenu(openVote.chatKey, "vote", voteMenuEl);
            break;
    }
    saveVotes();
    refreshVoteMenu();
    if (openVote?.scope === scope) renderVoteView();
    return true;
}

// A whole reply is in: keep the questions the server still has, with their new totals. If we
// have a total for a question (or a question in a topic) we never got the text of, ask once
// more, from just before it.
function applyVoteTotals(scope, d, totals) {
    const healing = d.healQ !== undefined || d.healT !== undefined;
    delete d.healQ;
    delete d.healT;
    const lostQ = [...totals.keys()].filter((id) => d.qs[id]?.text === undefined);
    const qs = {};
    for (const [id, t] of totals) if (!lostQ.includes(id)) qs[id] = { ...d.qs[id], ...t };
    d.qs = qs;
    d.listedAt = Date.now();
    const lostT = Object.values(qs).map((q) => q.topic).filter((t) => t && !d.topics[t]);
    log(`[Vote] ${totals.size} question(s) in ${chatTitle(scopes.get(scope).chatKey)}`);
    if ((!lostQ.length && !lostT.length) || healing) return;
    if (lostQ.length) d.healQ = Math.min(...lostQ) - 1;
    if (lostT.length) d.healT = Math.min(...lostT) - 1;
    queueVotesFetch(scope, { delayMs: 3000, force: true });
}

// ----- Vote menu (in room and channel chats) -----

function voteMenuItems(chatKey) {
    const scope = knownScope(chatKey);
    if (!scope) {
        const ch = chatKey?.startsWith("ch:") ? channels.get(Number(chatKey.slice(3))) : null;
        if (chatKey?.startsWith("ch:") && ch?.psk === undefined) {
            return [{ label: "Connect to the radio once, so the app learns this channel's key.", disabled: true }];
        }
        chatScope(chatKey).then(refreshVoteMenu);
        return [{ label: "Working out this chat's questions…", disabled: true }];
    }
    const d = voteStore[scope];
    const qs = Object.values(d?.qs || {}).filter((q) => q.counts).sort((a, b) => (b.open - a.open) || (b.id - a.id));
    const ops = pendingVoteOps(scope);
    const items = qs.map((q) => {
        const topic = q.topic ? `${voteTopicName(scope, q.topic)}: ` : "";
        if (ops.some((o) => o.kind === "vdrop" && o.id === q.id)) return { row: true, label: `🗑 ${topic}${q.text}: deleting…`, disabled: true };
        const n = voteTotal(q);
        return { row: true, label: `${q.open ? "🗳" : "🔒"} ${topic}${q.text} (${n} vote${n === 1 ? "" : "s"})${q.mine !== null ? " ✓" : q.theirs?.value != null ? " 👥" : ""}`,
            action: () => showVoteView(chatKey, scope, q.id) };
    });
    if (!qs.length) items.push({ label: d?.listedAt ? "No questions here yet." : "Checking for questions…", disabled: true });
    items.push({ label: "＋ New question", action: () => showVoteView(chatKey, scope, null) });
    items.push({ label: "👥 My delegates", action: () => showVoteView(chatKey, scope, "delegates") });
    if (ready && votesOld(scope)) {
        queueVotesFetch(scope, { delayMs: LISTS_MENU_WAIT_MS, whileMenuOpen: true });
    }
    const asked = votesAskedAt.get(scope) || 0;
    if (ready && asked > (d?.listedAt || 0) && Date.now() - asked < LISTS_WAIT_MS) {
        items.push({ label: "↻ Reloading… can take a minute", disabled: true });
    } else {
        const age = d?.listedAt ? ` (updated ${timeAgo(Math.floor(d.listedAt / 1000))})` : "";
        items.push({ label: `↻ Reload votes${age}`, stay: true, action: () => {
            if (!ready) return;
            queueVotesFetch(scope, { force: true });
            refreshVoteMenu();
        } });
    }
    return items;
}

const VOTE_MENU = { id: "vote", label: "Vote", items: () => voteMenuItems(openChatKey) };
const voteMenuEl = buildMenu(VOTE_MENU, "lists"); // shown wherever the Lists menu is
commandBar.appendChild(listsMenuEl); // "Other" goes last

function refreshVoteMenu() {
    if (openMenu === voteMenuEl) fillMenu(VOTE_MENU, menuParts.get(voteMenuEl).body);
}

// ----- Question view -----

function setVoteStatus(text, isError = false) {
    voteStatusEl.textContent = text;
    voteStatusEl.classList.toggle("error", isError);
}

function showVoteView(chatKey, scope, id, { push = true, replace = false } = {}) {
    closeMenus();
    hideListView();
    hideBoard();
    openChatKey = chatKey;
    openVote = { chatKey, scope, id };
    switchTab("chats");
    chatListView.hidden = true;
    chatView.hidden = true;
    voteView.hidden = false;
    setVoteStatus("");
    const state = { chat: chatKey, vote: { scope, id } };
    if (replace) history.replaceState(state, "");
    else if (push) history.pushState(state, "");
    if (id === null) {
        voteTextInput.value = "";
        voteOptionsInput.value = "";
        voteNewTopicInput.value = "";
        voteKindSelect.value = "s";
        const topics = Object.values(voteStore[scope]?.topics || {}).sort((a, b) => a.name.localeCompare(b.name));
        voteTopicSelect.replaceChildren(...[["0", "General"], ...topics.map((t) => [String(t.id), t.name]), ["new", "＋ New topic…"]]
            .map(([value, label]) => {
                const o = el("option", "", label);
                o.value = value;
                return o;
            }));
        voteTopicSelect.value = "0";
    } else refreshOpenVote();
    delegatesShown = "";
    renderVoteView();
    if (id === null) voteTextInput.focus();
}

function hideVoteView() {
    openVote = null;
    voteView.hidden = true;
}

function renderVoteView() {
    if (!openVote) return;
    const { chatKey, scope, id } = openVote;
    const isNew = id === null;
    const isDelegates = id === "delegates";
    const q = isNew || isDelegates ? null : voteStore[scope]?.qs[id];
    const ops = pendingVoteOps(scope);
    const by = (num) => (num === myNodeNum ? "you" : displayName(num));

    $("vote-title").textContent = isNew ? "New question" : isDelegates ? "👥 My delegates" : q ? `${q.open ? "🗳" : "🔒"} ${voteTopicName(scope, q.topic)}` : "Question";
    $("vote-subtitle").textContent = isNew ? `in ${chatTitle(chatKey)}`
        : q ? `${q.open ? "open" : "closed"} · ${VOTE_KINDS[q.kind] || ""} · asked by ${by(q.owner)}, ${clockTime(q.time * 1000)} · in ${chatTitle(chatKey)}`
        : isDelegates ? "in all your rooms and channels" : `in ${chatTitle(chatKey)}`;
    $("vote-refresh").hidden = isNew;
    $("vote-refresh").disabled = !ready;
    voteForm.hidden = !isNew;
    $("vote-delegates").hidden = !isDelegates;
    $("vote-body").hidden = isNew || isDelegates;
    if (isNew) {
        renderVoteForm();
        return;
    }
    if (isDelegates) {
        renderDelegates();
        renderVoteAge();
        return;
    }
    $("vote-question").textContent = q ? q.text : "This question isn't on the server any more.";
    const mineOps = ops.filter((o) => o.id === id);
    const voting = mineOps.findLast((o) => o.kind === "vote");
    const total = q ? voteTotal(q) : 0;
    $("vote-answers").classList.toggle("waiting", mineOps.length > 0);
    $("vote-answers").replaceChildren(...(q ? voteAnswers(q) : []).map((a) => {
        const n = voteCounts(q)[a.slot] || 0;
        const delegated = q.delegated?.[a.slot] || 0;
        const sending = voting?.value === a.value;
        const btn = el("button", `vote-answer${q.mine === a.value ? " mine" : ""}${sending ? " pending" : ""}`);
        btn.type = "button";
        btn.disabled = !ready || !q.open || mineOps.length > 0;
        const bar = el("span", "vote-bar");
        bar.style.width = `${total ? (100 * n) / total : 0}%`;
        btn.append(bar, el("span", "vote-label", `${q.mine === a.value ? "✓ " : ""}${a.label}${sending ? " · sending…" : ""}`),
            el("span", "vote-count", String(n)));
        if (delegated) btn.lastChild.appendChild(el("span", "delegated", `(${delegated} delegated)`));
        btn.addEventListener("click", () => castVote(a.value));
        return btn;
    }));
    let score = "";
    let summary = "";
    if (q) {
        const delegated = voteDelegatedTotal(q);
        score = `${total} vote${total === 1 ? "" : "s"}${delegated ? ` (${delegated} delegated)` : ""}`;
        summary = q.open ? "Everyone sees the totals. Who voted what is only shown for your own delegates." : "Final result.";
        if (q.kind === "s") {
            // Every vote added up: counts go from -2 to +2.
            const sum = voteCounts(q).reduce((s, n, i) => s + n * (i - 2), 0);
            const signed = (x, text) => `${x > 0 ? "+" : ""}${text}`;
            score = `Score ${signed(sum, sum)} · ${score}`;
            if (total) summary = `Average ${signed(sum, (sum / total).toFixed(1))}. ${summary}`;
        }
    }
    $("vote-score").textContent = score;
    $("vote-delegate").textContent = q ? delegateText(scope, q) : "";
    $("vote-summary").textContent = summary;
    renderVoteAge();
    const isOwner = !!q && q.owner === myNodeNum;
    const idle = ready && mineOps.length === 0;
    $("vote-takeback").hidden = !q || !q.open || q.mine === null;
    $("vote-takeback").disabled = !idle;
    $("vote-close").hidden = !isOwner || !q.open;
    $("vote-close").disabled = !idle;
    $("vote-delete").hidden = !isOwner;
    $("vote-delete").disabled = !idle;
}

// What our delegate did on this question, or "" without one.
function delegateText(scope, q) {
    if (!q.theirs) return "";
    const by = q.theirs.by || voteDelegateFor(scope, q.topic);
    const name = by ? displayName(by) : "Your delegate";
    if (q.theirs.value === null) {
        return q.open ? `👥 ${name} votes for you here, but hasn't voted yet.` : `👥 ${name}, your delegate here, didn't vote.`;
    }
    const vote = voteAnswers(q).find((a) => a.value === q.theirs.value)?.label || String(q.theirs.value);
    return q.mine === null ? `👥 ${name} voted for you: ${vote}` + (q.open ? ". Vote yourself to override it." : ".")
        : `👥 ${name}, your delegate here, voted: ${vote}. Your own vote is the one that counts for you.`;
}

// ----- My delegates -----

let delegatesShown = ""; // what the pickers were last drawn from

// One picker per topic, from every chat on this server, and one for everything else. The choices
// are the people we've given a private name (as for DMs), plus whoever is set now.
function renderDelegates() {
    const { scope } = openVote;
    const mine = myDelegates(scope);
    const saving = pendingVoteOps(scope).find((o) => o.kind === "vdeleg");
    const named = namedNodes();
    const names = new Map(); // tag -> name
    for (const tag of Object.keys(mine)) if (tag !== "0") names.set(tag, "A topic this browser hasn't loaded");
    for (const s of [...Object.keys(voteStore).filter((x) => x !== scope && scopeServer(x) === scopeServer(scope)), scope]) {
        for (const t of Object.values(voteStore[s]?.topics || {})) if (t.tag) names.set(t.tag, t.name);
    }
    const topics = [...names].map(([tag, name]) => ({ tag, name })).sort((a, b) => a.name.localeCompare(b.name));
    const everything = mine[0];
    const rows = [{ tag: "0", name: topics.length ? "Everything, except topics set below" : "Everything", none: "Nobody (I vote myself)" },
        ...topics.map((t) => ({ ...t,
            none: everything ? `Same as Everything (${displayName(everything)})` : "Nobody (I vote myself)" }))]
        .map((r) => {
            const now = saving?.tag === r.tag ? saving.delegate : mine[r.tag] || null;
            const nums = now && !named.includes(now) ? [now, ...named] : named;
            return { ...r, now, choices: nums.map((num) => [num, displayName(num)]), saving: saving?.tag === r.tag };
        });
    $("vote-delegate-note").textContent = named.length
        ? `Only people you've given a private name in the Nodes tab are listed. A delegate counts in any chat where you've both used lists or votes in the last 3 months.`
        : "Nobody to choose yet. Give someone a private name in the Nodes tab first.";
    // Redrawing would close a picker somebody has open, so only when something changed.
    const idle = ready && !pendingVoteOps(scope).length;
    const sig = JSON.stringify([scope, idle, rows]);
    if (sig === delegatesShown) return;
    delegatesShown = sig;
    $("vote-delegate-rows").replaceChildren(...rows.map((r) => {
        const label = el("label", "", r.saving ? `${r.name} · saving…` : r.name);
        const select = el("select");
        select.append(...[["", r.none], ...r.choices].map(([value, text]) => {
            const o = el("option", "", text);
            o.value = String(value);
            return o;
        }));
        select.value = r.now ? String(r.now) : "";
        select.disabled = !idle;
        select.addEventListener("change", () => setDelegate(r.tag, select.value ? Number(select.value) : null));
        label.appendChild(select);
        return label;
    }));
}

function setDelegate(tag, delegate) {
    if (openVote?.id !== "delegates" || !ready || pendingVoteOps(openVote.scope).length) return;
    const { scope } = openVote;
    const who = delegate ? (delegate >>> 0).toString(16).padStart(8, "0") : "x";
    setVoteStatus("");
    delegatesShown = ""; // the picker already shows the new choice: redraw it either way
    queueVoteChange(scope, `/vdeleg ${scope} ${tag} ${who}`, { kind: "vdeleg", tag, delegate });
    renderVoteView();
}

// Are this scope's questions and totals being fetched (waiting their turn, or for the reply)?
function votesLoading(scope) {
    const asked = votesAskedAt.get(scope) || 0;
    return listOutbox.some((e) => e.votes && e.scope === scope) ||
        (asked > (voteStore[scope]?.listedAt || 0) && Date.now() - asked < LISTS_WAIT_MS);
}

// How far the totals on screen can be trusted: other people's votes only show after a reload.
function renderVoteAge() {
    if (!openVote || openVote.id === null) return;
    const { scope, id } = openVote;
    const d = voteStore[scope];
    const listedAt = d?.listedAt || 0;
    const countedAt = Math.max(listedAt, d?.qs[id]?.countedAt || 0);
    const asked = votesAskedAt.get(scope) || 0;
    const loading = votesLoading(scope);
    $("vote-refresh").disabled = !ready || loading;
    const isDelegates = id === "delegates";
    const ago = timeAgo(Math.floor(countedAt / 1000));
    const age = isDelegates ? (countedAt ? `Updated ${ago}.` : "Not loaded yet.")
        : countedAt ? `Totals from ${ago}.` : "Other people's votes not loaded yet.";
    const unanswered = asked > listedAt;
    const out = $(isDelegates ? "vote-delegate-age" : "vote-age");
    out.textContent = !ready ? `${age} Not connected.`
        : loading ? `↻ Reloading… can take a minute. ${age}`
        : unanswered ? `✗ The last reload got no answer. ${age} Tap ↻ to try again.`
        : isDelegates ? age : `${age} Tap ↻ for newer ones.`;
    out.classList.toggle("error", ready && !loading && unanswered);
}

setInterval(renderVoteAge, 5000);

// Reloads the open question if its totals are old: when it's opened, and when we connect.
function refreshOpenVote() {
    if (!ready || !openVote || openVote.id === null) return;
    if (votesOld(openVote.scope)) queueVotesFetch(openVote.scope);
}

// What the new-question form holds: { text, options, kind, topic, newTopic, bytes }.
function readVoteForm() {
    const clean = (s) => s.replaceAll(LIST_FIELD_SEP, " ").trim();
    const kind = voteKindSelect.value;
    const text = clean(voteTextInput.value);
    const options = kind === "c" ? voteOptionsInput.value.split("\n").map(clean).filter(Boolean) : [];
    const topic = voteTopicSelect.value;
    return { text, options, kind, topic, newTopic: topic === "new" ? clean(voteNewTopicInput.value) : "",
        bytes: utf8Len([text, ...options].join(LIST_FIELD_SEP)) };
}

function renderVoteForm() {
    const f = readVoteForm();
    $("vote-options-row").hidden = f.kind !== "c";
    $("vote-new-topic-row").hidden = f.topic !== "new";
    const out = $("vote-bytes");
    out.textContent = f.text ? `${f.bytes} / ${VOTE_TEXT_MAX_BYTES} bytes${f.kind === "c" ? ", options included" : ""}` : "";
    out.classList.toggle("over", f.bytes > VOTE_TEXT_MAX_BYTES);
    const asking = pendingVoteOps(openVote.scope).some((o) => o.kind === "vnew" || o.kind === "vtopic");
    $("vote-ask").disabled = !ready || asking;
    $("vote-ask").textContent = asking ? "Asking…" : "Ask";
}

for (const input of [voteTextInput, voteOptionsInput, voteNewTopicInput]) input.addEventListener("input", () => openVote && renderVoteForm());
for (const select of [voteKindSelect, voteTopicSelect]) select.addEventListener("change", () => openVote && renderVoteForm());

voteForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!openVote || openVote.id !== null || !ready) return;
    const { scope } = openVote;
    // A second tap would ask it twice.
    if (pendingVoteOps(scope).some((o) => o.kind === "vnew" || o.kind === "vtopic") || $("vote-ask").disabled) return;
    const f = readVoteForm();
    const problem = !f.text ? "Type a question."
        : f.kind === "c" && (f.options.length < 2 || f.options.length > VOTE_OPTIONS_MAX) ? `Give 2 to ${VOTE_OPTIONS_MAX} options, one per line.`
        : f.bytes > VOTE_TEXT_MAX_BYTES ? `Too long: the question${f.kind === "c" ? " and its options" : ""} can be ${VOTE_TEXT_MAX_BYTES} bytes at most.`
        : f.topic === "new" && !f.newTopic ? "Name the new topic."
        : utf8Len(f.newTopic) > VOTE_TOPIC_MAX_BYTES ? `Topic names are limited to ${VOTE_TOPIC_MAX_BYTES} bytes.`
        : "";
    if (problem) {
        setVoteStatus(problem, true);
        return;
    }
    $("vote-ask").disabled = true; // until the command is queued
    setVoteStatus("Asking… this can take a minute over the radio.");
    const q = { text: f.text, options: f.options, kind: f.kind };
    const same = Object.values(voteStore[scope]?.topics || {}).find((t) => t.name.toLowerCase() === f.newTopic.toLowerCase());
    if (f.topic === "new" && !same) {
        // The topic first; the question follows when the server has given it an id.
        const payload = await encryptListText(scope, 0, "P", f.newTopic);
        const tag = await voteTopicTag(f.newTopic);
        queueVoteChange(scope, `/vtopic ${scope} ${payload} ${tag}`, { kind: "vtopic", name: f.newTopic, tag, then: q });
        renderVoteView();
    } else await askQuestion(scope, { ...q, topic: same ? same.id : Number(f.topic) });
});

// value null takes the vote back.
function castVote(value) {
    if (!openVote || openVote.id === null || !ready) return;
    const { scope, id } = openVote;
    const q = voteStore[scope]?.qs[id];
    if (!q || q.mine === value || pendingVoteOps(scope).some((o) => o.id === id)) return;
    setVoteStatus("");
    queueVoteChange(scope, `/vote ${scope} ${id} ${value === null ? "x" : value}`, { kind: "vote", id, value });
    renderVoteView();
}

function changeQuestion(kind, command, question) {
    if (!openVote || openVote.id === null || !ready) return false;
    const { scope, id } = openVote;
    if (pendingVoteOps(scope).some((o) => o.id === id) || !confirm(question)) return false;
    return queueVoteChange(scope, `${command} ${scope} ${id}`, { kind, id });
}

$("vote-takeback").addEventListener("click", () => castVote(null));

$("vote-close").addEventListener("click", () => {
    if (!changeQuestion("vclose", "/vclose", "Close voting for everyone? The result becomes final, and it can't be reopened.")) return;
    setVoteStatus("Closing…");
    renderVoteView();
});

$("vote-delete").addEventListener("click", () => {
    if (changeQuestion("vdrop", "/vdrop", "Delete this question and its votes, for everyone?")) $("vote-back").click();
});

$("vote-cancel").addEventListener("click", () => $("vote-back").click());

$("vote-refresh").addEventListener("click", () => {
    if (!openVote || !ready || votesLoading(openVote.scope)) return;
    queueVotesFetch(openVote.scope, { force: true });
    setVoteStatus("");
    renderVoteAge();
});

$("vote-back").addEventListener("click", () => {
    if (!openVote) return;
    if (history.state?.vote) history.back();
    else openChat(openVote.chatKey, { push: false });
});

// ---------- Nodes ----------

const nodeEls = new Map(); // node num -> { li, details }
let openNodeNum = null;

function sortedNodes() {
    return [...nodes.values()].sort((a, b) => {
        if (a.num === myNodeNum) return -1;
        if (b.num === myNodeNum) return 1;
        const fa = metaFor(a.num).favorite ? 1 : 0;
        const fb = metaFor(b.num).favorite ? 1 : 0;
        if (fa !== fb) return fb - fa;
        return (b.lastHeard || 0) - (a.lastHeard || 0);
    });
}

function nodeSummary(n) {
    const parts = [];
    const meta = metaFor(n.num);
    if (meta.alias && n.user?.longName) parts.push(n.user.longName);
    parts.push(nodeId(n.num));
    if (n.num === myNodeNum) parts.push("this radio");
    else if (n.hopsAway !== undefined) parts.push(n.hopsAway === 0 ? "direct" : `${n.hopsAway} hop${n.hopsAway > 1 ? "s" : ""}`);
    return parts.join(" · ");
}

function matchesSearch(n) {
    const q = nodeSearch.value.trim().toLowerCase();
    if (!q) return true;
    const meta = metaFor(n.num);
    return [meta.alias, meta.notes, n.user?.longName, n.user?.shortName, nodeId(n.num)]
        .some((s) => s && s.toLowerCase().includes(q));
}

function buildNodeRow(num) {
    const li = el("li");
    const row = el("div", "row");
    row.addEventListener("click", () => toggleNodeDetails(num));
    li.appendChild(row);
    const entry = { li, row, details: null };
    nodeEls.set(num, entry);
    return entry;
}

function fillNodeRow(entry, n) {
    const meta = metaFor(n.num);
    entry.li.className = n.num === myNodeNum ? "me" : "";
    const title = el("div", "row-title", displayName(n.num));
    if (meta.favorite) title.appendChild(el("span", "star", "★"));
    const main = el("div", "row-main");
    main.append(title, el("div", "row-sub", nodeSummary(n)));
    const sideLines = [timeAgo(n.lastHeard)];
    if (n.deviceMetrics?.batteryLevel !== undefined) {
        const b = n.deviceMetrics.batteryLevel;
        sideLines.push(b > 100 ? "powered" : `${b}%`);
    }
    const side = el("div", "row-side", sideLines.join("\n"));
    side.style.whiteSpace = "pre-line";
    entry.row.replaceChildren(el("div", "avatar", shortLabel(n.num)), main, side);
    if (entry.details) fillNodeInfo(entry.details.querySelector(".info-grid"), n);
}

function renderNodes() {
    const list = sortedNodes();
    for (const n of list) {
        const entry = nodeEls.get(n.num) || buildNodeRow(n.num);
        fillNodeRow(entry, n);
        entry.li.hidden = !matchesSearch(n);
    }
    // Reorder only while no edit form is open, so typing in the form is never interrupted.
    if (openNodeNum === null) nodeListEl.replaceChildren(...list.map((n) => nodeEls.get(n.num).li));
    else for (const n of list) if (!nodeEls.get(n.num).li.isConnected) nodeListEl.appendChild(nodeEls.get(n.num).li);
    nodeCountEl.textContent = String(nodes.size);
    if (openChatKey?.startsWith("dm:")) renderChatSubtitle();
}

function fillNodeInfo(grid, n) {
    const rows = [
        ["Node ID", nodeId(n.num)],
        ["Long name", n.user?.longName || "(unknown)"],
        ["Short name", n.user?.shortName || ""],
        ["Hardware", n.user ? hwName(n.user.hwModel) : ""],
        ["Role", n.user ? DEVICE_ROLES[n.user.role] ?? String(n.user.role) : ""],
        ["Hops", n.num === myNodeNum ? "this radio" : n.hopsAway === undefined ? "?" : String(n.hopsAway)],
        ["SNR", n.snr ? `${n.snr.toFixed(1)} dB` : ""],
        ["Battery", n.deviceMetrics?.batteryLevel !== undefined
            ? `${n.deviceMetrics.batteryLevel > 100 ? "powered" : n.deviceMetrics.batteryLevel + "%"}${n.deviceMetrics.voltage ? ` (${n.deviceMetrics.voltage.toFixed(2)} V)` : ""}`
            : ""],
        ["Last heard", n.lastHeard ? `${new Date(n.lastHeard * 1000).toLocaleString()} (${timeAgo(n.lastHeard)})` : "never"],
        ["Private DMs", n.user?.publicKey?.length ? "Yes, has a public key" : "No key yet, DMs use the channel key"],
    ];
    if (n.viaMqtt) rows.push(["Via", "MQTT"]);
    const children = [];
    for (const [label, value] of rows) {
        if (!value) continue;
        children.push(el("dt", "", label), el("dd", "", value));
    }
    const lat = n.position?.latitudeI;
    const lon = n.position?.longitudeI;
    if (lat && lon) {
        const la = (lat / 1e7).toFixed(5);
        const lo = (lon / 1e7).toFixed(5);
        const dd = el("dd");
        const a = el("a", "", `${la}, ${lo}`);
        a.href = `https://www.openstreetmap.org/?mlat=${la}&mlon=${lo}#map=15/${la}/${lo}`;
        a.target = "_blank";
        a.rel = "noopener";
        dd.appendChild(a);
        children.push(el("dt", "", "Position"), dd);
    }
    grid.replaceChildren(...children);
}

function buildNodeDetails(num) {
    const n = nodes.get(num);
    const meta = metaFor(num);
    const box = el("div", "node-details");
    const grid = el("dl", "info-grid");
    fillNodeInfo(grid, n);

    const form = el("form", "node-form");
    form.autocomplete = "off";

    const aliasLabel = el("label", "", "Private name (only shown in this app)");
    const alias = el("input");
    alias.type = "text";
    alias.maxLength = 40;
    alias.placeholder = n.user?.longName || nodeId(num);
    alias.value = meta.alias || "";
    aliasLabel.appendChild(alias);

    const notesLabel = el("label", "", "Notes");
    const notes = el("textarea");
    notes.placeholder = "Where it is, who owns it, anything else";
    notes.value = meta.notes || "";
    notesLabel.appendChild(notes);

    const favLabel = el("label", "check");
    const fav = el("input");
    fav.type = "checkbox";
    fav.checked = !!meta.favorite;
    favLabel.append(fav, document.createTextNode("Favorite (pinned to the top)"));

    const buttons = el("div", "buttons");
    const save = el("button", "btn primary", "Save");
    save.type = "submit";
    const message = el("button", "btn", "Message");
    message.type = "button";
    message.hidden = num === myNodeNum;
    const close = el("button", "btn", "Close");
    close.type = "button";
    const savedNote = el("span", "saved-note");
    buttons.append(save, message, close, savedNote);

    form.append(aliasLabel, notesLabel, favLabel, buttons);
    form.addEventListener("submit", (e) => {
        e.preventDefault();
        const entry = {
            alias: alias.value.trim(),
            notes: notes.value.trim(),
            favorite: fav.checked,
        };
        if (entry.alias || entry.notes || entry.favorite) nodeMeta[num] = entry;
        else delete nodeMeta[num];
        saveNodeMeta();
        savedNote.textContent = "Saved";
        setTimeout(() => (savedNote.textContent = ""), 2000);
        refreshNames();
    });
    message.addEventListener("click", () => openChat(`dm:${num}`));
    close.addEventListener("click", () => toggleNodeDetails(num));

    box.append(grid, form);
    return box;
}

function toggleNodeDetails(num) {
    const wasOpen = openNodeNum === num;
    if (openNodeNum !== null) {
        const prev = nodeEls.get(openNodeNum);
        prev?.details?.remove();
        if (prev) prev.details = null;
        openNodeNum = null;
    }
    if (!wasOpen) {
        const entry = nodeEls.get(num);
        entry.details = buildNodeDetails(num);
        entry.li.appendChild(entry.details);
        openNodeNum = num;
    }
    renderNodes();
}

// After a private name changes, redraw everything that shows node names.
function refreshNames() {
    renderNodes();
    renderChatList();
    if (openChatKey) {
        $("chat-title").textContent = chatTitle(openChatKey);
        renderChatSubtitle();
        renderMessages();
    }
}

// Remember names of known nodes so DMs and chats show names before the radio is connected.
function cacheNodeName(n) {
    if (!n.user) return;
    const prev = cachedNodes[n.num];
    if (prev?.longName === n.user.longName && prev?.shortName === n.user.shortName) return;
    cachedNodes[n.num] = { longName: n.user.longName, shortName: n.user.shortName };
    store.set("nodeNames", cachedNodes);
}

// ---------- Keys (shared secrets for blind-routed messages) ----------
//
// A key is a random AES secret, the same kind Meshtastic uses as a channel PSK:
// 32 bytes (AES-256) when made here, and 16-byte (AES-128) keys pasted from Meshtastic
// are accepted too. It's shared as a QR code: anyone with a picture of the code is in
// on the secret, and can scan it again if this browser's storage is cleared.
//
// QR text: otternet:key?v=1&n=<name>&k=<key as base64url>
// A bare base64 key (e.g. a Meshtastic channel PSK) is also accepted when scanning or pasting.
// The key ID is the first 4 bytes of SHA-256(key), in hex: the same key always has the same ID,
// so it can later tag which key a message was encrypted with.
// Keys are saved in this browser only, and aren't used to encrypt anything yet.

const KEY_URI_PREFIX = "otternet:key?";
const keys = store.get("keys", []); // [{ id, name, key (base64), created (ms) }]
// Keys are also rooms, so the chat list changes with them.
const saveKeys = () => {
    store.set("keys", keys);
    renderChatList();
};
let openKeyId = null;
let keyFormMode = "new"; // "new" makes a random key, "paste" takes one from the text box

const keyListEl = $("key-list");
const keyStatusEl = $("key-status");
const keyForm = $("key-add-form");
const keyNameInput = $("key-add-name");
const keyTextInput = $("key-add-text");
const keyScanInput = $("key-scan-input");

// Encode QR text as UTF-8 so names with accents or emoji survive.
if (window.qrcode) qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];

function bytesToB64(bytes) {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
}

// Accepts standard or URL-safe base64, with or without padding. Throws on bad input.
function b64ToBytes(str) {
    let s = str.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

const b64url = (bytes) => bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function computeKeyId(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return [...hash.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const keyType = (k) => (b64ToBytes(k.key).length === 16 ? "AES-128" : "AES-256");
const keyUri = (k) => `${KEY_URI_PREFIX}v=1&n=${encodeURIComponent(k.name)}&k=${b64url(b64ToBytes(k.key))}`;

function checkKeyLength(bytes) {
    if (bytes.length !== 16 && bytes.length !== 32) {
        throw new Error(`A key must be 16 or 32 bytes, and this one is ${bytes.length}.`);
    }
}

// Read a key from QR or pasted text. Returns { name, bytes }; throws an Error the user can read.
function parseKeyText(text) {
    const t = text.trim();
    if (t.toLowerCase().startsWith(KEY_URI_PREFIX)) {
        const params = new URLSearchParams(t.slice(KEY_URI_PREFIX.length));
        let bytes;
        try {
            bytes = b64ToBytes(params.get("k") || "");
        } catch {
            throw new Error("This otterNet key code is damaged (the key part isn't valid base64).");
        }
        checkKeyLength(bytes);
        return { name: params.get("n") || "", bytes };
    }
    let bytes;
    try {
        bytes = b64ToBytes(t);
    } catch {
        throw new Error("That isn't an otterNet key or a base64 key.");
    }
    checkKeyLength(bytes);
    return { name: "", bytes };
}

// Save a key unless we already have it. Returns { key, existing }.
async function addKey(name, bytes) {
    const id = await computeKeyId(bytes);
    const existing = keys.find((k) => k.id === id);
    if (existing) return { key: existing, existing: true };
    const key = { id, name: name.trim() || `Key ${id}`, key: bytesToB64(bytes), created: Date.now() };
    keys.push(key);
    saveKeys();
    log(`[Keys] Added "${key.name}" (${keyType(key)}, ID ${id})`);
    return { key, existing: false };
}

function setKeyStatus(msg, isError = false) {
    keyStatusEl.textContent = msg;
    keyStatusEl.classList.toggle("error", isError);
}

// Draw a key's QR code with its name underneath, on white so any scanner can read it.
function drawKeyQr(k) {
    const canvas = document.createElement("canvas");
    canvas.className = "qr";
    if (!window.qrcode) return canvas; // the library didn't load; the page error box says so
    const qr = qrcode(0, "M");
    qr.addData(keyUri(k), "Byte");
    qr.make();
    const n = qr.getModuleCount();
    const cell = 8;
    const quiet = 4; // blank border, in modules, that scanners need
    const labelH = 48;
    const size = (n + quiet * 2) * cell;
    canvas.width = size;
    canvas.height = size + labelH;
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = "#000";
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (qr.isDark(r, c)) g.fillRect((quiet + c) * cell, (quiet + r) * cell, cell, cell);
        }
    }
    g.font = "bold 22px sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(`otterNet key: ${k.name}`, size / 2, size + labelH / 2 - 8, size - 16);
    return canvas;
}

function saveQrImage(k, canvas) {
    canvas.toBlob((blob) => {
        if (!blob) return setKeyStatus("Could not make the image.", true);
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `otternet-key-${k.name.replace(/[^\w-]+/g, "_")}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }, "image/png");
}

function buildKeyDetails(k) {
    const box = el("div", "node-details key-details");
    const qrWrap = el("div", "qr-wrap");
    const canvas = drawKeyQr(k);
    qrWrap.appendChild(canvas);

    const grid = el("dl", "info-grid");
    const keyDd = el("dd", "key-text", k.key);
    grid.append(
        el("dt", "", "Key ID"), el("dd", "", k.id),
        el("dt", "", "Type"), el("dd", "", keyType(k)),
        el("dt", "", "Added"), el("dd", "", new Date(k.created).toLocaleString()),
        el("dt", "", "Key"), keyDd,
    );

    const form = el("form", "node-form");
    form.autocomplete = "off";
    const nameLabel = el("label", "", "Name");
    const nameInput = el("input");
    nameInput.type = "text";
    nameInput.maxLength = 40;
    nameInput.value = k.name;
    nameLabel.appendChild(nameInput);

    const buttons = el("div", "buttons");
    const save = el("button", "btn primary", "Save name");
    save.type = "submit";
    const img = el("button", "btn", "Save QR image");
    img.type = "button";
    const copy = el("button", "btn", "Copy key");
    copy.type = "button";
    const room = el("button", "btn", "Open room");
    room.type = "button";
    const del = el("button", "btn danger", "Delete");
    del.type = "button";
    const close = el("button", "btn", "Close");
    close.type = "button";
    buttons.append(save, room, img, copy, del, close);
    form.append(nameLabel, buttons);

    form.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = nameInput.value.trim();
        if (!name || name === k.name) return;
        k.name = name;
        saveKeys();
        renderKeys(); // redraws the QR with the new name
        setKeyStatus(`Renamed to "${name}".`);
    });
    img.addEventListener("click", () => saveQrImage(k, canvas));
    room.addEventListener("click", () => openChat(`room:${k.id}`));
    copy.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(k.key);
            setKeyStatus("Key copied.");
        } catch {
            setKeyStatus("Could not copy. Select the key text and copy it by hand.", true);
        }
    });
    del.addEventListener("click", () => {
        if (!confirm(`Delete the key "${k.name}"? You can get it back only by scanning its QR code again.`)) return;
        keys.splice(keys.indexOf(k), 1);
        saveKeys();
        openKeyId = null;
        renderKeys();
        setKeyStatus(`Deleted "${k.name}".`);
        log(`[Keys] Deleted "${k.name}" (ID ${k.id})`);
    });
    close.addEventListener("click", () => {
        openKeyId = null;
        renderKeys();
    });

    box.append(qrWrap, grid, form);
    return box;
}

function renderKeys() {
    keyListEl.replaceChildren(
        ...[...keys].sort((a, b) => a.name.localeCompare(b.name)).map((k) => {
            const li = el("li");
            const row = el("div", "row");
            const main = el("div", "row-main");
            main.append(el("div", "row-title", k.name), el("div", "row-sub", `${keyType(k)} · ID ${k.id}`));
            row.append(el("div", "avatar key", "🔑"), main, el("div", "row-side", clockTime(k.created)));
            row.addEventListener("click", () => {
                openKeyId = openKeyId === k.id ? null : k.id;
                renderKeys();
            });
            li.appendChild(row);
            if (openKeyId === k.id) li.appendChild(buildKeyDetails(k));
            return li;
        })
    );
}

function openKeyForm(mode) {
    keyFormMode = mode;
    keyForm.hidden = false;
    $("key-add-text-label").hidden = mode !== "paste";
    $("key-add-submit").textContent = mode === "paste" ? "Add key" : "Create";
    keyNameInput.value = "";
    keyTextInput.value = "";
    setKeyStatus(mode === "paste" ? "Paste a key and give it a name." : "Name the new key, for example after the group that will share it.");
    (mode === "paste" ? keyTextInput : keyNameInput).focus();
}

function closeKeyForm() {
    keyForm.hidden = true;
}

// Show the key's details and scroll to them, e.g. after adding it.
function showKey(k) {
    openKeyId = k.id;
    renderKeys();
    keyListEl.querySelector(".key-details")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

keyForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
        let name = keyNameInput.value;
        let bytes;
        if (keyFormMode === "paste") {
            const parsed = parseKeyText(keyTextInput.value);
            bytes = parsed.bytes;
            if (!name.trim()) name = parsed.name;
        } else {
            bytes = crypto.getRandomValues(new Uint8Array(32));
        }
        const { key, existing } = await addKey(name, bytes);
        closeKeyForm();
        setKeyStatus(existing ? `You already have this key, as "${key.name}".` : `Added "${key.name}". Share its QR code with the people who should have it.`);
        showKey(key);
    } catch (err) {
        setKeyStatus(err.message, true);
    }
});

// Find a QR code in a photo or screenshot. Big photos are scaled down first (faster, and
// jsQR copes better); if that fails we try smaller sizes, then give up.
async function decodeQrImage(file) {
    if (typeof jsQR !== "function") throw new Error("The QR reader (js/jsQR.js) didn't load.");
    const bmp = await createImageBitmap(file);
    try {
        const longest = Math.max(bmp.width, bmp.height);
        for (const target of [1600, 1000, 600]) {
            const scale = Math.min(1, target / longest);
            const w = Math.round(bmp.width * scale);
            const h = Math.round(bmp.height * scale);
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const g = canvas.getContext("2d", { willReadFrequently: true });
            g.drawImage(bmp, 0, 0, w, h);
            const found = jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "attemptBoth" });
            if (found) return found.data;
            if (scale === 1) break; // already tried at full size
        }
        return null;
    } finally {
        bmp.close();
    }
}

keyScanInput.addEventListener("change", async () => {
    const file = keyScanInput.files[0];
    keyScanInput.value = ""; // so choosing the same file again still fires
    if (!file) return;
    closeKeyForm();
    setKeyStatus("Reading the image...");
    try {
        const text = await decodeQrImage(file);
        if (!text) {
            setKeyStatus("No QR code found. Try a sharper picture with the whole code in view.", true);
            return;
        }
        const { name, bytes } = parseKeyText(text);
        const { key, existing } = await addKey(name, bytes);
        setKeyStatus(existing ? `You already have this key, as "${key.name}".` : `Added "${key.name}" from the QR code.`);
        showKey(key);
    } catch (err) {
        setKeyStatus(err.message, true);
    }
});

$("key-new-btn").addEventListener("click", () => openKeyForm("new"));
$("key-paste-btn").addEventListener("click", () => openKeyForm("paste"));
$("key-scan-btn").addEventListener("click", () => keyScanInput.click());
$("key-add-cancel").addEventListener("click", () => {
    closeKeyForm();
    setKeyStatus("");
});

renderKeys();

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

let textQueue = Promise.resolve(); // texts waiting their turn, one after another
let lastTextAt = 0;

// Write one ToRadio message. Texts are spaced TEXT_GAP_MS apart, in the order they were asked for.
function writeToRadio(init) {
    const isText = init.payloadVariant.case === "packet" &&
        init.payloadVariant.value.payloadVariant?.value?.portnum === Portnums.PortNum.TEXT_MESSAGE_APP;
    if (!isText) return writeToRadioNow(init);
    const p = textQueue.then(async () => {
        const wait = Math.min(TEXT_GAP_MS, lastTextAt + TEXT_GAP_MS - Date.now());
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        try {
            await writeToRadioNow(init);
        } finally {
            lastTextAt = Date.now();
        }
    });
    textQueue = p.catch(() => {});
    return p;
}

async function writeToRadioNow(init) {
    const char = toRadio; // keep our own reference in case a disconnect clears toRadio
    if (!char) throw new Error("toRadio is not set. Either the radio disconnected, or connect() never looked it up.");
    const bytes = toBinary(Mesh.ToRadioSchema, create(Mesh.ToRadioSchema, init));
    await gattOp("write toRadio", () => char.writeValueWithResponse(bytes));
}

// Read fromRadio until it's empty. Only one drain runs at a time; if a fromNum
// notification arrives mid-drain, we loop once more afterwards.
// Returns how many packets it read.
async function drainFromRadio() {
    if (draining) {
        drainAgain = true;
        return 0;
    }
    draining = true;
    let count = 0;
    try {
        do {
            drainAgain = false;
            while (fromRadio) {
                const dv = await gattOp("read fromRadio", () => fromRadio.readValue());
                if (dv.byteLength === 0) break;
                count++;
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
    return count;
}

function requestConfig(id) {
    configId = id;
    writeToRadio({ payloadVariant: { case: "wantConfigId", value: id } })
        .then(() => drainFromRadio())
        .catch((err) => log(`Config request failed: ${err.message}`));
}

function handleFromRadio(msg) {
    const v = msg.payloadVariant;
    switch (v.case) {
        case "myInfo":
            myNodeNum = v.value.myNodeNum;
            store.set("myNodeNum", myNodeNum);
            log(`My node: ${nodeId(myNodeNum)}`);
            break;

        case "nodeInfo":
            if (!myNodeNum) myNodeNum = v.value.num;
            nodes.set(v.value.num, v.value);
            cacheNodeName(v.value);
            renderNodes();
            break;

        case "channel": {
            const ch = v.value;
            if (ch.role === 0) channels.delete(ch.index); // disabled
            // The PSK (base64, "" for none) gives the channel's shared-list scope and key.
            else channels.set(ch.index, { index: ch.index, role: ch.role, name: ch.settings?.name || "",
                psk: bytesToB64(ch.settings?.psk || new Uint8Array()) });
            break;
        }

        case "configCompleteId":
            if (v.value !== configId) break;
            if (v.value === NONCE_ONLY_CONFIG) {
                store.set("channels", [...channels.values()]);
                renderChatList();
                log(`Config loaded. ${channels.size} channel(s). Requesting node list...`);
                requestConfig(NONCE_ONLY_NODES);
            } else {
                log(`Node list loaded. ${nodes.size} node(s).`);
                updateStatus("Connected", "Ready.");
                ready = true;
                refreshOpenVote();
                refreshBoard();
                updateComposer();
                renderChatList();
                if (openChatKey) $("chat-title").textContent = chatTitle(openChatKey);
                startHeartbeat();
                startPolling();
                // Pick up otterNet DMs that arrived while we were away.
                setTimeout(() => checkInbox(defaultServer()), 5000);
                // Then catch up on every room (one at a time, as each server is free); this
                // also tells the servers we're still a member, so they keep pushing to us.
                for (const k of keys) queueRoomFetch(k.id, ROOM_CATCHUP_DELAY_MS);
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

        case "config":
        case "moduleConfig":
            break; // part of the config download, not used yet

        default:
            // Logged so we can see the last thing before a disconnect.
            log(`Received ${v.case}${v.value?.payloadVariant?.case ? ` (${v.value.payloadVariant.case})` : ""}`);
            break;
    }
}

function touchNode(pkt) {
    const known = nodes.get(pkt.from);
    if (!known) return;
    known.lastHeard = pkt.rxTime || Math.floor(Date.now() / 1000);
    if (pkt.rxSnr) known.snr = pkt.rxSnr;
}

function handleMeshPacket(pkt) {
    const decoded = pkt.payloadVariant.case === "decoded";
    if (LOG_PACKETS) {
        const to = pkt.to === BROADCAST_ADDR ? "everyone" : nodeId(pkt.to);
        const what = decoded
            ? Portnums.PortNum[pkt.payloadVariant.value.portnum] ?? `port ${pkt.payloadVariant.value.portnum}`
            : pkt.payloadVariant.case || "empty";
        log(`[Packet] ${nodeId(pkt.from)} -> ${to}, ch ${pkt.channel}, id ${pkt.id >>> 0}: ${what}`);
    }
    if (!decoded) {
        if (LOG_PACKETS) log(`[Dropped] packet ${pkt.id >>> 0} reached the app still encrypted, so it can't be read`);
        return;
    }
    const data = pkt.payloadVariant.value;
    touchNode(pkt);

    switch (data.portnum) {
        case Portnums.PortNum.TEXT_MESSAGE_APP: {
            const text = new TextDecoder().decode(data.payload);
            const mine = pkt.from === myNodeNum;
            let key;
            if (pkt.to === BROADCAST_ADDR) key = `ch:${pkt.channel}`;
            else if (pkt.to === myNodeNum) key = `dm:${pkt.from}`;
            else if (mine) key = `dm:${pkt.to}`;
            else {
                if (LOG_PACKETS) log(`[Dropped] text DM between two other nodes`);
                break;
            }
            const time = pkt.rxTime ? pkt.rxTime * 1000 : Date.now();
            const batch = mine ? null : parseBatch(text);
            if (batch) {
                // Always ack, even a repeat: a repeat means our earlier ack was lost.
                sendBatchAck(pkt.from, batch.index, batch.total);
                // Mid-batch: hold room polls until the last part is in.
                serverBusyUntil.set(pkt.from, batch.index < batch.total ? Date.now() + SERVER_BATCH_WAIT_MS : 0);
                if (isOtterNetServer(pkt.from)) lastServerReply.set(pkt.from, Date.now());
                if (key.startsWith("dm:")) noteServerReply(pkt.from, batch.body, batch.index === batch.total);
                const repeat = getConversation(key).messages.some((m) =>
                    m.from === pkt.from && m.batch?.index === batch.index && m.batch?.total === batch.total &&
                    m.text === batch.body && Math.abs(m.time - time) < BATCH_REPEAT_WINDOW_MS);
                if (repeat) {
                    log(`[Batch] ${displayName(pkt.from)} resent part ${batch.index}/${batch.total}, acked again`);
                    break;
                }
                if (key.startsWith("dm:") && isOtterNetServer(pkt.from) && handleServerLine(pkt.from, batch.body, time)) break;
            } else if (!mine && key.startsWith("dm:")) noteServerReply(pkt.from, text, true); // e.g. "PONG!"
            addMessage(key, {
                id: pkt.id,
                from: pkt.from,
                to: pkt.to,
                text: batch ? batch.body : text,
                time,
                mine,
                status: mine ? "sent" : undefined,
                ...(batch && { batch: { index: batch.index, total: batch.total } }),
            });
            log(`[Text] ${displayName(pkt.from)} -> ${chatTitle(key)}: ${text}`);
            break;
        }

        case Portnums.PortNum.ROUTING_APP: {
            const key = pendingAcks.get(data.requestId);
            if (!key) break;
            const routing = fromBinary(Mesh.RoutingSchema, data.payload);
            const err = routing.variant.case === "errorReason" ? routing.variant.value : 0;
            if (err) {
                pendingAcks.delete(data.requestId);
                updateMessageStatus(key, data.requestId, "failed", Mesh.Routing_Error[err] ?? String(err));
            } else if (key.startsWith("dm:") && pkt.from === Number(key.slice(3))) {
                pendingAcks.delete(data.requestId);
                updateMessageStatus(key, data.requestId, "delivered");
            } else if (conversations[key]?.messages.some((m) => m.id === data.requestId && m.via === pkt.from)) {
                // An otterNet DM: the server's radio got it. Its "dm saved" reply follows.
                updateMessageStatus(key, data.requestId, "server");
            } else {
                // Our own radio heard another node rebroadcast it.
                updateMessageStatus(key, data.requestId, "relayed");
            }
            break;
        }

        case Portnums.PortNum.NODEINFO_APP: {
            // Live node announcements carry a User, not a NodeInfo.
            const user = fromBinary(Mesh.UserSchema, data.payload);
            const existing = nodes.get(pkt.from) ?? create(Mesh.NodeInfoSchema, { num: pkt.from });
            existing.user = user;
            existing.lastHeard = pkt.rxTime || Math.floor(Date.now() / 1000);
            if (pkt.rxSnr) existing.snr = pkt.rxSnr;
            nodes.set(pkt.from, existing);
            cacheNodeName(existing);
            log(`[NodeInfo] ${user.longName} (${nodeId(pkt.from)})`);
            break;
        }

        default:
            break;
    }
    renderNodes();
}

const CONNECT_ERROR_MS = 10000; // how long a failed connection stays in the red box
let connectErrorTimer;

async function connect() {
    clearTimeout(connectErrorTimer);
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
        nodeEls.clear();
        openNodeNum = null;
        renderNodes();
        await openLink();
    } catch (err) {
        log(`CRITICAL ERROR: ${err.name} - ${err.message}`);
        // This try can fail while an automatic reconnect, running at the same time, gets through.
        if (ready && device?.gatt?.connected) {
            updateStatus("Connected");
            return;
        }
        updateStatus("Error", err.message);
        connectErrorTimer = setTimeout(() => {
            clearStatusError();
            if (statusEl.textContent === "Error") updateStatus("Disconnected"); // the Connect button again
        }, CONNECT_ERROR_MS);
    }
}

// Opens the link to the already-chosen radio and loads channels and the node list.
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

    notifyCount = 0;
    fromNum.addEventListener("characteristicvaluechanged", onFromNum); // same function, so never added twice
    await gattOp("subscribe fromNum", () => fromNum.startNotifications());

    updateStatus("Syncing...", "Requesting channels from radio...");
    configId = NONCE_ONLY_CONFIG;
    await writeToRadio({ payloadVariant: { case: "wantConfigId", value: configId } });
    await drainFromRadio();

    reconnectAttempts = 0;
    connectBtn.disabled = true;
}

function onFromNum() {
    notifyCount++;
    drainFromRadio();
}

// Fallback for phones where fromNum notifications don't arrive: read fromRadio every
// POLL_SECS seconds. A read with nothing waiting is tiny and sends nothing over the air.
// If a poll finds packets, the notification for them never came, and the log says so.
const POLL_SECS = 10;
function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
        if (!ready || draining) return;
        const found = await drainFromRadio();
        if (found) log(`Poll picked up ${found} packet(s) that no notification announced (${notifyCount} notification(s) so far).`);
    }, POLL_SECS * 1000);
}

// The link between this phone and the Heltec drops every so often (the official Meshtastic
// web client does the same), so we reconnect by ourselves instead of making you press Connect.
const RECONNECT_DELAYS_SECS = [20, 30, 60, 300];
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
    clearInterval(pollTimer);
    toRadio = fromRadio = fromNum = undefined;
    ready = false;
    updateComposer();
    const secs = connectedAt ? Math.round((Date.now() - connectedAt) / 1000) : 0;
    updateStatus("Disconnected", `Connection lost after ${secs}s.`);
    connectBtn.disabled = false;
    scheduleReconnect();
}

// ---------- UI wiring ----------

log(`otterNet v${APP_VERSION} loaded from ${location.origin}`);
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

for (const btn of document.querySelectorAll("#tabs .tab")) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}

$("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    sendText();
});
commandInput.addEventListener("input", updateComposer);

// The back arrow, and Android's back button, close the open chat.
$("chat-back").addEventListener("click", () => {
    if (history.state?.chat) history.back();
    else closeChat();
});
window.addEventListener("popstate", (e) => {
    if (e.state?.list) showListView(e.state.chat, e.state.list.scope, e.state.list.id, { push: false });
    else if (e.state?.board) showBoard(e.state.chat, e.state.board.scope, e.state.board.type, e.state.board.form, { push: false });
    else if (e.state?.vote) showVoteView(e.state.chat, e.state.vote.scope, e.state.vote.id, { push: false });
    else if (e.state?.chat) {
        openChat(e.state.chat, { push: false });
        const menu = panelMenus[e.state.menu];
        if (menuAfterBack && menuAfterBack !== menu) openPanel(menuAfterBack);
        else if (menu) openPanel(menu, { push: false });
    } else if (openChatKey) closeChat();
    menuAfterBack = null;
});
history.replaceState(null, "");

nodeSearch.addEventListener("input", renderNodes);

$("clear-btn").addEventListener("click", () => {
    outputLog.replaceChildren();
});

setInterval(() => {
    // keep "last heard" and message times fresh
    renderNodes();
    renderChatList();
}, 30000);

renderChatList();
updateComposer();
