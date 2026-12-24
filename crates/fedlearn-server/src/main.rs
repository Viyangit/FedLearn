use fedlearn_server::{build_router, AppState};

#[tokio::main]
async fn main() {
    let addr = std::env::var("FEDLEARN_SERVER_ADDR").unwrap_or_else(|_| "127.0.0.1:4000".to_string());
    let app = build_router(AppState::new());

    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    let bound = listener.local_addr().expect("local_addr");
    println!("FEDLEARN_LISTENING_ADDR={bound}");
    axum::serve(listener, app).await.expect("serve");
}
