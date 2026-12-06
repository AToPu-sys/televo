# Televo SFU (group-call router)

Forwards each group-call participant's media to the others, so a phone
sends its audio and video once instead of once per participant. Rust,
on [str0m](https://github.com/algesten/str0m) (sans-IO WebRTC), one UDP
port for everyone, WebSocket signalling.

- A participant joins with a Supabase access token and a group call id; the
  router asks Supabase whether that user is `joined` in that call
  (scripts/sql/099) and the call has not ended.
- One room per group call; media never crosses rooms; at most 5 per room.
- Media is forwarded as is. Group calls stay end-to-end encrypted only once
  the phones encrypt every frame (SFrame, keyed from Televo Protocol); until
  then the router can technically see media, the same as any SFU.

Run (behind a TLS proxy such as Caddy for the WebSocket):

```
SFU_PUBLIC_IP=<server ip> SUPABASE_URL=https://<project>.supabase.co \
SUPABASE_ANON_KEY=<anon key> SUPABASE_SERVICE_ROLE_KEY=<service key> \
cargo run --release -- --ws-listen 127.0.0.1:8790 --udp-listen 0.0.0.0:3480
```

Open UDP 3480 in the firewall. Tests: `cargo test` (a real router on
localhost and str0m "phones": two and three people hear each other, another
call hears nothing, outsiders and a sixth person are refused).
