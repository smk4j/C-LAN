import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import QRCode from "qrcode";
import QrScanner from "qr-scanner";

type Profile = {
  id: string;
  name: string;
};

type Group = {
  id: string;
  name: string;
  code: string;
  createdAt: number;
};

type Message = {
  id: string;
  groupId: string;
  senderId: string;
  senderName: string;
  body: string;
  sentAt: number;
};

type FileTransfer = {
  id: string;
  groupId: string;
  senderId: string;
  name: string;
  relativePath: string;
  size: number;
  sha256: string;
  downloaded: boolean;
  sentAt: number;
};

type ConversationItem =
  | { kind: "message"; id: string; sentAt: number; message: Message }
  | { kind: "file"; id: string; sentAt: number; file: FileTransfer };

type NearbyGroup = {
  id: string;
  name: string;
  hosts: string[];
};

type PendingJoinRequest = {
  requestId: string;
  groupId: string;
  deviceId: string;
  deviceName: string;
};

type Snapshot = {
  deviceId: string;
  profile: Profile | null;
  groups: Group[];
  messages: Message[];
  files: FileTransfer[];
  nearbyGroups: NearbyGroup[];
  pendingJoinRequests: PendingJoinRequest[];
  onlinePeers: number;
};

type AppState = {
  profile: Profile | null;
  rooms: Group[];
  messages: Message[];
  files: FileTransfer[];
  nearbyGroups: NearbyGroup[];
  pendingJoinRequests: PendingJoinRequest[];
  onlinePeers: number;
  deviceId: string;
  activeRoomId: string | null;
};

type Theme = "dark" | "light";
type JoinRequestQr = {
  type: "c-lan-join-request";
  version: 1;
  groupId: string;
  requestId: string;
};

const APP_NAME = "C-LAN";
const THEME_STORAGE_KEY = "clan.theme.v1";
const SIDEBAR_STORAGE_KEY = "clan.sidebar-collapsed.v1";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function getAppRoot(): HTMLElement {
  const element = document.querySelector<HTMLElement>("#app");
  if (!element) {
    throw new Error("The app root element is missing.");
  }
  return element;
}

const appRoot = getAppRoot();
let theme: Theme = "dark";
let sidebarCollapsed = false;

try {
  theme = localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
  sidebarCollapsed = localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true";
} catch (error) {
  console.error("Could not load the saved C-LAN preferences.", error);
}
document.documentElement.dataset.theme = theme;

let state: AppState = {
  profile: null,
  rooms: [],
  messages: [],
  files: [],
  nearbyGroups: [],
  pendingJoinRequests: [],
  onlinePeers: 0,
  deviceId: "",
  activeRoomId: null,
};
let modal:
  | "create"
  | "join"
  | "join-options"
  | "select-join-group"
  | "scan-join"
  | "scan-request"
  | "device-name"
  | "invite-qr"
  | "join-request-qr"
  | null = null;
let inviteQrCode = "";
let inviteQrDataUrl = "";
let inviteQrGroupName = "";
let joinRequestQrDataUrl = "";
let joinRequestQrGroupName = "";
let scanGroupId: string | null = null;
let qrScanner: QrScanner | null = null;
let qrScanHandling = false;
let toastMessage = "";
let toastTimer = 0;

function applySnapshot(snapshot: Snapshot): void {
  state.profile = snapshot.profile;
  state.rooms = snapshot.groups;
  state.messages = snapshot.messages;
  state.files = snapshot.files;
  state.nearbyGroups = snapshot.nearbyGroups;
  state.pendingJoinRequests = snapshot.pendingJoinRequests;
  state.onlinePeers = snapshot.onlinePeers;
  state.deviceId = snapshot.deviceId;
  if (!state.rooms.some((room) => room.id === state.activeRoomId)) {
    state.activeRoomId = null;
  }
  render();
}

async function refreshSnapshot(): Promise<void> {
  const snapshot = await invoke<Snapshot>("get_snapshot");
  applySnapshot(snapshot);
}

async function invokeBackend<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  return invoke<T>(command, args);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

function icon(name: string, size = 20): string {
  const paths: Record<string, string> = {
    home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    user: '<path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="8" r="5"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 1.72l-.18 1.35a7.98 7.98 0 0 0-1.42.82l-1.3-.52a2 2 0 0 0-2.44.9l-.22.38a2 2 0 0 0 .44 2.64l1.1.83a7.9 7.9 0 0 0 0 1.64l-1.1.83a2 2 0 0 0-.44 2.64l.22.38a2 2 0 0 0 2.44.9l1.3-.52c.44.34.92.62 1.42.82l.18 1.35A2 2 0 0 0 11.78 22h.44a2 2 0 0 0 2-1.72l.18-1.35c.5-.2.98-.48 1.42-.82l1.3.52a2 2 0 0 0 2.44-.9l.22-.38a2 2 0 0 0-.44-2.64l-1.1-.83a7.9 7.9 0 0 0 0-1.64l1.1-.83a2 2 0 0 0 .44-2.64l-.22-.38a2 2 0 0 0-2.44-.9l-1.3.52a7.98 7.98 0 0 0-1.42-.82l-.18-1.35A2 2 0 0 0 12.22 2z"/><circle cx="12" cy="12" r="3"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/>',
    moon: '<path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.82-2.83l8.48-8.48"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 9h18"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5M12 15V3"/>',
    copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>',
    chevron: '<path d="m9 18 6-6-6-6"/>',
    message: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z"/>',
    monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
    "collapse-panel": '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18m7-12-3 3 3 3"/>',
    qr: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM19 14h2m-7 4v3m5-3v3"/>',
    scan: '<path d="M7 3H5a2 2 0 0 0-2 2v2m14-4h2a2 2 0 0 1 2 2v2M3 17v2a2 2 0 0 0 2 2h2m14-4v2a2 2 0 0 1-2 2h-2"/><path d="M8 12h8"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m10.85 12.15 7.65-7.65 2 2-2 2 2 2-3 3-2-2-2 2"/>',
  };
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] ?? ""}</svg>`;
}

function brandLogo(size = 26): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M27 6H10a5 5 0 0 0-5 5v10a5 5 0 0 0 5 5h17"/><text x="15.5" y="18.5" fill="currentColor" stroke="none" text-anchor="middle" font-family="Arial, sans-serif" font-size="7.2" font-weight="800" letter-spacing=".2">LAN</text></svg>`;
}

