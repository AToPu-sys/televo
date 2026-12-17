import sqlite3
import time

import gateway

db = sqlite3.connect(":memory:")
db.executescript("create table handle(id text); create table message(handle_id int, is_from_me int, date int, text text, attributedBody blob, service text default 'iMessage');")
db.execute("insert into handle values ('+998901234567')")
now = int((time.time() - gateway.APPLE_EPOCH) * 1e9)
for row in [(1, 0, now, "Televo 1a2b3c4d", None), (1, 0, now, None, b"\x04\x0bstreamtyped NSString\x01+\x0fTelevo AABBCCDD\x86"),
            (1, 1, now, "Televo 11111111", None), (1, 0, 0, "Televo 22222222", None), (1, 0, now, "hello", None)]:
    db.execute("insert into message (handle_id, is_from_me, date, text, attributedBody) values (?,?,?,?,?)", row)
db.execute("insert into message values (1, 0, ?, 'Televo 33333333', null, 'SMS')", (now,))
codes = [c for _, _, c in gateway.recent(db, 0)]
assert codes == ["1A2B3C4D", "AABBCCDD"], codes
print("ok")
