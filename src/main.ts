import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Image as TauriImage } from "@tauri-apps/api/image";
import { open, save } from "@tauri-apps/plugin-dialog";
import { writeText, readText, readImage, writeImage } from "@tauri-apps/plugin-clipboard-manager";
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
  ownerDeviceId: string | null;
  ownerPublicKey: string | null;
  ownerSignature: string | null;
};

type Message = {
  id: string;
  groupId: string;
  senderId: string;
  senderName: string;
  body: string;
  sentAt: number;
  saved?: boolean;
  deliveredTo?: string[];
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

type SearchResult = {
  itemId: string;
  groupId: string;
  groupName: string;
  sentAt: number;
  kind: "message" | "file";
  title: string;
  detail: string;
};

type NearbyGroup = {
  id: string;
  name: string;
  hosts: string[];
};

type PeerDiagnostics = {
  deviceId: string;
  name: string;
  address: string;
  lastSeenSecondsAgo: number;
  groups: number;
};

type NetworkDiagnostics = {
  tcpListening: boolean;
  udpBound: boolean;
  lastBeaconSent: number | null;
  lastBeaconReceived: number | null;
  lastError: string | null;
  errorCount: number;
  lastScanAt: number | null;
  lastScanTargets: number;
  peers: PeerDiagnostics[];
};

type TransferProgress = {
  id: string;
  name: string;
  direction: string;
  transferred: number;
  total: number;
  status: string;
};

type PendingJoinRequest = {
  requestId: string;
  groupId: string;
  deviceId: string;
  deviceName: string;
};

type OnlineMember = {
  groupId: string;
  deviceId: string;
  name: string;
  isLocal: boolean;
};

type ClipboardEntry = {
  id: string;
  kind: string;
  text: string | null;
  image: string | null;
  imagePath?: string | null;
  pinned?: boolean;
  createdAt: number;
  groupId?: string | null;
};

type Snapshot = {
  deviceId: string;
  profile: Profile | null;
  groups: Group[];
  messages: Message[];
  files: FileTransfer[];
  nearbyGroups: NearbyGroup[];
  pendingJoinRequests: PendingJoinRequest[];
  onlineMembers: OnlineMember[];
  onlinePeers: number;
  diagnostics: NetworkDiagnostics;
  transfers: TransferProgress[];
};

type AppState = {
  profile: Profile | null;
  rooms: Group[];
  messages: Message[];
  files: FileTransfer[];
  nearbyGroups: NearbyGroup[];
  pendingJoinRequests: PendingJoinRequest[];
  onlineMembers: OnlineMember[];
  onlinePeers: number;
  diagnostics: NetworkDiagnostics;
  transfers: TransferProgress[];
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
  onlineMembers: [],
  onlinePeers: 0,
  diagnostics: {
    tcpListening: false,
    udpBound: false,
    lastBeaconSent: null,
    lastBeaconReceived: null,
    lastError: null,
    errorCount: 0,
    lastScanAt: null,
    lastScanTargets: 0,
    peers: [],
  },
  transfers: [],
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
  | "search"
  | "members"
  | "group-settings"
  | "confirm-delete-group"
  | "invite-qr"
  | "join-request-qr"
  | "connect-ip"
  | "join-by-ip"
  | "network"
  | "onboarding"
  | "share-clipboard"
  | "preview"
  | null = null;

try {
  if (localStorage.getItem("clan.onboarded.v1") !== "true") {
    modal = "onboarding";
  }
} catch {
  // Storage may be unavailable; onboarding can be opened from the sidebar.
}
let personalView: "messages" | "clipboard" | "saved" = "messages";
let inviteQrCode = "";
let inviteQrDataUrl = "";
let inviteQrGroupName = "";
let joinRequestQrDataUrl = "";
let joinRequestQrGroupName = "";
let previewUrl = "";
let previewName = "";
let previewMime = "";
let scanGroupId: string | null = null;
let qrScanner: QrScanner | null = null;
let qrScanHandling = false;
let toastMessage = "";
let toastTimer = 0;
let searchQuery = "";
let searchGroupId: string | null = null;
let searchResults: SearchResult[] = [];
let searchTimer = 0;
let memberDialogGroupId: string | null = null;
let groupSettingsGroupId: string | null = null;
let deleteGroupId: string | null = null;
let clipboardEntries: ClipboardEntry[] = [];
const clipboardImageCache = new Map<string, string>();
let clipboardVisibleCount = 40;
let clipboardShareId: string | null = null;
let clipboardQuery = "";
const olderMessagesLoadedExhausted = new Set<string>();

let lastSnapshotSignature = "";
let snapshotRefreshTimer = 0;

function snapshotSignature(snapshot: Snapshot): string {
  try {
    return JSON.stringify(snapshot);
  } catch {
    // If serialization fails, fall through and always process the snapshot.
    return "";
  }
}

function applySnapshot(snapshot: Snapshot): void {
  // Skip redundant re-renders when the backend reports an unchanged snapshot.
  // Beacon refreshes and sync callbacks can fire repeatedly with identical data;
  // re-rendering the whole app each time wastes JS heap and triggers GC churn.
  const signature = snapshotSignature(snapshot);
  if (signature !== "" && signature === lastSnapshotSignature) {
    return;
  }
  lastSnapshotSignature = signature;
  state.profile = snapshot.profile;
  state.rooms = snapshot.groups;
  state.messages = snapshot.messages;
  state.files = snapshot.files;
  state.nearbyGroups = snapshot.nearbyGroups;
  state.pendingJoinRequests = snapshot.pendingJoinRequests;
  state.onlineMembers = snapshot.onlineMembers;
  state.onlinePeers = snapshot.onlinePeers;
  state.diagnostics = snapshot.diagnostics;
  state.transfers = snapshot.transfers;
  state.deviceId = snapshot.deviceId;
  if (
    (modal === "group-settings" && !state.rooms.some((room) => room.id === groupSettingsGroupId)) ||
    (modal === "confirm-delete-group" && !state.rooms.some((room) => room.id === deleteGroupId)) ||
    (modal === "members" && !state.rooms.some((room) => room.id === memberDialogGroupId)) ||
    (modal === "scan-request" && !state.rooms.some((room) => room.id === scanGroupId))
  ) {
    modal = null;
    groupSettingsGroupId = null;
    deleteGroupId = null;
    memberDialogGroupId = null;
    scanGroupId = null;
  }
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

let lastSeenClipboardText: string | null = null;
let lastSeenClipboardImageSig: string | null = null;
let clipboardPollTimer = 0;
let clipboardPollTick = 0;

function clipboardImageSignature(rgba: Uint8Array, width: number, height: number): string {
  let hash = 2166136261;
  const step = Math.max(1, Math.floor(rgba.length / 4096));
  for (let index = 0; index < rgba.length; index += step) {
    hash ^= rgba[index];
    hash = Math.imul(hash, 16777619);
  }
  return `${width}x${height}:${rgba.length}:${hash >>> 0}`;
}

async function loadOlderMessages(groupId: string): Promise<void> {
  const list = state.messages
    .filter((message) => message.groupId === groupId)
    .sort((a, b) => a.sentAt - b.sentAt || a.id.localeCompare(b.id));
  const first = list[0];
  if (!first) {
    olderMessagesLoadedExhausted.add(groupId);
    return;
  }
  const older = await invokeBackend<Message[]>("get_older_messages", {
    groupId,
    beforeSentAt: first.sentAt,
    beforeId: first.id,
    limit: 100,
  });
  if (!older.length) {
    olderMessagesLoadedExhausted.add(groupId);
    return;
  }
  const known = new Set(state.messages.map((message) => message.id));
  for (const message of older) {
    if (!known.has(message.id)) state.messages.push(message);
  }
  state.messages.sort((a, b) => a.sentAt - b.sentAt || a.id.localeCompare(b.id));
  if (older.length < 100) olderMessagesLoadedExhausted.add(groupId);
}

async function refreshClipboardEntries(): Promise<void> {
  const entries = await invokeBackend<ClipboardEntry[]>("get_clipboard_entries");
  for (const entry of entries) {
    if (entry.kind === "image" && !entry.image) {
      const cached = clipboardImageCache.get(entry.id);
      if (cached) entry.image = cached;
    }
  }
  clipboardEntries = entries;
}

async function loadVisibleClipboardImages(): Promise<void> {
  const visible = clipboardEntries.slice(-clipboardVisibleCount);
  const missing = visible.filter((entry) => entry.kind === "image" && !entry.image && entry.imagePath);
  if (!missing.length) return;
  await Promise.all(missing.map(async (entry) => {
    try {
      const dataUrl = await invokeBackend<string>("get_clipboard_image", { id: entry.id });
      clipboardImageCache.set(entry.id, dataUrl);
      entry.image = dataUrl;
    } catch (error) {
      console.error("Could not load clipboard image.", error);
    }
  }));
  // Drop cached image data URLs that fell outside the visible window so the
  // in-memory cache cannot grow without bound between sessions of scrolling.
  const visibleIds = new Set(visible.map((entry) => entry.id));
  for (const cachedId of Array.from(clipboardImageCache.keys())) {
    const entry = clipboardEntries.find((item) => item.id === cachedId);
    if (!entry || entry.pinned || visibleIds.has(cachedId)) continue;
    clipboardImageCache.delete(cachedId);
  }
  render();
}

function stopClipboardPolling(): void {
  if (clipboardPollTimer) {
    window.clearInterval(clipboardPollTimer);
    clipboardPollTimer = 0;
  }
}

function startClipboardPolling(): void {
  stopClipboardPolling();
  clipboardPollTick = 0;
  clipboardPollTimer = window.setInterval(() => {
    if (personalView !== "clipboard" || state.activeRoomId !== null || modal !== null) return;
    clipboardPollTick += 1;
    const textOnly = clipboardPollTick % 6 !== 0;
    void captureMyClipboard({ silent: true, textOnly })
      .then(async (saved) => {
        if (saved) {
          await loadVisibleClipboardImages();
          render();
        }
      })
      .catch((error: unknown) => {
        console.error("Could not poll the system clipboard.", error);
      });
  }, 1500);
}

async function saveClipboardText(text: string): Promise<boolean> {
  const existing = clipboardEntries.find((entry) => entry.kind === "text" && entry.text === text);
  if (existing) return false;
  await invokeBackend<ClipboardEntry>("save_clipboard_entry", { kind: "text", text, image: null });
  await refreshClipboardEntries();
  return true;
}

async function saveClipboardImage(dataUrl: string): Promise<boolean> {
  const existing = clipboardEntries.find((entry) => entry.kind === "image" && entry.image === dataUrl);
  if (existing) return false;
  await invokeBackend<ClipboardEntry>("save_clipboard_entry", { kind: "image", text: null, image: dataUrl });
  await refreshClipboardEntries();
  return true;
}

async function rgbaToDataUrl(rgba: Uint8Array, width: number, height: number): Promise<string> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return "";
  context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  return canvas.toDataURL("image/png");
}

async function dataUrlToRgba(dataUrl: string): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image();
    element.onload = () => resolve(element);
    element.onerror = () => reject(new Error("Could not read the saved clipboard image."));
    element.src = dataUrl;
  });
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not prepare the clipboard image.");
  }
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height).data;
  return { rgba: new Uint8Array(pixels), width: image.width, height: image.height };
}