function themeToggle(setup = false, iconOnly = false, extraClass = ""): string {
  const nextTheme = theme === "dark" ? "light" : "dark";
  const label = `Switch to ${nextTheme} theme`;
  const baseClassName = setup
    ? "theme-toggle setup-theme-toggle"
    : iconOnly
      ? "theme-toggle sidebar-theme-toggle"
      : "theme-toggle";
  const className = extraClass ? `${baseClassName} ${extraClass}` : baseClassName;
  const labelText = iconOnly ? "" : `<span>${nextTheme === "light" ? "Light" : "Dark"}</span>`;
  return `<button class="${className}" data-action="toggle-theme" aria-label="${label}" title="${label}">${icon(theme === "dark" ? "sun" : "moon", 17)}${labelText}</button>`;
}

function toggleTheme(): void {
  theme = theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute(
    "content",
    theme === "dark" ? "#111613" : "#f5f7f4",
  );
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch (error) {
    console.error("Could not save the C-LAN theme.", error);
    showToast("Theme changed, but couldn't save your preference.");
  }
  render();
}

function initials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function compactInviteCode(code: string): string {
  return code.length > 10 ? `${code.slice(0, 4)}…${code.slice(-4)}` : code;
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

function showToast(message: string): void {
  toastMessage = message;
  window.clearTimeout(toastTimer);
  render();
  toastTimer = window.setTimeout(() => {
    toastMessage = "";
    render();
  }, 3200);
}

function stopQrScanner(): void {
  if (!qrScanner) return;
  qrScanner.stop();
  qrScanner.destroy();
  qrScanner = null;
}

function parseJoinRequestQr(payload: string): JoinRequestQr | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("type" in parsed) ||
      !("version" in parsed) ||
      !("groupId" in parsed) ||
      !("requestId" in parsed)
    ) {
      return null;
    }
    const { type, version, groupId, requestId } = parsed;
    if (
      type !== "c-lan-join-request" ||
      version !== 1 ||
      typeof groupId !== "string" ||
      typeof requestId !== "string" ||
      !UUID_PATTERN.test(groupId) ||
      !UUID_PATTERN.test(requestId)
    ) {
      return null;
    }
    return { type, version, groupId, requestId };
  } catch {
    return null;
  }
}

async function joinGroupWithCode(code: string): Promise<void> {
  try {
    const room = await invokeBackend<Group>("join_group", { code });
    state.activeRoomId = room.id;
    modal = null;
    await refreshSnapshot();
    showToast(`Joined ${room.name}.`);
  } catch (error) {
    modal = null;
    showToast(errorText(error));
  }
}

async function approveJoinRequest(requestId: string): Promise<void> {
  try {
    await invokeBackend<void>("approve_join_request", { requestId });
    await refreshSnapshot();
    showToast("Join request approved.");
  } catch (error) {
    showToast(errorText(error));
  }
}

async function handleQrScan(payload: string): Promise<void> {
  if (qrScanHandling) return;
  qrScanHandling = true;
  stopQrScanner();

  if (modal === "scan-join") {
    modal = null;
    const requestQr = parseJoinRequestQr(payload);
    if (requestQr) {
      showToast("This is a join-request QR. Scan it from the group's Scan QR option.");
      return;
    }
    const code = payload.trim();
    if (!/^[0-9a-f]{32}$/i.test(code)) {
      showToast("That QR code isn't a C-LAN group invite.");
      return;
    }
    await joinGroupWithCode(code);
    return;
  }

  if (modal === "scan-request") {
    modal = null;
    const targetGroupId = scanGroupId;
    scanGroupId = null;
    const requestQr = parseJoinRequestQr(payload);
    if (!requestQr || !targetGroupId || requestQr.groupId !== targetGroupId) {
      showToast("That QR code isn't a join request for this group.");
      return;
    }
    try {
      await refreshSnapshot();
    } catch (error) {
      showToast(errorText(error));
      return;
    }
    const pendingRequest = state.pendingJoinRequests.find(
      (request) =>
        request.requestId === requestQr.requestId &&
        request.groupId === targetGroupId,
    );
    if (!pendingRequest) {
      showToast("That join request isn't pending yet. Ask the device to try again.");
      return;
    }
    await approveJoinRequest(pendingRequest.requestId);
  }
}

