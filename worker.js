/* ============================================================================
   HIROtalk Push & Daily HIROタスク Deadline Alert Worker (Cloudflare Workers)
   - 外部ライブラリ完全ゼロ（Web Crypto API標準のみでRFC 8291/8292実装）
   - iPhone (iOS 16.4+ PWA) / Android Chrome 両対応
   - 機能1: POST /notify     トーク送信・緊急連絡・通話着信時の即時ロック画面通知
   - 機能2: POST /test-push  設定画面からのテスト通知送信
   - 機能3: Cron (scheduled) 毎朝自動でHIROタスク期限チェック＆工事グループ通知
   ============================================================================ */

const FB_DB_URL = "https://hirotasuku-f6d4d-default-rtdb.firebaseio.com";
const VAPID_SUBJECT = "mailto:admin@hirotalk.app";
const VAPID_PUBLIC_KEY = "BPBQa3e94kIT__Gm66-rYkMRq8h5E5rjUywKBxUlvgw4OCd4WWzVrUhpMDubwE6ppS_ZTiZ8FiHbOt6nsMz-wVY";
const VAPID_PRIVATE_JWK = {"kty": "EC", "crv": "P-256", "x": "8FBrd73iQhP_8abrr6tiQxGryHkTmuNTLAoHFSW-DDg", "y": "OCd4WWzVrUhpMDubwE6ppS_ZTiZ8FiHbOt6nsMz-wVY", "d": "-74Thl-E200ylhueBAp8Hwq4vHjUCEK8evorQI_c4K8", "ext": true};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

/* ---------- Base64URL & Byte Helpers ---------- */
function b64uEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDecode(str) {
  let s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const k = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", k, dataBytes);
  return new Uint8Array(sig);
}

/* ---------- VAPID JWT (ES256 / RFC 8292) ---------- */
let cachedVapidKey = null;
async function getVapidSigningKey() {
  if (cachedVapidKey) return cachedVapidKey;
  cachedVapidKey = await crypto.subtle.importKey(
    "jwk",
    VAPID_PRIVATE_JWK,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  return cachedVapidKey;
}

async function buildVapidAuthHeader(endpoint) {
  const origin = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const enc = new TextEncoder();
  const headerB64 = b64uEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claimB64 = b64uEncode(enc.encode(JSON.stringify({ aud: origin, exp, sub: VAPID_SUBJECT })));
  const unsigned = `${headerB64}.${claimB64}`;

  const privKey = await getVapidSigningKey();
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privKey,
    enc.encode(unsigned)
  );
  const jwt = `${unsigned}.${b64uEncode(new Uint8Array(sigBuf))}`;
  return `vapid t=${jwt}, k=${VAPID_PUBLIC_KEY}`;
}

/* ---------- Web Push Payload Encryption (RFC 8291 aes128gcm) ---------- */
async function encryptWebPushPayload(subscription, payloadObj) {
  const enc = new TextEncoder();
  const plaintext = enc.encode(JSON.stringify(payloadObj));
  const uaPublic = b64uDecode(subscription.keys.p256dh);
  const authSecret = b64uDecode(subscription.keys.auth);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));
  const uaCryptoKey = await crypto.subtle.importKey(
    "raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []
  );

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaCryptoKey }, asKeyPair.privateKey, 256)
  );

  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(enc.encode("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1]));
  const ikm = await hmacSha256(prkKey, keyInfo);

  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const padded = concatBytes(plaintext, new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded)
  );

  const rsBytes = new Uint8Array([0, 0, 16, 0]); // 4096 big-endian
  const idLen = new Uint8Array([asPublic.length]); // 65
  return concatBytes(salt, rsBytes, idLen, asPublic, ciphertext);
}

async function sendWebPush(subscription, payloadObj) {
  if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return { ok: false, status: 0, gone: false };
  }
  try {
    const body = await encryptWebPushPayload(subscription, payloadObj);
    const authHeader = await buildVapidAuthHeader(subscription.endpoint);
    const res = await fetch(subscription.endpoint, {
      method: "POST",
      headers: {
        "Authorization": authHeader,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": "86400",
        "Urgency": payloadObj.urgent ? "high" : "normal"
      },
      body
    });
    const gone = res.status === 404 || res.status === 410;
    return { ok: res.ok, status: res.status, gone };
  } catch (e) {
    return { ok: false, status: 500, gone: false, error: e.message };
  }
}

