use std::path::PathBuf;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::{SinkExt, StreamExt};
use qoqonim_backend::{build_router, AppState};
use tower::ServiceExt; // oneshot

fn test_state() -> AppState {
    let f = std::env::temp_dir().join(format!("qoqonim-test-{}.json", std::process::id()));
    let _ = std::fs::remove_file(&f);
    AppState::new(f)
}

#[tokio::test]
async fn health_and_seed_list() {
    let app = build_router(test_state(), PathBuf::from("."));
    let res = app
        .clone()
        .oneshot(Request::builder().uri("/api/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let res = app
        .oneshot(Request::builder().uri("/api/reports").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 10_000_000).await.unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let arr = v.as_array().expect("reports array");
    assert!(arr.len() >= 12, "seed reports >=12, got {}", arr.len());
}

#[tokio::test]
async fn create_is_idempotent_by_client_id_and_confirm_increments() {
    let app = build_router(test_state(), PathBuf::from("."));
    let payload = serde_json::json!({
        "clientId": "u-test-1", "type": "radar", "title": "Test radar",
        "note": "sinov", "lat": 40.53, "lng": 70.94, "ownerToken": "tok-1"
    });
    let payload_s = payload.to_string();
    let mk = |app: axum::Router| {
        let payload_s = payload_s.clone();
        async move {
            app.oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/reports")
                    .header("content-type", "application/json")
                    .body(Body::from(payload_s))
                    .unwrap(),
            )
            .await
            .unwrap()
        }
    };
    let r1 = mk(app.clone()).await;
    assert_eq!(r1.status(), StatusCode::OK);
    let b1 = axum::body::to_bytes(r1.into_body(), 10_000_000).await.unwrap();
    let v1: serde_json::Value = serde_json::from_slice(&b1).unwrap();
    let id = v1["id"].as_str().unwrap().to_string();
    assert_eq!(v1["mine"], true);

    // Ikkinchi POST (offline qayta yuborish) — yangi yozuv yaratmasligi kerak
    let r2 = mk(app.clone()).await;
    let b2 = axum::body::to_bytes(r2.into_body(), 10_000_000).await.unwrap();
    let v2: serde_json::Value = serde_json::from_slice(&b2).unwrap();
    assert_eq!(v2["id"], id);

    // Confirm ikki marta
    for _ in 0..2 {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/reports/{id}/confirm"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }
    let res = app
        .oneshot(Request::builder().uri("/api/reports").header("x-owner-token", "tok-1").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let bytes = axum::body::to_bytes(res.into_body(), 10_000_000).await.unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let found = v.as_array().unwrap().iter().find(|r| r["id"] == id).expect("created report listed");
    assert_eq!(found["confirms"], 3); // 1 (create) + 2 confirm
}

#[tokio::test]
async fn delete_requires_owner_token() {
    let app = build_router(test_state(), PathBuf::from("."));
    // Seed yozuvni o'chirib bo'lmaydi
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri("/api/reports/seed1")
                .header("x-owner-token", "whatever")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn websocket_snapshot_and_broadcast() {
    let state = test_state();
    let app = build_router(state.clone(), PathBuf::from("."));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws?clientId=test-client"))
        .await
        .unwrap();
    // Snapshot kelishi kerak
    let first = tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("snapshot timeout")
        .expect("stream")
        .unwrap();
    let txt = first.to_text().unwrap().to_string();
    assert!(txt.contains("\"snapshot\""), "first msg snapshot: {txt}");

    // REST orqali yaratish -> WS broadcast
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("http://{addr}/api/reports"))
        .json(&serde_json::json!({
            "clientId": "u-ws-1", "type": "post", "title": "WS TEST POST",
            "lat": 40.529, "lng": 70.943, "ownerToken": "tok-ws"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let mut got_created = false;
    for _ in 0..10 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("broadcast timeout")
            .expect("stream")
            .unwrap();
        let t = msg.to_text().unwrap_or("").to_string();
        if t.contains("report_created") && t.contains("WS TEST POST") {
            got_created = true;
            break;
        }
    }
    assert!(got_created, "report_created broadcast kelmadi");

    // App ping -> pong
    ws.send(tokio_tungstenite::tungstenite::Message::Text("ping".into())).await.unwrap();
    let mut got_pong = false;
    for _ in 0..5 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("pong timeout")
            .expect("stream")
            .unwrap();
        if msg.to_text().unwrap_or("").contains("\"pong\"") {
            got_pong = true;
            break;
        }
    }
    assert!(got_pong, "pong kelmadi");
    server.abort();
}

#[tokio::test]
async fn poi_crud_owner_only() {
    let app = build_router(test_state(), PathBuf::from("."));
    // Yaratish
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/pois")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::json!({
                    "clientId": "u-poi-1", "cat": "school", "name": "Test maktab 9",
                    "lat": 40.53, "lng": 70.95, "ownerToken": "poi-tok"
                }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1_000_000).await.unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let id = v["id"].as_str().unwrap().to_string();
    assert_eq!(v["mine"], true);

    // Ro'yxatda bor
    let res = app
        .clone()
        .oneshot(Request::builder().uri("/api/pois").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let bytes = axum::body::to_bytes(res.into_body(), 1_000_000).await.unwrap();
    let list: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert!(list.as_array().unwrap().iter().any(|p| p["id"] == id));

    // Boshqa token bilan o'chirib bo'lmaydi
    let res = app
        .clone()
        .oneshot(
            Request::builder().method("DELETE").uri(format!("/api/pois/{id}"))
                .header("x-owner-token", "wrong").body(Body::empty()).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // Egasi o'chiradi
    let res = app
        .oneshot(
            Request::builder().method("DELETE").uri(format!("/api/pois/{id}"))
                .header("x-owner-token", "poi-tok").body(Body::empty()).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}