async function startQrScanner(): Promise<void> {
  const video = appRoot.querySelector<HTMLVideoElement>("#qr-camera");
  if (!video) return;

  qrScanHandling = false;
  const scanner = new QrScanner(
    video,
    (result) => {
      void handleQrScan(result.data);
    },
    {
      preferredCamera: "environment",
      returnDetailedScanResult: true,
    },
  );
  qrScanner = scanner;
  try {
    await scanner.start();
  } catch (error) {
    if (qrScanner !== scanner) return;
    console.error("Could not start the QR scanner.", error);
    scanner.destroy();
    qrScanner = null;
    modal = null;
    scanGroupId = null;
    showToast("Couldn't access the camera. Check camera permissions and try again.");
  }
}

function setupView(): string {
  return `
    <main class="setup-screen">
      ${themeToggle(true)}
      <div class="setup-card">
        <div class="brand-lockup setup-brand-lockup"><div class="brand-mark brand-mark-large">${brandLogo(32)}</div><span>C-LAN</span></div>
        <p class="eyebrow">YOUR DEVICES, YOUR NETWORK</p>
        <h1>Let's get you set up.</h1>
        <p class="setup-copy">Choose a name for this device. Your profile stays on this device.</p>
        <form id="profile-form" class="setup-form">
          <label for="device-name">Device name</label>
          <input id="device-name" name="name" maxlength="32" placeholder="e.g. Alex's MacBook" required autofocus />
          <button class="button button-primary button-wide" type="submit">Continue ${icon("check", 17)}</button>
        </form>
        <div class="setup-note">${icon("lock", 16)} No account needed. A private device ID is created locally.</div>
      </div>
    </main>
  `;
}

function roomList(): string {
  return state.rooms
    .map(
      (room) => `
        <button class="room-link ${state.activeRoomId === room.id ? "is-active" : ""}" data-action="open-room" data-room-id="${escapeHtml(room.id)}" aria-label="Open group ${escapeHtml(room.name)}" title="${escapeHtml(room.name)}">
          <span class="room-avatar">${escapeHtml(initials(room.name) || "G")}</span>
          <span class="room-link-text"><span class="room-name">${escapeHtml(room.name)}</span><span class="room-preview">Code ${escapeHtml(room.code)}</span></span>
          ${icon("chevron", 15)}
        </button>
      `,
    )
    .join("");
}

function joinRequests(): string {
  if (!state.pendingJoinRequests.length) return "";
  return `
    <section class="join-requests">
      <p class="nav-label">JOIN REQUESTS <span>${state.pendingJoinRequests.length}</span></p>
      ${state.pendingJoinRequests
        .map((request) => {
          const groupName =
            state.rooms.find((group) => group.id === request.groupId)?.name ?? "a group";
          return `<article class="join-request">
            <strong>${escapeHtml(request.deviceName)}</strong>
            <span>Requests to join ${escapeHtml(groupName)}</span>
            <div class="join-request-actions">
              <button class="icon-button small" data-action="approve-join" data-request-id="${escapeHtml(request.requestId)}" aria-label="Approve ${escapeHtml(request.deviceName)}">${icon("check", 15)}</button>
              <button class="icon-button small" data-action="reject-join" data-request-id="${escapeHtml(request.requestId)}" aria-label="Reject ${escapeHtml(request.deviceName)}">${icon("close", 15)}</button>
            </div>
          </article>`;
        })
        .join("")}
    </section>
  `;
}

function sidebar(): string {
  const name = state.profile?.name ?? "This device";
  const toggleLabel = sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar";
  return `
    <aside class="sidebar ${sidebarCollapsed ? "is-collapsed" : ""}" id="main-sidebar">
      <div class="brand-row">
        <div class="brand-mark">${brandLogo()}</div>
        <span class="brand-wordmark"><span class="brand-wordmark-c">C</span><span class="brand-wordmark-hyphen">-</span><span class="brand-wordmark-lan">LAN</span></span>
        <button class="icon-button sidebar-toggle" data-action="toggle-sidebar" aria-label="${toggleLabel}" aria-controls="main-sidebar" aria-expanded="${!sidebarCollapsed}" title="${toggleLabel}">${icon(sidebarCollapsed ? "chevron" : "collapse-panel", sidebarCollapsed ? 18 : 16)}</button>
      </div>
      <div class="network-pill"><span class="status-dot"></span><span>${state.onlinePeers} ${state.onlinePeers === 1 ? "PEER" : "PEERS"} ONLINE</span></div>
      <div class="sidebar-menu-heading">Menu</div>
      <nav class="navigation" aria-label="Main navigation">
        <button class="nav-link ${state.activeRoomId === null ? "is-active" : ""}" data-action="open-home" aria-label="My messages" title="My messages">
          ${icon("home")}<span>My messages</span>
        </button>
        <div class="nav-section-heading"><p class="nav-label">GROUPS <span>${state.rooms.length}</span></p><div class="nav-section-actions"><button class="icon-button small" data-action="join" aria-label="Join a group" title="Join a group">${icon("users", 16)}</button><button class="icon-button small" data-action="create" aria-label="Create a group" title="Create a group">${icon("plus", 17)}</button></div></div>
        <div class="room-list">${roomList()}</div>
        ${joinRequests()}
      </nav>
      <div class="sidebar-bottom">
        <div class="device-card">
          <div class="avatar">${escapeHtml(initials(name) || "D")}</div>
          <div class="device-details"><strong>${escapeHtml(name)}</strong><span>My device</span></div>
          <div class="sidebar-actions">
            ${themeToggle(false, true)}
            <button class="icon-button small" data-action="device-name-settings" aria-label="Device name settings" title="Device name settings">${icon("settings", 16)}</button>
          </div>
        </div>
        <p class="sidebar-footnote">LAN messages sync when group members are online.</p>
      </div>
    </aside>
  `;
}