/* ---------- Firebase REST Helper ---------- */
async function fbFetch(path, method = "GET", body = null) {
  const url = `${FB_DB_URL}/${path}.json`;
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (!res.ok) return { ok: false, status: res.status, data: null };
  const data = await res.json();
  return { ok: true, data };
}

function safeKey(str) {
  const s = String(str || "").trim().toLowerCase();
  const bytes = new TextEncoder().encode(s);
  let hex = "k_";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

/* ---------- Push Fan-Out to Target Users ---------- */
async function pushToUsers(targetUserIds, excludeUserId, payload) {
  const subsRes = await fbFetch("chat/pushSubs", "GET");
  if (!subsRes.ok || !subsRes.data) return { sent: 0, failed: 0, cleaned: 0 };

  const allSubs = subsRes.data;
  const targets = Array.from(new Set(targetUserIds || [])).filter(uid => uid && uid !== excludeUserId);
  let sent = 0, failed = 0, cleaned = 0;

  const jobs = [];
  for (const uid of targets) {
    const userDevices = allSubs[uid];
    if (!userDevices || typeof userDevices !== "object") continue;
    for (const [devId, subRecord] of Object.entries(userDevices)) {
      if (!subRecord || !subRecord.subscription) continue;
      jobs.push((async () => {
        const r = await sendWebPush(subRecord.subscription, payload);
        if (r.ok) sent++;
        else {
          failed++;
          if (r.gone) {
            cleaned++;
            await fbFetch(`chat/pushSubs/${uid}/${devId}`, "DELETE");
          }
        }
      })());
    }
  }
  await Promise.all(jobs);
  return { sent, failed, cleaned };
}

/* ---------- Daily Automatic HIROタスク Deadline Alert Check (JST) ---------- */
function getJstYMD() {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(jst.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function evalTaskAlertJst(t, todayYmd, alertDays = 3) {
  if (!t || t.completed) return null;
  if (t.dueDate) {
    const tMs = Date.parse(todayYmd + "T00:00:00Z");
    const dMs = Date.parse(t.dueDate + "T00:00:00Z");
    if (!isNaN(dMs)) {
      const diff = Math.round((dMs - tMs) / 86400000);
      if (diff < 0) return { level: "red", label: `🚨 期限超過（${Math.abs(diff)}日遅れ）` };
      if (diff === 0) return { level: "orange", label: "🔥 本日が期限です！" };
      if (diff <= alertDays) return { level: "gold", label: `⚠️ 期限間近（あと${diff}日）` };
    }
  }
  if (t.createdAt) {
    const stag = Math.floor((Date.now() - t.createdAt) / 86400000);
    if (stag >= 7) return { level: "gold", label: `⏳ 滞留アラート（${stag}日経過）` };
  }
  return null;
}

async function runScheduledDeadlineAlerts() {
  const [projRes, roomsRes, logsRes, cfgRes] = await Promise.all([
    fbFetch("sharedProjects", "GET"),
    fbFetch("chat/rooms", "GET"),
    fbFetch("chat/botLogs", "GET"),
    fbFetch("chat/meta/pushConfig", "GET")
  ]);
  if (!projRes.ok || !projRes.data || !roomsRes.ok || !roomsRes.data) {
    return { posted: 0, pushed: 0 };
  }

  const alertDays = Number(cfgRes.data?.alertDays || 3);
  const todayYmd = getJstYMD();
  const todayKey = todayYmd.replace(/-/g, "");
  const botLogs = logsRes.data || {};
  const rooms = roomsRes.data || {};

  let posted = 0, pushed = 0;

  for (const [pid, node] of Object.entries(projRes.data)) {
    if (!node || !node.meta || node.meta.archived) continue;
    const rid = "room_proj_" + pid;
    const room = rooms[rid];
    if (!room || !Array.isArray(room.members) || !room.members.length) continue;

    const tasks = Object.values(node.tasks || {}).filter(t => t && t.id && !t.deleted && !t.completed);
    const roomAlerts = [];

    for (const t of tasks) {
      const ev = evalTaskAlertJst(t, todayYmd, alertDays);
      if (!ev) continue;
      const botKey = safeKey(`${todayKey}_${pid}_${t.id}_${ev.level}`);
      if (botLogs[botKey]) continue;

      const now = Date.now();
      const mid = `m_${String(now).padStart(13, "0")}_bot_${Math.random().toString(36).slice(2, 6)}`;
      const msg = {
        id: mid, roomId: rid, type: "bot",
        text: `${ev.label}\nタスク：${t.title}`,
        taskRef: {
          projectId: pid, taskId: t.id, title: t.title, dueDate: t.dueDate || "未設定",
          level: ev.level, levelLabel: ev.label, phase: t.phase || "-",
          assignee: t.assignee || "未設定", ball: t.ball || "自社",
          kyTags: t.kyTags || [], completed: false
        },
        senderId: "bot_hirotasuku", senderName: "🤖 HIROタスクBot",
        createdAt: now, deleted: false
      };

      room.msgSeq = (room.msgSeq || 0) + 1;
      room.lastMsgText = `🤖 ${ev.label} ${t.title}`;
      room.lastMsgAt = now;
      room.lastMsgBy = "HIROタスクBot";
      room.lastMsgById = "bot_hirotasuku";
      room.lastMsgUrgent = true;

      await fbFetch(`chat/botLogs/${botKey}`, "PUT", { at: now, roomId: rid, taskId: t.id, byCron: true });
      await fbFetch(`chat/messages/${rid}/${mid}`, "PUT", msg);
      await fbFetch(`chat/rooms/${rid}`, "PUT", room);
      botLogs[botKey] = true;
      roomAlerts.push(`${ev.label} ${t.title}`);
      posted++;
    }

    if (roomAlerts.length > 0) {
      const body = roomAlerts.length === 1
        ? roomAlerts[0]
        : `${roomAlerts[0]} ほか計${roomAlerts.length}件の期限アラートがあります`;
      const res = await pushToUsers(room.members, null, {
        title: `⚠️【${room.name}】HIROタスク期限アラート`,
        body,
        roomId: rid,
        tag: `bot-${rid}`,
        urgent: true,
        badge: roomAlerts.length
      });
      pushed += res.sent;
    }
  }
  return { posted, pushed };
}

/* ---------- Worker Entry Points ---------- */
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return new Response(JSON.stringify({
        ok: true,
        service: "HIROtalk Push Server",
        vapidPublicKey: VAPID_PUBLIC_KEY
      }), { headers: { ...CORS_HEADERS, "Content-Type": "application/json" } });
    }

    if (request.method === "POST" && url.pathname === "/notify") {
      try {
        const req = await request.json();
        const result = await pushToUsers(req.targetUserIds || [], req.excludeUserId || null, {
          title: req.title || "HIROtalk",
          body: req.body || "新着メッセージがあります",
          roomId: req.roomId || "",
          tag: req.tag || ("room-" + (req.roomId || "msg")),
          urgent: Boolean(req.urgent),
          badge: Number(req.badge || 1)
        });
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
        });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 400, headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
        });
      }
    }

    if (request.method === "POST" && url.pathname === "/test-push") {
      try {
        const req = await request.json();
        if (!req.subscription) throw new Error("subscription missing");
        const r = await sendWebPush(req.subscription, {
          title: "🔔 HIROtalk テスト通知",
          body: "おめでとうございます！ロック画面への通知が正常に開通しました。",
          roomId: "",
          tag: "hirotalk-test",
          urgent: true,
          badge: 1
        });
        return new Response(JSON.stringify(r), {
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
        });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 400, headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
        });
      }
    }

    if (request.method === "POST" && url.pathname === "/cron-check") {
      const result = await runScheduledDeadlineAlerts();
      return new Response(JSON.stringify({ ok: true, ...result }), {
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
      });
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledDeadlineAlerts());
  }
};
