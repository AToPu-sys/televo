//! The media router: one thread, one UDP socket, every participant of every
//! group call. Adapted from str0m's `chat` example, with rooms (one per group
//! call), signalling over the participant's WebSocket instead of a data
//! channel, and each participant's user id as the stream id of the tracks it
//! sends, so the others know whose audio and video they receive.
//!
//! Media is forwarded as is. With frame encryption on the phones (planned:
//! SFrame keyed from Televo Protocol) the router only ever sees ciphertext.

use std::collections::VecDeque;
use std::io::ErrorKind;
use std::net::{SocketAddr, UdpSocket};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::media::{Direction, KeyframeRequest, KeyframeRequestKind, MediaData, MediaKind, Mid, Rid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::sync::{mpsc::UnboundedSender, oneshot};
use tracing::{debug, info, warn};

use crate::signal::ServerMessage;

pub type ClientId = u64;

/// What the WebSocket side asks of the router thread.
pub enum Command {
    /// A participant joined `room` with an SDP offer. The router answers
    /// through `reply`, and later sends its own offers through `outbox`.
    Join {
        room: String,
        user: String,
        offer: SdpOffer,
        outbox: UnboundedSender<ServerMessage>,
        reply: oneshot::Sender<Result<(ClientId, SdpAnswer), String>>,
    },
    Offer { client: ClientId, offer: SdpOffer },
    Answer { client: ClientId, answer: SdpAnswer },
    Leave { client: ClientId },
    /// Everyone in a room is disconnected (the call ended for everyone).
    CloseRoom { room: String },
}

#[derive(Debug)]
struct TrackIn {
    origin: ClientId,
    mid: Mid,
    kind: MediaKind,
}

struct TrackInEntry {
    id: Arc<TrackIn>,
    last_keyframe_request: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TrackOutState {
    ToOpen,
    Negotiating(Mid),
    Open(Mid),
    ToStop(Mid),
    NegotiatingStop(Mid),
}

struct TrackOut {
    track_in: Weak<TrackIn>,
    state: TrackOutState,
}

impl TrackOut {
    fn mid(&self) -> Option<Mid> {
        match self.state {
            TrackOutState::ToOpen => None,
            TrackOutState::Negotiating(m) | TrackOutState::Open(m) | TrackOutState::ToStop(m) | TrackOutState::NegotiatingStop(m) => Some(m),
        }
    }
}

struct Client {
    id: ClientId,
    room: String,
    user: String,
    rtc: Rtc,
    outbox: UnboundedSender<ServerMessage>,
    pending: Option<SdpPendingOffer>,
    tracks_in: Vec<TrackInEntry>,
    tracks_out: Vec<TrackOut>,
    chosen_rid: Option<Rid>,
}

enum Propagated {
    Noop,
    Timeout(Instant),
    TrackOpen(ClientId, Weak<TrackIn>),
    MediaData(ClientId, MediaData),
    KeyframeRequest(ClientId, KeyframeRequest, ClientId, Mid),
}

impl Propagated {
    fn origin(&self) -> Option<ClientId> {
        match self {
            Propagated::TrackOpen(c, _) | Propagated::MediaData(c, _) | Propagated::KeyframeRequest(c, _, _, _) => Some(*c),
            _ => None,
        }
    }
}

pub struct Router {
    socket: UdpSocket,
    public_addr: SocketAddr,
    clients: Vec<Client>,
    queue: VecDeque<(String, Propagated)>,
    next_id: ClientId,
    max_per_room: usize,
}

impl Router {
    /// `public_addr` is the address phones reach the UDP socket at (the
    /// server's public IP and the socket's port).
    pub fn new(socket: UdpSocket, public_addr: SocketAddr, max_per_room: usize) -> Self {
        Router { socket, public_addr, clients: vec![], queue: VecDeque::new(), next_id: 1, max_per_room }
    }

    pub fn run(mut self, commands: Receiver<Command>) {
        let mut buf = vec![0u8; 2000];
        loop {
            self.clients.retain(|c| {
                let alive = c.rtc.is_alive();
                if !alive {
                    info!(client = c.id, room = %c.room, user = %c.user, "participant left");
                    let _ = c.outbox.send(ServerMessage::Closed { reason: "disconnected".into() });
                }
                alive
            });

            loop {
                match commands.try_recv() {
                    Ok(cmd) => self.handle_command(cmd),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return,
                }
            }

            let mut timeout = Instant::now() + Duration::from_millis(50);
            for i in 0..self.clients.len() {
                let t = self.poll_client(i);
                timeout = timeout.min(t);
            }

            if let Some((room, p)) = self.queue.pop_front() {
                self.propagate(&room, &p);
                continue;
            }

            let wait = timeout.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
            self.socket.set_read_timeout(Some(wait)).expect("socket read timeout");
            match self.socket.recv_from(&mut buf) {
                Ok((n, source)) => {
                    let destination = self.socket.local_addr().expect("local addr");
                    if let Ok(contents) = buf[..n].try_into() {
                        let input = Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination, contents });
                        if let Some(client) = self.clients.iter_mut().find(|c| c.rtc.accepts(&input)) {
                            if let Err(e) = client.rtc.handle_input(input) {
                                warn!(client = client.id, "input error: {e:?}");
                                client.rtc.disconnect();
                            }
                        } else {
                            debug!("no participant accepts a packet from {source}");
                        }
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(e) => warn!("udp receive failed: {e}"),
            }

            let now = Instant::now();
            for client in &mut self.clients {
                if client.rtc.is_alive() {
                    if let Err(e) = client.rtc.handle_input(Input::Timeout(now)) {
                        warn!(client = client.id, "timeout error: {e:?}");
                        client.rtc.disconnect();
                    }
                }
            }
        }
    }

    fn handle_command(&mut self, cmd: Command) {
        match cmd {
            Command::Join { room, user, offer, outbox, reply } => {
                let in_room = self.clients.iter().filter(|c| c.room == room && c.rtc.is_alive()).count();
                if in_room >= self.max_per_room {
                    let _ = reply.send(Err("this call is full".into()));
                    return;
                }
                // The same person joining again (a second device, or a
                // reconnect) replaces their previous connection.
                for c in self.clients.iter_mut().filter(|c| c.room == room && c.user == user) {
                    c.rtc.disconnect();
                }
                let mut rtc = Rtc::builder().build(Instant::now());
                let candidate = match Candidate::host(self.public_addr, "udp") {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = reply.send(Err(format!("candidate: {e}")));
                        return;
                    }
                };
                rtc.add_local_candidate(candidate);
                let answer = match rtc.sdp_api().accept_offer(offer) {
                    Ok(a) => a,
                    Err(e) => {
                        let _ = reply.send(Err(format!("offer rejected: {e}")));
                        return;
                    }
                };
                let id = self.next_id;
                self.next_id += 1;
                let mut client = Client {
                    id,
                    room: room.clone(),
                    user: user.clone(),
                    rtc,
                    outbox,
                    pending: None,
                    tracks_in: vec![],
                    tracks_out: vec![],
                    chosen_rid: None,
                };
                // Tracks the others in this room already send.
                for other in self.clients.iter().filter(|c| c.room == room && c.rtc.is_alive()) {
                    for t in &other.tracks_in {
                        client.tracks_out.push(TrackOut { track_in: Arc::downgrade(&t.id), state: TrackOutState::ToOpen });
                    }
                }
                // Who is who: the new participant learns everyone already
                // here, and everyone here learns the new participant.
                for other in self.clients.iter().filter(|c| c.room == room && c.rtc.is_alive()) {
                    let _ = client.outbox.send(ServerMessage::Participant { client: other.id, user: other.user.clone() });
                    let _ = other.outbox.send(ServerMessage::Participant { client: id, user: user.clone() });
                }
                info!(client = id, room = %room, user = %user, "participant joined");
                self.clients.push(client);
                let _ = reply.send(Ok((id, answer)));
            }
            Command::Offer { client, offer } => {
                if let Some(c) = self.clients.iter_mut().find(|c| c.id == client) {
                    c.handle_offer(offer);
                }
            }
            Command::Answer { client, answer } => {
                if let Some(c) = self.clients.iter_mut().find(|c| c.id == client) {
                    c.handle_answer(answer);
                }
            }
            Command::Leave { client } => {
                if let Some(c) = self.clients.iter_mut().find(|c| c.id == client) {
                    c.rtc.disconnect();
                }
            }
            Command::CloseRoom { room } => {
                for c in self.clients.iter_mut().filter(|c| c.room == room) {
                    let _ = c.outbox.send(ServerMessage::Closed { reason: "the call ended".into() });
                    c.rtc.disconnect();
                }
            }
        }
    }

    fn poll_client(&mut self, i: usize) -> Instant {
        loop {
            let client = &mut self.clients[i];
            if !client.rtc.is_alive() {
                return Instant::now();
            }
            client.negotiate_if_needed();
            let output = match client.rtc.poll_output() {
                Ok(o) => o,
                Err(e) => {
                    warn!(client = client.id, "poll error: {e:?}");
                    client.rtc.disconnect();
                    return Instant::now();
                }
            };
            let room = client.room.clone();
            match client.handle_output(output, &self.socket) {
                Propagated::Timeout(t) => return t,
                Propagated::Noop => {}
                p => self.queue.push_back((room, p)),
            }
        }
    }

    fn propagate(&mut self, room: &str, p: &Propagated) {
        let Some(origin) = p.origin() else { return };
        for client in self.clients.iter_mut().filter(|c| c.room == room && c.id != origin) {
            match p {
                Propagated::TrackOpen(_, t) => client.tracks_out.push(TrackOut { track_in: t.clone(), state: TrackOutState::ToOpen }),
                Propagated::MediaData(_, data) => client.forward(origin, data),
                Propagated::KeyframeRequest(_, req, source, mid_in) => {
                    if *source == client.id {
                        client.request_keyframe_from_source(*req, *mid_in);
                    }
                }
                _ => {}
            }
        }
    }
}

impl Client {
    fn handle_output(&mut self, output: Output, socket: &UdpSocket) -> Propagated {
        match output {
            Output::Transmit(t) => {
                if let Err(e) = socket.send_to(&t.contents, t.destination) {
                    debug!(client = self.id, "udp send failed: {e}");
                }
                Propagated::Noop
            }
            Output::Timeout(t) => Propagated::Timeout(t),
            Output::Event(event) => match event {
                Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                    self.rtc.disconnect();
                    Propagated::Noop
                }
                Event::MediaAdded(e) => {
                    // Only what the participant sends to us becomes a track for the others.
                    if matches!(e.direction, Direction::RecvOnly | Direction::SendRecv) {
                        let entry = TrackInEntry { id: Arc::new(TrackIn { origin: self.id, mid: e.mid, kind: e.kind }), last_keyframe_request: None };
                        let weak = Arc::downgrade(&entry.id);
                        self.tracks_in.push(entry);
                        Propagated::TrackOpen(self.id, weak)
                    } else {
                        Propagated::Noop
                    }
                }
                Event::MediaData(data) => {
                    if !data.contiguous {
                        self.request_keyframe_throttled(data.mid, data.rid);
                    }
                    Propagated::MediaData(self.id, data)
                }
                Event::KeyframeRequest(mut req) => {
                    let Some(out) = self.tracks_out.iter().find(|t| t.mid() == Some(req.mid)) else { return Propagated::Noop };
                    let Some(track_in) = out.track_in.upgrade() else { return Propagated::Noop };
                    req.rid = self.chosen_rid;
                    Propagated::KeyframeRequest(self.id, req, track_in.origin, track_in.mid)
                }
                _ => Propagated::Noop,
            },
        }
    }

    fn request_keyframe_throttled(&mut self, mid: Mid, rid: Option<Rid>) {
        let Some(entry) = self.tracks_in.iter_mut().find(|t| t.id.mid == mid) else { return };
        if entry.last_keyframe_request.map(|t| t.elapsed() < Duration::from_secs(1)).unwrap_or(false) {
            return;
        }
        if let Some(mut writer) = self.rtc.writer(mid) {
            let _ = writer.request_keyframe(rid, KeyframeRequestKind::Fir);
            entry.last_keyframe_request = Some(Instant::now());
        }
    }

    fn request_keyframe_from_source(&mut self, req: KeyframeRequest, mid_in: Mid) {
        if !self.tracks_in.iter().any(|t| t.id.mid == mid_in) {
            return;
        }
        if let Some(mut writer) = self.rtc.writer(mid_in) {
            let _ = writer.request_keyframe(req.rid, req.kind);
        }
    }

    /// New tracks from others need an SDP offer to this participant; tracks
    /// whose sender left need their m-line stopped.
    fn negotiate_if_needed(&mut self) {
        if self.pending.is_some() {
            return;
        }
        for t in &mut self.tracks_out {
            if let TrackOutState::Open(m) = t.state {
                if t.track_in.upgrade().is_none() {
                    t.state = TrackOutState::ToStop(m);
                }
            }
        }
        let mut change = self.rtc.sdp_api();
        for t in &mut self.tracks_out {
            match t.state {
                TrackOutState::ToOpen => {
                    if let Some(track_in) = t.track_in.upgrade() {
                        // stream id = sender's client id; the "track" message
                        // below tells the phone which user that is.
                        let mid = change.add_media(track_in.kind, Direction::SendOnly, Some(track_in.origin.to_string()), None, None);
                        t.state = TrackOutState::Negotiating(mid);
                    }
                }
                TrackOutState::ToStop(mid) => {
                    change.stop_media(mid);
                    t.state = TrackOutState::NegotiatingStop(mid);
                }
                _ => {}
            }
        }
        if !change.has_changes() {
            return;
        }
        let Some((offer, pending)) = change.apply() else { return };
        self.pending = Some(pending);
        let _ = self.outbox.send(ServerMessage::Offer { sdp: offer });
    }

    fn handle_offer(&mut self, offer: SdpOffer) {
        match self.rtc.sdp_api().accept_offer(offer) {
            Ok(answer) => {
                for t in &mut self.tracks_out {
                    match t.state {
                        TrackOutState::Negotiating(_) => t.state = TrackOutState::ToOpen,
                        TrackOutState::NegotiatingStop(m) => t.state = TrackOutState::ToStop(m),
                        _ => {}
                    }
                }
                self.pending = None;
                let _ = self.outbox.send(ServerMessage::Answer { sdp: answer });
            }
            Err(e) => {
                warn!(client = self.id, "renegotiation offer rejected: {e}");
                let _ = self.outbox.send(ServerMessage::Error { message: "offer rejected".into() });
            }
        }
    }

    fn handle_answer(&mut self, answer: SdpAnswer) {
        let Some(pending) = self.pending.take() else { return };
        if let Err(e) = self.rtc.sdp_api().accept_answer(pending, answer) {
            warn!(client = self.id, "answer rejected: {e}");
            self.rtc.disconnect();
            return;
        }
        for t in &mut self.tracks_out {
            if let TrackOutState::Negotiating(m) = t.state {
                t.state = TrackOutState::Open(m);
            }
        }
        self.tracks_out.retain(|t| !matches!(t.state, TrackOutState::NegotiatingStop(_)));
    }

    fn forward(&mut self, origin: ClientId, data: &MediaData) {
        let Some(mid) = self
            .tracks_out
            .iter()
            .find(|o| o.track_in.upgrade().filter(|i| i.origin == origin && i.mid == data.mid).is_some())
            .and_then(|o| match o.state {
                TrackOutState::Open(m) => Some(m),
                _ => None,
            })
        else {
            return;
        };
        if data.rid.is_some() && data.rid != Some("h".into()) {
            return; // simulcast: forward the high layer only, for now
        }
        self.chosen_rid = data.rid;
        let Some(writer) = self.rtc.writer(mid) else { return };
        let Some(pt) = writer.match_params(data.params) else { return };
        if let Err(e) = writer.write(pt, data.network_time, data.time, data.data.clone()) {
            warn!(client = self.id, "forward failed: {e:?}");
            self.rtc.disconnect();
        }
    }
}
