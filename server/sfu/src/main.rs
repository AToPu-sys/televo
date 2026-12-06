use clap::Parser;
use televo_sfu::auth::Supabase;
use televo_sfu::server::{start, Config};

/// Televo group-call router (SFU).
#[derive(Parser)]
struct Args {
    /// WebSocket signalling address (put TLS in front, e.g. Caddy).
    #[arg(long, env = "SFU_WS_LISTEN", default_value = "127.0.0.1:8790")]
    ws_listen: std::net::SocketAddr,
    /// UDP media address.
    #[arg(long, env = "SFU_UDP_LISTEN", default_value = "0.0.0.0:3480")]
    udp_listen: std::net::SocketAddr,
    /// The server's public IP, offered to phones as the media address.
    #[arg(long, env = "SFU_PUBLIC_IP")]
    public_ip: std::net::IpAddr,
    #[arg(long, env = "SUPABASE_URL")]
    supabase_url: String,
    #[arg(long, env = "SUPABASE_ANON_KEY")]
    anon_key: String,
    #[arg(long, env = "SUPABASE_SERVICE_ROLE_KEY", hide_env_values = true)]
    service_key: String,
    #[arg(long, env = "SFU_MAX_PER_CALL", default_value_t = 5)]
    max_per_call: usize,
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "televo_sfu=info".into()))
        .init();
    str0m::crypto::from_feature_flags().install_process_default();
    let a = Args::parse();
    let config = Config { ws_listen: a.ws_listen, udp_listen: a.udp_listen, public_ip: a.public_ip, max_per_room: a.max_per_call };
    let _running = start(config, Supabase::new(a.supabase_url, a.anon_key, a.service_key)).await?;
    tokio::signal::ctrl_c().await
}