function homeContent(): string {
  const messages = state.messages.filter((message) => message.groupId === "self");
  return `
    <section class="content-panel">
      <header class="topbar">
        <div><p class="eyebrow">PERSONAL SPACE</p><h1>My messages</h1></div>
        <div class="topbar-actions"><span class="local-badge">${icon("lock", 14)} Only on this device</span>${themeToggle(false, true, "mobile-theme-toggle")}</div>
      </header>
      <div class="home-scroll">
        <section class="welcome-card">
          <div class="welcome-copy">
            <span class="welcome-kicker">C-LAN · LOCAL NETWORK</span>
            <h2>Your private space<br /><span>for nearby devices.</span></h2>
            <p>Save a message for yourself or connect with devices on your local network.</p>
            <div class="welcome-actions">
              <button class="button button-primary" data-action="create">${icon("plus", 17)} Create a group</button>
              <button class="button button-secondary" data-action="join">${icon("users", 17)} Join a group</button>
            </div>
          </div>
        </section>
        ${
          messages.length
            ? `            <section class="notes-section"><div class="section-heading"><div><p class="eyebrow">YOUR NOTES</p><h2>Saved messages</h2></div></div>${messageList(messages, true)}</section>`
            : ""
        }
        ${
            state.nearbyGroups.length
              ? `<section class="notes-section"><div class="section-heading"><div><p class="eyebrow">ON YOUR NETWORK</p><h2>Nearby groups</h2></div></div><div class="nearby-list">${state.nearbyGroups
                  .map(
                    (group) => `<article class="nearby-group"><div><strong>${escapeHtml(group.name)}</strong><span>${escapeHtml(group.hosts.join(", "))}</span></div><button class="button button-secondary" data-action="join-nearby" data-group-id="${escapeHtml(group.id)}">Request to join</button></article>`,
                  )
                  .join("")}</div></section>`
              : ""
        }
        <div class="preview-notice">${icon("lock", 16)} <span>Invite codes authorize group membership. Nearby groups are visible to devices on this network.</span></div>
      </div>
      ${composer("self", "Write a note to yourself...")}
    </section>
  `;
}