async function captureMyClipboard(
  options: { silent?: boolean; textOnly?: boolean } = {},
): Promise<boolean> {
  const silent = options.silent === true;
  const textOnly = options.textOnly === true;
  try {
    const text = await readText();
    if (text) {
      const unchanged = text === lastSeenClipboardText;
      lastSeenClipboardText = text;
      if (silent && unchanged) {
        return false;
      }
      const saved = await saveClipboardText(text);
      if (!silent) {
        showToast(saved ? "Clipboard text saved." : "That text is already in your clipboard.");
      }
      return saved;
    }
    lastSeenClipboardText = "";
  } catch (error) {
    console.error("Could not read the device clipboard text.", error);
    if (!silent) {
      showToast("Couldn't read the system clipboard text.");
      return false;
    }
  }

  if (textOnly) {
    return false;
  }

  try {
    const image = await readImage();
    const rgba = await image.rgba();
    const size = await image.size();
    const signature = clipboardImageSignature(rgba, size.width, size.height);
    const unchanged = signature === lastSeenClipboardImageSig;
    lastSeenClipboardImageSig = signature;
    if (silent && unchanged) {
      return false;
    }
    const dataUrl = await rgbaToDataUrl(rgba, size.width, size.height);
    if (dataUrl) {
      const saved = await saveClipboardImage(dataUrl);
      if (!silent) {
        showToast(saved ? "Clipboard image saved." : "That image is already in your clipboard.");
      }
      return saved;
    }
  } catch (error) {
    console.error("Could not read the device clipboard image.", error);
    if (!silent) {
      showToast("Couldn't read the system clipboard image.");
      return false;
    }
  }

  if (!silent) {
    showToast("No text or image found in the system clipboard.");
  }
  return false;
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
    clipboard: '<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M9 12h6m-6 4h6"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>',
    chevron: '<path d="m9 18 6-6-6-6"/>',
    message: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2m-11 0 1 14h10l1-14M10 11v5m4-5v5"/>',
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

function mobileNav(): string {
  return `
    <nav class="mobile-nav" aria-label="Mobile navigation">
      <div class="mobile-room-strip">
        ${
          state.rooms.length
            ? state.rooms
                .map(
                  (room) => `<button class="mobile-room-chip ${state.activeRoomId === room.id ? "is-active" : ""}" data-action="open-room" data-room-id="${escapeHtml(room.id)}">${escapeHtml(room.name)}</button>`,
                )
                .join("")
            : `<button class="mobile-room-chip is-active" data-action="open-home">My messages</button>`
        }
      </div>
      <div class="mobile-nav-actions">
        <button class="mobile-nav-button ${state.activeRoomId === null && personalView === "messages" ? "is-active" : ""}" data-action="open-home" aria-label="My messages">${icon("home")}<span>Home</span></button>
        <button class="mobile-nav-button ${state.activeRoomId === null && personalView === "clipboard" ? "is-active" : ""}" data-action="open-my-clipboard" aria-label="My clipboard">${icon("clipboard")}<span>Clipboard</span></button>
        <button class="mobile-nav-button" data-action="scan-network" aria-label="Scan nearby network">${icon("scan")}<span>Scan</span></button>
        <button class="mobile-nav-button" data-action="join" aria-label="Join a group">${icon("users")}<span>Join</span></button>
        <button class="mobile-nav-button" data-action="open-network" aria-label="Network diagnostics">${icon("monitor")}<span>Network</span></button>
      </div>
    </nav>
  `;
}

function searchButton(groupId?: string): string {
  if (groupId) {
    return `<button class="icon-button search-button" data-action="open-group-search" data-group-id="${escapeHtml(groupId)}" aria-label="Search messages and files in this group" title="Search this group">${icon("search", 17)}</button>`;
  }
  return `<button class="icon-button search-button" data-action="open-search" aria-label="Search messages and files" title="Search messages and files">${icon("search", 17)}</button>`;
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
      <button class="network-pill" data-action="open-network" aria-label="Open network diagnostics" title="Network diagnostics"><span class="status-dot"></span><span>${state.onlinePeers} ${state.onlinePeers === 1 ? "PEER" : "PEERS"} ONLINE</span></button>
      <div class="sidebar-menu-heading">Menu</div>
      <nav class="navigation" aria-label="Main navigation">
        <button class="nav-link ${state.activeRoomId === null && personalView === "messages" ? "is-active" : ""}" data-action="open-home" aria-label="My messages" title="My messages">
          ${icon("home")}<span>My messages</span>
        </button>
        <button class="nav-link ${personalView === "clipboard" ? "is-active" : ""}" data-action="open-my-clipboard" aria-label="My clipboard" title="My clipboard">
          ${icon("clipboard", 17)}<span>My clipboard</span>
        </button>
        <button class="nav-link ${state.activeRoomId === null && personalView === "saved" ? "is-active" : ""}" data-action="open-saved" aria-label="Saved items" title="Saved items">
          ${icon("check", 17)}<span>Saved items</span>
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
        <div class="topbar-actions"><span class="local-badge">${icon("lock", 14)} Only on this device</span>${searchButton()}${themeToggle(false, true, "mobile-theme-toggle")}</div>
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
              <button class="button button-secondary" data-action="scan-network">${icon("scan", 17)} Scan network</button>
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

function savedContent(): string {
  const saved = state.messages.filter((message) => message.saved).sort((a, b) => b.sentAt - a.sentAt);
  return `
    <section class="content-panel">
      <header class="topbar">
        <div><p class="eyebrow">PERSONAL SPACE</p><h1>Saved items</h1></div>
        <div class="topbar-actions"><span class="local-badge">${icon("lock", 14)} Only on this device</span>${themeToggle(false, true, "mobile-theme-toggle")}</div>
      </header>
      <div class="home-scroll">
        ${saved.length ? `<div class="message-list">${saved.map((message) => `
          <article class="message-row" data-item-id="${escapeHtml(message.id)}">
            <div class="message-avatar">${escapeHtml(initials(message.senderName) || "D")}</div>
            <div class="message-content"><div class="message-meta"><strong>${escapeHtml(message.senderName)}</strong><time>${new Date(message.sentAt).toLocaleString()}</time><button class="icon-button small" data-action="toggle-saved-message" data-message-id="${escapeHtml(message.id)}" aria-label="Unsave message" title="Unsave">★</button><button class="icon-button small message-copy-button" data-action="copy-message" data-message-id="${escapeHtml(message.id)}" aria-label="Copy message" title="Copy message">${icon("copy", 13)}</button></div><p>${escapeHtml(message.body)}</p><span class="message-local">Saved message</span></div>
          </article>`).join("")}</div>` : `<div class="empty-chat"><div class="empty-chat-icon">${icon("check", 23)}</div><h3>No saved items</h3><p>Save messages to find them here quickly.</p></div>`}
      </div>
    </section>
  `;
}

function clipboardContent(): string {
  return `
    <section class="content-panel">
      <header class="topbar">
        <div><p class="eyebrow">PERSONAL SPACE</p><h1>My clipboard</h1></div>
        <div class="topbar-actions"><span class="local-badge">${icon("lock", 14)} Only on this device</span><button class="icon-button" data-action="capture-clipboard" aria-label="Import from system clipboard" title="Import from system clipboard">${icon("clipboard", 16)}</button><button class="button button-secondary" data-action="clear-clipboard-entries">${icon("trash", 15)} Clear</button>${themeToggle(false, true, "mobile-theme-toggle")}</div>
      </header>
      <div class="home-scroll">
        <div class="clipboard-toolbar"><input id="clipboard-search" class="clipboard-search-input" type="search" placeholder="Search clipboard..." value="${escapeHtml(clipboardQuery)}" /></div>
        ${clipboardEntriesMarkup()}
      </div>
    </section>
  `;
}

function clipboardEntryRowMarkup(entry: ClipboardEntry): string {
  const label = entry.kind === "image" ? "Clipboard image" : (entry.text ?? "Clipboard item");
  const preview = entry.kind === "image" ? "" : (entry.text ?? "");
  const avatarSource = entry.kind === "image" ? "" : (entry.text ?? "").trim().split(/\s+/)[0] ?? "";
  const avatar = entry.kind === "image"
    ? (entry.image
        ? `<img class="clipboard-thumb" src="${escapeHtml(entry.image)}" alt="Clipboard image" loading="lazy" decoding="async" />`
        : `<span>${icon("clipboard", 14)}</span>`)
    : escapeHtml(initials(avatarSource));
  const body = entry.kind === "image"
    ? (entry.image
        ? `<img class="clipboard-image" src="${escapeHtml(entry.image)}" alt="Clipboard image" loading="lazy" decoding="async" />`
        : `<p class="muted-note">Loading image preview...</p>`)
    : `<p>${escapeHtml(preview)}</p>`;
  const groupName = entry.groupId
    ? (state.rooms.find((room) => room.id === entry.groupId)?.name ?? "a group")
    : "";
  const localNote = entry.groupId
    ? `Shared in ${groupName}`
    : entry.kind === "image"
      ? "Image copied to this device"
      : "Copied to this device";
  const pinButton = `<button class="icon-button small" data-action="toggle-clipboard-pin" data-entry-id="${escapeHtml(entry.id)}" aria-label="${entry.pinned ? "Unpin" : "Pin"} clipboard item" title="${entry.pinned ? "Unpin" : "Pin"}">${icon("check", 14)}</button>`;
  const copyButton =
    (entry.kind === "text" && entry.text) || (entry.kind === "image" && (entry.image || entry.imagePath))
      ? `<button class="icon-button small" data-action="copy-clipboard-entry" data-entry-id="${escapeHtml(entry.id)}" aria-label="Copy clipboard item again" title="Copy again">${icon("copy", 14)}</button>`
      : "";
  const shareButton = state.rooms.length
    ? `<button class="icon-button small" data-action="share-clipboard-open" data-entry-id="${escapeHtml(entry.id)}" aria-label="Share clipboard item to a group" title="Send to group">${icon("users", 14)}</button>`
    : "";
  const removeButton = `<button class="icon-button small" data-action="remove-clipboard-entry" data-entry-id="${escapeHtml(entry.id)}" aria-label="Remove clipboard item" title="Remove">${icon("close", 14)}</button>`;
  return `
            <article class="clipboard-row ${entry.pinned ? "is-pinned" : ""}" data-item-id="${escapeHtml(entry.id)}">
              <div class="message-avatar">${avatar}</div>
              <div class="message-content"><div class="message-meta"><strong>${escapeHtml(label)}</strong>${entry.pinned ? '<span class="pinned-badge">Pinned</span>' : ''}<time>${new Date(entry.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time></div>${body}<span class="message-local">${localNote}</span></div>
              <div class="clipboard-row-actions">
                ${pinButton}
                ${copyButton}
                ${shareButton}
                ${removeButton}
              </div>
            </article>`;
}

function clipboardEntriesMarkup(): string {
  const query = clipboardQuery.trim().toLowerCase();
  const filtered = clipboardEntries.filter((entry) => {
    if (!query) return true;
    if (entry.kind === "text") return (entry.text ?? "").toLowerCase().includes(query);
    return "image".includes(query) || (entry.pinned && "pinned".includes(query));
  });
  if (!filtered.length) {
    return `
      <div class="empty-chat">
        <div class="empty-chat-icon">${icon("clipboard", 23)}</div>
        <h3>${query ? "No matching clipboard items" : "Your clipboard is empty"}</h3>
        <p>${query ? "Try a different search." : "Copy something on this device and it will show up here."}</p>
      </div>
    `;
  }
  const visible = filtered.slice(-clipboardVisibleCount);
  const hasMore = filtered.length > visible.length;
  const entries = visible.map((entry) => clipboardEntryRowMarkup(entry));
  return `
    <div class="message-list">
      ${hasMore ? `<button class="button button-secondary load-more-button" data-action="load-more-clipboard">Load older clipboard items</button>` : ""}
      ${entries.join("")}
    </div>
  `;
}

function messageList(messages: Message[], selfChat = false): string {
  const groupId = "self";
  const canLoadOlder = selfChat && messages.length >= 100 && !olderMessagesLoadedExhausted.has(groupId);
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
      ${canLoadOlder ? `<button class="button button-secondary load-more-button" data-action="load-older-messages" data-group-id="self">Load older messages</button>` : ""}
      ${messages
        .map(
          (message) => `
            <article class="message-row" data-item-id="${escapeHtml(message.id)}">
              <div class="message-avatar">${escapeHtml(initials(message.senderName) || "D")}</div>
              <div class="message-content"><div class="message-meta"><strong>${escapeHtml(message.senderName)}</strong><time>${new Date(message.sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time><button class="icon-button small" data-action="toggle-saved-message" data-message-id="${escapeHtml(message.id)}" aria-label="${message.saved ? "Unsave message" : "Save message"}" title="${message.saved ? "Unsave" : "Save"}">${message.saved ? "★" : "☆"}</button><button class="icon-button small message-copy-button" data-action="copy-message" data-message-id="${escapeHtml(message.id)}" aria-label="Copy message" title="Copy message">${icon("copy", 13)}</button></div><p>${escapeHtml(message.body)}</p><span class="message-local">${selfChat ? "Saved on this device" : message.deliveredTo && message.deliveredTo.length ? `Delivered to ${message.deliveredTo.length} peer${message.deliveredTo.length === 1 ? "" : "s"}` : "Sent · waiting for delivery"}</span></div>
            </article>
          `,
        )
        .join("")}
    </div>
  `;
}

function conversationList(messages: Message[], files: FileTransfer[], groupId = ""): string {
  if (!messages.length && !files.length) {
    return messageList([], false);
  }
  const canLoadOlder = groupId && messages.length >= 100 && !olderMessagesLoadedExhausted.has(groupId);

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
      ${canLoadOlder ? `<button class="button button-secondary load-more-button" data-action="load-older-messages" data-group-id="${escapeHtml(groupId)}">Load older messages</button>` : ""}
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
          const canPreview = !isMessage && /\.(png|jpg|jpeg|gif|webp|pdf)$/i.test(item.file.name);
          const progress = !isMessage
            ? state.transfers.find((transfer) => transfer.id === item.file.id)
            : undefined;
          const progressPercent = progress
            ? Math.min(100, Math.round((progress.transferred / Math.max(progress.total, 1)) * 100))
            : 0;
          const content = isMessage
            ? `<p>${escapeHtml(item.message.body)}</p>`
            : `<div class="chat-file-attachment">
                <span class="chat-file-icon">${icon("paperclip", 17)}</span>
                <div class="chat-file-details">
                  <strong title="${escapeHtml(item.file.relativePath)}">${escapeHtml(item.file.relativePath)}</strong>
                  <span>${formatBytes(item.file.size)} · ${progress && progress.status === "active" ? `${progressPercent}% (${progress.direction})` : item.file.downloaded ? "On this device" : "Waiting to download"}</span>
                </div>
                ${progress && progress.status === "active" ? `<div class="transfer-progress"><div class="transfer-progress-bar" style="width:${progressPercent}%"></div></div><button class="icon-button small" type="button" data-action="cancel-transfer" data-transfer-id="${escapeHtml(progress.id)}" aria-label="Cancel transfer" title="Cancel transfer">${icon("close", 14)}</button>` : ""}
                ${progress && progress.status === "failed" ? `<button class="icon-button small" type="button" data-action="retry-transfer" data-transfer-id="${escapeHtml(progress.id)}" aria-label="Retry transfer" title="Retry transfer">${icon("download", 14)}</button>` : ""}
                ${item.file.downloaded && canPreview ? `<button class="icon-button small" type="button" data-action="preview-file" data-file-id="${escapeHtml(item.file.id)}" data-file-name="${escapeHtml(item.file.name)}" aria-label="Preview ${escapeHtml(item.file.name)}" title="Preview">${icon("search", 15)}</button>` : ""}
                ${
                  item.file.downloaded
                    ? `<button class="icon-button small" type="button" data-action="export-file" data-file-id="${escapeHtml(item.file.id)}" data-file-name="${escapeHtml(item.file.relativePath)}" aria-label="Save ${escapeHtml(item.file.name)} to a folder" title="Save a copy">${icon("download", 16)}</button>`
                    : ""
                }
              </div>`;
          const copyButton = isMessage
            ? `<button class="icon-button small" data-action="toggle-saved-message" data-message-id="${escapeHtml(item.message.id)}" aria-label="${item.message.saved ? "Unsave message" : "Save message"}" title="${item.message.saved ? "Unsave" : "Save"}">${item.message.saved ? "★" : "☆"}</button><button class="icon-button small message-copy-button" data-action="copy-message" data-message-id="${escapeHtml(item.message.id)}" aria-label="Copy message" title="Copy message">${icon("copy", 13)}</button>`
            : "";
          return `
            <article class="conversation-row ${isOwn ? "is-own" : "is-other"}" data-item-id="${escapeHtml(item.id)}">
              ${avatar}
              <div class="conversation-bubble ${isMessage ? "" : "file-bubble"}">
                <div class="message-meta"><strong>${escapeHtml(senderName)}</strong><time>${time}</time>${copyButton}</div>
                ${content}
              </div>
            </article>
          `;
        })
        .join("")}
    </div>
  `;
}

function searchResultsMarkup(query: string): string {
  const term = query.trim();
  if (!term) {
    return `<p class="search-empty">${searchGroupId ? "Search messages and shared file names in this group." : "Search across messages and shared file names."}</p>`;
  }
  if (!searchResults.length) {
    return `<p class="search-empty">No messages or files match “${escapeHtml(term)}”.</p>`;
  }

  return `
    <p class="search-result-count">${searchResults.length} ${searchResults.length === 1 ? "result" : "results"}</p>
    <div class="search-result-list">
      ${searchResults
        .map((result) => {
          const time = new Date(result.sentAt).toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          });
          return `<button class="search-result" data-action="open-search-result" data-room-id="${escapeHtml(result.groupId)}" data-item-id="${escapeHtml(result.itemId)}" aria-label="Open ${result.kind} in ${escapeHtml(result.groupName)}">
            <span class="search-result-icon">${icon(result.kind === "message" ? "message" : "paperclip", 17)}</span>
            <span class="search-result-copy"><strong>${escapeHtml(result.title)}</strong><small>${escapeHtml(result.groupName)} · ${escapeHtml(result.detail)} · ${escapeHtml(time)}</small></span>
          </button>`;
        })
        .join("")}
    </div>
  `;
}

function groupContent(room: Group): string {
  const messages = state.messages.filter((message) => message.groupId === room.id);
  const files = state.files.filter((file) => file.groupId === room.id);
  const memberCount = state.onlineMembers.filter((member) => member.groupId === room.id).length;
  return `
    <section class="content-panel">
      <header class="topbar group-topbar">
        <div class="group-title-wrap">
          <div class="room-avatar room-avatar-large">${escapeHtml(initials(room.name) || "G")}</div>
          <div><p class="eyebrow">LOCAL GROUP</p><h1>${escapeHtml(room.name)}</h1></div>
          <button class="member-count-button" data-action="show-members" data-group-id="${escapeHtml(room.id)}" aria-label="View ${memberCount} devices online in ${escapeHtml(room.name)}" title="View online members">${icon("users", 15)}<span>${memberCount}<span class="member-count-suffix"> online</span></span></button>
        </div>
        <div class="topbar-actions">
          <div class="group-toolbar-actions">
            ${searchButton(room.id)}
            <button class="icon-button" data-action="show-invite-qr" data-group-id="${escapeHtml(room.id)}" aria-label="Show group invite QR code" title="Show QR code">${icon("qr", 17)}</button>
            <button class="icon-button" data-action="scan-join-request" data-group-id="${escapeHtml(room.id)}" aria-label="Scan a join request QR code" title="Scan a join request">${icon("scan", 17)}</button>
            <button class="icon-button group-settings-button" data-action="open-group-settings" data-group-id="${escapeHtml(room.id)}" aria-label="Group settings" title="Group settings">${icon("settings", 17)}</button>
          </div>
          ${themeToggle(false, true, "mobile-theme-toggle")}
        </div>
      </header>
      <div class="group-scroll" data-room-id="${escapeHtml(room.id)}">
        <div class="group-preview-banner">${icon("lock", 15)} <span>Messages and files are encrypted with this group's invite code.</span></div>
        ${conversationList(messages, files, room.id)}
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
  if (modal === "members") {
    const group = state.rooms.find((room) => room.id === memberDialogGroupId);
    if (!group) return "";
    const members = state.onlineMembers.filter((member) => member.groupId === group.id);
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal members-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 21)}</div>
          <p class="eyebrow">GROUP PRESENCE</p>
          <h2 id="modal-title">${escapeHtml(group.name)}</h2>
          <p class="modal-copy">${members.length} ${members.length === 1 ? "device is" : "devices are"} online in this group.</p>
          <div class="member-list">
            ${members
              .map(
                (member) => `<div class="member-row">
                  <span class="member-avatar">${escapeHtml(initials(member.name) || "D")}</span>
                  <span class="member-details"><strong>${escapeHtml(member.name)}${member.isLocal ? " (You)" : ""}</strong><small>${member.isLocal ? "This device" : "Online now"}</small></span>
                  <span class="member-online-dot" aria-label="Online"></span>
                </div>`,
              )
              .join("")}
          </div>
          <p class="member-list-note">Only devices currently visible on this local network are listed. Offline members are not tracked.</p>
        </section>
      </div>
    `;
  }
  if (modal === "group-settings") {
    const group = state.rooms.find((room) => room.id === groupSettingsGroupId);
    if (!group) return "";
    const isOwner =
      group.ownerDeviceId === state.deviceId &&
      group.ownerPublicKey !== null &&
      group.ownerSignature !== null;
    const isLegacyUnowned =
      !group.ownerDeviceId && !group.ownerPublicKey && !group.ownerSignature;
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal group-settings-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("settings", 21)}</div>
          <p class="eyebrow">GROUP SETTINGS</p>
          <h2 id="modal-title">${escapeHtml(group.name)}</h2>
          <div class="group-settings-actions">
            <button class="group-settings-action" data-action="copy-code" data-code="${escapeHtml(group.code)}"><span>${icon("copy", 18)}</span><span><strong>Copy invite code</strong><small>Share this group code</small></span></button>
            <button class="group-settings-action" data-action="export-chat" data-group-id="${escapeHtml(group.id)}"><span>${icon("download", 18)}</span><span><strong>Export chat</strong><small>Save loaded messages as a text file</small></span></button>
            ${
              isOwner
                ? `<button class="group-settings-action is-danger" data-action="confirm-delete-group" data-group-id="${escapeHtml(group.id)}"><span>${icon("trash", 18)}</span><span><strong>Delete group</strong><small>Remove this group and its local history</small></span></button>`
                : isLegacyUnowned
                  ? `<button class="group-settings-action" data-action="claim-legacy-group" data-group-id="${escapeHtml(group.id)}"><span>${icon("key", 18)}</span><span><strong>Enable deletion for this group</strong><small>This older group has no owner info. Claim it on this device to enable deletion.</small></span></button>`
                  : `<p class="group-settings-note">Only the device that created this group can delete it.</p>`
            }
          </div>
        </section>
      </div>
    `;
  }
  if (modal === "confirm-delete-group") {
    const group = state.rooms.find((room) => room.id === deleteGroupId);
    if (!group) return "";
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal delete-group-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon is-danger">${icon("trash", 21)}</div>
          <p class="eyebrow">IRREVERSIBLE ACTION</p>
          <h2 id="modal-title">Delete ${escapeHtml(group.name)}?</h2>
          <p class="modal-copy">This removes the group and its C-LAN messages and file records here. Online members receive a signed deletion notice; offline devices leave when they reconnect. Files already exported elsewhere are not deleted.</p>
          <form id="delete-group-form" data-group-id="${escapeHtml(group.id)}">
            <label for="confirm-group-name">Type <strong>${escapeHtml(group.name)}</strong> to confirm</label>
            <input id="confirm-group-name" name="groupName" autocomplete="off" autocapitalize="off" spellcheck="false" required />
            <div class="delete-group-actions">
              <button class="button button-secondary" type="button" data-action="close-modal">Cancel</button>
              <button class="button button-danger" type="submit" disabled>Delete group ${icon("trash", 17)}</button>
            </div>
          </form>
        </section>
      </div>
    `;
  }
  if (modal === "search") {
    const searchGroup = searchGroupId
      ? state.rooms.find((room) => room.id === searchGroupId)
      : null;
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal search-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("search", 20)}</div>
          <p class="eyebrow">${searchGroupId ? "GROUP MESSAGES & FILES" : "MESSAGES & FILES"}</p>
          <h2 id="modal-title">${searchGroupId ? `Search ${escapeHtml(searchGroup?.name ?? "group")}` : "Search C-LAN"}</h2>
          <input id="global-search" type="search" value="${escapeHtml(searchQuery)}" placeholder="${searchGroupId ? "Search this group's messages or files..." : "Search messages or file names..."}" autocomplete="off" aria-label="${searchGroupId ? "Search messages and files in this group" : "Search messages and files"}" />
          <div id="search-results" class="search-results">${searchResultsMarkup(searchQuery)}</div>
        </section>
      </div>
    `;
  }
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
            <button class="join-method-button" data-action="open-connect-ip">${icon("monitor", 19)}<span><strong>Connect by IP</strong><small>Manually sync with a device on your network</small></span></button>
            <button class="join-method-button" data-action="open-join-by-ip">${icon("users", 19)}<span><strong>Join by IP</strong><small>Join a group without LAN discovery</small></span></button>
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
  if (modal === "preview") {
    const isPdf = previewMime === "application/pdf";
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal preview-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <p class="eyebrow">FILE PREVIEW</p>
          <h2 id="modal-title">${escapeHtml(previewName)}</h2>
          <div class="preview-body">
            ${isPdf ? `<iframe class="preview-pdf" src="${escapeHtml(previewUrl)}" title="${escapeHtml(previewName)}"></iframe>` : `<img class="preview-image" src="${escapeHtml(previewUrl)}" alt="${escapeHtml(previewName)}" />`}
          </div>
        </section>
      </div>
    `;
  }
  if (modal === "join-by-ip") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 22)}</div>
          <p class="eyebrow">DIRECT JOIN</p>
          <h2 id="modal-title">Join by IP</h2>
          <p class="modal-copy">Ask the host for their local IP and the group invite code. The host must approve your request.</p>
          <form id="join-by-ip-form">
            <label for="join-ip-host">Host IP address</label>
            <input id="join-ip-host" name="host" placeholder="e.g. 192.168.1.15" required />
            <label for="join-ip-code">Invite code</label>
            <input id="join-ip-code" name="code" placeholder="32 hexadecimal characters" required />
            <button class="button button-primary button-wide" type="submit">Send join request</button>
          </form>
        </section>
      </div>
    `;
  }
  if (modal === "connect-ip") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("monitor", 22)}</div>
          <p class="eyebrow">MANUAL CONNECTION</p>
          <h2 id="modal-title">Connect by IP</h2>
          <p class="modal-copy">Enter another device's local IP address to sync groups when discovery doesn't work.</p>
          <form id="connect-ip-form">
            <label for="peer-host">Device IP address</label>
            <input id="peer-host" name="host" placeholder="e.g. 192.168.1.20" required />
            <button class="button button-primary button-wide" type="submit">Connect</button>
          </form>
        </section>
      </div>
    `;
  }
  if (modal === "share-clipboard") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 22)}</div>
          <p class="eyebrow">SHARE TO GROUP</p>
          <h2 id="modal-title">Send clipboard item</h2>
          <p class="modal-copy">Group members who are online will receive this item in their clipboard.</p>
          ${
            state.rooms.length
              ? `<div class="nearby-pick-list">${state.rooms
                  .map(
                    (room) => `<button class="nearby-pick-button" data-action="share-clipboard-send" data-group-id="${escapeHtml(room.id)}"><span><strong>${escapeHtml(room.name)}</strong><small>Send to this group</small></span>${icon("chevron", 16)}</button>`,
                  )
                  .join("")}</div>`
              : `<p class="empty-nearby-note">Create or join a group first.</p>`
          }
        </section>
      </div>
    `;
  }
  if (modal === "network") {
    const d = state.diagnostics;
    const ago = (timestamp: number | null): string =>
      timestamp ? `${Math.max(0, Math.round((Date.now() - timestamp) / 1000))}s ago` : "never";
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="close-modal" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("monitor", 22)}</div>
          <p class="eyebrow">DIAGNOSTICS</p>
          <h2 id="modal-title">Network status</h2>
          <p class="modal-copy">LAN discovery listens on UDP 45872 and TCP 45873 and broadcasts a beacon every 2 seconds.</p>
          <div class="diagnostics-grid">
            <div><strong>${d.tcpListening ? "Listening" : "Not listening"}</strong><span>TCP 45873</span></div>
            <div><strong>${d.udpBound ? "Bound" : "Not bound"}</strong><span>UDP 45872</span></div>
            <div><strong>${ago(d.lastBeaconSent)}</strong><span>Last beacon sent</span></div>
            <div><strong>${ago(d.lastBeaconReceived)}</strong><span>Last beacon received</span></div>
            <div><strong>${d.errorCount}</strong><span>Network errors</span></div>
            <div><strong>${d.peers.length}</strong><span>Discovered peers</span></div>
          </div>
          <p class="modal-copy">${d.lastScanAt ? `Last active scan: ${ago(d.lastScanAt)} · ${d.lastScanTargets} addresses probed · ${d.peers.length} device(s) found.` : "No active scan yet. An active scan probes every address on your local network and works even when broadcast discovery is blocked."}</p>
          <div class="join-methods">
            <button class="join-method-button" data-action="scan-network">${icon("scan", 19)}<span><strong>Scan nearby network</strong><small>Force a full local-network scan now</small></span></button>
          </div>
          ${d.lastError ? `<p class="diagnostic-error">${escapeHtml(d.lastError)}</p>` : ""}
          ${
            d.peers.length
              ? `<div class="diagnostic-peers">${d.peers
                  .map(
                    (peer) => `<div><strong>${escapeHtml(peer.name)}</strong><span>${escapeHtml(peer.address)} · seen ${peer.lastSeenSecondsAgo}s ago · ${peer.groups} group(s)</span></div>`,
                  )
                  .join("")}</div>`
              : `<p class="empty-nearby-note">No peers discovered yet. Check Local Network permission, firewall, and that devices are on the same Wi-Fi.</p>`
          }
          <div class="join-methods">
            <button class="join-method-button" data-action="open-onboarding">${icon("settings", 19)}<span><strong>Setup help</strong><small>Permissions and firewall checklist</small></span></button>
          </div>
        </section>
      </div>
    `;
  }
  if (modal === "onboarding") {
    return `
      <div class="modal-backdrop" data-action="dismiss-modal">
        <section class="modal onboarding-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <button class="icon-button modal-close" data-action="finish-onboarding" aria-label="Close dialog">${icon("close", 19)}</button>
          <div class="modal-icon">${icon("users", 22)}</div>
          <p class="eyebrow">FIRST TIME HERE</p>
          <h2 id="modal-title">Connect on your local network</h2>
          <p class="modal-copy">C-LAN works only on a LAN. Check these once and discovery will be reliable.</p>
          <div class="onboarding-list">
            <div><strong>1. Same network</strong><span>Connect every device to the same Wi-Fi. Avoid guest networks, which often isolate clients.</span></div>
            <div><strong>2. macOS</strong><span>Allow local network access in System Settings → Privacy &amp; Security → Local Network, and allow incoming connections in the firewall.</span></div>
            <div><strong>3. Android</strong><span>Keep C-LAN in the foreground, disable battery optimization for it, and allow local-network access.</span></div>
            <div><strong>4. Ports</strong><span>Allow UDP 45872 and TCP 45873 through any firewall on your devices.</span></div>
          </div>
          <div class="join-methods">
            <button class="join-method-button" data-action="open-network">${icon("monitor", 19)}<span><strong>Check network status</strong><small>See live discovery information</small></span></button>
          </div>
          <button class="button button-primary button-wide" data-action="finish-onboarding">Got it</button>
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

const renderedRegions = new Map<string, string>();

function renderRegion(key: string, parent: HTMLElement, selector: string, html: string): void {
  if (renderedRegions.get(key) === html) return;
  renderedRegions.set(key, html);
  const existing = parent.querySelector<HTMLElement>(selector);
  if (!html) {
    existing?.remove();
    if (existing) renderedRegions.delete(key);
    return;
  }
  if (!existing) {
    parent.insertAdjacentHTML("beforeend", html);
    return;
  }
  const template = document.createElement("template");
  template.innerHTML = html;
  const node = template.content.firstElementChild;
  if (node) parent.replaceChild(node, existing);
}

function ensureAppShell(): HTMLElement {
  let shell = appRoot.querySelector<HTMLElement>(".app-shell");
  if (!shell) {
    shell = document.createElement("div");
    shell.className = "app-shell";
    appRoot.appendChild(shell);
  }
  return shell;
}

function render(): void {
  const previousGroupScroll = appRoot.querySelector<HTMLElement>(".group-scroll");
  const previousRoomId = previousGroupScroll?.dataset.roomId;
  const previousScrollTop = previousGroupScroll?.scrollTop ?? 0;
  const wasNearBottom =
    previousGroupScroll !== null &&
    previousGroupScroll.scrollHeight -
      previousGroupScroll.clientHeight -
      previousGroupScroll.scrollTop <
      72;
  stopQrScanner();

  // Beacon-driven snapshot refreshes re-render the whole app every few
  // seconds. Preserve the focused field's value, caret and focus so modals
  // with text inputs (delete confirmation, search, forms) stay usable.
  const active = document.activeElement;
  const activeField =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? active
      : null;
  const focusId = activeField?.id ?? "";
  let focusValue: string | null = null;
  let focusStart: number | null = null;
  let focusEnd: number | null = null;
  if (activeField) {
    focusValue = activeField.value;
    try {
      focusStart = activeField.selectionStart;
      focusEnd = activeField.selectionEnd;
    } catch {
      focusStart = null;
      focusEnd = null;
    }
  }

  if (!state.profile) {
    renderedRegions.clear();
    appRoot.innerHTML = `${setupView()}${toastMessage ? `<div class="toast" role="status">${escapeHtml(toastMessage)}</div>` : ""}`;
    return;
  }

  const room = state.rooms.find((item) => item.id === state.activeRoomId);
  const contentHtml = room ? groupContent(room) : personalView === "clipboard" ? clipboardContent() : personalView === "saved" ? savedContent() : homeContent();

  // Region-based rendering: only touch the DOM regions whose markup changed.
  const shell = ensureAppShell();
  const shellClassName = `app-shell ${sidebarCollapsed ? "is-sidebar-collapsed" : ""}`;
  if (shell.className !== shellClassName) {
    shell.className = shellClassName;
  }

  renderRegion("sidebar", shell, "aside.sidebar", sidebar());
  renderRegion("content", shell, "section.content-panel", contentHtml);
  renderRegion("mobile-nav", shell, "nav.mobile-nav", mobileNav());

  renderRegion(`dialog:${modal ?? "none"}`, shell, ".modal-backdrop", dialog());

  renderRegion(`toast:${toastMessage ? "visible" : "hidden"}`, shell, ".toast", toastMessage ? `<div class="toast" role="status">${escapeHtml(toastMessage)}</div>` : "");

  if (focusId && focusValue !== null) {
    const restored = document.getElementById(focusId);
    if (restored instanceof HTMLInputElement || restored instanceof HTMLTextAreaElement) {
      restored.value = focusValue;
      if (focusStart !== null && focusEnd !== null) {
        try {
          restored.setSelectionRange(focusStart, focusEnd);
        } catch {
          // Some input types do not support selection ranges.
        }
      }
      restored.focus();
      if (focusId === "confirm-group-name") {
        const group = state.rooms.find((room) => room.id === deleteGroupId);
        const button = restored
          .closest("form")
          ?.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (button) button.disabled = restored.value !== group?.name;
      }
    }
  }

  const groupScroll = appRoot.querySelector<HTMLElement>(".group-scroll");
  if (groupScroll) {
    if (previousRoomId !== groupScroll.dataset.roomId || wasNearBottom) {
      groupScroll.scrollTop = groupScroll.scrollHeight;
    } else {
      groupScroll.scrollTop = previousScrollTop;
    }
  }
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
  if (action === "open-search") {
    searchGroupId = null;
    searchQuery = "";
    searchResults = [];
    modal = "search";
    render();
    appRoot.querySelector<HTMLInputElement>("#global-search")?.focus();
    return;
  }
  if (action === "open-group-search" && target.dataset.groupId) {
    searchGroupId = target.dataset.groupId;
    searchQuery = "";
    searchResults = [];
    modal = "search";
    render();
    appRoot.querySelector<HTMLInputElement>("#global-search")?.focus();
    return;
  }
  if (action === "open-group-settings" && target.dataset.groupId) {
    groupSettingsGroupId = target.dataset.groupId;
    modal = "group-settings";
    render();
    return;
  }
  if (action === "claim-legacy-group" && target.dataset.groupId) {
    const group = state.rooms.find((room) => room.id === target.dataset.groupId);
    if (!group) {
      showToast("That group is no longer available.");
      return;
    }
    void (async () => {
      try {
        await invokeBackend<Group>("claim_legacy_group", { groupId: group.id });
        await refreshSnapshot();
        groupSettingsGroupId = group.id;
        modal = "group-settings";
        render();
        showToast("This device can now delete this legacy group.");
      } catch (error) {
        showToast(errorText(error));
      }
    })();
    return;
  }
  if (action === "confirm-delete-group" && target.dataset.groupId) {
    const group = state.rooms.find((room) => room.id === target.dataset.groupId);
    if (!group || group.ownerDeviceId !== state.deviceId) {
      showToast("Only the device that created this group can delete it.");
      return;
    }
    deleteGroupId = group.id;
    modal = "confirm-delete-group";
    render();
    appRoot.querySelector<HTMLInputElement>("#confirm-group-name")?.focus();
    return;
  }
  if (action === "show-members" && target.dataset.groupId) {
    memberDialogGroupId = target.dataset.groupId;
    modal = "members";
    render();
    return;
  }
  if (action === "open-search-result") {
    const groupId = target.dataset.roomId;
    const itemId = target.dataset.itemId;
    if (!groupId || !itemId) return;
    state.activeRoomId = groupId === "self" ? null : groupId;
    modal = null;
    void (async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        render();
        const matchingItem = Array.from(
          appRoot.querySelectorAll<HTMLElement>("[data-item-id]"),
        ).find((item) => item.dataset.itemId === itemId);
        if (matchingItem) {
          matchingItem.scrollIntoView({ behavior: "smooth", block: "center" });
          matchingItem.classList.add("is-search-highlight");
          window.setTimeout(() => matchingItem.classList.remove("is-search-highlight"), 1800);
          return;
        }
        const key = groupId;
        if (olderMessagesLoadedExhausted.has(key)) break;
        const beforeCount = state.messages.filter((m) => m.groupId === groupId).length;
        await loadOlderMessages(groupId);
        const afterCount = state.messages.filter((m) => m.groupId === groupId).length;
        if (afterCount === beforeCount) break;
      }
      render();
      showToast("Loaded older messages, but that item is not in the current view.");
    })().catch((error: unknown) => {
      console.error("Could not open search result.", error);
      showToast(errorText(error));
    });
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
  if (action === "open-join-by-ip") {
    modal = "join-by-ip";
    render();
    appRoot.querySelector<HTMLInputElement>("#join-ip-host")?.focus();
    return;
  }
  if (action === "open-connect-ip") {
    modal = "connect-ip";
    render();
    appRoot.querySelector<HTMLInputElement>("#peer-host")?.focus();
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
  if (action === "scan-network") {
    void invokeBackend<string>("scan_network")
      .then(async (result) => {
        await refreshSnapshot();
        showToast(result);
      })
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (action === "open-network") {
    modal = "network";
    render();
    return;
  }
  if (action === "open-onboarding") {
    modal = "onboarding";
    render();
    return;
  }
  if (action === "finish-onboarding") {
    try {
      localStorage.setItem("clan.onboarded.v1", "true");
    } catch {
      // Storage may be unavailable.
    }
    modal = null;
    render();
    return;
  }
  if (action === "cancel-transfer" && target.dataset.transferId) {
    void invokeBackend<void>("cancel_transfer", { id: target.dataset.transferId })
      .then(() => showToast("Transfer cancelled."))
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (action === "retry-transfer" && target.dataset.transferId) {
    void invokeBackend<void>("retry_transfer", { fileId: target.dataset.transferId })
      .then(() => showToast("Retrying transfer from where it stopped."))
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (action === "share-clipboard-open" && target.dataset.entryId) {
    clipboardShareId = target.dataset.entryId;
    modal = "share-clipboard";
    render();
    return;
  }
  if (action === "share-clipboard-send" && target.dataset.groupId && clipboardShareId) {
    const entryId = clipboardShareId;
    const groupId = target.dataset.groupId;
    clipboardShareId = null;
    modal = null;
    void invokeBackend<void>("share_clipboard_entry", { entryId, groupId })
      .then(() => showToast("Clipboard item sent to the group."))
      .catch((error: unknown) => showToast(errorText(error)));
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
    memberDialogGroupId = null;
    groupSettingsGroupId = null;
    deleteGroupId = null;
    scanGroupId = null;
    previewUrl = "";
    previewName = "";
    previewMime = "";
    render();
    return;
  }
  if (action === "dismiss-modal" && event.target === target) {
    modal = null;
    memberDialogGroupId = null;
    groupSettingsGroupId = null;
    deleteGroupId = null;
    scanGroupId = null;
    previewUrl = "";
    previewName = "";
    previewMime = "";
    render();
    return;
  }
  if (action === "open-home") {
    state.activeRoomId = null;
    personalView = "messages";
    stopClipboardPolling();
    render();
    return;
  }
  if (action === "open-saved") {
    state.activeRoomId = null;
    personalView = "saved";
    stopClipboardPolling();
    render();
    return;
  }
  if (action === "open-my-clipboard") {
    state.activeRoomId = null;
    personalView = "clipboard";
    startClipboardPolling();
    render();
    void refreshClipboardEntries()
      .then(() => captureMyClipboard({ silent: true, textOnly: false }))
      .then(() => refreshClipboardEntries())
      .then(() => loadVisibleClipboardImages())
      .then(() => render())
      .catch((error: unknown) => {
        console.error("Could not load clipboard entries.", error);
        showToast(errorText(error));
      });
    return;
  }
  if (action === "load-more-clipboard") {
    clipboardVisibleCount += 40;
    void loadVisibleClipboardImages().then(() => render());
    return;
  }
  if (action === "load-older-messages" && target.dataset.groupId) {
    const groupId = target.dataset.groupId;
    void loadOlderMessages(groupId)
      .then(() => render())
      .catch((error: unknown) => {
        console.error("Could not load older messages.", error);
        showToast(errorText(error));
      });
    return;
  }
  if (action === "capture-clipboard") {
    void captureMyClipboard()
      .then(() => refreshClipboardEntries())
      .then(() => loadVisibleClipboardImages())
      .then(() => render())
      .catch((error: unknown) => {
        console.error("Could not capture the clipboard.", error);
        showToast(errorText(error));
      });
    return;
  }
  if (action === "toggle-saved-message" && target.dataset.messageId) {
    void invokeBackend<boolean>("toggle_message_saved", { messageId: target.dataset.messageId })
      .then(() => refreshSnapshot())
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (action === "copy-message" && target.dataset.messageId) {
    const message = state.messages.find((item) => item.id === target.dataset.messageId);
    if (!message) return;
    void writeText(message.body)
      .then(() => showToast("Message copied."))
      .catch(() => showToast("Couldn't copy message."));
    return;
  }
  if (action === "copy-clipboard-entry" && target.dataset.entryId) {
    const entry = clipboardEntries.find((item) => item.id === target.dataset.entryId);
    if (!entry) return;
    void (async () => {
      try {
        if (entry.kind === "text" && entry.text) {
          await writeText(entry.text);
          showToast("Clipboard item copied.");
          return;
        }
        if (entry.kind === "image") {
          if (!entry.image && entry.imagePath) {
            entry.image = await invokeBackend<string>("get_clipboard_image", { id: entry.id });
            clipboardImageCache.set(entry.id, entry.image);
          }
          if (entry.image) {
            const { rgba, width, height } = await dataUrlToRgba(entry.image);
            const image = await TauriImage.new(rgba, width, height);
            await writeImage(image);
            showToast("Clipboard image copied.");
            return;
          }
        }
        showToast("That clipboard item can't be copied.");
      } catch (error) {
        console.error("Could not copy the clipboard item.", error);
        showToast("Couldn't copy the item.");
      }
    })();
    return;
  }
  if (action === "toggle-clipboard-pin" && target.dataset.entryId) {
    void invokeBackend<void>("toggle_clipboard_pin", { id: target.dataset.entryId })
      .then(() => refreshClipboardEntries())
      .then(() => loadVisibleClipboardImages())
      .then(() => render())
      .catch((error: unknown) => showToast(errorText(error)));
    return;
  }
  if (action === "remove-clipboard-entry" && target.dataset.entryId) {
    void invokeBackend<void>("remove_clipboard_entry", { id: target.dataset.entryId })
      .then(() => refreshClipboardEntries())
      .then(() => render())
      .catch((error: unknown) => {
        console.error("Could not remove the clipboard item.", error);
        showToast(errorText(error));
      });
    return;
  }
  if (action === "clear-clipboard-entries") {
    void invokeBackend<void>("clear_clipboard_entries", {})
      .then(() => refreshClipboardEntries())
      .then(() => render())
      .catch((error: unknown) => {
        console.error("Could not clear clipboard entries.", error);
        showToast(errorText(error));
      });
    return;
  }
  if (action === "open-room" && target.dataset.roomId) {
    state.activeRoomId = target.dataset.roomId;
    stopClipboardPolling();
    render();
    return;
  }
  if (action === "preview-file" && target.dataset.fileId) {
    const fileId = target.dataset.fileId;
    const name = target.dataset.fileName ?? "file";
    void invokeBackend<string>("get_file_preview", { fileId })
      .then((url) => {
        previewUrl = url;
        previewName = name;
        previewMime = url.startsWith("data:application/pdf") ? "application/pdf" : "image/*";
        modal = "preview";
        render();
      })
      .catch((error: unknown) => showToast(errorText(error)));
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
  if (action === "export-chat" && target.dataset.groupId) {
    const groupId = target.dataset.groupId;
    const group = state.rooms.find((room) => room.id === groupId);
    const msgs = state.messages.filter((m) => m.groupId === groupId).sort((a,b)=>a.sentAt-b.sentAt);
    const lines = msgs.map((m) => `[${new Date(m.sentAt).toLocaleString()}] ${m.senderName}: ${m.body}`);
    const text = `${group?.name ?? "Chat"} export\n\n${lines.join("\n")}`;
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(group?.name ?? "chat").replace(/[^a-z0-9-_]+/gi, "_")}-export.txt`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Chat exported.");
    return;
  }
  if (action === "copy-code" && target.dataset.code) {
    const code = target.dataset.code;
    void writeText(code)
      .then(async () => {
        await saveClipboardText(code);
        showToast("Invite code copied.");
      })
      .catch((error: unknown) => {
        console.error("Could not copy the invite code.", error);
        showToast("Couldn't copy the code. Select and copy it manually.");
      });
  }
});

