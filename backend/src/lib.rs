//! Qo'qonim realtime backend
//! REST (/api/reports) + WebSocket (/ws) + statik frontend.
//! Saqlash: JSON fayl (atomik yozuv). Barcha o'zgarishlar WS orqali jonli tarqatiladi.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::{
    extract::{ws::{Message as WsMessage, WebSocket, WebSocketUpgrade}, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, Mutex};
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

// ---------------- Model ----------------

#[derive(Clone, Serialize, Deserialize)]
pub struct Report {
    pub id: String,
    pub client_id: Option<String>,
    #[serde(rename = "type")]
    pub typ: String,
    pub title: String,
    pub note: String,
    pub lat: f64,
    pub lng: f64,
    pub created_at: i64, // ms epoch
    pub updated_at: i64,
    pub confirms: i64,
    #[serde(default)]
    pub owner_hash: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportOut {
    pub id: String,
    pub client_id: Option<String>,
    #[serde(rename = "type")]
    pub typ: String,
    pub title: String,
    pub note: String,
    pub lat: f64,
    pub lng: f64,
    pub created_at: i64,
    pub updated_at: i64,
    pub confirms: i64,
    pub mine: bool,
}

impl Report {
    fn to_out(&self, owner_token: Option<&str>) -> ReportOut {
        let mine = match (&self.owner_hash, owner_token) {
            (Some(h), Some(t)) => *h == hash_token(t),
            _ => false,
        };
        ReportOut {
            id: self.id.clone(),
            client_id: self.client_id.clone(),
            typ: self.typ.clone(),
            title: self.title.clone(),
            note: self.note.clone(),
            lat: self.lat,
            lng: self.lng,
            created_at: self.created_at,
            updated_at: self.updated_at,
            confirms: self.confirms,
            mine,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Poi {
    pub id: String,
    pub client_id: Option<String>,
    pub cat: String,
    pub name: String,
    pub note: String,
    pub sub: String,
    pub addr: String,
    pub opening: String,
    pub phone: String,
    pub lat: f64,
    pub lng: f64,
    pub created_at: i64,
    #[serde(default)]
    pub owner_hash: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoiOut {
    pub id: String,
    pub client_id: Option<String>,
    pub cat: String,
    pub name: String,
    pub note: String,
    pub sub: String,
    pub addr: String,
    pub opening: String,
    pub phone: String,
    pub lat: f64,
    pub lng: f64,
    pub created_at: i64,
    pub mine: bool,
}

impl Poi {
    fn to_out(&self, owner_token: Option<&str>) -> PoiOut {
        let mine = match (&self.owner_hash, owner_token) {
            (Some(h), Some(t)) => *h == hash_token(t),
            _ => false,
        };
        PoiOut {
            id: self.id.clone(), client_id: self.client_id.clone(), cat: self.cat.clone(),
            name: self.name.clone(), note: self.note.clone(), sub: self.sub.clone(),
            addr: self.addr.clone(), opening: self.opening.clone(), phone: self.phone.clone(),
            lat: self.lat, lng: self.lng, created_at: self.created_at, mine,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePoiReq {
    pub client_id: Option<String>,
    pub cat: String,
    pub name: String,
    #[serde(default)] pub note: String,
    #[serde(default)] pub sub: String,
    #[serde(default)] pub addr: String,
    #[serde(default)] pub opening: String,
    #[serde(default)] pub phone: String,
    pub lat: f64,
    pub lng: f64,
    pub owner_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReq {
    pub client_id: Option<String>,
    #[serde(rename = "type")]
    pub typ: String,
    pub title: String,
    #[serde(default)]
    pub note: String,
    pub lat: f64,
    pub lng: f64,
    #[serde(default)]
    pub confirms: Option<i64>,
    pub owner_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsQuery {
    pub client_id: Option<String>,
    pub owner_token: Option<String>,
}

// ---------------- Holat ----------------

pub struct Store {
    pub reports: HashMap<String, Report>,
    pub pois: HashMap<String, Poi>,
}

#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub tx: broadcast::Sender<String>,
    pub clients: Arc<AtomicUsize>,
    pub data_file: PathBuf,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn hash_token(token: &str) -> String {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    format!("{:x}", h.finalize())
}

impl AppState {
    pub fn new(data_file: PathBuf) -> Self {
        let (reports, pois) = load_store(&data_file);
        let (tx, _) = broadcast::channel(512);
        Self {
            store: Arc::new(Mutex::new(Store { reports, pois })),
            tx,
            clients: Arc::new(AtomicUsize::new(0)),
            data_file,
        }
    }
    pub fn clients_count(&self) -> usize {
        self.clients.load(Ordering::SeqCst)
    }
    async fn snapshot_sorted(&self) -> Vec<Report> {
        let store = self.store.lock().await;
        let mut v: Vec<Report> = store.reports.values().cloned().collect();
        v.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        v
    }
    async fn snapshot_pois_sorted(&self) -> Vec<Poi> {
        let store = self.store.lock().await;
        let mut v: Vec<Poi> = store.pois.values().cloned().collect();
        v.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        v
    }
    async fn persist(&self) {
        let reports = self.snapshot_sorted().await;
        let pois = self.snapshot_pois_sorted().await;
        let path = self.data_file.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let payload = serde_json::json!({ "reports": reports, "pois": pois });
            if let Ok(data) = serde_json::to_string(&payload) {
                let tmp = path.with_extension("json.tmp");
                if std::fs::write(&tmp, data).is_ok() {
                    let _ = std::fs::rename(&tmp, &path);
                }
            }
        })
        .await
        .ok();
    }
    fn broadcast(&self, value: serde_json::Value) {
        if let Ok(s) = serde_json::to_string(&value) {
            let _ = self.tx.send(s);
        }
    }
}

fn load_store(path: &std::path::Path) -> (HashMap<String, Report>, HashMap<String, Poi>) {
    if let Ok(text) = std::fs::read_to_string(path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            // v2: {"reports":[...],"pois":[...]}; v1: [...] (faqat reports)
            let (reports_v, pois_v) = if let Some(obj) = v.as_object() {
                (obj.get("reports").cloned(), obj.get("pois").cloned())
            } else {
                (Some(v.clone()), None)
            };
            let reports: HashMap<String, Report> = reports_v
                .and_then(|x| serde_json::from_value::<Vec<Report>>(x).ok())
                .map(|v| v.into_iter().map(|r| (r.id.clone(), r)).collect())
                .unwrap_or_default();
            let pois: HashMap<String, Poi> = pois_v
                .and_then(|x| serde_json::from_value::<Vec<Poi>>(x).ok())
                .map(|v| v.into_iter().map(|p| (p.id.clone(), p)).collect())
                .unwrap_or_default();
            if !reports.is_empty() || !pois.is_empty() {
                return (reports, pois);
            }
        }
    }
    let reports = seed_reports().into_iter().map(|r| (r.id.clone(), r)).collect();
    (reports, HashMap::new())
}

fn seed_reports() -> Vec<Report> {
    let now = now_ms();
    let ago = |m: i64| now - m * 60_000;
    let seeds: [(&str, &str, &str, f64, f64, &str, i64, i64); 12] = [
        ("seed1", "post", "Amir Temur ko‘chasi — GAI post", 40.5342, 70.9368, "Qo‘qon markaziga kirishda doimiy post. Hujjatlar tekshirilmoqda.", 18, 24),
        ("seed2", "radar", "Navoiy ko‘chasi — radar", 40.5306, 70.9492, "45 km/soat chegarasi, kamera bilan kuzatuv bor.", 42, 17),
        ("seed3", "patrol", "Mustaqillik ko‘chasi — patrul", 40.5234, 70.9518, "Patrul mashinasi ko‘cha bo‘ylab harakatlanmoqda.", 9, 31),
        ("seed4", "check", "O‘zbekiston ko‘chasi — tekshiruv", 40.5138, 70.9635, "Shahar janubiy kirishida mashinalar to‘xtatilyapti.", 55, 12),
        ("seed5", "post", "Toshkent yo‘li — shimoliy kirish posti", 40.5528, 70.9385, "Shaharga kirish/chiqishda blokpost.", 70, 9),
        ("seed6", "radar", "Muqimiy ko‘chasi — kamera", 40.5261, 70.9401, "Tezlik kamerasi o‘rnatilgan.", 130, 14),
        ("seed7", "patrol", "Turkiston ko‘chasi — patrul", 40.5398, 70.9296, "Ikki patrul mashinasi navbatchilikda.", 25, 8),
        ("seed8", "check", "Farg‘ona yo‘li — tekshiruv", 40.5175, 70.9270, "Alkogol tekshiruvi o‘tkazilayotgani xabar qilindi.", 160, 6),
        ("seed9", "post", "Qo‘qon temir yo‘l vokzali yonida post", 40.5198, 70.9562, "Vokzal oldida GAI post.", 240, 5),
        ("seed10", "radar", "Cholpon ko‘chasi — radar", 40.5355, 70.9608, "Yangi o‘rnatilgan radar haqida xabar.", 300, 11),
        ("seed11", "patrol", "Xo‘jaobod — patrul", 40.5450, 70.9455, "Patrul hudud bo‘ylab harakatda.", 48, 4),
        ("seed12", "check", "Shaharsazlik bozori atrofi — tekshiruv", 40.5318, 70.9335, "Bozor atrofida mashinalar to‘xtatilmoqda.", 95, 7),
    ];
    seeds
        .iter()
        .map(|(id, typ, title, lat, lng, note, mins, confirms)| Report {
            id: id.to_string(),
            client_id: None,
            typ: typ.to_string(),
            title: title.to_string(),
            note: note.to_string(),
            lat: *lat,
            lng: *lng,
            created_at: ago(*mins),
            updated_at: ago(*mins),
            confirms: *confirms,
            owner_hash: None,
        })
        .collect()
}

// ---------------- HTTP handlers ----------------

fn err(status: StatusCode, msg: &str) -> Response {
    (status, Json(serde_json::json!({ "error": msg }))).into_response()
}

fn owner_token_from(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-owner-token")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

async fn health(State(state): State<AppState>) -> Response {
    let count = state.store.lock().await.reports.len();
    Json(serde_json::json!({
        "ok": true,
        "service": "qoqonim-backend",
        "reports": count,
        "clients": state.clients_count(),
        "time": now_ms(),
    }))
    .into_response()
}

async fn list_reports(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let token = owner_token_from(&headers);
    let list: Vec<ReportOut> = state
        .snapshot_sorted()
        .await
        .iter()
        .map(|r| r.to_out(token.as_deref()))
        .collect();
    Json(serde_json::to_value(list).unwrap_or(serde_json::Value::Array(vec![]))).into_response()
}

async fn create_report(State(state): State<AppState>, Json(body): Json<CreateReq>) -> Response {
    let title = body.title.trim().to_string();
    let valid_types = ["post", "patrol", "radar", "check"];
    if title.is_empty() || title.chars().count() > 120 {
        return err(StatusCode::BAD_REQUEST, "title 1..120 belgi bo'lishi kerak");
    }
    if body.note.chars().count() > 500 {
        return err(StatusCode::BAD_REQUEST, "note 500 belgidan oshmasligi kerak");
    }
    if !valid_types.contains(&body.typ.as_str()) {
        return err(StatusCode::BAD_REQUEST, "type noto'g'ri (post|patrol|radar|check)");
    }
    if !body.lat.is_finite() || !body.lng.is_finite() || !(-90.0..=90.0).contains(&body.lat) || !(-180.0..=180.0).contains(&body.lng) {
        return err(StatusCode::BAD_REQUEST, "lat/lng noto'g'ri");
    }

    let token = body.owner_token.clone();
    let (out, created_new) = {
        let mut store = state.store.lock().await;
        // Idempotentlik: shu clientId bilan allaqachon yaratilgan bo'lsa — o'shanisini qaytaramiz
        if let Some(cid) = &body.client_id {
            if let Some(existing) = store.reports.values().find(|r| r.client_id.as_deref() == Some(cid.as_str())) {
                let existing = existing.clone();
                drop(store);
                return Json(serde_json::to_value(existing.to_out(token.as_deref())).unwrap()).into_response();
            }
        }
        let now = now_ms();
        let report = Report {
            id: format!("r{}", uuid::Uuid::new_v4().simple()),
            client_id: body.client_id.clone(),
            typ: body.typ.clone(),
            title: title.clone(),
            note: body.note.trim().to_string(),
            lat: body.lat,
            lng: body.lng,
            created_at: now,
            updated_at: now,
            confirms: body.confirms.unwrap_or(1).clamp(0, 1_000_000),
            owner_hash: token.as_deref().map(hash_token),
        };
        let out = report.to_out(token.as_deref());
        store.reports.insert(report.id.clone(), report);
        (out, true)
    };
    let _ = created_new;
    state.persist().await;
    state.broadcast(serde_json::json!({ "event": "report_created", "report": out }));
    Json(serde_json::to_value(&out).unwrap()).into_response()
}

async fn confirm_report(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let result = {
        let mut store = state.store.lock().await;
        match store.reports.get_mut(&id) {
            Some(r) => {
                r.confirms += 1;
                r.updated_at = now_ms();
                Some((r.confirms, r.updated_at))
            }
            None => None,
        }
    };
    match result {
        Some((confirms, updated_at)) => {
            state.persist().await;
            state.broadcast(serde_json::json!({
                "event": "report_confirmed", "id": id, "confirms": confirms, "updatedAt": updated_at
            }));
            Json(serde_json::json!({ "ok": true, "id": id, "confirms": confirms, "updatedAt": updated_at })).into_response()
        }
        None => err(StatusCode::NOT_FOUND, "xabar topilmadi"),
    }
}

async fn delete_report(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let token = owner_token_from(&headers);
    let token_hash = token.as_deref().map(hash_token);
    let allowed = {
        let store = state.store.lock().await;
        match store.reports.get(&id) {
            None => return err(StatusCode::NOT_FOUND, "xabar topilmadi"),
            Some(r) => r.owner_hash.is_some() && r.owner_hash == token_hash,
        }
    };
    if !allowed {
        return err(StatusCode::FORBIDDEN, "faqat o'z xabaringizni o'chirish mumkin");
    }
    {
        let mut store = state.store.lock().await;
        store.reports.remove(&id);
    }
    state.persist().await;
    state.broadcast(serde_json::json!({ "event": "report_deleted", "id": id }));
    Json(serde_json::json!({ "ok": true, "id": id })).into_response()
}

// ---------------- POI (joylar) ----------------

async fn list_pois(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let token = owner_token_from(&headers);
    let list: Vec<PoiOut> = state
        .snapshot_pois_sorted()
        .await
        .iter()
        .map(|p| p.to_out(token.as_deref()))
        .collect();
    Json(serde_json::to_value(list).unwrap_or(serde_json::Value::Array(vec![]))).into_response()
}

async fn create_poi(State(state): State<AppState>, Json(body): Json<CreatePoiReq>) -> Response {
    let name = body.name.trim().to_string();
    let valid_cats = ["school", "kindergarten", "shop", "restaurant", "usta", "other"];
    if name.is_empty() || name.chars().count() > 120 {
        return err(StatusCode::BAD_REQUEST, "name 1..120 belgi bo'lishi kerak");
    }
    if !valid_cats.contains(&body.cat.as_str()) {
        return err(StatusCode::BAD_REQUEST, "cat noto'g'ri");
    }
    if !body.lat.is_finite() || !body.lng.is_finite() || !(-90.0..=90.0).contains(&body.lat) || !(-180.0..=180.0).contains(&body.lng) {
        return err(StatusCode::BAD_REQUEST, "lat/lng noto'g'ri");
    }
    let token = body.owner_token.clone();
    let out = {
        let mut store = state.store.lock().await;
        if let Some(cid) = &body.client_id {
            if let Some(existing) = store.pois.values().find(|p| p.client_id.as_deref() == Some(cid.as_str())) {
                let existing = existing.clone();
                drop(store);
                return Json(serde_json::to_value(existing.to_out(token.as_deref())).unwrap()).into_response();
            }
        }
        let poi = Poi {
            id: format!("p{}", uuid::Uuid::new_v4().simple()),
            client_id: body.client_id.clone(),
            cat: body.cat.clone(),
            name: name.clone(),
            note: body.note.trim().chars().take(300).collect(),
            sub: body.sub.trim().chars().take(40).collect(),
            addr: body.addr.trim().chars().take(120).collect(),
            opening: body.opening.trim().chars().take(80).collect(),
            phone: body.phone.trim().chars().take(40).collect(),
            lat: body.lat,
            lng: body.lng,
            created_at: now_ms(),
            owner_hash: token.as_deref().map(hash_token),
        };
        let out = poi.to_out(token.as_deref());
        store.pois.insert(poi.id.clone(), poi);
        out
    };
    state.persist().await;
    state.broadcast(serde_json::json!({ "event": "poi_created", "poi": out }));
    Json(serde_json::to_value(&out).unwrap()).into_response()
}

async fn delete_poi(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let token = owner_token_from(&headers);
    let token_hash = token.as_deref().map(hash_token);
    let allowed = {
        let store = state.store.lock().await;
        match store.pois.get(&id) {
            None => return err(StatusCode::NOT_FOUND, "joy topilmadi"),
            Some(p) => p.owner_hash.is_some() && p.owner_hash == token_hash,
        }
    };
    if !allowed {
        return err(StatusCode::FORBIDDEN, "faqat o'z joyingizni o'chirish mumkin");
    }
    {
        let mut store = state.store.lock().await;
        store.pois.remove(&id);
    }
    state.persist().await;
    state.broadcast(serde_json::json!({ "event": "poi_deleted", "id": id }));
    Json(serde_json::json!({ "ok": true, "id": id })).into_response()
}

// ---------------- WebSocket ----------------

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(q): Query<WsQuery>,
) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, state, q.owner_token))
}

async fn handle_socket(socket: WebSocket, state: AppState, owner_token: Option<String>) {
    state.clients.fetch_add(1, Ordering::SeqCst);
    let mut rx = state.tx.subscribe();
    state.broadcast(serde_json::json!({ "event": "presence", "clients": state.clients_count() }));

    let (mut sender, mut receiver) = socket.split();
    // Snapshot (shaxsiy mine bayroqlari bilan)
    let snapshot: Vec<ReportOut> = state
        .snapshot_sorted()
        .await
        .iter()
        .map(|r| r.to_out(owner_token.as_deref()))
        .collect();
    let snap = serde_json::json!({ "event": "snapshot", "reports": snapshot, "clients": state.clients_count() });
    if sender.send(WsMessage::Text(snap.to_string().into())).await.is_err() {
        state.clients.fetch_sub(1, Ordering::SeqCst);
        state.broadcast(serde_json::json!({ "event": "presence", "clients": state.clients_count() }));
        return;
    }

    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    heartbeat.tick().await; // birinchi tickni o'tkazib yuboramiz
    loop {
        tokio::select! {
            msg = receiver.next() => {
                match msg {
                    Some(Ok(WsMessage::Text(txt))) => {
                        if txt.trim() == "ping" {
                            let pong = serde_json::json!({ "event": "pong", "time": now_ms() }).to_string();
                            if sender.send(WsMessage::Text(pong.into())).await.is_err() { break; }
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            ev = rx.recv() => {
                match ev {
                    Ok(s) => { if sender.send(WsMessage::Text(s.into())).await.is_err() { break; } }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let resync = serde_json::json!({ "event": "resync" }).to_string();
                        if sender.send(WsMessage::Text(resync.into())).await.is_err() { break; }
                    }
                    Err(_) => break,
                }
            }
            _ = heartbeat.tick() => {
                if sender.send(WsMessage::Ping(vec![].into())).await.is_err() { break; }
            }
        }
    }
    state.clients.fetch_sub(1, Ordering::SeqCst);
    state.broadcast(serde_json::json!({ "event": "presence", "clients": state.clients_count() }));
}

// ---------------- Router / server ----------------

pub fn build_router(state: AppState, static_dir: PathBuf) -> Router {
    let index = static_dir.join("index.html");
    Router::new()
        .route("/api/health", get(health))
        .route("/health", get(health))
        .route("/api/reports", get(list_reports).post(create_report))
        .route("/api/reports/{id}/confirm", post(confirm_report))
        .route("/api/reports/{id}", delete(delete_report))
        .route("/api/pois", get(list_pois).post(create_poi))
        .route("/api/pois/{id}", delete(delete_poi))
        .route("/ws", get(ws_handler))
        .fallback_service(ServeDir::new(&static_dir).fallback(ServeFile::new(index)))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

pub async fn main_entry() {
    let port: u16 = std::env::var("PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(8000);
    let data_file = PathBuf::from(std::env::var("DATA_FILE").unwrap_or_else(|_| "data/reports.json".to_string()));
    let static_dir = std::env::var("STATIC_DIR").map(PathBuf::from).unwrap_or_else(|_| {
        if std::path::Path::new("../index.html").exists() {
            PathBuf::from("..")
        } else {
            PathBuf::from(".")
        }
    });
    let state = AppState::new(data_file);
    let app = build_router(state, static_dir);
    let addr = format!("0.0.0.0:{port}");
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    println!("Qo'qonim backend ishga tushdi: http://{addr}  (API: /api/reports, WS: /ws, health: /api/health)");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            tokio::signal::ctrl_c().await.ok();
            println!("To'xtatilmoqda...");
        })
        .await
        .expect("server");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_token_deterministic() {
        assert_eq!(hash_token("abc"), hash_token("abc"));
        assert_ne!(hash_token("abc"), hash_token("abd"));
        assert_eq!(hash_token("abc").len(), 64);
    }

    #[test]
    fn seed_has_twelve_valid_reports() {
        let seeds = seed_reports();
        assert_eq!(seeds.len(), 12);
        for r in &seeds {
            assert!(["post", "patrol", "radar", "check"].contains(&r.typ.as_str()));
            assert!((40.0..41.0).contains(&r.lat));
            assert!((70.0..71.5).contains(&r.lng));
        }
    }
}
