//! WebSocket signalling in front of the router thread.

use std::net::{SocketAddr, UdpSocket};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc::unbounded_channel, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tracing::{info, warn};

use crate::auth::Authorize;
use crate::router::{Command, Router};
use crate::signal::{ClientMessage, ServerMessage};

pub struct Config {
    pub ws_listen: SocketAddr,
    pub udp_listen: SocketAddr,
    /// The address phones send media to: public IP + the UDP port.
    pub public_ip: std::net::IpAddr,
    pub max_per_room: usize,
}

pub struct Running {
    pub ws_addr: SocketAddr,
    pub udp_addr: SocketAddr,
    pub commands: mpsc::Sender<Command>,
}

/// Starts the router thread and the WebSocket listener; returns once both listen.
pub async fn start<A: Authorize>(config: Config, auth: A) -> std::io::Result<Running> {
    let socket = UdpSocket::bind(config.udp_listen)?;
    let udp_addr = socket.local_addr()?;
    let public = SocketAddr::new(config.public_ip, udp_addr.port());
    let (tx, rx) = mpsc::channel::<Command>();
    let router = Router::new(socket, public, config.max_per_room);
    std::thread::Builder::new().name("sfu-router".into()).spawn(move || router.run(rx))?;

    let listener = TcpListener::bind(config.ws_listen).await?;
    let ws_addr = listener.local_addr()?;
    let auth = Arc::new(auth);
    let commands = tx.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, peer)) = listener.accept().await else { continue };
            let auth = auth.clone();
            let commands = commands.clone();
            tokio::spawn(async move {
                if let Err(e) = handle(stream, auth, commands).await {
                    info!(%peer, "connection ended: {e}");
                }
            });
        }
    });
    info!(%ws_addr, %udp_addr, %public, "televo-sfu listening");
    Ok(Running { ws_addr, udp_addr, commands: tx })
}

async fn handle<A: Authorize>(stream: TcpStream, auth: Arc<A>, commands: mpsc::Sender<Command>) -> Result<(), String> {
    let ws = tokio_tungstenite::accept_async(stream).await.map_err(|e| e.to_string())?;
    let (mut sink, mut source) = ws.split();
    let send = |m: &ServerMessage| Message::Text(serde_json::to_string(m).expect("serialize").into());

    // The first message must be "join", within 10 seconds.
    let first = tokio::time::timeout(Duration::from_secs(10), source.next())
        .await
        .map_err(|_| "no join".to_string())?
        .ok_or("closed")?
        .map_err(|e| e.to_string())?;
    let Message::Text(text) = first else { return Err("expected join".into()) };
    let Ok(ClientMessage::Join { token, group, offer }) = serde_json::from_str::<ClientMessage>(&text) else {
        let _ = sink.send(send(&ServerMessage::Error { message: "expected join".into() })).await;
        return Err("bad join".into());
    };
    let user = match auth.authorize(&token, &group).await {
        Ok(u) => u,
        Err(e) => {
            let _ = sink.send(send(&ServerMessage::Error { message: e.clone() })).await;
            return Err(e);
        }
    };

    let (outbox, mut inbox) = unbounded_channel::<ServerMessage>();
    let (reply_tx, reply_rx) = oneshot::channel();
    commands
        .send(Command::Join { room: group.clone(), user: user.clone(), offer, outbox, reply: reply_tx })
        .map_err(|_| "router gone")?;
    let (client, answer) = match reply_rx.await.map_err(|_| "router gone")? {
        Ok(ok) => ok,
        Err(e) => {
            let _ = sink.send(send(&ServerMessage::Error { message: e.clone() })).await;
            return Err(e);
        }
    };
    sink.send(send(&ServerMessage::Joined { client, answer })).await.map_err(|e| e.to_string())?;

    let result = loop {
        tokio::select! {
            out = inbox.recv() => match out {
                Some(m) => {
                    let closing = matches!(m, ServerMessage::Closed { .. });
                    if sink.send(send(&m)).await.is_err() { break Err("send failed".to_string()); }
                    if closing { break Ok(()); }
                }
                None => break Ok(()),
            },
            msg = source.next() => match msg {
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<ClientMessage>(&text) {
                    Ok(ClientMessage::Offer { sdp }) => { let _ = commands.send(Command::Offer { client, offer: sdp }); }
                    Ok(ClientMessage::Answer { sdp }) => { let _ = commands.send(Command::Answer { client, answer: sdp }); }
                    Ok(ClientMessage::Leave) => break Ok(()),
                    Ok(ClientMessage::Join { .. }) | Err(_) => warn!(client, "ignored message"),
                },
                Some(Ok(Message::Close(_))) | None => break Ok(()),
                Some(Ok(_)) => {}
                Some(Err(e)) => break Err(e.to_string()),
            },
        }
    };
    let _ = commands.send(Command::Leave { client });
    result
}