appRoot.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === "confirm-group-name") {
    const group = state.rooms.find((room) => room.id === deleteGroupId);
    const button =
      target.closest<HTMLFormElement>("form")?.querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      );
    if (button) button.disabled = target.value !== group?.name;
    return;
  }
  if (target.id === "clipboard-search") {
    clipboardQuery = target.value;
    render();
    const input = appRoot.querySelector<HTMLInputElement>("#clipboard-search");
    if (input) {
      input.focus();
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
    void loadVisibleClipboardImages();
    return;
  }
  if (target.id !== "global-search") return;
  searchQuery = target.value;
  window.clearTimeout(searchTimer);
  const query = searchQuery.trim();
  const gid = searchGroupId;
  if (!query) {
    searchResults = [];
    const results = appRoot.querySelector<HTMLElement>("#search-results");
    if (results) results.innerHTML = searchResultsMarkup(searchQuery);
    return;
  }
  searchTimer = window.setTimeout(() => {
    void invokeBackend<SearchResult[]>("search_chat", { query, groupId: gid })
      .then((items) => {
        if (searchQuery.trim() !== query || searchGroupId !== gid) return;
        searchResults = items;
        const results = appRoot.querySelector<HTMLElement>("#search-results");
        if (results) results.innerHTML = searchResultsMarkup(searchQuery);
      })
      .catch((error: unknown) => {
        console.error("Search failed.", error);
      });
  }, 200);
});