function messageList(messages: Message[], selfChat = false): string {
  if (!messages.length) {
    return `
      <div class="empty-chat">
        <div class="empty-chat-icon">${icon(selfChat ? "message" : "users", 23)}</div>
        <h3>${selfChat ? "A note for later?" : "Your group starts here."}</h3>
        <p>${selfChat ? "Write something to yourself. It stays saved on this device." : "Share this invite code with people on your local network."}</p>
      </div>
    `;
  }
  return `
    <div class="message-list">
      ${messages
        .map(
          (message) => `
            <article class="message-row">
              <div class="message-avatar">${escapeHtml(initials(message.senderName) || "D")}</div>
              <div class="message-content"><div class="message-meta"><strong>${escapeHtml(message.senderName)}</strong><time>${new Date(message.sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time></div><p>${escapeHtml(message.body)}</p><span class="message-local">${selfChat ? "Saved on this device" : "LAN group message"}</span></div>
            </article>
          `,
        )
        .join("")}
    </div>
  `;
}

function conversationList(messages: Message[], files: FileTransfer[]): string {
  if (!messages.length && !files.length) {
    return messageList([], false);
  }

  const senderNames = new Map(
    messages.map((message) => [message.senderId, message.senderName]),
  );
  const items: ConversationItem[] = [
    ...messages.map((message) => ({
      kind: "message" as const,
      id: message.id,
      sentAt: message.sentAt,
      message,
    })),
    ...files.map((file) => ({
      kind: "file" as const,
      id: file.id,
      sentAt: file.sentAt,
      file,
    })),
  ].sort((first, second) => first.sentAt - second.sentAt || first.id.localeCompare(second.id));

  return `
    <div class="conversation-list">
      ${items
        .map((item) => {
          const isMessage = item.kind === "message";
          const senderId = isMessage ? item.message.senderId : item.file.senderId;
          const isOwn = senderId === state.deviceId;
          const senderName = isMessage
            ? isOwn
              ? "You"
              : item.message.senderName
            : isOwn
              ? "You"
              : senderNames.get(senderId) ?? "Group member";
          const time = new Date(item.sentAt).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          });
          const avatar = isOwn
            ? ""
            : `<div class="message-avatar">${escapeHtml(initials(senderName) || "D")}</div>`;
          const content = isMessage
            ? `<p>${escapeHtml(item.message.body)}</p>`
            : `<div class="chat-file-attachment">
                <span class="chat-file-icon">${icon("paperclip", 17)}</span>
                <div class="chat-file-details">
                  <strong title="${escapeHtml(item.file.relativePath)}">${escapeHtml(item.file.relativePath)}</strong>
                  <span>${formatBytes(item.file.size)} · ${item.file.downloaded ? "On this device" : "Waiting to download"}</span>
                </div>
                ${
                  item.file.downloaded
                    ? `<button class="icon-button small" type="button" data-action="export-file" data-file-id="${escapeHtml(item.file.id)}" data-file-name="${escapeHtml(item.file.relativePath)}" aria-label="Save ${escapeHtml(item.file.name)} to a folder" title="Save a copy">${icon("download", 16)}</button>`
                    : ""
                }
              </div>`;
          return `
            <article class="conversation-row ${isOwn ? "is-own" : "is-other"}">
              ${avatar}
              <div class="conversation-bubble ${isMessage ? "" : "file-bubble"}">
                <div class="message-meta"><strong>${escapeHtml(senderName)}</strong><time>${time}</time></div>
                ${content}
              </div>
            </article>
          `;
        })
        .join("")}
    </div>
  `;
}

function groupContent(room: Group): string {
  const messages = state.messages.filter((message) => message.groupId === room.id);
  const files = state.files.filter((file) => file.groupId === room.id);
  return `
    <section class="content-panel">
      <header class="topbar group-topbar">
        <div class="group-title-wrap"><div class="room-avatar room-avatar-large">${escapeHtml(initials(room.name) || "G")}</div><div><p class="eyebrow">LOCAL GROUP</p><h1>${escapeHtml(room.name)}</h1></div></div>
        <div class="topbar-actions">
          ${themeToggle(false, true, "mobile-theme-toggle")}
          <div class="invite-actions">
            <button class="invite-chip" data-action="copy-code" data-code="${escapeHtml(room.code)}" aria-label="Copy group invite code" title="Copy invite code">${icon("copy", 15)}<strong>${escapeHtml(compactInviteCode(room.code))}</strong></button>
            <button class="icon-button invite-qr-button" data-action="show-invite-qr" data-group-id="${escapeHtml(room.id)}" aria-label="Show group invite QR code" title="Show QR code">${icon("qr", 17)}</button>
            <button class="icon-button invite-qr-button" data-action="scan-join-request" data-group-id="${escapeHtml(room.id)}" aria-label="Scan a join request QR code" title="Scan a join request">${icon("scan", 17)}</button>
          </div>
        </div>
      </header>
      <div class="group-scroll">
        <div class="group-preview-banner">${icon("lock", 15)} <span>Messages and files are encrypted with this group's invite code.</span></div>
        ${conversationList(messages, files)}
      </div>
      ${composer(room.id, "Write a message...")}
    </section>
  `;
}

function composer(roomId: string, placeholder: string): string {
  return `
    <form class="composer" data-room-id="${escapeHtml(roomId)}">
      <div class="composer-input-row"><div class="composer-actions"><button class="icon-button" type="button" data-action="files" aria-label="Share files" title="Share files">${icon("paperclip", 19)}</button><button class="icon-button" type="button" data-action="folders" aria-label="Share folders" title="Share folders">${icon("folder", 19)}</button></div><textarea name="message" rows="1" maxlength="2000" placeholder="${escapeHtml(placeholder)}" aria-label="${escapeHtml(placeholder)}"></textarea><button class="send-button" type="submit" aria-label="Save message">${icon("send", 18)}</button></div>
      <div class="composer-foot"><span>Encrypted local-network chat</span><span>Enter to send</span></div>
    </form>
  `;
}

function dialog(): string {
  if (!modal) return "";
  if (modal === "invite-qr") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal invite-qr-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("qr", 22)}</div>
          <p class="eyebrow">GROUP INVITE</p>
          <h2 id="modal-title">Share invite code</h2>
          <p class="modal-copy">On the other device, choose Join a group, then Scan QR to join ${escapeHtml(inviteQrGroupName)}.</p>
          <img class="invite-qr-image" src="${escapeHtml(inviteQrDataUrl)}" alt="QR code for the ${escapeHtml(inviteQrGroupName)} group invite" />
          <div class="invite-qr-token">${escapeHtml(inviteQrCode)}</div>
          <button class="button button-secondary button-wide" data-action="copy-code" data-code="${escapeHtml(inviteQrCode)}">${icon("copy", 16)} Copy invite code</button>
        </section>
      </div>
    `;
  }
  if (modal === "join-request-qr") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal invite-qr-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("qr", 22)}</div>
          <p class="eyebrow">JOIN REQUEST</p>
          <h2 id="modal-title">Show this to the host</h2>
          <p class="modal-copy">Your request to join ${escapeHtml(joinRequestQrGroupName)} is waiting. The host can open that group and scan this QR code.</p>
          <img class="invite-qr-image" src="${escapeHtml(joinRequestQrDataUrl)}" alt="QR code for the pending ${escapeHtml(joinRequestQrGroupName)} join request" />
          <div class="invite-qr-token">${escapeHtml(joinRequestQrGroupName)}</div>
        </section>
      </div>
    `;
  }
  if (modal === "join-options") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 22)}</div>
          <p class="eyebrow">CONNECT TO A GROUP</p>
          <h2 id="modal-title">Join a group</h2>
          <p class="modal-copy">Choose how you want to join.</p>
          <div class="join-methods">
            <button class="join-method-button" data-action="enter-join-code">${icon("key", 19)}<span><strong>Enter invite code</strong><small>Paste a code shared with you</small></span></button>
            <button class="join-method-button" data-action="scan-group-invite">${icon("scan", 19)}<span><strong>Scan group QR</strong><small>Scan the host's invite code</small></span></button>
            <button class="join-method-button" data-action="show-join-request-options">${icon("qr", 19)}<span><strong>Show join-request QR</strong><small>Ask a nearby group host to scan your request</small></span></button>
          </div>
        </section>
      </div>
    `;
  }
  if (modal === "select-join-group") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 22)}</div>
          <p class="eyebrow">NEARBY GROUPS</p>
          <h2 id="modal-title">Choose a group</h2>
          <p class="modal-copy">Send a join request, then show its QR code to the host.</p>
          ${
            state.nearbyGroups.length
              ? `<div class="nearby-pick-list">${state.nearbyGroups
                  .map(
                    (group) => `<button class="nearby-pick-button" data-action="show-join-request-qr" data-group-id="${escapeHtml(group.id)}"><span><strong>${escapeHtml(group.name)}</strong><small>${escapeHtml(group.hosts.join(", "))}</small></span>${icon("chevron", 16)}</button>`,
                  )
                  .join("")}</div>`
              : `<p class="empty-nearby-note">No nearby groups detected. Use an invite code or scan the group's invite QR instead.</p>`
          }
        </section>
      </div>
    `;
  }
  if (modal === "scan-join" || modal === "scan-request") {
    const isJoinRequest = modal === "scan-request";
    const groupName = state.rooms.find((room) => room.id === scanGroupId)?.name ?? "this group";
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal scanner-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("scan", 22)}</div>
          <p class="eyebrow">${isJoinRequest ? "GROUP APPROVAL" : "JOIN A GROUP"}</p>
          <h2 id="modal-title">${isJoinRequest ? "Scan a join request" : "Scan group invite"}</h2>
          <p class="modal-copy">${isJoinRequest ? `Scan the QR shown by the device requesting to join ${escapeHtml(groupName)}.` : "Point your camera at a C-LAN group invite QR code."}</p>
          <div class="qr-camera-frame"><video id="qr-camera" class="qr-camera-video" autoplay muted playsinline></video></div>
          <p class="scan-hint">Camera access is used only to scan the QR code.</p>
        </section>
      </div>
    `;
  }
  if (modal === "device-name") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("settings", 22)}</div>
          <p class="eyebrow">DEVICE SETTINGS</p>
          <h2 id="modal-title">Device name</h2>
          <p class="modal-copy">This name is shown to people on your local network.</p>
          <form id="device-name-settings-form">
            <label for="device-name-setting">Device name</label>
            <input id="device-name-setting" name="name" maxlength="32" value="${escapeHtml(state.profile?.name ?? "")}" required autofocus />
            <button class="button button-primary button-wide" type="submit">Save name ${icon("check", 17)}</button>
          </form>
        </section>
      </div>
    `;
  }
  if (modal === "join") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 22)}</div>
          <p class="eyebrow">YOU'RE INVITED</p>
          <h2 id="modal-title">Join a group</h2>
          <p class="modal-copy">Paste the invite code shared with you.</p>
          <form id="group-form" data-mode="join">
            <label for="group-code">Invite code</label>
            <input id="group-code" name="code" maxlength="32" placeholder="Paste the 32-character code" autocapitalize="characters" required />
            <div class="modal-warning">${icon("lock", 15)} Devices must be on the same local network. A group member must be online to join.</div>
            <button class="button button-primary button-wide" type="submit">Join group ${icon("users", 17)}</button>
          </form>
        </section>
      </div>
    `;
  }
  const isCreate = modal === "create";
  return `
    <div class="modal-backdrop" data-action="dismiss-modal">
      <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
        <div class="modal-icon">${icon(isCreate ? "plus" : "users", 22)}</div>
        <p class="eyebrow">${isCreate ? "START A NEW GROUP" : "YOU'RE INVITED"}</p>
        <h2 id="modal-title">${isCreate ? "Create a group" : "Join a group"}</h2>
        <p class="modal-copy">${isCreate ? "Give your group a name. You'll get a code to share." : "Paste the invite code shared with you."}</p>
        <form id="group-form" data-mode="${modal}">
          ${
            isCreate
              ? `<label for="group-name">Group name</label><input id="group-name" name="name" maxlength="48" placeholder="e.g. Weekend project" required />`
              : `<label for="group-code">Invite code</label><input id="group-code" name="code" maxlength="32" placeholder="Paste the 32-character code" autocapitalize="characters" required />`
          }
          <div class="modal-warning">${icon("lock", 15)} Devices must be on the same local network. A group member must be online to join.</div>
          <button class="button button-primary button-wide" type="submit">${isCreate ? "Create group" : "Join group"} ${icon(isCreate ? "plus" : "users", 17)}</button>
        </form>
      </section>
    </div>
  `;
}

