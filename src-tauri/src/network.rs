use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload as AeadPayload},
    ChaCha20Poly1305, Nonce,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Seek, SeekFrom, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;
use x25519_dalek::{PublicKey, StaticSecret};

const UDP_PORT: u16 = 45872;
const TCP_PORT: u16 = 45873;
const MAX_FRAME_SIZE: usize = 2 * 1024 * 1024;
const FILE_CHUNK_SIZE: usize = 48 * 1024;
const BEACON_INTERVAL: Duration = Duration::from_secs(2);
const SYNC_INTERVAL: Duration = Duration::from_secs(12);
const JOIN_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_PENDING_JOIN_REQUESTS: usize = 50;
const MAX_GROUP_TOMBSTONES: usize = 128;
/// Keep beacons below the typical network MTU so `sendto` does not fail
/// with EMSGSIZE. Tombstones are rotated across beacons when there are many.
const MAX_BEACON_BYTES: usize = 1200;
/// Prefix for an active LAN scan probe. Peers reply with a beacon addressed
/// to the sender's discovery port, bypassing broadcast filtering.
const SCAN_MAGIC: &[u8] = b"CLAN-SCAN-V1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProfile {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: String,
    pub name: String,
    pub code: String,
    pub created_at: u64,
    #[serde(default)]
    pub owner_device_id: Option<String>,
    #[serde(default)]
    pub owner_public_key: Option<String>,
    #[serde(default)]
    pub owner_signature: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub group_id: String,
    pub sender_id: String,
    pub sender_name: String,
    pub body: String,
    pub sent_at: u64,
    #[serde(default)]
    pub saved: bool,
    #[serde(default)]
    pub delivered_to: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTransfer {
    pub id: String,
    pub group_id: String,
    pub sender_id: String,
    pub name: String,
    pub relative_path: String,
    pub size: u64,
    pub sha256: String,
    pub downloaded: bool,
    pub sent_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearbyGroup {
    pub id: String,
    pub name: String,
    pub hosts: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingJoinRequest {
    pub request_id: String,
    pub group_id: String,
    pub device_id: String,
    pub device_name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineMember {
    pub group_id: String,
    pub device_id: String,
    pub name: String,
    pub is_local: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    pub item_id: String,
    pub group_id: String,
    pub group_name: String,
    pub sent_at: u64,
    pub kind: String,
    pub title: String,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub device_id: String,
    pub profile: Option<DeviceProfile>,
    pub groups: Vec<Group>,
    pub messages: Vec<ChatMessage>,
    pub files: Vec<FileTransfer>,
    pub nearby_groups: Vec<NearbyGroup>,
    pub pending_join_requests: Vec<PendingJoinRequest>,
    pub online_members: Vec<OnlineMember>,
    pub online_peers: usize,
    pub diagnostics: NetworkDiagnostics,
    pub transfers: Vec<TransferProgress>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkDiagnostics {
    pub tcp_listening: bool,
    pub udp_bound: bool,
    pub last_beacon_sent: Option<u64>,
    pub last_beacon_received: Option<u64>,
    pub last_error: Option<String>,
    pub error_count: u64,
    pub last_scan_at: Option<u64>,
    pub last_scan_targets: usize,
    pub peers: Vec<PeerDiagnostics>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerDiagnostics {
    pub device_id: String,
    pub name: String,
    pub address: String,
    pub last_seen_seconds_ago: u64,
    pub groups: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub id: String,
    pub name: String,
    pub direction: String,
    pub transferred: u64,
    pub total: u64,
    pub status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardEntry {
    pub id: String,
    pub kind: String,
    pub text: Option<String>,
    pub image: Option<String>,
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    pub created_at: u64,
    #[serde(default)]
    pub group_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredFile {
    transfer: FileTransfer,
    source_path: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedData {
    device_id: String,
    profile: Option<DeviceProfile>,
    groups: Vec<Group>,
    messages: Vec<ChatMessage>,
    files: Vec<StoredFile>,
    #[serde(default)]
    clipboard_entries: Vec<ClipboardEntry>,
    #[serde(default)]
    owner_signing_keys: HashMap<String, String>,
    #[serde(default)]
    group_tombstones: Vec<GroupTombstone>,
}

impl Default for PersistedData {
    fn default() -> Self {
        Self {
            device_id: Uuid::new_v4().to_string(),
            profile: None,
            groups: Vec::new(),
            messages: Vec::new(),
            files: Vec::new(),
            clipboard_entries: Vec::new(),
            owner_signing_keys: HashMap::new(),
            group_tombstones: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdvertisedGroup {
    id: String,
    name: String,
    code_fingerprint: String,
    #[serde(default)]
    owner_device_id: Option<String>,
    #[serde(default)]
    owner_public_key: Option<String>,
    #[serde(default)]
    owner_signature: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupTombstone {
    group_id: String,
    owner_device_id: String,
    owner_public_key: String,
    deleted_at: u64,
    signature: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupOwnerProof<'a> {
    domain: &'static str,
    group_id: &'a str,
    name: &'a str,
    code_fingerprint: String,
    owner_device_id: &'a str,
    owner_public_key: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupTombstoneProof<'a> {
    domain: &'static str,
    group_id: &'a str,
    owner_device_id: &'a str,
    owner_public_key: &'a str,
    deleted_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Beacon {
    device_id: String,
    device_name: String,
    groups: Vec<AdvertisedGroup>,
    #[serde(default)]
    deleted_groups: Vec<GroupTombstone>,
}

#[derive(Clone, Debug)]
struct Peer {
    device_id: String,
    device_name: String,
    address: SocketAddr,
    groups: Vec<AdvertisedGroup>,
    last_seen: Instant,
}

struct PendingJoin {
    request: JoinRequestPacket,
    stream: TcpStream,
    received_at: Instant,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinRequestPacket {
    request_id: String,
    group_id: String,
    device_id: String,
    device_name: String,
    public_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinByCodePacket {
    request_id: String,
    code_fingerprint: String,
    device_id: String,
    device_name: String,
    public_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinDecisionPacket {
    request_id: String,
    public_key: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinDecisionBody {
    approved: bool,
    group: Option<Group>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "snake_case")]
enum NetworkPacket {
    Encrypted(EncryptedFrame),
    JoinRequest(JoinRequestPacket),
    JoinByCode(JoinByCodePacket),
    JoinDecision(JoinDecisionPacket),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileOffer {
    id: String,
    group_id: String,
    name: String,
    relative_path: String,
    size: u64,
    sha256: String,
    sender_id: String,
    sent_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
enum WirePayload {
    Join,
    Chat(ChatMessage),
    SyncRequest,
    SyncResponse {
        messages: Vec<ChatMessage>,
        files: Vec<FileOffer>,
        done: bool,
    },
    FileOffer(FileOffer),
    FetchFile {
        file_id: String,
        #[serde(default)]
        from_index: u32,
    },
    FileChunk {
        file_id: String,
        index: u32,
        data: String,
    },
    FileEnd {
        file_id: String,
    },
    DeliveryAck {
        message_id: String,
        device_id: String,
    },
    ClipboardShare {
        entry: ClipboardEntry,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedFrame {
    group_id: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Default)]
struct NetworkState {
    tcp_listening: bool,
    udp_bound: bool,
    last_beacon_sent: Option<u64>,
    last_beacon_received: Option<u64>,
    last_error: Option<String>,
    error_count: u64,
    last_scan_at: Option<u64>,
    last_scan_targets: usize,
}

#[derive(Clone, Debug)]
struct TransferProgressState {
    name: String,
    direction: String,
    transferred: u64,
    total: u64,
    status: String,
    cancelled: bool,
}

struct Inner {
    app: AppHandle,
    data_dir: PathBuf,
    data: Mutex<PersistedData>,
    peers: RwLock<HashMap<String, Peer>>,
    last_sync: Mutex<HashMap<(String, String), Instant>>,
    downloading: Mutex<HashSet<String>>,
    pending_joins: Mutex<HashMap<String, PendingJoin>>,
    beacon_cursor: Mutex<usize>,
    network_state: Mutex<NetworkState>,
    transfers: Mutex<HashMap<String, TransferProgressState>>,
}

#[derive(Clone)]
pub struct LanService {
    inner: Arc<Inner>,
}

impl LanService {
    pub fn new(app: AppHandle) -> Result<Self, String> {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("Could not find the app data folder: {error}"))?;
        fs::create_dir_all(data_dir.join("shared"))
            .map_err(|error| format!("Could not create app data folder: {error}"))?;
        fs::create_dir_all(data_dir.join("received"))
            .map_err(|error| format!("Could not create received files folder: {error}"))?;

        let data_path = data_dir.join("c-lan.json");
        let data = if data_path.exists() {
            let contents = fs::read(&data_path)
                .map_err(|error| format!("Could not read local app data: {error}"))?;
            serde_json::from_slice(&contents)
                .map_err(|error| format!("Local app data is invalid: {error}"))?
        } else {
            PersistedData::default()
        };

        let service = Self {
            inner: Arc::new(Inner {
                app,
                data_dir,
                data: Mutex::new(data),
                peers: RwLock::new(HashMap::new()),
                last_sync: Mutex::new(HashMap::new()),
                downloading: Mutex::new(HashSet::new()),
                pending_joins: Mutex::new(HashMap::new()),
                beacon_cursor: Mutex::new(0),
                network_state: Mutex::new(NetworkState::default()),
                transfers: Mutex::new(HashMap::new()),
            }),
        };
        service.persist()?;
        Ok(service)
    }

    pub fn start(&self) -> Result<(), String> {
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, TCP_PORT))
            .map_err(|error| format!("Could not listen for LAN peers: {error}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("Could not configure LAN listener: {error}"))?;

        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, UDP_PORT))
            .map_err(|error| format!("Could not start LAN discovery: {error}"))?;
        socket
            .set_broadcast(true)
            .map_err(|error| format!("Could not enable LAN discovery: {error}"))?;
        socket
            .set_nonblocking(true)
            .map_err(|error| format!("Could not configure LAN discovery: {error}"))?;

        if let Ok(mut state) = self.inner.network_state.lock() {
            state.tcp_listening = true;
            state.udp_bound = true;
        }

        let tcp_service = self.clone();
        thread::Builder::new()
            .name("clan-tcp-listener".into())
            .spawn(move || tcp_service.accept_loop(listener))
            .map_err(|error| format!("Could not start LAN listener: {error}"))?;

        let discovery_service = self.clone();
        thread::Builder::new()
            .name("clan-lan-discovery".into())
            .spawn(move || discovery_service.discovery_loop(socket))
            .map_err(|error| format!("Could not start LAN discovery: {error}"))?;
        Ok(())
    }

    pub fn snapshot(&self) -> Result<Snapshot, String> {
        self.expire_pending_joins();
        let mut data = self.lock_data()?.clone();
        data.messages.sort_by_key(|message| message.sent_at);
        data.files
            .sort_by_key(|file| file.transfer.sent_at);
        let pending_join_requests = self
            .inner
            .pending_joins
            .lock()
            .map_err(|_| "Pending join requests are unavailable.".to_string())?
            .values()
            .map(|pending| PendingJoinRequest {
                request_id: pending.request.request_id.clone(),
                group_id: pending.request.group_id.clone(),
                device_id: pending.request.device_id.clone(),
                device_name: pending.request.device_name.clone(),
            })
            .collect();
        let peers = self
            .inner
            .peers
            .read()
            .map_err(|_| "LAN peer list is unavailable.".to_string())?;
        let mut nearby: HashMap<String, NearbyGroup> = HashMap::new();
        let local_ids: HashSet<&str> = data.groups.iter().map(|group| group.id.as_str()).collect();
        let mut online_members = Vec::new();
        let mut known_members = HashSet::new();

        if let Some(profile) = &data.profile {
            for group in &data.groups {
                if known_members.insert((group.id.clone(), data.device_id.clone())) {
                    online_members.push(OnlineMember {
                        group_id: group.id.clone(),
                        device_id: data.device_id.clone(),
                        name: profile.name.clone(),
                        is_local: true,
                    });
                }
            }
        }

        for peer in peers.values() {
            for group in &peer.groups {
                if local_ids.contains(group.id.as_str()) {
                    if known_members.insert((group.id.clone(), peer.device_id.clone())) {
                        online_members.push(OnlineMember {
                            group_id: group.id.clone(),
                            device_id: peer.device_id.clone(),
                            name: peer.device_name.clone(),
                            is_local: false,
                        });
                    }
                    continue;
                }
                let entry = nearby.entry(group.id.clone()).or_insert_with(|| NearbyGroup {
                    id: group.id.clone(),
                    name: group.name.clone(),
                    hosts: Vec::new(),
                });
                if !entry.hosts.contains(&peer.device_name) {
                    entry.hosts.push(peer.device_name.clone());
                }
            }
        }

        let mut nearby_groups: Vec<NearbyGroup> = nearby.into_values().collect();
        nearby_groups.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
        online_members.sort_by(|left, right| {
            left.group_id
                .cmp(&right.group_id)
                .then_with(|| right.is_local.cmp(&left.is_local))
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
        });

        let mut recent_messages: Vec<ChatMessage> = Vec::new();
        {
            let mut by_group: HashMap<String, Vec<ChatMessage>> = HashMap::new();
            for message in data.messages {
                by_group.entry(message.group_id.clone()).or_default().push(message);
            }
            for (_, mut list) in by_group {
                list.sort_by(|a, b| a.sent_at.cmp(&b.sent_at).then_with(|| a.id.cmp(&b.id)));
                let start = list.len().saturating_sub(100);
                recent_messages.extend(list.into_iter().skip(start));
            }
            recent_messages.sort_by(|a, b| a.sent_at.cmp(&b.sent_at).then_with(|| a.id.cmp(&b.id)));
        }

        let mut files: Vec<FileTransfer> = data.files.into_iter().map(|file| file.transfer).collect();
        files.sort_by(|a, b| a.sent_at.cmp(&b.sent_at).then_with(|| a.id.cmp(&b.id)));

        let diagnostics = {
            let state = self.inner.network_state.lock().ok();
            let peer_diagnostics = peers
                .values()
                .map(|peer| PeerDiagnostics {
                    device_id: peer.device_id.clone(),
                    name: peer.device_name.clone(),
                    address: peer.address.to_string(),
                    last_seen_seconds_ago: peer.last_seen.elapsed().as_secs(),
                    groups: peer.groups.len(),
                })
                .collect();
            NetworkDiagnostics {
                tcp_listening: state.as_ref().is_some_and(|state| state.tcp_listening),
                udp_bound: state.as_ref().is_some_and(|state| state.udp_bound),
                last_beacon_sent: state.as_ref().and_then(|state| state.last_beacon_sent),
                last_beacon_received: state.as_ref().and_then(|state| state.last_beacon_received),
                last_error: state.as_ref().and_then(|state| state.last_error.clone()),
                error_count: state.as_ref().map(|state| state.error_count).unwrap_or(0),
                last_scan_at: state.as_ref().and_then(|state| state.last_scan_at),
                last_scan_targets: state
                    .as_ref()
                    .map(|state| state.last_scan_targets)
                    .unwrap_or(0),
                peers: peer_diagnostics,
            }
        };
        let transfers = self
            .inner
            .transfers
            .lock()
            .ok()
            .map(|items| {
                items
                    .iter()
                    .map(|(id, item)| TransferProgress {
                        id: id.clone(),
                        name: item.name.clone(),
                        direction: item.direction.clone(),
                        transferred: item.transferred,
                        total: item.total,
                        status: item.status.clone(),
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        Ok(Snapshot {
            device_id: data.device_id,
            profile: data.profile,
            groups: data.groups,
            messages: recent_messages,
            files,
            nearby_groups,
            pending_join_requests,
            online_members,
            online_peers: peers.len(),
            diagnostics,
            transfers,
        })
    }

    pub fn get_older_messages(
        &self,
        group_id: String,
        before_sent_at: u64,
        before_id: String,
        limit: usize,
    ) -> Result<Vec<ChatMessage>, String> {
        let limit = limit.clamp(1, 200);
        let data = self.lock_data()?;
        let mut messages: Vec<ChatMessage> = data
            .messages
            .iter()
            .filter(|message| message.group_id == group_id)
            .filter(|message| {
                message.sent_at < before_sent_at
                    || (message.sent_at == before_sent_at && message.id < before_id)
            })
            .cloned()
            .collect();
        messages.sort_by(|a, b| a.sent_at.cmp(&b.sent_at).then_with(|| a.id.cmp(&b.id)));
        let start = messages.len().saturating_sub(limit);
        Ok(messages.into_iter().skip(start).collect())
    }

    pub fn search_chat(
        &self,
        query: String,
        group_id: Option<String>,
    ) -> Result<Vec<SearchResultItem>, String> {
        let term = query.trim().to_lowercase();
        if term.is_empty() {
            return Ok(Vec::new());
        }
        let data = self.lock_data()?;
        let mut group_names: HashMap<String, String> = data
            .groups
            .iter()
            .map(|group| (group.id.clone(), group.name.clone()))
            .collect();
        group_names.insert("self".into(), "My messages".into());

        let mut results: Vec<SearchResultItem> = Vec::new();
        for message in &data.messages {
            if let Some(gid) = &group_id {
                if &message.group_id != gid { continue; }
            }
            let group_name = group_names.get(&message.group_id).cloned().unwrap_or_else(|| "Group".into());
            let haystack = format!("{} {} {}", message.body, message.sender_name, if group_id.is_some() { "" } else { &group_name }).to_lowercase();
            if haystack.contains(&term) {
                results.push(SearchResultItem {
                    item_id: message.id.clone(),
                    group_id: message.group_id.clone(),
                    group_name,
                    sent_at: message.sent_at,
                    kind: "message".into(),
                    title: message.body.clone(),
                    detail: format!("Message · {}", message.sender_name),
                });
            }
        }

        for file in &data.files {
            if let Some(gid) = &group_id {
                if &file.transfer.group_id != gid { continue; }
            }
            let group_name = group_names.get(&file.transfer.group_id).cloned().unwrap_or_else(|| "Group".into());
            let haystack = format!("{} {} {}", file.transfer.name, file.transfer.relative_path, if group_id.is_some() { "" } else { &group_name }).to_lowercase();
            if haystack.contains(&term) {
                results.push(SearchResultItem {
                    item_id: file.transfer.id.clone(),
                    group_id: file.transfer.group_id.clone(),
                    group_name,
                    sent_at: file.transfer.sent_at,
                    kind: "file".into(),
                    title: file.transfer.relative_path.clone(),
                    detail: format!("Shared file · {}", file.transfer.size),
                });
            }
        }

        results.sort_by(|a, b| b.sent_at.cmp(&a.sent_at).then_with(|| a.item_id.cmp(&b.item_id)));
        results.truncate(100);
        Ok(results)
    }

    pub fn connect_manual_peer(&self, host: String) -> Result<String, String> {
        let host = host.trim().to_string();
        if host.is_empty() {
            return Err("Enter an IP address.".into());
        }
        let addr: SocketAddr = if host.contains(':') {
            host.parse().map_err(|_| "Enter a valid IP address or IP:port.".to_string())?
        } else {
            format!("{host}:{TCP_PORT}")
                .parse()
                .map_err(|_| "Enter a valid IP address.".to_string())?
        };
        let groups = self.lock_data()?.groups.clone();
        if groups.is_empty() {
            return Err("Create or join a group first.".into());
        }
        let mut ok = 0usize;
        for group in groups {
            let peer = Peer {
                device_id: format!("manual-{addr}"),
                device_name: host.clone(),
                address: addr,
                groups: vec![],
                last_seen: Instant::now(),
            };
            if self.request_sync(&peer, &group, WirePayload::SyncRequest).is_ok() {
                ok += 1;
            }
        }
        if ok == 0 {
            return Err("Could not sync with that host. Make sure C-LAN is open there on the same network.".into());
        }
        Ok(format!("Connected. Synced {ok} group(s)."))
    }

    pub fn join_group_by_ip(&self, host: String, code: String) -> Result<String, String> {
        let host = host.trim();
        if host.is_empty() {
            return Err("Enter the host's IP address.".into());
        }
        let address: SocketAddr = if host.contains(':') {
            host.parse()
                .map_err(|_| "Enter a valid IP address or IP:port.".to_string())?
        } else {
            format!("{host}:{TCP_PORT}")
                .parse()
                .map_err(|_| "Enter a valid IP address.".to_string())?
        };
        let code = normalize_code(&code)?;
        let (profile, device_id) = {
            let data = self.lock_data()?;
            let profile = data
                .profile
                .clone()
                .ok_or_else(|| "Set a device name before joining.".to_string())?;
            (profile, data.device_id.clone())
        };
        let request_id = Uuid::new_v4().to_string();
        let secret = random_secret();
        let public_key = PublicKey::from(&secret);
        let request = JoinByCodePacket {
            request_id: request_id.clone(),
            code_fingerprint: code_fingerprint(&code),
            device_id,
            device_name: profile.name,
            public_key: encode_hex(public_key.as_bytes()),
        };
        let service = self.clone();
        thread::Builder::new()
            .name("clan-join-by-ip".into())
            .spawn(move || {
                let result = service.complete_join_by_ip(address, &request, &secret, &code);
                let message = result
                    .err()
                    .unwrap_or_else(|| "Joined the group by IP.".into());
                service.emit_join_result(message);
            })
            .map_err(|error| format!("Could not start the join request: {error}"))?;
        Ok(request_id)
    }

    fn complete_join_by_ip(
        &self,
        address: SocketAddr,
        request: &JoinByCodePacket,
        secret: &StaticSecret,
        code: &str,
    ) -> Result<(), String> {
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
            .map_err(|error| format!("Could not reach the group host: {error}"))?;
        stream
            .set_read_timeout(Some(JOIN_REQUEST_TIMEOUT))
            .map_err(|error| format!("Could not wait for host approval: {error}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(8)))
            .map_err(|error| format!("Could not send the join request: {error}"))?;
        write_packet(&mut stream, NetworkPacket::JoinByCode(request.clone()))?;
        let packet = read_packet(&mut stream)?;
        let NetworkPacket::JoinDecision(decision) = packet else {
            return Err("The host returned an invalid join response.".into());
        };
        let response = decrypt_join_decision(&decision, &request.request_id, secret)?;
        if !response.approved {
            return Err("The host declined your request to join.".into());
        }
        let group = response
            .group
            .ok_or_else(|| "The host response did not include group access.".to_string())?;
        let code = normalize_code(code)?;
        if code_fingerprint(&code) != request.code_fingerprint {
            return Err("The invite code changed during the join request.".into());
        }
        let group = Group { code, ..group };
        validate_group_owner_proof(&group)?;
        let mut data = self.lock_data()?;
        if let Some(existing) = data.groups.iter().find(|item| item.id == group.id) {
            if existing.code != group.code {
                return Err("The approved group conflicts with one already on this device.".into());
            }
        } else {
            data.groups.push(group.clone());
            self.persist_locked(&data)?;
        }
        drop(data);
        let peer = Peer {
            device_id: format!("ip-{address}"),
            device_name: address.to_string(),
            address,
            groups: Vec::new(),
            last_seen: Instant::now(),
        };
        if let Err(error) = self.request_sync(&peer, &group, WirePayload::Join) {
            eprintln!("C-LAN joined by IP but initial sync failed: {error}");
        }
        self.emit_update();
        self.broadcast_beacon();
        Ok(())
    }

    pub fn request_group_join(&self, group_id: String) -> Result<String, String> {
        let peer = self
            .inner
            .peers
            .read()
            .map_err(|_| "LAN peer list is unavailable.".to_string())?
            .values()
            .find(|peer| peer.groups.iter().any(|group| group.id == group_id))
            .cloned()
            .ok_or_else(|| "That group is no longer visible on this network.".to_string())?;
        let data = self.lock_data()?;
        let profile = data
            .profile
            .clone()
            .ok_or_else(|| "Set a device name before requesting to join.".to_string())?;
        let device_id = data.device_id.clone();
        drop(data);

        let request_id = Uuid::new_v4().to_string();
        let secret = random_secret();
        let public_key = PublicKey::from(&secret);
        let request = JoinRequestPacket {
            request_id: request_id.clone(),
            group_id,
            device_id,
            device_name: profile.name,
            public_key: encode_hex(public_key.as_bytes()),
        };
        let service = self.clone();
        thread::Builder::new()
            .name("clan-join-approval".into())
            .spawn(move || {
                let result = service.request_join_approval(&peer, &request, &secret);
                let message = result
                    .err()
                    .unwrap_or_else(|| "The host approved your group request.".into());
                service.emit_join_result(message);
            })
            .map_err(|error| format!("Could not start the join request: {error}"))?;
        Ok(request_id)
    }

    pub fn approve_join_request(&self, request_id: String) -> Result<(), String> {
        self.respond_to_join_request(&request_id, true)
    }

    pub fn reject_join_request(&self, request_id: String) -> Result<(), String> {
        self.respond_to_join_request(&request_id, false)
    }

    pub fn save_profile(&self, name: String) -> Result<DeviceProfile, String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 32 {
            return Err("Enter a device name between 1 and 32 characters.".into());
        }
        let mut data = self.lock_data()?;
        let id = data
            .profile
            .as_ref()
            .map(|profile| profile.id.clone())
            .unwrap_or_else(|| data.device_id.clone());
        let profile = DeviceProfile {
            id,
            name: name.to_string(),
        };
        data.profile = Some(profile.clone());
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(profile)
    }

    pub fn create_group(&self, name: String) -> Result<Group, String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 48 {
            return Err("Enter a group name between 1 and 48 characters.".into());
        }
        let mut data = self.lock_data()?;
        if data.profile.is_none() {
            return Err("Set a device name before creating a group.".into());
        }
        let signing_key = random_signing_key();
        let owner_public_key = encode_hex(signing_key.verifying_key().as_bytes());
        let mut group = Group {
            id: Uuid::new_v4().to_string(),
            name: name.to_string(),
            code: Uuid::new_v4().simple().to_string().to_uppercase(),
            created_at: now_millis(),
            owner_device_id: Some(data.device_id.clone()),
            owner_public_key: Some(owner_public_key),
            owner_signature: None,
        };
        group.owner_signature = Some(sign_group_metadata(&group, &signing_key)?);
        data.owner_signing_keys
            .insert(group.id.clone(), encode_hex(&signing_key.to_bytes()));
        data.groups.push(group.clone());
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        self.broadcast_beacon();
        Ok(group)
    }

    pub fn claim_legacy_group(&self, group_id: String) -> Result<Group, String> {
        let mut data = self.lock_data()?;
        let index = data
            .groups
            .iter()
            .position(|group| group.id == group_id)
            .ok_or_else(|| "That group is no longer available.".to_string())?;
        let group = &data.groups[index];
        if group.owner_device_id.is_some()
            || group.owner_public_key.is_some()
            || group.owner_signature.is_some()
        {
            return Err("This group already has owner information.".into());
        }

        let signing_key = random_signing_key();
        let owner_public_key = encode_hex(signing_key.verifying_key().as_bytes());
        let mut claimed = group.clone();
        claimed.owner_device_id = Some(data.device_id.clone());
        claimed.owner_public_key = Some(owner_public_key);
        claimed.owner_signature = None;
        claimed.owner_signature = Some(sign_group_metadata(&claimed, &signing_key)?);

        data.owner_signing_keys
            .insert(group_id.clone(), encode_hex(&signing_key.to_bytes()));
        data.groups[index] = claimed.clone();
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        self.broadcast_beacon();
        Ok(claimed)
    }

    pub fn delete_group(
        &self,
        group_id: String,
        confirm_name: String,
    ) -> Result<Vec<String>, String> {
        let mut data = self.lock_data()?;
        let group = data
            .groups
            .iter()
            .find(|group| group.id == group_id)
            .cloned()
            .ok_or_else(|| "That group is no longer available.".to_string())?;
        if confirm_name != group.name {
            return Err("Type the exact group name to confirm deletion.".into());
        }
        if group.owner_device_id.as_deref() != Some(data.device_id.as_str()) {
            return Err("Only the device that created this group can delete it.".into());
        }
        validate_group_owner_proof(&group)?;
        let signing_key = data
            .owner_signing_keys
            .get(&group_id)
            .map(|encoded| decode_signing_key(encoded))
            .transpose()?
            .ok_or_else(|| "This device does not hold the group owner's signing key.".to_string())?;
        let expected_public_key = encode_hex(signing_key.verifying_key().as_bytes());
        if group.owner_public_key.as_deref() != Some(expected_public_key.as_str()) {
            return Err("The group owner key could not be verified.".into());
        }

        let tombstone = sign_group_tombstone(&group, &signing_key)?;
        let mut updated = data.clone();
        updated
            .group_tombstones
            .retain(|existing| existing.group_id != group_id);
        updated.group_tombstones.push(tombstone);
        updated.group_tombstones.sort_by_key(|item| item.deleted_at);
        if updated.group_tombstones.len() > MAX_GROUP_TOMBSTONES {
            let excess = updated.group_tombstones.len() - MAX_GROUP_TOMBSTONES;
            updated.group_tombstones.drain(..excess);
        }
        let files_to_remove = remove_group_records(&mut updated, &group_id);
        self.persist_locked(&updated)?;
        *data = updated;
        drop(data);

        if let Ok(mut pending) = self.inner.pending_joins.lock() {
            pending.retain(|_, request| request.request.group_id != group_id);
        }

        let cleanup_warnings = remove_staged_files(&self.inner.data_dir, files_to_remove);
        self.emit_update();
        self.broadcast_beacon();
        Ok(cleanup_warnings)
    }

    pub fn join_group(&self, code: String) -> Result<Group, String> {
        let code = normalize_code(&code)?;
        let fingerprint = code_fingerprint(&code);
        let peers = self
            .inner
            .peers
            .read()
            .map_err(|_| "LAN peer list is unavailable.".to_string())?;
        let discovered = peers
            .values()
            .find_map(|peer| {
                peer.groups
                    .iter()
                    .find(|group| group.code_fingerprint == fingerprint)
                    .map(|group| (peer.clone(), group.clone()))
            })
            .ok_or_else(|| "No online group matches that code. Check the code and local network.".to_string())?;
        drop(peers);

        let group = Group {
            id: discovered.1.id,
            name: discovered.1.name,
            code,
            created_at: now_millis(),
            owner_device_id: discovered.1.owner_device_id,
            owner_public_key: discovered.1.owner_public_key,
            owner_signature: discovered.1.owner_signature,
        };
        validate_group_owner_proof(&group)?;
        let mut data = self.lock_data()?;
        if let Some(existing) = data.groups.iter().find(|item| item.id == group.id) {
            return Ok(existing.clone());
        }
        data.groups.push(group.clone());
        self.persist_locked(&data)?;
        drop(data);

        if let Err(error) = self.request_sync(&discovered.0, &group, WirePayload::Join) {
            eprintln!("C-LAN joined the group but initial sync failed: {error}");
        }
        self.emit_update();
        self.broadcast_beacon();
        Ok(group)
    }

    pub fn send_message(&self, group_id: String, body: String) -> Result<ChatMessage, String> {
        let body = body.trim();
        if body.is_empty() || body.chars().count() > 4000 {
            return Err("Messages must be between 1 and 4,000 characters.".into());
        }
        let mut data = self.lock_data()?;
        let group = data
            .groups
            .iter()
            .find(|group| group.id == group_id)
            .cloned()
            .ok_or_else(|| "That group is no longer available.".to_string())?;
        let profile = data
            .profile
            .clone()
            .ok_or_else(|| "Set a device name before sending messages.".to_string())?;
        let message = ChatMessage {
            id: Uuid::new_v4().to_string(),
            group_id,
            sender_id: profile.id,
            sender_name: profile.name,
            body: body.to_string(),
            sent_at: now_millis(),
            saved: false,
            delivered_to: Vec::new(),
        };
        data.messages.push(message.clone());
        self.persist_locked(&data)?;
        drop(data);

        self.broadcast_payload(&group, WirePayload::Chat(message.clone()));
        self.emit_update();
        Ok(message)
    }

    pub fn save_note(&self, body: String) -> Result<ChatMessage, String> {
        let body = body.trim();
        if body.is_empty() || body.chars().count() > 4000 {
            return Err("Notes must be between 1 and 4,000 characters.".into());
        }
        let mut data = self.lock_data()?;
        let profile = data
            .profile
            .clone()
            .ok_or_else(|| "Set a device name before saving notes.".to_string())?;
        let message = ChatMessage {
            id: Uuid::new_v4().to_string(),
            group_id: "self".into(),
            sender_id: profile.id,
            sender_name: profile.name,
            body: body.to_string(),
            sent_at: now_millis(),
            saved: false,
            delivered_to: Vec::new(),
        };
        data.messages.push(message.clone());
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(message)
    }

    pub fn toggle_message_saved(&self, message_id: String) -> Result<bool, String> {
        let mut data = self.lock_data()?;
        let message = data.messages.iter_mut().find(|message| message.id == message_id)
            .ok_or_else(|| "Message not found.".to_string())?;
        message.saved = !message.saved;
        let saved = message.saved;
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(saved)
    }

    pub fn delete_message(&self, message_id: String) -> Result<(), String> {
        let mut data = self.lock_data()?;
        let before = data.messages.len();
        data.messages.retain(|message| message.id != message_id);
        if data.messages.len() == before {
            return Err("Message not found.".into());
        }
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(())
    }

    pub fn save_clipboard_entry(
        &self,
        kind: String,
        text: Option<String>,
        image: Option<String>,
    ) -> Result<ClipboardEntry, String> {
        let id = Uuid::new_v4().to_string();
        let (image, image_path) = if kind == "image" {
            if let Some(image_data) = image {
                let bytes = decode_image_data_url(&image_data)?;
                let dir = self.inner.data_dir.join("clipboard");
                fs::create_dir_all(&dir)
                    .map_err(|error| format!("Could not store clipboard image: {error}"))?;
                let path = dir.join(format!("{id}.png"));
                fs::write(&path, bytes)
                    .map_err(|error| format!("Could not store clipboard image: {error}"))?;
                (None, Some(path.to_string_lossy().to_string()))
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        let entry = ClipboardEntry {
            id,
            kind,
            text,
            image,
            image_path,
            pinned: false,
            created_at: now_millis(),
            group_id: None,
        };
        let mut data = self.lock_data()?;
        data.clipboard_entries.push(entry.clone());
        // Auto-expire old unpinned items (30 days), keep RAM/disk bounded.
        let cutoff = now_millis().saturating_sub(30 * 24 * 60 * 60 * 1000);
        let mut expired_paths = Vec::new();
        data.clipboard_entries.retain(|item| {
            let keep = item.pinned || item.created_at >= cutoff;
            if !keep {
                if let Some(path) = &item.image_path { expired_paths.push(path.clone()); }
            }
            keep
        });
        for path in expired_paths { let _ = fs::remove_file(path); }

        const MAX_CLIPBOARD_ENTRIES: usize = 40;
        if data.clipboard_entries.len() > MAX_CLIPBOARD_ENTRIES {
            data.clipboard_entries.sort_by_key(|item| (item.pinned, item.created_at));
            let excess = data.clipboard_entries.len() - MAX_CLIPBOARD_ENTRIES;
            let removed: Vec<ClipboardEntry> = data.clipboard_entries.drain(..excess).collect();
            for old in removed {
                if let Some(path) = old.image_path {
                    let _ = fs::remove_file(path);
                }
            }
        }
        self.persist_locked(&data)?;
        Ok(entry)
    }

    pub fn get_clipboard_entries(&self) -> Result<Vec<ClipboardEntry>, String> {
        let mut entries = self.lock_data()?.clipboard_entries.clone();
        entries.sort_by_key(|entry| entry.created_at);
        // Don't send large base64 image payloads to frontend; images are loaded on demand.
        for entry in &mut entries {
            if entry.image_path.is_some() {
                entry.image = None;
            }
        }
        Ok(entries)
    }

    pub fn get_clipboard_image(&self, id: String) -> Result<String, String> {
        let data = self.lock_data()?;
        let entry = data
            .clipboard_entries
            .iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| "Clipboard item not found.".to_string())?;
        if let Some(path) = &entry.image_path {
            let bytes = fs::read(path)
                .map_err(|error| format!("Could not read clipboard image: {error}"))?;
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            return Ok(format!("data:image/png;base64,{encoded}"));
        }
        if let Some(image) = &entry.image {
            return Ok(image.clone());
        }
        Err("Clipboard image not found.".into())
    }

    pub fn toggle_clipboard_pin(&self, id: String) -> Result<(), String> {
        let mut data = self.lock_data()?;
        let entry = data.clipboard_entries.iter_mut().find(|entry| entry.id == id)
            .ok_or_else(|| "Clipboard item not found.".to_string())?;
        entry.pinned = !entry.pinned;
        self.persist_locked(&data)?;
        Ok(())
    }

    pub fn remove_clipboard_entry(&self, id: String) -> Result<(), String> {
        let mut data = self.lock_data()?;
        let mut removed_path = None;
        data.clipboard_entries.retain(|entry| {
            if entry.id == id {
                removed_path = entry.image_path.clone();
                false
            } else {
                true
            }
        });
        self.persist_locked(&data)?;
        if let Some(path) = removed_path {
            let _ = fs::remove_file(path);
        }
        Ok(())
    }

    pub fn clear_clipboard_entries(&self) -> Result<(), String> {
        let mut data = self.lock_data()?;
        let paths: Vec<String> = data
            .clipboard_entries
            .iter()
            .filter_map(|entry| entry.image_path.clone())
            .collect();
        data.clipboard_entries.clear();
        self.persist_locked(&data)?;
        for path in paths {
            let _ = fs::remove_file(path);
        }
        Ok(())
    }

    pub fn share_clipboard_entry(&self, entry_id: String, group_id: String) -> Result<(), String> {
        let group = self.group(&group_id)?;
        let mut entry = {
            let data = self.lock_data()?;
            data.clipboard_entries
                .iter()
                .find(|item| item.id == entry_id)
                .cloned()
                .ok_or_else(|| "That clipboard item is no longer available.".to_string())?
        };
        entry.group_id = Some(group_id);
        self.broadcast_payload(&group, WirePayload::ClipboardShare { entry });
        Ok(())
    }

    fn store_shared_clipboard(&self, entry: ClipboardEntry) -> Result<(), String> {
        if Uuid::parse_str(&entry.id).is_err()
            || entry.kind.is_empty()
            || entry.kind.len() > 32
            || entry.created_at == 0
        {
            return Err("The received clipboard item was invalid.".into());
        }
        let group_id = entry
            .group_id
            .clone()
            .ok_or_else(|| "The received clipboard item has no group.".to_string())?;
        self.group(&group_id)?;
        let mut data = self.lock_data()?;
        if data.clipboard_entries.iter().any(|item| item.id == entry.id) {
            return Ok(());
        }
        data.clipboard_entries.push(entry);
        if data.clipboard_entries.len() > 200 {
            data.clipboard_entries
                .sort_by_key(|item| (item.pinned, item.created_at));
            let excess = data.clipboard_entries.len() - 200;
            let removed: Vec<ClipboardEntry> = data.clipboard_entries.drain(..excess).collect();
            for item in removed {
                if let Some(path) = item.image_path {
                    let _ = fs::remove_file(path);
                }
            }
        }
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(())
    }

    pub fn retry_transfer(&self, file_id: String) -> Result<(), String> {
        let (group, offer, address) = {
            let data = self.lock_data()?;
            let stored = data
                .files
                .iter()
                .find(|file| file.transfer.id == file_id)
                .ok_or_else(|| "That transfer is no longer available.".to_string())?;
            if stored.transfer.downloaded {
                return Err("That file is already downloaded.".into());
            }
            let group = data
                .groups
                .iter()
                .find(|item| item.id == stored.transfer.group_id)
                .cloned()
                .ok_or_else(|| "That group is no longer available.".to_string())?;
            let offer = FileOffer {
                id: stored.transfer.id.clone(),
                group_id: stored.transfer.group_id.clone(),
                name: stored.transfer.name.clone(),
                relative_path: stored.transfer.relative_path.clone(),
                size: stored.transfer.size,
                sha256: stored.transfer.sha256.clone(),
                sender_id: stored.transfer.sender_id.clone(),
                sent_at: stored.transfer.sent_at,
            };
            let peers = self
                .inner
                .peers
                .read()
                .map_err(|_| "LAN peer list is unavailable.".to_string())?;
            let peer = peers
                .values()
                .find(|peer| {
                    peer.groups.iter().any(|item| item.id == group.id)
                        && peer.device_id == stored.transfer.sender_id
                })
                .or_else(|| {
                    peers
                        .values()
                        .find(|peer| peer.groups.iter().any(|item| item.id == group.id))
                })
                .cloned()
                .ok_or_else(|| "The sender is not online right now.".to_string())?;
            (group, offer, peer.address)
        };
        if let Ok(mut downloading) = self.inner.downloading.lock() {
            downloading.remove(&file_id);
        }
        let relative = safe_relative_path(&offer.relative_path).unwrap_or_default();
        let partial = self
            .inner
            .data_dir
            .join("received")
            .join(&group.id)
            .join(&file_id)
            .join(relative)
            .with_extension("clan-part");
        let from_index = fs::metadata(&partial)
            .map(|meta| (meta.len() / FILE_CHUNK_SIZE as u64) as u32)
            .unwrap_or(0);
        self.queue_download(address, &group, offer, from_index);
        Ok(())
    }

    pub fn send_paths(&self, group_id: String, paths: Vec<String>) -> Result<Vec<FileTransfer>, String> {
        if paths.is_empty() || paths.len() > 100 {
            return Err("Choose between 1 and 100 files or folders.".into());
        }
        let group = self.group(&group_id)?;
        let profile = self
            .lock_data()?
            .profile
            .clone()
            .ok_or_else(|| "Set a device name before sharing files.".to_string())?;
        let mut selected = Vec::new();
        for path in paths {
            collect_files(Path::new(&path), None, &mut selected)?;
        }
        if selected.is_empty() {
            return Err("The selected folders did not contain any files.".into());
        }

        let mut transfers = Vec::new();
        for (source, relative) in selected {
            let relative_path = safe_relative_path(&relative)
                .ok_or_else(|| "A selected file has an invalid folder path.".to_string())?;
            let id = Uuid::new_v4().to_string();
            let destination = self.inner.data_dir.join("shared").join(&id);
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent)
                    .map_err(|error| format!("Could not prepare the file transfer: {error}"))?;
            }
            fs::copy(&source, &destination)
                .map_err(|error| format!("Could not stage {}: {error}", source.display()))?;
            let metadata = fs::metadata(&destination)
                .map_err(|error| format!("Could not read staged file: {error}"))?;
            let sha256 = hash_file(&destination)?;
            let transfer = FileTransfer {
                id,
                group_id: group.id.clone(),
                sender_id: profile.id.clone(),
                name: source
                    .file_name()
                    .and_then(|part| part.to_str())
                    .unwrap_or("file")
                    .to_string(),
                relative_path,
                size: metadata.len(),
                sha256,
                downloaded: true,
                sent_at: now_millis(),
            };
            let record = StoredFile {
                transfer: transfer.clone(),
                source_path: Some(destination),
            };
            let mut data = self.lock_data()?;
            data.files.push(record);
            self.persist_locked(&data)?;
            drop(data);
            let offer = FileOffer {
                id: transfer.id.clone(),
                group_id: group.id.clone(),
                name: transfer.name.clone(),
                relative_path: transfer.relative_path.clone(),
                size: transfer.size,
                sha256: transfer.sha256.clone(),
                sender_id: profile.id.clone(),
                sent_at: transfer.sent_at,
            };
            self.broadcast_payload(&group, WirePayload::FileOffer(offer));
            transfers.push(transfer);
        }
        self.emit_update();
        Ok(transfers)
    }

    pub fn get_file_preview(&self, file_id: String) -> Result<String, String> {
        let (source, name) = {
            let data = self.lock_data()?;
            let file = data
                .files
                .iter()
                .find(|file| file.transfer.id == file_id)
                .ok_or_else(|| "That file is not available.".to_string())?;
            let source = file
                .source_path
                .clone()
                .ok_or_else(|| "That file has not finished downloading.".to_string())?;
            (source, file.transfer.name.clone())
        };
        let metadata = fs::metadata(&source)
            .map_err(|error| format!("Could not read file: {error}"))?;
        if metadata.len() > 10 * 1024 * 1024 {
            return Err("Preview is limited to 10 MB.".into());
        }
        let bytes = fs::read(&source).map_err(|error| format!("Could not read file: {error}"))?;
        let lower = name.to_lowercase();
        let mime = if lower.ends_with(".png") { "image/png" }
            else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") { "image/jpeg" }
            else if lower.ends_with(".gif") { "image/gif" }
            else if lower.ends_with(".webp") { "image/webp" }
            else if lower.ends_with(".pdf") { "application/pdf" }
            else { "application/octet-stream" };
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(format!("data:{mime};base64,{encoded}"))
    }

    pub fn export_file(&self, file_id: String, destination: String) -> Result<(), String> {
        let source = {
            let data = self.lock_data()?;
            data.files
                .iter()
                .find(|file| file.transfer.id == file_id)
                .and_then(|file| file.source_path.clone())
                .ok_or_else(|| "That file has not finished downloading.".to_string())?
        };
        let destination = PathBuf::from(destination);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Could not prepare the destination folder: {error}"))?;
        }
        fs::copy(source, &destination)
            .map_err(|error| format!("Could not save the file to the selected location: {error}"))?;
        Ok(())
    }

    fn accept_loop(&self, listener: TcpListener) {
        loop {
            match listener.accept() {
                Ok((stream, address)) => {
                    let service = self.clone();
                    let _ = thread::Builder::new()
                        .name("clan-peer-connection".into())
                        .spawn(move || service.handle_connection(stream, address));
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(100));
                }
                Err(error) => {
                    eprintln!("C-LAN listener error: {error}");
                    thread::sleep(Duration::from_millis(500));
                }
            }
        }
    }

    fn discovery_loop(&self, socket: UdpSocket) {
        let mut last_beacon = Instant::now() - BEACON_INTERVAL;
        let mut buffer = [0u8; 65535];
        loop {
            if last_beacon.elapsed() >= BEACON_INTERVAL {
                self.send_beacon(&socket);
                last_beacon = Instant::now();
            }

            match socket.recv_from(&mut buffer) {
                Ok((length, address)) => {
                    let packet = &buffer[..length];
                    if packet.starts_with(SCAN_MAGIC) {
                        // A peer is actively scanning this subnet. Reply
                        // directly to its discovery port with our beacon.
                        self.send_beacon_to(&socket, SocketAddr::new(address.ip(), UDP_PORT));
                    } else if let Ok(beacon) = serde_json::from_slice::<Beacon>(packet) {
                        self.receive_beacon(beacon, address);
                    }
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(120));
                }
                Err(error) => {
                    eprintln!("C-LAN discovery error: {error}");
                    thread::sleep(Duration::from_millis(500));
                }
            }
            self.remove_expired_peers();
        }
    }

    fn beacon_bytes(&self) -> Option<Vec<u8>> {
        let data = match self.lock_data() {
            Ok(data) => data.clone(),
            Err(error) => {
                eprintln!("{error}");
                return None;
            }
        };
        let mut beacon = Beacon {
            device_id: data.device_id,
            device_name: data
                .profile
                .as_ref()
                .map(|profile| profile.name.clone())
                .unwrap_or_else(|| "C-LAN device".into()),
            groups: data
                .groups
                .iter()
                .map(|group| AdvertisedGroup {
                    id: group.id.clone(),
                    name: group.name.clone(),
                    code_fingerprint: code_fingerprint(&group.code),
                    owner_device_id: group.owner_device_id.clone(),
                    owner_public_key: group.owner_public_key.clone(),
                    owner_signature: group.owner_signature.clone(),
                })
                .collect(),
            deleted_groups: data
                .group_tombstones
                .iter()
                .rev()
                .take(MAX_GROUP_TOMBSTONES)
                .cloned()
                .collect(),
        };
        // Rotate deletion notices so every tombstone is advertised over
        // successive beacons, then trim to a single MTU-sized datagram.
        let cursor = self
            .inner
            .beacon_cursor
            .lock()
            .map(|mut cursor| {
                let current = *cursor;
                *cursor = current.wrapping_add(1);
                current
            })
            .unwrap_or(0);
        if !beacon.deleted_groups.is_empty() {
            let start = cursor % beacon.deleted_groups.len();
            beacon.deleted_groups.rotate_left(start);
        }
        if !beacon.groups.is_empty() {
            let start = cursor % beacon.groups.len();
            beacon.groups.rotate_left(start);
        }
        let bytes = loop {
            match serde_json::to_vec(&beacon) {
                Ok(bytes) if bytes.len() <= MAX_BEACON_BYTES => break bytes,
                Ok(_) => {
                    if beacon.deleted_groups.pop().is_none() && beacon.groups.pop().is_none() {
                        break serde_json::to_vec(&beacon).unwrap_or_default();
                    }
                }
                Err(error) => {
                    eprintln!("C-LAN could not encode a discovery beacon: {error}");
                    return None;
                }
            }
        };
        if bytes.is_empty() {
            None
        } else {
            Some(bytes)
        }
    }

    fn send_beacon_to(&self, socket: &UdpSocket, address: SocketAddr) {
        let Some(bytes) = self.beacon_bytes() else {
            return;
        };
        match socket.send_to(&bytes, address) {
            Ok(_) => {
                if let Ok(mut state) = self.inner.network_state.lock() {
                    state.last_beacon_sent = Some(now_millis());
                    state.last_error = None;
                }
            }
            Err(error) => {
                let message = format!("C-LAN could not send a discovery beacon: {error}");
                eprintln!("{message}");
                if let Ok(mut state) = self.inner.network_state.lock() {
                    state.last_error = Some(message);
                    state.error_count = state.error_count.saturating_add(1);
                }
            }
        }
    }

    fn send_beacon(&self, socket: &UdpSocket) {
        self.send_beacon_to(socket, SocketAddr::new(Ipv4Addr::BROADCAST.into(), UDP_PORT));
    }

    fn broadcast_beacon(&self) {
        if let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) {
            let _ = socket.set_broadcast(true);
            self.send_beacon(&socket);
        }
    }

    /// Actively probe every address on the local /24 subnet. Each C-LAN peer
    /// replies with a beacon directly to this device's discovery port, so this
    /// works even when broadcast packets are filtered by the OS or network.
    pub fn scan_network(&self) -> Result<String, String> {
        let local = local_ipv4().ok();
        let device_id = self.lock_data()?.device_id.clone();
        let mut probe = SCAN_MAGIC.to_vec();
        probe.extend_from_slice(device_id.as_bytes());
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
            .map_err(|error| format!("Could not start a network scan: {error}"))?;
        socket
            .set_broadcast(true)
            .map_err(|error| format!("Could not enable network scanning: {error}"))?;
        let mut sent = 0usize;
        let message = if let Some(local) = local {
            let base = u32::from(local) & 0xffff_ff00;
            for octet in 1u8..=254 {
                let target = Ipv4Addr::from(base | u32::from(octet));
                if target == local {
                    continue;
                }
                if socket.send_to(&probe, (target, UDP_PORT)).is_ok() {
                    sent += 1;
                }
            }
            format!(
                "Scanned {sent} addresses on {}/24. Nearby peers will appear shortly.",
                Ipv4Addr::from(base)
            )
        } else {
            "Could not detect the local subnet; scanned via broadcast instead.".to_string()
        };
        let _ = socket.send_to(&probe, (Ipv4Addr::BROADCAST, UDP_PORT));
        if let Ok(mut state) = self.inner.network_state.lock() {
            state.last_scan_at = Some(now_millis());
            state.last_scan_targets = sent;
        }
        self.emit_update();
        Ok(message)
    }

    fn receive_beacon(&self, mut beacon: Beacon, source: SocketAddr) {
        let local_id = match self.lock_data() {
            Ok(data) => data.device_id.clone(),
            Err(_) => return,
        };
        if beacon.device_id == local_id {
            return;
        }
        if let Ok(mut state) = self.inner.network_state.lock() {
            state.last_beacon_received = Some(now_millis());
        }
        beacon.deleted_groups.truncate(MAX_GROUP_TOMBSTONES);
        for tombstone in &beacon.deleted_groups {
            if let Err(error) = self.apply_group_tombstone(tombstone) {
                eprintln!("C-LAN could not apply a group deletion notice: {error}");
            }
        }
        let mut known_tombstones = match self.lock_data() {
            Ok(data) => data.group_tombstones.clone(),
            Err(_) => return,
        };
        known_tombstones.extend(
            beacon
                .deleted_groups
                .iter()
                .filter(|tombstone| validate_group_tombstone(tombstone).is_ok())
                .cloned(),
        );
        beacon.groups.retain(|group| {
            !known_tombstones.iter().any(|tombstone| {
                if tombstone.group_id != group.id {
                    return false;
                }
                let advertised_has_owner = group.owner_device_id.is_some()
                    || group.owner_public_key.is_some()
                    || group.owner_signature.is_some();
                if !advertised_has_owner {
                    return validate_group_tombstone(tombstone).is_ok();
                }
                tombstone.owner_device_id == group.owner_device_id.as_deref().unwrap_or("")
                    && tombstone.owner_public_key == group.owner_public_key.as_deref().unwrap_or("")
            })
        });
        let address = SocketAddr::new(source.ip(), TCP_PORT);
        let mut changed = false;
        if let Ok(mut peers) = self.inner.peers.write() {
            changed = peers
                .get(&beacon.device_id)
                .map(|peer| {
                    peer.device_name != beacon.device_name
                        || peer.address != address
                        || peer.groups != beacon.groups
                })
                .unwrap_or(true);
            peers.insert(
                beacon.device_id.clone(),
                Peer {
                    device_id: beacon.device_id.clone(),
                    device_name: beacon.device_name,
                    address,
                    groups: beacon.groups,
                    last_seen: Instant::now(),
                },
            );
        }
        self.sync_matching_groups(&beacon.device_id);
        if changed {
            self.emit_update();
        }
    }

    fn apply_group_tombstone(&self, tombstone: &GroupTombstone) -> Result<bool, String> {
        if validate_group_tombstone(tombstone).is_err() {
            return Ok(false);
        }
        let mut data = self.lock_data()?;
        if let Some(existing) = data
            .group_tombstones
            .iter()
            .find(|existing| existing.group_id == tombstone.group_id)
        {
            return Ok(existing == tombstone);
        }
        let Some(group) = data
            .groups
            .iter()
            .find(|group| group.id == tombstone.group_id)
        else {
            return Ok(false);
        };
        if !group_matches_tombstone(group, tombstone) {
            return Ok(false);
        }

        let mut updated = data.clone();
        let paths = remove_group_records(&mut updated, &tombstone.group_id);
        updated.group_tombstones.push(tombstone.clone());
        updated.group_tombstones.sort_by_key(|item| item.deleted_at);
        if updated.group_tombstones.len() > MAX_GROUP_TOMBSTONES {
            let excess = updated.group_tombstones.len() - MAX_GROUP_TOMBSTONES;
            updated.group_tombstones.drain(..excess);
        }
        self.persist_locked(&updated)?;
        *data = updated;
        drop(data);

        if let Ok(mut pending) = self.inner.pending_joins.lock() {
            pending.retain(|_, request| request.request.group_id != tombstone.group_id);
        }

        let warnings = remove_staged_files(&self.inner.data_dir, paths);
        if !warnings.is_empty() {
            eprintln!("C-LAN deletion cleanup warning: {}", warnings.join(" "));
        }
        self.emit_update();
        Ok(true)
    }

    fn sync_matching_groups(&self, peer_id: &str) {
        let peer = match self.inner.peers.read() {
            Ok(peers) => peers.get(peer_id).cloned(),
            Err(_) => None,
        };
        let Some(peer) = peer else { return };
        let groups = match self.lock_data() {
            Ok(data) => data.groups.clone(),
            Err(_) => return,
        };
        for group in groups {
            if !peer.groups.iter().any(|item| item.id == group.id) {
                continue;
            }
            let key = (peer.device_id.clone(), group.id.clone());
            let should_sync = self
                .inner
                .last_sync
                .lock()
                .map(|mut last_sync| {
                    let ready = last_sync
                        .get(&key)
                        .map(|instant| instant.elapsed() >= SYNC_INTERVAL)
                        .unwrap_or(true);
                    if ready {
                        last_sync.insert(key, Instant::now());
                    }
                    ready
                })
                .unwrap_or(false);
            if should_sync {
                let service = self.clone();
                let peer = peer.clone();
                let _ = thread::Builder::new()
                    .name("clan-group-sync".into())
                    .spawn(move || {
                        if let Err(error) = service.request_sync(&peer, &group, WirePayload::SyncRequest) {
                            eprintln!("C-LAN group sync failed: {error}");
                        }
                    });
            }
        }
    }

    fn remove_expired_peers(&self) {
        if let Ok(mut peers) = self.inner.peers.write() {
            let previous_len = peers.len();
            peers.retain(|_, peer| peer.last_seen.elapsed() < Duration::from_secs(10));
            if peers.len() != previous_len {
                drop(peers);
                self.emit_update();
            }
        }
    }

    fn expire_pending_joins(&self) {
        if let Ok(mut pending) = self.inner.pending_joins.lock() {
            let previous_len = pending.len();
            pending.retain(|_, request| {
                request.received_at.elapsed() < JOIN_REQUEST_TIMEOUT
            });
            if pending.len() != previous_len {
                drop(pending);
                self.emit_update();
            }
        }
    }

    fn register_join_request(
        &self,
        stream: TcpStream,
        request: JoinRequestPacket,
    ) -> Result<(), String> {
        if Uuid::parse_str(&request.request_id).is_err()
            || Uuid::parse_str(&request.group_id).is_err()
            || Uuid::parse_str(&request.device_id).is_err()
            || request.device_name.trim().is_empty()
            || request.device_name.chars().count() > 32
            || decode_public_key(&request.public_key).is_err()
        {
            return Err("The join request was invalid.".into());
        }
        let public_key = decode_public_key(&request.public_key)?;
        let probe_secret = random_secret();
        let shared = probe_secret.diffie_hellman(&public_key);
        if shared.as_bytes().iter().all(|byte| *byte == 0) {
            return Err("The join request used an invalid encryption key.".into());
        }
        self.group(&request.group_id)?;
        stream
            .set_read_timeout(Some(JOIN_REQUEST_TIMEOUT))
            .map_err(|error| format!("Could not keep the join request open: {error}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(8)))
            .map_err(|error| format!("Could not configure the join response: {error}"))?;
        let mut pending = self
            .inner
            .pending_joins
            .lock()
            .map_err(|_| "Pending join requests are unavailable.".to_string())?;
        if pending.len() >= MAX_PENDING_JOIN_REQUESTS {
            return Err("There are too many pending join requests.".into());
        }
        if pending.contains_key(&request.request_id) {
            return Err("That join request has already been received.".into());
        }
        pending.insert(
            request.request_id.clone(),
            PendingJoin {
                request,
                stream,
                received_at: Instant::now(),
            },
        );
        drop(pending);
        self.emit_update();
        Ok(())
    }

    fn respond_to_join_request(&self, request_id: &str, approved: bool) -> Result<(), String> {
        self.expire_pending_joins();
        let pending = self
            .inner
            .pending_joins
            .lock()
            .map_err(|_| "Pending join requests are unavailable.".to_string())?
            .remove(request_id)
            .ok_or_else(|| "That join request has expired or was already handled.".to_string())?;
        if pending.received_at.elapsed() >= JOIN_REQUEST_TIMEOUT {
            self.emit_update();
            return Err("That join request has expired.".into());
        }
        let response_result = (|| {
            let group = if approved {
                Some(self.group(&pending.request.group_id)?)
            } else {
                None
            };
            let response = encrypt_join_decision(&pending.request, approved, group.as_ref())?;
            let mut stream = pending.stream;
            write_packet(&mut stream, NetworkPacket::JoinDecision(response))
        })();
        self.emit_update();
        response_result
    }

    fn request_join_approval(
        &self,
        peer: &Peer,
        request: &JoinRequestPacket,
        secret: &StaticSecret,
    ) -> Result<(), String> {
        let mut stream = TcpStream::connect_timeout(&peer.address, Duration::from_secs(3))
            .map_err(|error| format!("Could not reach the group host: {error}"))?;
        stream
            .set_read_timeout(Some(JOIN_REQUEST_TIMEOUT))
            .map_err(|error| format!("Could not wait for host approval: {error}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(8)))
            .map_err(|error| format!("Could not send the join request: {error}"))?;
        write_packet(&mut stream, NetworkPacket::JoinRequest(request.clone()))?;
        let packet = read_packet(&mut stream)?;
        let NetworkPacket::JoinDecision(decision) = packet else {
            return Err("The host returned an invalid join response.".into());
        };
        let response = decrypt_join_decision(&decision, request.request_id.as_str(), secret)?;
        if !response.approved {
            return Err("The host declined your request to join.".into());
        }
        let group = response
            .group
            .ok_or_else(|| "The host response did not include group access.".to_string())?;
        if group.id != request.group_id {
            return Err("The host approved a different group.".into());
        }
        self.store_approved_group(peer, group)
    }

    fn store_approved_group(&self, peer: &Peer, group: Group) -> Result<(), String> {
        let code = normalize_code(&group.code)?;
        let advertised = peer
            .groups
            .iter()
            .find(|advertised| advertised.id == group.id)
            .ok_or_else(|| "The approved group is no longer visible.".to_string())?;
        if advertised.code_fingerprint != code_fingerprint(&code) {
            return Err("The approved group details did not match the discovery beacon.".into());
        }
        let group = Group { code, ..group };
        validate_group_owner_proof(&group)?;
        if advertised.owner_device_id != group.owner_device_id
            || advertised.owner_public_key != group.owner_public_key
            || advertised.owner_signature != group.owner_signature
        {
            return Err("The approved group owner details did not match discovery.".into());
        }
        let mut data = self.lock_data()?;
        if let Some(existing) = data.groups.iter().find(|existing| existing.id == group.id) {
            if existing.code != group.code {
                return Err("The approved group conflicts with a group already on this device.".into());
            }
        } else {
            data.groups.push(group.clone());
            self.persist_locked(&data)?;
        }
        drop(data);
        if let Err(error) = self.request_sync(peer, &group, WirePayload::Join) {
            eprintln!("C-LAN joined the approved group but initial sync failed: {error}");
        }
        self.emit_update();
        self.broadcast_beacon();
        Ok(())
    }

    fn handle_connection(&self, mut stream: TcpStream, source: SocketAddr) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
        let packet = match read_packet(&mut stream) {
            Ok(packet) => packet,
            Err(_) => return,
        };
        let frame = match packet {
            NetworkPacket::Encrypted(frame) => frame,
            NetworkPacket::JoinRequest(request) => {
                if let Err(error) = self.register_join_request(stream, request) {
                    eprintln!("C-LAN rejected a join request from {source}: {error}");
                }
                return;
            }
            NetworkPacket::JoinByCode(request) => {
                let group = self.lock_data().ok().and_then(|data| {
                    data.groups
                        .iter()
                        .find(|group| code_fingerprint(&group.code) == request.code_fingerprint)
                        .cloned()
                });
                let Some(group) = group else { return };
                let join_request = JoinRequestPacket {
                    request_id: request.request_id,
                    group_id: group.id,
                    device_id: request.device_id,
                    device_name: request.device_name,
                    public_key: request.public_key,
                };
                if let Err(error) = self.register_join_request(stream, join_request) {
                    eprintln!("C-LAN rejected a join-by-IP request from {source}: {error}");
                }
                return;
            }
            NetworkPacket::JoinDecision(_) => return,
        };
        let group = match self.group(&frame.group_id) {
            Ok(group) => group,
            Err(_) => return,
        };
        let payload = match decrypt_payload(&frame, &group.code) {
            Ok(payload) => payload,
            Err(_) => return,
        };

        match payload {
            WirePayload::Join | WirePayload::SyncRequest => {
                let responses = match self.sync_responses(&group.id) {
                    Ok(response) => response,
                    Err(error) => {
                        eprintln!("{error}");
                        return;
                    }
                };
                for response in responses {
                    if let Err(error) = write_payload(&mut stream, &group, response) {
                        eprintln!("{error}");
                        return;
                    }
                }
            }
            WirePayload::Chat(message) => {
                if valid_remote_message(&message, &group.id) {
                    let message_id = message.id.clone();
                    if let Err(error) = self.store_message(message) {
                        eprintln!("{error}");
                    } else {
                        let device_id = self
                            .lock_data()
                            .ok()
                            .map(|data| data.device_id.clone())
                            .unwrap_or_default();
                        let ack_peer = Peer {
                            device_id: format!("ack-{source}"),
                            device_name: "ack".into(),
                            address: source,
                            groups: Vec::new(),
                            last_seen: Instant::now(),
                        };
                        let ack = WirePayload::DeliveryAck {
                            message_id,
                            device_id,
                        };
                        if let Err(error) = self.send_payload(&ack_peer, &group, ack) {
                            eprintln!("C-LAN could not send a delivery receipt: {error}");
                        }
                    }
                }
            }
            WirePayload::FileOffer(offer) => {
                if valid_file_offer(&offer, &group.id) {
                    if let Err(error) = self.store_offer(offer.clone()) {
                        eprintln!("{error}");
                    } else {
                        self.queue_download(source, &group, offer, 0);
                    }
                }
            }
            WirePayload::FetchFile {
                file_id,
                from_index,
            } => {
                if let Err(error) = self.serve_file(&mut stream, &group, &file_id, from_index) {
                    eprintln!("{error}");
                }
            }
            WirePayload::SyncResponse {
                messages,
                files,
                done,
            } => {
                if let Err(error) = self.apply_sync_response(&group, messages, files, source, done) {
                    eprintln!("C-LAN could not save synchronized data: {error}");
                }
            }
            WirePayload::ClipboardShare { entry } => {
                if entry.group_id.as_deref() == Some(group.id.as_str()) {
                    if let Err(error) = self.store_shared_clipboard(entry) {
                        eprintln!("C-LAN could not store a shared clipboard item: {error}");
                    }
                }
            }
            WirePayload::DeliveryAck {
                message_id,
                device_id,
            } => {
                self.record_delivery(&message_id, &device_id);
            }
            WirePayload::FileChunk { .. } | WirePayload::FileEnd { .. } => {}
        }
    }

    fn record_delivery(&self, message_id: &str, device_id: &str) {
        let mut changed = false;
        if let Ok(mut data) = self.lock_data() {
            if let Some(message) = data.messages.iter_mut().find(|item| item.id == message_id) {
                if !message.delivered_to.iter().any(|id| id == device_id) {
                    message.delivered_to.push(device_id.to_string());
                    changed = true;
                }
            }
            if changed {
                let _ = self.persist_locked(&data);
            }
        }
        if changed {
            self.emit_update();
        }
    }

    fn request_sync(&self, peer: &Peer, group: &Group, payload: WirePayload) -> Result<(), String> {
        let mut stream = TcpStream::connect_timeout(&peer.address, Duration::from_secs(2))
            .map_err(|error| format!("Could not connect to {}: {error}", peer.device_name))?;
        stream
            .set_read_timeout(Some(Duration::from_secs(8)))
            .map_err(|error| format!("Could not configure peer connection: {error}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(8)))
            .map_err(|error| format!("Could not configure peer connection: {error}"))?;
        write_payload(&mut stream, group, payload)?;
        loop {
            let packet = read_packet(&mut stream)?;
            let NetworkPacket::Encrypted(frame) = packet else {
                return Err("The peer returned an unexpected response.".into());
            };
            let response = decrypt_payload(&frame, &group.code)?;
            if let WirePayload::SyncResponse {
                messages,
                files,
                done,
            } = response
            {
                self.apply_sync_response(group, messages, files, peer.address, done)?;
                if done {
                    return Ok(());
                }
            } else {
                return Err("The peer returned an unexpected response.".into());
            }
        }
    }

    fn sync_responses(&self, group_id: &str) -> Result<Vec<WirePayload>, String> {
        let data = self.lock_data()?;
        let mut messages = data
            .messages
            .iter()
            .filter(|message| message.group_id == group_id)
            .cloned()
            .collect::<Vec<_>>();
        messages.sort_by_key(|message| message.sent_at);
        let mut files: Vec<FileOffer> = data
            .files
            .iter()
            .filter(|file| {
                file.transfer.group_id == group_id
                    && file
                        .source_path
                        .as_ref()
                        .is_some_and(|path| path.is_file())
            })
            .map(|file| {
                FileOffer {
                    id: file.transfer.id.clone(),
                    group_id: file.transfer.group_id.clone(),
                    name: file.transfer.name.clone(),
                    relative_path: file.transfer.relative_path.clone(),
                    size: file.transfer.size,
                    sha256: file.transfer.sha256.clone(),
                    sender_id: file.transfer.sender_id.clone(),
                    sent_at: file.transfer.sent_at,
                }
            })
            .collect();
        files.sort_by_key(|file: &FileOffer| file.sent_at);

        const BATCH_SIZE: usize = 40;
        let batch_count = messages
            .len()
            .div_ceil(BATCH_SIZE)
            .max(files.len().div_ceil(BATCH_SIZE))
            .max(1);
        Ok((0..batch_count)
            .map(|batch| {
                let start = batch * BATCH_SIZE;
                let message_start = start.min(messages.len());
                let file_start = start.min(files.len());
                WirePayload::SyncResponse {
                    messages: messages[message_start..(message_start + BATCH_SIZE).min(messages.len())]
                        .to_vec(),
                    files: files[file_start..(file_start + BATCH_SIZE).min(files.len())].to_vec(),
                    done: batch + 1 == batch_count,
                }
            })
            .collect())
    }

    fn apply_sync_response(
        &self,
        group: &Group,
        messages: Vec<ChatMessage>,
        files: Vec<FileOffer>,
        source: SocketAddr,
        done: bool,
    ) -> Result<(), String> {
        let mut added_files = Vec::new();
        {
            let mut data = self.lock_data()?;
            let mut known_messages: HashSet<String> =
                data.messages.iter().map(|message| message.id.clone()).collect();
            data.messages.extend(messages.into_iter().filter(|message| {
                valid_remote_message(message, &group.id)
                    && known_messages.insert(message.id.clone())
            }));
            for offer in files {
                if !valid_file_offer(&offer, &group.id) {
                    continue;
                }
                if let Some(existing) = data.files.iter().find(|file| file.transfer.id == offer.id) {
                    if !existing.transfer.downloaded {
                        added_files.push(offer);
                    }
                    continue;
                }
                let transfer = transfer_from_offer(&offer);
                data.files.push(StoredFile {
                    transfer,
                    source_path: None,
                });
                added_files.push(offer);
            }
            self.persist_locked(&data)?;
        }
        if done {
            self.emit_update();
        }
        for offer in added_files {
            self.queue_download(source, group, offer, 0);
        }
        Ok(())
    }

    fn store_message(&self, message: ChatMessage) -> Result<(), String> {
        let mut data = self.lock_data()?;
        if data.messages.iter().any(|item| item.id == message.id) {
            return Ok(());
        }
        data.messages.push(message);
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(())
    }

    fn store_offer(&self, offer: FileOffer) -> Result<(), String> {
        let mut data = self.lock_data()?;
        if data.files.iter().any(|file| file.transfer.id == offer.id) {
            return Ok(());
        }
        data.files.push(StoredFile {
            transfer: transfer_from_offer(&offer),
            source_path: None,
        });
        self.persist_locked(&data)?;
        drop(data);
        self.emit_update();
        Ok(())
    }

    fn queue_download(&self, source: SocketAddr, group: &Group, offer: FileOffer, from_index: u32) {
        match self.lock_data() {
            Ok(data) => {
                if data
                    .files
                    .iter()
                    .any(|file| file.transfer.id == offer.id && file.transfer.downloaded)
                {
                    return;
                }
            }
            Err(error) => {
                eprintln!("C-LAN could not check the file transfer state: {error}");
                return;
            }
        }
        let inserted = match self.inner.downloading.lock() {
            Ok(mut downloading) => downloading.insert(offer.id.clone()),
            Err(_) => {
                eprintln!("C-LAN could not track the file transfer.");
                return;
            }
        };
        if !inserted {
            return;
        }
        if let Ok(mut transfers) = self.inner.transfers.lock() {
            transfers.insert(
                offer.id.clone(),
                TransferProgressState {
                    name: offer.name.clone(),
                    direction: "download".into(),
                    transferred: 0,
                    total: offer.size,
                    status: "active".into(),
                    cancelled: false,
                },
            );
            let excess = transfers.len().saturating_sub(100);
            if excess > 0 {
                let stale: Vec<String> = transfers
                    .iter()
                    .filter(|(_, item)| item.status != "active")
                    .take(excess)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in stale {
                    transfers.remove(&id);
                }
            }
        }
        let service = self.clone();
        let group = group.clone();
        let download_id = offer.id.clone();
        let cleanup_id = offer.id.clone();
        let spawn_result = thread::Builder::new()
            .name("clan-file-download".into())
            .spawn(move || {
                if let Err(error) = service.download_file(source, &group, &offer, from_index) {
                    eprintln!("C-LAN file transfer failed: {error}");
                }
                match service.inner.downloading.lock() {
                    Ok(mut downloading) => {
                        downloading.remove(&download_id);
                    }
                    Err(_) => eprintln!("C-LAN could not clear the completed file transfer."),
                }
            });
        if let Err(error) = spawn_result {
            if let Ok(mut downloading) = self.inner.downloading.lock() {
                downloading.remove(&cleanup_id);
            }
            eprintln!("Could not start file transfer: {error}");
        }
    }

    fn download_file(
        &self,
        peer: SocketAddr,
        group: &Group,
        offer: &FileOffer,
        from_index: u32,
    ) -> Result<(), String> {
        let destination_root = self
            .inner
            .data_dir
            .join("received")
            .join(&group.id)
            .join(&offer.id);
        let relative = safe_relative_path(&offer.relative_path)
            .ok_or_else(|| "The received file path is invalid.".to_string())?;
        let destination = destination_root.join(relative);
        let parent = destination
            .parent()
            .ok_or_else(|| "The received file path is invalid.".to_string())?;
        fs::create_dir_all(parent)
            .map_err(|error| format!("Could not prepare the received file: {error}"))?;
        let temporary = destination.with_extension("clan-part");

        let mut stream = TcpStream::connect_timeout(&peer, Duration::from_secs(3))
            .map_err(|error| format!("Could not connect to the sending device: {error}"))?;
        stream
            .set_read_timeout(Some(Duration::from_secs(15)))
            .map_err(|error| format!("Could not configure the file transfer: {error}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(15)))
            .map_err(|error| format!("Could not configure the file transfer: {error}"))?;
        write_payload(
            &mut stream,
            group,
            WirePayload::FetchFile {
                file_id: offer.id.clone(),
                from_index,
            },
        )?;

        let mut received_size = if from_index > 0 {
            fs::metadata(&temporary).map(|meta| meta.len()).unwrap_or(0)
        } else {
            0
        };
        let receive_result = (|| {
            let mut output = if from_index > 0 {
                OpenOptions::new()
                    .append(true)
                    .open(&temporary)
                    .map_err(|error| format!("Could not resume the received file: {error}"))?
            } else {
                File::create(&temporary)
                    .map_err(|error| format!("Could not create the received file: {error}"))?
            };
            let mut expected_index = from_index;
            loop {
                let packet = read_packet(&mut stream)?;
                let NetworkPacket::Encrypted(frame) = packet else {
                    return Err("The sender returned an invalid file chunk.".into());
                };
                let payload = decrypt_payload(&frame, &group.code)?;
                match payload {
                    WirePayload::FileChunk {
                        file_id,
                        index,
                        data,
                    } if file_id == offer.id && index == expected_index => {
                        let bytes = decode_hex(&data)?;
                        received_size = received_size.saturating_add(bytes.len() as u64);
                        if received_size > offer.size {
                            return Err("The received file exceeded its advertised size.".into());
                        }
                        output
                            .write_all(&bytes)
                            .map_err(|error| format!("Could not write the received file: {error}"))?;
                        expected_index = expected_index.saturating_add(1);
                        let snapshot = {
                            let mut transfers = self
                                .inner
                                .transfers
                                .lock()
                                .map_err(|_| "Transfer list is unavailable.".to_string())?;
                            let item = transfers
                                .get_mut(&offer.id)
                                .ok_or_else(|| "Transfer was not tracked.".to_string())?;
                            if item.cancelled {
                                return Err("Transfer cancelled.".into());
                            }
                            item.transferred = received_size;
                            item.clone()
                        };
                        self.emit_transfer(&offer.id, &snapshot);
                    }
                    WirePayload::FileEnd { file_id } if file_id == offer.id => {
                        if received_size != offer.size {
                            return Err("The received file was incomplete.".into());
                        }
                        break;
                    }
                    _ => return Err("The sender returned an invalid file chunk.".into()),
                }
            }
            output
                .flush()
                .map_err(|error| format!("Could not finish the received file: {error}"))?;
            Ok::<(), String>(())
        })();
        if let Err(error) = receive_result {
            let snapshot = self
                .inner
                .transfers
                .lock()
                .ok()
                .and_then(|mut transfers| transfers.get_mut(&offer.id).map(|item| {
                    item.status = "failed".into();
                    item.clone()
                }));
            if let Some(snapshot) = snapshot {
                self.emit_transfer(&offer.id, &snapshot);
            }
            return Err(error);
        }

        let actual_hash = match hash_file(&temporary) {
            Ok(hash) => hash,
            Err(error) => {
                let _ = fs::remove_file(&temporary);
                return Err(error);
            }
        };
        if actual_hash != offer.sha256 {
            let _ = fs::remove_file(&temporary);
            return Err("The received file failed its integrity check.".into());
        }
        if destination.exists() {
            if hash_file(&destination)? == offer.sha256 {
                fs::remove_file(&temporary)
                    .map_err(|error| format!("Could not finish saving the received file: {error}"))?;
            } else {
                fs::remove_file(&destination)
                    .map_err(|error| format!("Could not replace the incomplete received file: {error}"))?;
                fs::rename(&temporary, &destination)
                    .map_err(|error| format!("Could not save the received file: {error}"))?;
            }
        } else {
            fs::rename(&temporary, &destination)
                .map_err(|error| format!("Could not save the received file: {error}"))?;
        }

        let mut data = self.lock_data()?;
        if let Some(stored) = data.files.iter_mut().find(|file| file.transfer.id == offer.id) {
            stored.transfer.downloaded = true;
            stored.source_path = Some(destination);
        } else {
            let mut transfer = transfer_from_offer(offer);
            transfer.downloaded = true;
            data.files.push(StoredFile {
                transfer,
                source_path: Some(destination),
            });
        }
        self.persist_locked(&data)?;
        drop(data);
        let snapshot = self
            .inner
            .transfers
            .lock()
            .ok()
            .and_then(|mut transfers| {
                transfers.get_mut(&offer.id).map(|item| {
                    item.status = "done".into();
                    item.transferred = item.total;
                    item.clone()
                })
            });
        if let Some(snapshot) = snapshot {
            self.emit_transfer(&offer.id, &snapshot);
        }
        self.emit_update();
        Ok(())
    }

    fn serve_file(
        &self,
        stream: &mut TcpStream,
        group: &Group,
        file_id: &str,
        from_index: u32,
    ) -> Result<(), String> {
        let source = {
            let data = self.lock_data()?;
            data.files
                .iter()
                .find(|file| file.transfer.id == file_id && file.transfer.group_id == group.id)
                .and_then(|file| file.source_path.clone())
                .ok_or_else(|| "That file is no longer available from this device.".to_string())?
        };
        let (name, size) = {
            let data = self.lock_data()?;
            data.files
                .iter()
                .find(|file| file.transfer.id == file_id)
                .map(|file| (file.transfer.name.clone(), file.transfer.size))
                .unwrap_or_else(|| ("file".to_string(), 0))
        };
        if let Ok(mut transfers) = self.inner.transfers.lock() {
            transfers.insert(
                file_id.to_string(),
                TransferProgressState {
                    name: name.clone(),
                    direction: "upload".into(),
                    transferred: 0,
                    total: size,
                    status: "active".into(),
                    cancelled: false,
                },
            );
        }
        let mut file =
            File::open(&source).map_err(|error| format!("Could not open the shared file: {error}"))?;
        if from_index > 0 {
            file.seek(SeekFrom::Start(
                (from_index as u64) * (FILE_CHUNK_SIZE as u64),
            ))
            .map_err(|error| format!("Could not resume the shared file: {error}"))?;
        }
        let mut index = from_index;
        let mut buffer = vec![0u8; FILE_CHUNK_SIZE];
        loop {
            let read = file
                .read(&mut buffer)
                .map_err(|error| format!("Could not read the shared file: {error}"))?;
            if read == 0 {
                break;
            }
            write_payload(
                stream,
                group,
                WirePayload::FileChunk {
                    file_id: file_id.to_string(),
                    index,
                    data: encode_hex(&buffer[..read]),
                },
            )?;
            index = index.saturating_add(1);
            let snapshot = self
                .inner
                .transfers
                .lock()
                .ok()
                .and_then(|mut transfers| {
                    transfers.get_mut(file_id).map(|item| {
                        item.transferred = item.transferred.saturating_add(read as u64);
                        item.clone()
                    })
                });
            if let Some(snapshot) = snapshot {
                self.emit_transfer(file_id, &snapshot);
            }
        }
        let snapshot = self
            .inner
            .transfers
            .lock()
            .ok()
            .and_then(|mut transfers| {
                transfers.get_mut(file_id).map(|item| {
                    item.status = "done".into();
                    item.transferred = item.total;
                    item.clone()
                })
            });
        if let Some(snapshot) = snapshot {
            self.emit_transfer(file_id, &snapshot);
        }
        write_payload(
            stream,
            group,
            WirePayload::FileEnd {
                file_id: file_id.to_string(),
            },
        )
    }

    fn broadcast_payload(&self, group: &Group, payload: WirePayload) {
        let peers = match self.inner.peers.read() {
            Ok(peers) => peers
                .values()
                .filter(|peer| peer.groups.iter().any(|item| item.id == group.id))
                .cloned()
                .collect::<Vec<_>>(),
            Err(_) => return,
        };
        for peer in peers {
            let service = self.clone();
            let group = group.clone();
            let payload = payload.clone();
            let _ = thread::Builder::new()
                .name("clan-message-send".into())
                .spawn(move || {
                    if let Err(error) = service.send_payload(&peer, &group, payload) {
                        eprintln!("C-LAN could not send to {}: {error}", peer.device_name);
                    }
                });
        }
    }

    fn send_payload(&self, peer: &Peer, group: &Group, payload: WirePayload) -> Result<(), String> {
        let mut stream = TcpStream::connect_timeout(&peer.address, Duration::from_secs(2))
            .map_err(|error| format!("Could not connect to {}: {error}", peer.device_name))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(8)))
            .map_err(|error| format!("Could not configure peer connection: {error}"))?;
        write_payload(&mut stream, group, payload)
    }

    fn group(&self, id: &str) -> Result<Group, String> {
        self.lock_data()?
            .groups
            .iter()
            .find(|group| group.id == id)
            .cloned()
            .ok_or_else(|| "That group is no longer available.".into())
    }

    fn lock_data(&self) -> Result<std::sync::MutexGuard<'_, PersistedData>, String> {
        self.inner
            .data
            .lock()
            .map_err(|_| "Local app data is temporarily unavailable.".into())
    }

    fn persist(&self) -> Result<(), String> {
        let data = self.lock_data()?;
        self.persist_locked(&data)
    }

    fn persist_locked(&self, data: &PersistedData) -> Result<(), String> {
        let path = self.inner.data_dir.join("c-lan.json");
        let temporary = path.with_extension("json.tmp");
        let bytes = serde_json::to_vec(data)
            .map_err(|error| format!("Could not serialize local app data: {error}"))?;
        fs::write(&temporary, bytes)
            .map_err(|error| format!("Could not save local app data: {error}"))?;
        #[cfg(windows)]
        if path.exists() {
            let backup = path.with_extension("json.bak");
            if backup.exists() {
                fs::remove_file(&backup)
                    .map_err(|error| format!("Could not prepare local data backup: {error}"))?;
            }
            fs::rename(&path, &backup)
                .map_err(|error| format!("Could not preserve existing local app data: {error}"))?;
            if let Err(error) = fs::rename(&temporary, &path) {
                let _ = fs::rename(&backup, &path);
                return Err(format!("Could not finish saving local app data: {error}"));
            }
            fs::remove_file(backup)
                .map_err(|error| format!("Could not remove local data backup: {error}"))?;
            return Ok(());
        }
        fs::rename(&temporary, &path)
            .map_err(|error| format!("Could not finish saving local app data: {error}"))
    }

    fn emit_update(&self) {
        let _ = self.inner.app.emit("clan_updated", ());
    }

    fn emit_join_result(&self, message: String) {
        let _ = self.inner.app.emit("clan_join_result", message);
    }

    fn emit_transfer(&self, id: &str, item: &TransferProgressState) {
        let payload = TransferProgress {
            id: id.to_string(),
            name: item.name.clone(),
            direction: item.direction.clone(),
            transferred: item.transferred,
            total: item.total,
            status: item.status.clone(),
        };
        let _ = self.inner.app.emit("clan_transfer", payload);
    }

    pub fn cancel_transfer(&self, id: String) -> Result<(), String> {
        let snapshot = {
            let mut transfers = self
                .inner
                .transfers
                .lock()
                .map_err(|_| "Transfer list is unavailable.".to_string())?;
            let item = transfers
                .get_mut(&id)
                .ok_or_else(|| "That transfer is no longer active.".to_string())?;
            item.cancelled = true;
            item.status = "cancelled".into();
            item.clone()
        };
        self.emit_transfer(&id, &snapshot);
        self.emit_update();
        Ok(())
    }
}

fn transfer_from_offer(offer: &FileOffer) -> FileTransfer {
    FileTransfer {
        id: offer.id.clone(),
        group_id: offer.group_id.clone(),
        sender_id: offer.sender_id.clone(),
        name: offer.name.clone(),
        relative_path: offer.relative_path.clone(),
        size: offer.size,
        sha256: offer.sha256.clone(),
        downloaded: false,
        sent_at: offer.sent_at,
    }
}

fn valid_remote_message(message: &ChatMessage, group_id: &str) -> bool {
    message.group_id == group_id
        && Uuid::parse_str(&message.id).is_ok()
        && Uuid::parse_str(&message.sender_id).is_ok()
        && !message.sender_name.trim().is_empty()
        && message.sender_name.chars().count() <= 32
        && !message.body.trim().is_empty()
        && message.body.chars().count() <= 4000
}

fn valid_file_offer(offer: &FileOffer, group_id: &str) -> bool {
    offer.group_id == group_id
        && Uuid::parse_str(&offer.id).is_ok()
        && Uuid::parse_str(&offer.sender_id).is_ok()
        && !offer.name.trim().is_empty()
        && offer.name.chars().count() <= 255
        && offer.relative_path.len() <= 4096
        && safe_relative_path(&offer.relative_path).is_some()
        && offer.sha256.len() == 64
        && offer.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn decode_image_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    let payload = data_url
        .split_once(',')
        .map(|(_, value)| value)
        .ok_or_else(|| "Invalid clipboard image.".to_string())?;
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| "Invalid clipboard image.".to_string())
}

fn local_ipv4() -> Result<Ipv4Addr, String> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .map_err(|error| format!("Could not detect the local network: {error}"))?;
    socket
        .connect("8.8.8.8:80")
        .map_err(|error| format!("Could not detect the local network: {error}"))?;
    match socket
        .local_addr()
        .map_err(|error| format!("Could not detect the local address: {error}"))?
        .ip()
    {
        IpAddr::V4(address) => Ok(address),
        IpAddr::V6(_) => Err("Only IPv4 local networks are supported.".into()),
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn normalize_code(code: &str) -> Result<String, String> {
    let normalized = code
        .chars()
        .filter(|character| !character.is_whitespace() && *character != '-')
        .collect::<String>()
        .to_uppercase();
    if normalized.len() != 32 || !normalized.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invite codes contain 32 hexadecimal characters. Check the code and try again.".into());
    }
    Ok(normalized)
}

fn code_fingerprint(code: &str) -> String {
    let digest = Sha256::digest(code.as_bytes());
    encode_hex(&digest)
}

fn random_signing_key() -> SigningKey {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    SigningKey::from_bytes(&bytes)
}

fn decode_signing_key(encoded: &str) -> Result<SigningKey, String> {
    let bytes = decode_hex(encoded)?;
    let seed: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "The group owner key is invalid.".to_string())?;
    Ok(SigningKey::from_bytes(&seed))
}

fn group_owner_proof(group: &Group) -> Result<Vec<u8>, String> {
    let (Some(owner_device_id), Some(owner_public_key)) = (
        group.owner_device_id.as_deref(),
        group.owner_public_key.as_deref(),
    ) else {
        return Err("The group does not include complete owner information.".into());
    };
    serde_json::to_vec(&GroupOwnerProof {
        domain: "c-lan-group-owner-v1",
        group_id: &group.id,
        name: &group.name,
        code_fingerprint: code_fingerprint(&group.code),
        owner_device_id,
        owner_public_key,
    })
    .map_err(|_| "Could not verify the group owner information.".to_string())
}

fn sign_group_metadata(group: &Group, signing_key: &SigningKey) -> Result<String, String> {
    Ok(encode_hex(&signing_key.sign(&group_owner_proof(group)?).to_bytes()))
}

fn validate_group_owner_proof(group: &Group) -> Result<(), String> {
    let owner_fields = [
        group.owner_device_id.is_some(),
        group.owner_public_key.is_some(),
        group.owner_signature.is_some(),
    ];
    if owner_fields.iter().all(|present| !present) {
        return Ok(());
    }
    if owner_fields.iter().any(|present| !present) {
        return Err("The group owner information is incomplete.".into());
    }
    if Uuid::parse_str(&group.id).is_err()
        || Uuid::parse_str(
            group
                .owner_device_id
                .as_deref()
                .ok_or_else(|| "The group owner device is missing.".to_string())?,
        )
        .is_err()
    {
        return Err("The group owner information is invalid.".into());
    }

    let public_key = group
        .owner_public_key
        .as_deref()
        .ok_or_else(|| "The group owner key is missing.".to_string())?;
    let signature = group
        .owner_signature
        .as_deref()
        .ok_or_else(|| "The group owner signature is missing.".to_string())?;
    let public_key_bytes: [u8; 32] = decode_hex(public_key)?
        .try_into()
        .map_err(|_| "The group owner key is invalid.".to_string())?;
    let verifying_key = VerifyingKey::from_bytes(&public_key_bytes)
        .map_err(|_| "The group owner key is invalid.".to_string())?;
    let signature = Signature::from_slice(&decode_hex(signature)?)
        .map_err(|_| "The group owner signature is invalid.".to_string())?;
    verifying_key
        .verify(&group_owner_proof(group)?, &signature)
        .map_err(|_| "The group owner signature could not be verified.".into())
}

fn sign_group_tombstone(
    group: &Group,
    signing_key: &SigningKey,
) -> Result<GroupTombstone, String> {
    let owner_device_id = group
        .owner_device_id
        .as_deref()
        .ok_or_else(|| "The group owner information is missing.".to_string())?;
    let owner_public_key = group
        .owner_public_key
        .as_deref()
        .ok_or_else(|| "The group owner key is missing.".to_string())?;
    let deleted_at = now_millis();
    let payload = serde_json::to_vec(&GroupTombstoneProof {
        domain: "c-lan-group-deletion-v1",
        group_id: &group.id,
        owner_device_id,
        owner_public_key,
        deleted_at,
    })
    .map_err(|_| "Could not create the group deletion notice.".to_string())?;
    Ok(GroupTombstone {
        group_id: group.id.clone(),
        owner_device_id: owner_device_id.to_string(),
        owner_public_key: owner_public_key.to_string(),
        deleted_at,
        signature: encode_hex(&signing_key.sign(&payload).to_bytes()),
    })
}

fn validate_group_tombstone(tombstone: &GroupTombstone) -> Result<(), String> {
    if Uuid::parse_str(&tombstone.group_id).is_err()
        || Uuid::parse_str(&tombstone.owner_device_id).is_err()
    {
        return Err("The group deletion notice is invalid.".into());
    }
    let public_key_bytes: [u8; 32] = decode_hex(&tombstone.owner_public_key)?
        .try_into()
        .map_err(|_| "The group deletion notice has an invalid owner key.".to_string())?;
    let verifying_key = VerifyingKey::from_bytes(&public_key_bytes)
        .map_err(|_| "The group deletion notice has an invalid owner key.".to_string())?;
    let signature = Signature::from_slice(&decode_hex(&tombstone.signature)?)
        .map_err(|_| "The group deletion notice has an invalid signature.".to_string())?;
    let payload = serde_json::to_vec(&GroupTombstoneProof {
        domain: "c-lan-group-deletion-v1",
        group_id: &tombstone.group_id,
        owner_device_id: &tombstone.owner_device_id,
        owner_public_key: &tombstone.owner_public_key,
        deleted_at: tombstone.deleted_at,
    })
    .map_err(|_| "Could not verify the group deletion notice.".to_string())?;
    verifying_key
        .verify(&payload, &signature)
        .map_err(|_| "The group deletion signature could not be verified.".into())
}

fn group_matches_tombstone(group: &Group, tombstone: &GroupTombstone) -> bool {
    if group.id != tombstone.group_id {
        return false;
    }
    let has_owner_metadata = group.owner_device_id.is_some()
        || group.owner_public_key.is_some()
        || group.owner_signature.is_some();
    if !has_owner_metadata {
        // Legacy unowned groups can be removed by a valid signed deletion notice.
        return validate_group_tombstone(tombstone).is_ok();
    }
    group.owner_device_id.as_deref() == Some(tombstone.owner_device_id.as_str())
        && group.owner_public_key.as_deref() == Some(tombstone.owner_public_key.as_str())
        && validate_group_owner_proof(group).is_ok()
}

fn remove_group_records(data: &mut PersistedData, group_id: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    data.files.retain(|file| {
        if file.transfer.group_id == group_id {
            if let Some(path) = &file.source_path {
                paths.push(path.clone());
            }
            false
        } else {
            true
        }
    });
    data.messages.retain(|message| message.group_id != group_id);
    data.groups.retain(|group| group.id != group_id);
    data.owner_signing_keys.remove(group_id);
    paths
}

fn remove_staged_files(data_dir: &Path, paths: Vec<PathBuf>) -> Vec<String> {
    let Ok(data_dir) = data_dir.canonicalize() else {
        return vec!["Some cached files could not be removed.".into()];
    };
    let mut warnings = Vec::new();
    for path in paths {
        let canonical_path = match path.canonicalize() {
            Ok(path) => path,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(_) => {
                warnings.push("Some cached files could not be removed.".into());
                continue;
            }
        };
        if !canonical_path.starts_with(&data_dir) {
            continue;
        }
        if fs::remove_file(canonical_path).is_err() {
            warnings.push("Some cached files could not be removed.".into());
        }
    }
    warnings.sort();
    warnings.dedup();
    warnings
}

fn key_for_code(code: &str) -> [u8; 32] {
    Sha256::digest(code.as_bytes()).into()
}

fn encrypt_payload(group: &Group, payload: WirePayload) -> Result<EncryptedFrame, String> {
    let cipher = ChaCha20Poly1305::new_from_slice(&key_for_code(&group.code))
        .map_err(|_| "Could not initialize message encryption.".to_string())?;
    let nonce_bytes = Uuid::new_v4().as_bytes()[..12].to_vec();
    let nonce = Nonce::from_slice(&nonce_bytes);
    let plaintext = serde_json::to_vec(&payload)
        .map_err(|error| format!("Could not encode the network message: {error}"))?;
    let ciphertext = cipher
        .encrypt(
            nonce,
            AeadPayload {
                msg: &plaintext,
                aad: group.id.as_bytes(),
            },
        )
        .map_err(|_| "Could not encrypt the network message.".to_string())?;
    Ok(EncryptedFrame {
        group_id: group.id.clone(),
        nonce: encode_hex(&nonce_bytes),
        ciphertext: encode_hex(&ciphertext),
    })
}

fn decrypt_payload(frame: &EncryptedFrame, code: &str) -> Result<WirePayload, String> {
    let cipher = ChaCha20Poly1305::new_from_slice(&key_for_code(code))
        .map_err(|_| "Could not initialize message encryption.".to_string())?;
    let nonce_bytes = decode_hex(&frame.nonce)?;
    if nonce_bytes.len() != 12 {
        return Err("The network message had an invalid nonce.".into());
    }
    let ciphertext = decode_hex(&frame.ciphertext)?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            AeadPayload {
                msg: &ciphertext,
                aad: frame.group_id.as_bytes(),
            },
        )
        .map_err(|_| "The network message could not be authenticated.".to_string())?;
    serde_json::from_slice(&plaintext)
        .map_err(|error| format!("The network message had an invalid format: {error}"))
}

fn encrypt_join_decision(
    request: &JoinRequestPacket,
    approved: bool,
    group: Option<&Group>,
) -> Result<JoinDecisionPacket, String> {
    let requester_key = decode_public_key(&request.public_key)?;
    let secret = random_secret();
    let public_key = PublicKey::from(&secret);
    let shared = secret.diffie_hellman(&requester_key);
    if shared.as_bytes().iter().all(|byte| *byte == 0) {
        return Err("The join request used an invalid encryption key.".into());
    }

    let cipher = ChaCha20Poly1305::new_from_slice(&join_approval_key(
        shared.as_bytes(),
        &request.request_id,
    ))
    .map_err(|_| "Could not initialize join approval encryption.".to_string())?;
    let nonce_bytes = Uuid::new_v4().as_bytes()[..12].to_vec();
    let body = serde_json::to_vec(&JoinDecisionBody {
        approved,
        group: group.cloned(),
    })
    .map_err(|error| format!("Could not encode the join approval: {error}"))?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            AeadPayload {
                msg: &body,
                aad: request.request_id.as_bytes(),
            },
        )
        .map_err(|_| "Could not encrypt the join approval.".to_string())?;
    Ok(JoinDecisionPacket {
        request_id: request.request_id.clone(),
        public_key: encode_hex(public_key.as_bytes()),
        nonce: encode_hex(&nonce_bytes),
        ciphertext: encode_hex(&ciphertext),
    })
}

fn decrypt_join_decision(
    packet: &JoinDecisionPacket,
    request_id: &str,
    secret: &StaticSecret,
) -> Result<JoinDecisionBody, String> {
    if packet.request_id != request_id {
        return Err("The join approval did not match this request.".into());
    }
    let host_key = decode_public_key(&packet.public_key)?;
    let shared = secret.diffie_hellman(&host_key);
    if shared.as_bytes().iter().all(|byte| *byte == 0) {
        return Err("The host returned an invalid encryption key.".into());
    }
    let nonce_bytes = decode_hex(&packet.nonce)?;
    if nonce_bytes.len() != 12 {
        return Err("The host returned an invalid approval nonce.".into());
    }
    let cipher = ChaCha20Poly1305::new_from_slice(&join_approval_key(
        shared.as_bytes(),
        request_id,
    ))
    .map_err(|_| "Could not initialize join approval decryption.".to_string())?;
    let ciphertext = decode_hex(&packet.ciphertext)?;
    let body = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            AeadPayload {
                msg: &ciphertext,
                aad: request_id.as_bytes(),
            },
        )
        .map_err(|_| "The join approval could not be authenticated.".to_string())?;
    serde_json::from_slice(&body)
        .map_err(|error| format!("The host returned an invalid join approval: {error}"))
}

fn join_approval_key(shared_secret: &[u8], request_id: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"C-LAN join approval v1");
    hasher.update(shared_secret);
    hasher.update(request_id.as_bytes());
    hasher.finalize().into()
}

fn random_secret() -> StaticSecret {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    StaticSecret::from(bytes)
}

fn decode_public_key(encoded: &str) -> Result<PublicKey, String> {
    let bytes = decode_hex(encoded)?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "The join request had an invalid public key.".to_string())?;
    Ok(PublicKey::from(bytes))
}

fn write_payload(stream: &mut TcpStream, group: &Group, payload: WirePayload) -> Result<(), String> {
    let frame = encrypt_payload(group, payload)?;
    write_packet(stream, NetworkPacket::Encrypted(frame))
}

fn write_packet(stream: &mut TcpStream, packet: NetworkPacket) -> Result<(), String> {
    let bytes = serde_json::to_vec(&packet)
        .map_err(|error| format!("Could not encode the network packet: {error}"))?;
    if bytes.len() > MAX_FRAME_SIZE {
        return Err("The network packet is too large.".into());
    }
    let length = (bytes.len() as u32).to_be_bytes();
    stream
        .write_all(&length)
        .and_then(|_| stream.write_all(&bytes))
        .map_err(|error| format!("Could not send the network packet: {error}"))
}

fn read_packet(stream: &mut TcpStream) -> Result<NetworkPacket, String> {
    let mut length_bytes = [0u8; 4];
    stream
        .read_exact(&mut length_bytes)
        .map_err(|error| format!("Could not read the network packet: {error}"))?;
    let length = u32::from_be_bytes(length_bytes) as usize;
    if length == 0 || length > MAX_FRAME_SIZE {
        return Err("The peer sent an invalid network packet.".into());
    }
    let mut bytes = vec![0u8; length];
    stream
        .read_exact(&mut bytes)
        .map_err(|error| format!("Could not read the network packet: {error}"))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("The peer sent an invalid network packet: {error}"))
}

fn collect_files(
    path: &Path,
    parent: Option<&Path>,
    collected: &mut Vec<(PathBuf, String)>,
) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("Could not access {}: {error}", path.display()))?;
    if metadata.file_type().is_symlink() {
        return Ok(());
    }
    if metadata.is_file() {
        let relative = match parent {
            Some(root) => path
                .strip_prefix(root)
                .map_err(|_| "A selected file is outside its folder.".to_string())?
                .to_string_lossy()
                .into_owned(),
            None => path
                .file_name()
                .and_then(|part| part.to_str())
                .ok_or_else(|| "A selected file has an invalid name.".to_string())?
                .to_string(),
        };
        collected.push((path.to_path_buf(), relative));
        return Ok(());
    }
    if metadata.is_dir() {
        let root = parent.unwrap_or(path);
        let mut children = fs::read_dir(path)
            .map_err(|error| format!("Could not read folder {}: {error}", path.display()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("Could not read folder contents: {error}"))?;
        children.sort_by_key(|entry| entry.file_name());
        for child in children {
            collect_files(&child.path(), Some(root), collected)?;
        }
    }
    Ok(())
}

fn safe_relative_path(path: &str) -> Option<String> {
    let components = path
        .split(['/', '\\'])
        .filter(|component| !component.is_empty() && *component != ".")
        .collect::<Vec<_>>();
    if components.is_empty()
        || components
            .iter()
            .any(|component| *component == ".." || component.contains(':') || component.contains('\0'))
    {
        None
    } else {
        Some(components.join("/"))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decrypt_join_decision, encrypt_join_decision, normalize_code, random_secret,
        random_signing_key, remove_group_records, safe_relative_path, sign_group_metadata,
        sign_group_tombstone, validate_group_owner_proof, validate_group_tombstone, ChatMessage,
        FileTransfer, Group, JoinRequestPacket, PersistedData, StoredFile,
    };

    #[test]
    fn normalizes_group_codes() {
        assert_eq!(
            normalize_code(" abcd-1234 abcd-1234 abcd-1234 abcd-1234 "),
            Ok("ABCD1234ABCD1234ABCD1234ABCD1234".into())
        );
        assert!(normalize_code("not-a-code").is_err());
    }

    #[test]
    fn normalizes_safe_paths_and_rejects_traversal() {
        assert_eq!(
            safe_relative_path(r"folder\child\file.txt"),
            Some("folder/child/file.txt".into())
        );
        assert_eq!(safe_relative_path("../outside.txt"), None);
        assert_eq!(safe_relative_path(r"C:\outside.txt"), None);
    }

    #[test]
    fn encrypts_group_access_for_approved_join_requests() {
        let secret = random_secret();
        let request = JoinRequestPacket {
            request_id: "request-1".into(),
            group_id: "group-1".into(),
            device_id: "device-1".into(),
            device_name: "New device".into(),
            public_key: super::encode_hex(super::PublicKey::from(&secret).as_bytes()),
        };
        let group = Group {
            id: request.group_id.clone(),
            name: "Test group".into(),
            code: "0123456789ABCDEF0123456789ABCDEF".into(),
            created_at: 1,
            owner_device_id: None,
            owner_public_key: None,
            owner_signature: None,
        };
        let packet = encrypt_join_decision(&request, true, Some(&group)).unwrap();
        let decision =
            decrypt_join_decision(&packet, &request.request_id, &secret).unwrap();
        assert!(decision.approved);
        assert_eq!(decision.group.unwrap().code, group.code);
        assert!(decrypt_join_decision(&packet, "different-request", &secret).is_err());
    }

    #[test]
    fn verifies_group_owner_and_deletion_signatures() {
        let signing_key = random_signing_key();
        let mut group = Group {
            id: "31c1c43d-f05d-43e0-a8af-23b94f8c4041".into(),
            name: "Test group".into(),
            code: "0123456789ABCDEF0123456789ABCDEF".into(),
            created_at: 1,
            owner_device_id: Some("c966a24a-253f-4f4a-9ee9-0f1a3e18b842".into()),
            owner_public_key: Some(super::encode_hex(
                signing_key.verifying_key().as_bytes(),
            )),
            owner_signature: None,
        };
        group.owner_signature = Some(sign_group_metadata(&group, &signing_key).unwrap());
        validate_group_owner_proof(&group).unwrap();

        let tombstone = sign_group_tombstone(&group, &signing_key).unwrap();
        validate_group_tombstone(&tombstone).unwrap();
        assert!(super::group_matches_tombstone(&group, &tombstone));

        let mut changed_group = group;
        changed_group.name = "Renamed group".into();
        assert!(validate_group_owner_proof(&changed_group).is_err());

        let mut changed_tombstone = tombstone;
        changed_tombstone.group_id = "0e8b61bd-c155-4bdb-93a7-d26d3d9b8cb3".into();
        assert!(validate_group_tombstone(&changed_tombstone).is_err());
    }

    #[test]
    fn removes_group_history_and_transfer_records() {
        let group_id = "31c1c43d-f05d-43e0-a8af-23b94f8c4041".to_string();
        let mut data = PersistedData::default();
        data.groups.push(Group {
            id: group_id.clone(),
            name: "Test group".into(),
            code: "0123456789ABCDEF0123456789ABCDEF".into(),
            created_at: 1,
            owner_device_id: None,
            owner_public_key: None,
            owner_signature: None,
        });
        data.messages.push(ChatMessage {
            id: "message-1".into(),
            group_id: group_id.clone(),
            sender_id: "device-1".into(),
            sender_name: "Device".into(),
            body: "Hello".into(),
            sent_at: 1,
        });
        data.files.push(StoredFile {
            transfer: FileTransfer {
                id: "file-1".into(),
                group_id: group_id.clone(),
                sender_id: "device-1".into(),
                name: "file.txt".into(),
                relative_path: "file.txt".into(),
                size: 1,
                sha256: "00".into(),
                downloaded: false,
                sent_at: 1,
            },
            source_path: None,
        });
        data.owner_signing_keys
            .insert(group_id.clone(), "owner-key".into());

        assert!(remove_group_records(&mut data, &group_id).is_empty());
        assert!(data.groups.is_empty());
        assert!(data.messages.is_empty());
        assert!(data.files.is_empty());
        assert!(data.owner_signing_keys.is_empty());
    }

    #[test]
    fn loads_groups_created_before_owner_metadata() {
        let data: PersistedData = serde_json::from_str(
            r#"{
                "deviceId":"c966a24a-253f-4f4a-9ee9-0f1a3e18b842",
                "profile":null,
                "groups":[{
                    "id":"31c1c43d-f05d-43e0-a8af-23b94f8c4041",
                    "name":"Legacy group",
                    "code":"0123456789ABCDEF0123456789ABCDEF",
                    "createdAt":1
                }],
                "messages":[],
                "files":[]
            }"#,
        )
        .unwrap();

        assert!(data.groups[0].owner_device_id.is_none());
        assert!(data.groups[0].owner_public_key.is_none());
        assert!(data.groups[0].owner_signature.is_none());
        assert!(data.owner_signing_keys.is_empty());
        assert!(data.group_tombstones.is_empty());
    }
}

fn hash_file(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|error| format!("Could not read file for verification: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let length = file
            .read(&mut buffer)
            .map_err(|error| format!("Could not verify the file: {error}"))?;
        if length == 0 {
            break;
        }
        hasher.update(&buffer[..length]);
    }
    Ok(encode_hex(&hasher.finalize()))
}

fn encode_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    output
}

fn decode_hex(value: &str) -> Result<Vec<u8>, String> {
    if value.len() % 2 != 0 {
        return Err("The network message contains invalid data.".into());
    }
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let high = hex_digit(pair[0])?;
            let low = hex_digit(pair[1])?;
            Ok((high << 4) | low)
        })
        .collect()
}

fn hex_digit(value: u8) -> Result<u8, String> {
    match value {
        b'0'..=b'9' => Ok(value - b'0'),
        b'a'..=b'f' => Ok(value - b'a' + 10),
        b'A'..=b'F' => Ok(value - b'A' + 10),
        _ => Err("The network message contains invalid data.".into()),
    }
}
