//! The WebSocket a phone keeps open with the router during a group call.
//!
//! Phone -> router:
//!   {"type":"join","token":"<Supabase access token>","group":"<group call id>","offer":<SdpOffer>}
//!   {"type":"offer","sdp":<SdpOffer>}      renegotiation started by the phone
//!   {"type":"answer","sdp":<SdpAnswer>}    answer to the router's offer
//!   {"type":"leave"}
//! Router -> phone:
//!   {"type":"joined","client":<n>,"answer":<SdpAnswer>}
//!   {"type":"offer","sdp":<SdpOffer>}      someone's new tracks to receive
//!   {"type":"answer","sdp":<SdpAnswer>}
//!   {"type":"participant","client":<n>,"user":"<user id>"}  whose stream id is whose
//!   {"type":"closed","reason":"..."} / {"type":"error","message":"..."}

use serde::{Deserialize, Serialize};
use str0m::change::{SdpAnswer, SdpOffer};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ClientMessage {
    Join { token: String, group: String, offer: SdpOffer },
    Offer { sdp: SdpOffer },
    Answer { sdp: SdpAnswer },
    Leave,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ServerMessage {
    Joined { client: u64, answer: SdpAnswer },
    Offer { sdp: SdpOffer },
    Answer { sdp: SdpAnswer },
    Participant { client: u64, user: String },
    Closed { reason: String },
    Error { message: String },
}