function render(): void {
  stopQrScanner();
  if (!state.profile) {
    appRoot.innerHTML = `${setupView()}${toastMessage ? `<div class="toast" role="status">${escapeHtml(toastMessage)}</div>` : ""}`;
    return;
  }

  const room = state.rooms.find((item) => item.id === state.activeRoomId);
  appRoot.innerHTML = `
    <div class="app-shell ${sidebarCollapsed ? "is-sidebar-collapsed" : ""}">
      ${sidebar()}
      ${room ? groupContent(room) : homeContent()}
      ${dialog()}
      ${toastMessage ? `<div class="toast" role="status">${escapeHtml(toastMessage)}</div>` : ""}
    </div>
  `;
  if (modal === "scan-join" || modal === "scan-request") {
    void startQrScanner();
  }
}

appRoot.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (!target) return;

  const action = target.dataset.action;
  if (action === "toggle-sidebar") {
    sidebarCollapsed = !sidebarCollapsed;
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarCollapsed));
    } catch (error) {
      console.error("Could not save the C-LAN sidebar preference.", error);
      showToast("Sidebar changed, but couldn't save your preference.");
      return;
    }
    render();
    return;
  }
  if (action === "toggle-theme") {
    toggleTheme();
    return;
  }
  if (action === "create") {
    modal = "create";
    render();
    appRoot.querySelector<HTMLInputElement>("#group-name")?.focus();
    return;
  }
  if (action === "join") {
    modal = "join-options";
    render();
    return;
  }
  if (action === "enter-join-code") {
    modal = "join";
    render();
    appRoot.querySelector<HTMLInputElement>("#group-code")?.focus();
    return;
  }
  if (action === "scan-group-invite") {
    scanGroupId = null;
    modal = "scan-join";
    render();
    return;
  }
  if (action === "show-join-request-options") {
    modal = "select-join-group";
    render();
    return;
  }
  if (action === "scan-join-request" && target.dataset.groupId) {
    scanGroupId = target.dataset.groupId;
    modal = "scan-request";
    render();
    return;
  }
  if (action === "show-join-request-qr" && target.dataset.groupId) {
    const group = state.nearbyGroups.find((item) => item.id === target.dataset.groupId);
    if (!group) {
      showToast("That nearby group is no longer available.");
      return;
    }
    void (async () => {
      try {
        const requestId = await invokeBackend<string>("request_group_join", {
          groupId: group.id,
        });
        const payload: JoinRequestQr = {
          type: "c-lan-join-request",
          version: 1,
          groupId: group.id,
          requestId,
        };
        try {
          joinRequestQrDataUrl = await QRCode.toDataURL(JSON.stringify(payload), {
            errorCorrectionLevel: "M",
            margin: 1,
            width: 240,
            color: { dark: "#111613", light: "#ffffff" },
          });
        } catch (error) {
          console.error("Could not generate the join-request QR code.", error);
          modal = null;
          showToast(
            "Join request sent, but its QR couldn't be generated. The host can approve it from the pending requests.",
          );
          return;
        }
        joinRequestQrGroupName = group.name;
        modal = "join-request-qr";
        render();
      } catch (error) {
        showToast(errorText(error));
      }
    })();
    return;
  }
  if (action === "device-name-settings") {
    modal = "device-name";
    render();
    const field = appRoot.querySelector<HTMLInputElement>("#device-name-setting");
    field?.focus();
    field?.select();
    return;
  }
  if (action === "join-nearby") {
    const groupId = target.dataset.groupId;
    if (!groupId) return;
    void invokeBackend<string>("request_group_join", { groupId })
      .then(() => showToast("Join request sent. Waiting for host approval."))
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (
    (action === "approve-join" || action === "reject-join") &&
    target.dataset.requestId
  ) {
    const command =
      action === "approve-join" ? "approve_join_request" : "reject_join_request";
    void invokeBackend<void>(command, { requestId: target.dataset.requestId })
      .then(async () => {
        await refreshSnapshot();
        showToast(action === "approve-join" ? "Join request approved." : "Join request declined.");
      })
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (action === "show-invite-qr" && target.dataset.groupId) {
    const room = state.rooms.find((group) => group.id === target.dataset.groupId);
    if (!room) {
      showToast("That group invite is no longer available.");
      return;
    }
    void (async () => {
      try {
        inviteQrDataUrl = await QRCode.toDataURL(room.code, {
          errorCorrectionLevel: "M",
          margin: 1,
          width: 240,
          color: { dark: "#111613", light: "#ffffff" },
        });
        inviteQrCode = room.code;
        inviteQrGroupName = room.name;
        modal = "invite-qr";
        render();
      } catch (error) {
        console.error("Could not generate the group invite QR code.", error);
        showToast("Couldn't generate the QR code. You can still copy the invite code.");
      }
    })();
    return;
  }
  if (action === "close-modal") {
    modal = null;
    scanGroupId = null;
    render();
    return;
  }
  if (action === "dismiss-modal" && event.target === target) {
    modal = null;
    scanGroupId = null;
    render();
    return;
  }
  if (action === "open-home") {
    state.activeRoomId = null;
    render();
    return;
  }
  if (action === "open-room" && target.dataset.roomId) {
    state.activeRoomId = target.dataset.roomId;
    render();
    return;
  }
  if (action === "export-file" && target.dataset.fileId) {
    void (async () => {
      try {
        const destination = await save({
          defaultPath: target.dataset.fileName?.split(/[\\/]/).pop() ?? "shared-file",
          title: "Save shared file",
        });
        if (!destination) return;
        await invokeBackend<void>("export_file", {
          fileId: target.dataset.fileId,
          destination,
        });
        showToast("File saved.");
      } catch (error) {
        console.error("Could not save the shared file.", error);
        showToast(errorText(error));
      }
    })();
    return;
  }
  if ((action === "files" || action === "folders") && target.closest(".composer")) {
    const form = target.closest<HTMLFormElement>(".composer");
    const groupId = form?.dataset.roomId;
    if (!groupId || groupId === "self") {
      showToast("Create or join a group before sharing files.");
      return;
    }
    void (async () => {
      try {
        const selection = await open({
          directory: action === "folders",
          multiple: true,
          title: action === "folders" ? "Choose folders to share" : "Choose files to share",
        });
        if (!selection) return;
        const paths = Array.isArray(selection) ? selection : [selection];
        await invokeBackend<FileTransfer[]>("share_files", { groupId, paths });
        await refreshSnapshot();
        showToast("File sharing started.");
      } catch (error) {
        console.error("Could not share the selected files.", error);
        showToast(errorText(error));
      }
    })();
    return;
  }
  if (action === "copy-code" && target.dataset.code) {
    if (!navigator.clipboard?.writeText) {
      showToast("Clipboard access is unavailable. Select and copy the code manually.");
      return;
    }
    navigator.clipboard
      .writeText(target.dataset.code)
      .then(() => showToast("Invite code copied."))
      .catch((error: unknown) => {
        console.error("Could not copy the invite code.", error);
        showToast("Couldn't copy the code. Select and copy it manually.");
      });
  }
});