appRoot.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const data = new FormData(form);

  if (form.id === "join-by-ip-form") {
    const host = String(data.get("host") ?? "").trim();
    const code = String(data.get("code") ?? "").trim();
    if (!host || !code) return;
    try {
      await invokeBackend<string>("join_group_by_ip", { host, code });
      modal = null;
      showToast("Join request sent. Waiting for host approval.");
    } catch (error) {
      showToast(errorText(error));
    }
    return;
  }
  if (form.id === "connect-ip-form") {
    const host = String(data.get("host") ?? "").trim();
    if (!host) return;
    try {
      const result = await invokeBackend<string>("connect_manual_peer", { host });
      modal = null;
      await refreshSnapshot();
      showToast(result);
    } catch (error) {
      showToast(errorText(error));
    }
    return;
  }

  if (form.id === "delete-group-form") {
    const groupId = form.dataset.groupId;
    const group = state.rooms.find((room) => room.id === groupId);
    const typedName = String(data.get("groupName") ?? "");
    if (!group || !groupId || typedName !== group.name) {
      showToast("Type the exact group name to confirm deletion.");
      return;
    }
    if (group.ownerDeviceId !== state.deviceId) {
      showToast("Only the device that created this group can delete it.");
      return;
    }
    const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    try {
      const warnings = await invokeBackend<string[]>("delete_group", {
        groupId,
        confirmName: typedName,
      });
      state.activeRoomId = null;
      modal = null;
      groupSettingsGroupId = null;
      deleteGroupId = null;
      await refreshSnapshot();
      showToast(
        warnings.length
          ? warnings[0]
          : "Group deleted. Members will exit when they receive the deletion notice.",
      );
    } catch (error) {
      if (submitButton) submitButton.disabled = false;
      showToast(errorText(error));
    }
    return;
  }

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
      // Coalesce bursts of backend events into a single refresh.
      window.clearTimeout(snapshotRefreshTimer);
      snapshotRefreshTimer = window.setTimeout(() => {
        void refreshSnapshot().catch((error: unknown) => {
          console.error("Could not refresh C-LAN data.", error);
          showToast(errorText(error));
        });
      }, 120);
    });
    await listen("clan_transfer", () => {
      window.clearTimeout(snapshotRefreshTimer);
      snapshotRefreshTimer = window.setTimeout(() => {
        void refreshSnapshot().catch((error: unknown) => {
          console.error("Could not refresh transfer progress.", error);
        });
      }, 120);
    });
    await listen<string>("clan_join_result", (event) => {
      showToast(event.payload);
    });
    await listen<{ paths: string[] }>("tauri://drag-drop", (event) => {
      const groupId = state.activeRoomId;
      const paths = event.payload?.paths ?? [];
      if (!groupId || !paths.length) {
        if (paths.length) showToast("Open a group to share dropped files.");
        return;
      }
      void invokeBackend<FileTransfer[]>("share_files", { groupId, paths })
        .then(async () => {
          await refreshSnapshot();
          showToast(paths.length === 1 ? "File shared." : "Files shared.");
        })
        .catch((error: unknown) => {
          console.error("Could not share dropped files.", error);
          showToast(errorText(error));
        });
    });
    await refreshSnapshot();
    await refreshClipboardEntries();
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
