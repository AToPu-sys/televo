//! End to end: a real router on localhost, "phones" that are str0m peers
//! talking real UDP and WebSocket to it, sending Opus-sized audio packets.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use str0m::change::{SdpAnswer, SdpOffer};
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc};
use televo_sfu::auth::Authorize;
use televo_sfu::server::{start, Config, Running};
use tokio::net::UdpSocket;
use tokio_tungstenite::tungstenite::Message;

static CRYPTO: Once = Once::new();

/// Tokens "user-<x>" are users; only users listed for a room may join it.
struct FakeAuth;
impl Authorize for FakeAuth {
    async fn authorize(&self, token: &str, group: &str) -> Result<String, String> {
        let user = token.strip_prefix("user-").ok_or("not signed in")?;
        let allowed = match group {
            "room1" => ["a", "b", "x"].contains(&user),
            "room2" => ["c"].contains(&user),
            "small" => true,
            _ => false,
        };
        if allowed { Ok(user.to_string()) } else { Err("not in this call".into()) }
    }
}

async fn server(max: usize) -> Running {
    CRYPTO.call_once(|| str0m::crypto::from_feature_flags().install_process_default());
    start(
        Config {
            ws_listen: "127.0.0.1:0".parse().unwrap(),
            udp_listen: "127.0.0.1:0".parse().unwrap(),
            public_ip: "127.0.0.1".parse().unwrap(),
            max_per_room: max,
        },
        FakeAuth,
    )
    .await
    .unwrap()
}

#[derive(Default)]
struct Stats {
    received: usize,
    participants: HashSet<String>,
    error: Option<String>,
}

/// A phone: joins `group` as `token`, sends one audio packet every 20 ms for
/// `seconds`, counts what it receives.
async fn phone(ws: SocketAddr, token: &str, group: &str, seconds: u64) -> Arc<Mutex<Stats>> {
    let stats = Arc::new(Mutex::new(Stats::default()));
    let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let local = socket.local_addr().unwrap();
    let mut rtc = Rtc::builder().build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
    let mut change = rtc.sdp_api();
    let my_mid: Mid = change.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
    let (offer, pending) = change.apply().unwrap();

    let (mut wsock, _) = tokio_tungstenite::connect_async(format!("ws://{ws}")).await.unwrap();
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

#[tokio::test(flavor = "multi_thread")]
async fn two_people_hear_each_other_and_another_call_hears_nothing() {
    let srv = server(5).await;
    let a = phone(srv.ws_addr, "user-a", "room1", 4).await;
    let b = phone(srv.ws_addr, "user-b", "room1", 4).await;
    let c = phone(srv.ws_addr, "user-c", "room2", 4).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let (a, b, c) = (a.lock().unwrap(), b.lock().unwrap(), c.lock().unwrap());
    assert!(a.received > 30, "a received {}", a.received);
    assert!(b.received > 30, "b received {}", b.received);
    assert_eq!(c.received, 0, "a participant of another call received media");
    assert!(a.participants.contains("b") && b.participants.contains("a"));
    assert!(!c.participants.contains("a"));
}

#[tokio::test(flavor = "multi_thread")]
async fn three_people_all_hear_everyone() {
    let srv = server(5).await;
    let a = phone(srv.ws_addr, "user-a", "room1", 5).await;
    let b = phone(srv.ws_addr, "user-b", "room1", 5).await;
    let x = phone(srv.ws_addr, "user-x", "room1", 5).await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    for (name, s) in [("a", &a), ("b", &b), ("x", &x)] {
        let s = s.lock().unwrap();
        // Two others, ~50 packets a second each, minus join time.
        assert!(s.received > 100, "{name} received only {}", s.received);
        assert_eq!(s.participants.len(), 2, "{name} knows {:?}", s.participants);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_people_not_in_the_call_and_a_full_call() {
    let srv = server(2).await;
    let outsider = phone(srv.ws_addr, "user-c", "room1", 1).await;
    assert_eq!(outsider.lock().unwrap().error.as_deref(), Some("not in this call"));
    let anonymous = phone(srv.ws_addr, "nobody", "room1", 1).await;
    assert_eq!(anonymous.lock().unwrap().error.as_deref(), Some("not signed in"));

    let _p1 = phone(srv.ws_addr, "user-1", "small", 3).await;
    let _p2 = phone(srv.ws_addr, "user-2", "small", 3).await;
    let p3 = phone(srv.ws_addr, "user-3", "small", 1).await;
    assert_eq!(p3.lock().unwrap().error.as_deref(), Some("this call is full"));
}