appRoot.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const data = new FormData(form);

  if (form.id === "profile-form") {
    const name = String(data.get("name") ?? "").trim();
    if (!name) return;
    try {
      await invokeBackend<Profile>("save_profile", { name });
      await refreshSnapshot();
    } catch (error) {
      console.error("Could not save this device profile.", error);
      showToast(errorText(error));
    }
    return;
  }

  if (form.id === "device-name-settings-form") {
    const name = String(data.get("name") ?? "").trim();
    if (!name) return;
    try {
      state.profile = await invokeBackend<Profile>("save_profile", { name });
      modal = null;
      render();
      showToast("Device name updated.");
    } catch (error) {
      console.error("Could not save this device name.", error);
      showToast(errorText(error));
    }
    return;
  }

  if (form.id === "group-form") {
    const mode = form.dataset.mode;
    const raw = String(data.get(mode === "create" ? "name" : "code") ?? "").trim();
    if (!raw) return;
    try {
      const room =
        mode === "create"
          ? await invokeBackend<Group>("create_group", { name: raw })
          : await invokeBackend<Group>("join_group", { code: raw });
      state.activeRoomId = room.id;
      modal = null;
      await refreshSnapshot();
      showToast(
        mode === "create"
          ? `Group created. Invite code: ${room.code}`
          : `Joined ${room.name}.`,
      );
    } catch (error) {
      showToast(errorText(error));
    }
    return;
  }

  if (form.classList.contains("composer")) {
    const body = String(data.get("message") ?? "").trim();
    if (!body) return;
    const roomId = form.dataset.roomId;
    if (!roomId) return;
    try {
      if (roomId === "self") {
        await invokeBackend<Message>("save_note", { body });
      } else {
        await invokeBackend<Message>("send_message", { groupId: roomId, body });
      }
      await refreshSnapshot();
      appRoot.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
    } catch (error) {
      showToast(errorText(error));
    }
  }
});

