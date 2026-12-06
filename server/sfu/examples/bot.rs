//! A test participant for a live group call: joins with a real Supabase
//! access token, sends Opus-sized audio packets, prints what it receives.
//! cargo run --example bot -- ws://127.0.0.1:8790 <token> <group call id> <seconds>

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use str0m::change::{SdpAnswer, SdpOffer};
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio_tungstenite::tungstenite::Message;

#[derive(Default)]
struct Stats {
    received: usize,
    participants: HashSet<String>,
    error: Option<String>,
}

/// A phone: joins `group` as `token`, sends one audio packet every 20 ms for
/// `seconds`, counts what it receives.
async fn phone(ws_url: &str, token: &str, group: &str, seconds: u64) -> Arc<Mutex<Stats>> {
    let stats = Arc::new(Mutex::new(Stats::default()));
    let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let local = socket.local_addr().unwrap();
    let mut rtc = Rtc::builder().build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
    let mut change = rtc.sdp_api();
    let my_mid: Mid = change.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
    let (offer, pending) = change.apply().unwrap();

    let (mut wsock, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
    let join = serde_json::json!({"type":"join","token":token,"group":group,"offer":offer});
    wsock.send(Message::Text(join.to_string().into())).await.unwrap();
    let first: serde_json::Value = match wsock.next().await {
        Some(Ok(Message::Text(t))) => serde_json::from_str(&t).unwrap(),
        _ => panic!("no reply"),
    };
    if first["type"] == "error" {
        stats.lock().unwrap().error = Some(first["message"].as_str().unwrap().to_string());
        return stats;
    }
    let answer: SdpAnswer = serde_json::from_value(first["answer"].clone()).unwrap();
    rtc.sdp_api().accept_answer(pending, answer).unwrap();

    let s = stats.clone();
    tokio::spawn(async move {
        let end = Instant::now() + Duration::from_secs(seconds);
        let mut buf = vec![0u8; 2000];
        let mut connected = false;
        let mut seq: u64 = 0;
        let mut next_send = Instant::now();
        while Instant::now() < end {
            // Drain output.
            let timeout = loop {
                match rtc.poll_output().unwrap() {
                    Output::Timeout(t) => break t,
                    Output::Transmit(t) => {
                        let _ = socket.send_to(&t.contents, t.destination).await;
                    }
                    Output::Event(Event::Connected) => connected = true,
                    Output::Event(Event::MediaData(_)) => s.lock().unwrap().received += 1,
                    Output::Event(_) => {}
                }
            };
            if connected && Instant::now() >= next_send {
                if let Some(writer) = rtc.writer(my_mid) {
                    let opus = writer.payload_params().find(|p| p.spec().codec == str0m::format::Codec::Opus).map(|p| p.pt());
                    if let Some(pt) = opus {
                        let _ = writer.write(pt, Instant::now(), MediaTime::new(seq * 960, Frequency::FORTY_EIGHT_KHZ), vec![0xAB; 60]);
                        seq += 1;
                    }
                }
                next_send = Instant::now() + Duration::from_millis(20);
                continue;
            }
            let wake = timeout.min(next_send).max(Instant::now() + Duration::from_millis(1));
            tokio::select! {
                r = socket.recv_from(&mut buf) => {
                    if let Ok((n, source)) = r {
                        if let Ok(contents) = buf[..n].try_into() {
                            let _ = rtc.handle_input(Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: local, contents }));
                        }
                    }
                }
                m = wsock.next() => {
                    if let Some(Ok(Message::Text(t))) = m {
                        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                        match v["type"].as_str() {
                            Some("offer") => {
                                let offer: SdpOffer = serde_json::from_value(v["sdp"].clone()).unwrap();
                                let answer = rtc.sdp_api().accept_offer(offer).unwrap();
                                let msg = serde_json::json!({"type":"answer","sdp":answer});
                                let _ = wsock.send(Message::Text(msg.to_string().into())).await;
                            }
                            Some("participant") => { s.lock().unwrap().participants.insert(v["user"].as_str().unwrap().to_string()); }
                            _ => {}
                        }
                    }
                }
                _ = tokio::time::sleep_until(wake.into()) => {}
            }
            let _ = rtc.handle_input(Input::Timeout(Instant::now()));
        }
        let _ = wsock.send(Message::Text(r#"{"type":"leave"}"#.into())).await;
    });
    stats
}


#[tokio::main]
async fn main() {
    str0m::crypto::from_feature_flags().install_process_default();
    let args: Vec<String> = std::env::args().collect();
    let seconds: u64 = args[4].parse().unwrap();
    let stats = phone(&args[1], &args[2], &args[3], seconds).await;
    for i in 0..seconds {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let s = stats.lock().unwrap();
        println!("t={}s received={} participants={:?} error={:?}", i + 1, s.received, s.participants, s.error);
        if s.error.is_some() { break; }
    }
}