appRoot.addEventListener("keydown", (event) => {
  if (
    event.target instanceof HTMLTextAreaElement &&
    event.key === "Enter" &&
    !event.shiftKey
  ) {
    event.preventDefault();
    event.target.form?.requestSubmit();
  }
});

async function initialize(): Promise<void> {
  try {
    await listen("clan_updated", () => {
      void refreshSnapshot().catch((error: unknown) => {
        console.error("Could not refresh C-LAN data.", error);
        showToast(errorText(error));
      });
    });
    await listen<string>("clan_join_result", (event) => {
      showToast(event.payload);
    });
    await refreshSnapshot();
  } catch (error) {
    console.error(`Could not connect to ${APP_NAME}.`, error);
    appRoot.innerHTML = `
      <main class="fatal-state">
        <div class="brand-mark">${brandLogo(28)}</div>
        <h1>Could not start ${APP_NAME}</h1>
        <p>${escapeHtml(errorText(error))}</p>
      </main>
    `;
  }
}

function hasNativeRuntime(): boolean {
  if (!isTauri()) return false;
  const internals: unknown = Reflect.get(window, "__TAURI_INTERNALS__");
  return (
    typeof internals === "object" &&
    internals !== null &&
    typeof Reflect.get(internals, "transformCallback") === "function"
  );
}

if (hasNativeRuntime()) {
  void initialize();
} else {
  appRoot.innerHTML = `
    <main class="fatal-state">
      <div class="brand-mark">${brandLogo(28)}</div>
      <h1>Open C-LAN as a desktop app</h1>
      <p>The browser preview cannot access C-LAN's native LAN service. Launch the installed app, or run <code>npm run tauri dev</code> from the project folder.</p>
    </main>
  `;
}
