// 合账 · 服务器函数（在 Supabase 里叫 hyper-function）
// 数据库表已经锁上，前端的公开 key 碰不到；所有读写都经过这里，先检查房间钥匙或密码。
//   create / join / setpw      —— 建房间、用房间码+密码加入（输错太多次会暂时锁住）、改密码
//   pull / push                —— 读写账单（要房间钥匙）
//   pushsub / pushdel / pushcount / notify / endpoint —— 锁屏推送
//   rate                       —— Wise 实时汇率
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SERVICE) throw new Error("SUPABASE_SERVICE_ROLE_KEY missing"); // 表锁上之后必须用服务端 key
const sb = createClient(Deno.env.get("SUPABASE_URL")!, SERVICE);

// 苹果只认没有路径的网址（或 mailto:），所以把路径去掉
const subject = (Deno.env.get("VAPID_SUBJECT") ?? "https://sky32666.github.io").replace(/^(https:\/\/[^/]+).*$/, "$1");
webpush.setVapidDetails(subject, Deno.env.get("VAPID_PUBLIC_KEY")!, Deno.env.get("VAPID_PRIVATE_KEY")!);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const clip = (v: unknown, n: number) => String(v ?? "").slice(0, n);
const now = () => Date.now();

const MAX_FAILS = 5;            // 连续输错 5 次
const LOCK_MS = 30 * 60e3;      // 锁 30 分钟
const ID = /^[A-Za-z0-9_-]{4,40}$/;
const CODE = /^[A-Z0-9]{6}$/;
const HASH = /^[0-9a-f]{64}$/;

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// 防止靠比较时间猜出钥匙
function same(a: string, b: string) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function room(trip_id: unknown) {
  if (typeof trip_id !== "string" || !ID.test(trip_id)) return null;
  const { data } = await sb.from("ts_rooms").select("*").eq("trip_id", trip_id).maybeSingle();
  return data as null | { trip_id: string; code: string; pw: string | null; token: string | null; fails: number; locked_until: number };
}
// 有效的房间钥匙才放行
async function authed(trip_id: unknown, token: unknown) {
  const r = await room(trip_id);
  return r && r.token && same(r.token, String(token ?? "")) ? r : null;
}

type Sub = { endpoint: string; trip_id: string; member: string; sub: webpush.PushSubscription };
async function send(s: Sub, payload: Record<string, unknown>) {
  try {
    await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 86400, urgency: "high" });
    return true;
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 404 || code === 410) await sb.from("ts_push").delete().eq("endpoint", s.endpoint); // 手机已经取消订阅
    console.error("push failed", code, (e as Error).message);
    return false;
  }
}

async function sha(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// 手机自动化（Android 的 MacroDroid / iPhone 的快捷指令）把 TNG「收到 RM…」的通知发到这里，记成当天的营业额
// 网址：?op=hook&t=账本ID&k=专用钥匙；内容可以是纯文字，或 JSON {"text": "...", "title": "..."}
const HOOK_IN = /receiv|terima|menerima|diterima|收到|credited|masuk|incoming|payment from|bayaran daripada/i;
const HOOK_OUT = /reload|top.?up|tambah nilai|cashback|cash back|rebate|refund|bayaran balik|paid to|pay to|payment to|bayar kepada|spent|deduct|ditolak|transfer to|pindahan ke|充值|退款|付款给/i;
async function hook(req: Request, url: URL) {
  const trip = url.searchParams.get("t") ?? "", key = url.searchParams.get("k") ?? "";
  const r = await room(trip) as null | { trip_id: string; hook_hash?: string | null; hook_tpl?: Record<string, unknown> | null };
  if (!r || !r.hook_hash || !r.hook_tpl || !key || !same(r.hook_hash, await sha(key))) return json({ error: "unauthorized" }, 401);
  const raw = (await req.text().catch(() => "")).slice(0, 2000);
  let text = raw;
  try { const j = JSON.parse(raw); if (j && typeof j === "object") text = [j.title, j.subtitle, j.text ?? j.body].filter(Boolean).join(" "); } catch { /* 纯文字 */ }
  text = text.replace(/\s+/g, " ").trim();
  const m = text.match(/RM\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)/i);
  if (!m || !HOOK_IN.test(text) || HOOK_OUT.test(text)) return json({ ok: true, ignored: true });
  const amt = Math.round(parseFloat(m[1].replace(/,/g, "")) * 100);
  if (!(amt > 0) || amt > 1e7) return json({ ok: true, ignored: true });
  const t = new Date(now() + 8 * 3600e3).toISOString(), date = t.slice(0, 10), hm = t.slice(11, 16); // 马来西亚时间
  const who = (text.match(/(?:from|daripada|dari)\s+([^.,;!\n]{2,40}?)(?:\s+(?:via|melalui|on|pada)\b|[.,;!]|$)/i)?.[1] ?? "").trim();
  const txk = (await sha(r.trip_id + "|" + date + "|" + hm + "|" + text)).slice(0, 16); // 同一条通知重复发来只算一次
  const id = "hk" + (await sha(r.trip_id + "|" + date)).slice(0, 22);
  const tpl = r.hook_tpl as { payer: string; currency: string; split: unknown; title: string; wallet: string };
  const { data: old } = await sb.from("ts_rows").select("data,trip_id").eq("id", id).maybeSingle();
  if (old && old.trip_id !== r.trip_id) return json({ error: "conflict" }, 409);
  const d = old && !(old.data as Record<string, unknown>).deleted ? old.data as Record<string, unknown> : null;
  const keys = (d?.txKeys as string[] | undefined) ?? [];
  if (keys.includes(txk)) return json({ ok: true, dup: true });
  const total = (d ? Number(d.amount) || 0 : 0) + amt, n = keys.length + 1;
  const line = `${hm} ${who ? who + " " : ""}${(amt / 100).toFixed(2)}`;
  const payers: Record<string, number> = {};
  for (const p of Object.keys((d?.payers as Record<string, number>) ?? { [tpl.payer]: 0 })) payers[p] = total;
  const data = {
    ...(d ?? { id, type: "expense", currency: tpl.currency, rate: 1, split: tpl.split, income: true, category: "sales", date, by: tpl.payer, createdBy: tpl.payer, createdAt: now(), src: "hook", grouped: true }),
    amount: total, payers, txKeys: [...keys, txk], updatedAt: now(),
    title: tpl.title.replace("{0}", tpl.wallet).replace("{1}", String(n)),
    note: clip([String(d?.note ?? ""), line].filter(Boolean).join(" · "), 1500),
  };
  const { error } = await sb.from("ts_rows").upsert({ id, trip_id: r.trip_id, kind: "expense", data, updated_at: now() });
  if (error) return json({ error: "db" }, 500);
  return json({ ok: true, amount: amt / 100, today: total / 100, count: n });
}

const rateCache = new Map<string, { at: number; v: unknown }>();
const KINDS = new Set(["trip", "member", "expense", "item"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const reqUrl = new URL(req.url);
  if (reqUrl.searchParams.get("op") === "hook") return hook(req, reqUrl);
  const body = await req.json().catch(() => ({}));
  const op = String(body.op ?? "");

  // ---------- 实时汇率：浏览器不能直接读 Wise（没有 CORS），这里代取 Wise 的中间价 ----------
  if (body.rate) {
    const f = String(body.rate.from ?? "").toUpperCase(), t = String(body.rate.to ?? "").toUpperCase();
    if (!/^[A-Z]{3}$/.test(f) || !/^[A-Z]{3}$/.test(t)) return json({ error: "bad currency" }, 400);
    const k = f + t, hit = rateCache.get(k);
    if (hit && now() - hit.at < 5 * 60e3) return json(hit.v);
    try {
      const r = await fetch(`https://wise.com/rates/live?source=${f}&target=${t}`, { headers: { "User-Agent": "Mozilla/5.0" } });
      const j = await r.json();
      if (!(j.value > 0)) return json({ error: "no rate" }, 502);
      const v = { rate: j.value, time: j.time ?? now(), src: "wise" };
      rateCache.set(k, { at: now(), v });
      return json(v);
    } catch (e) {
      return json({ error: (e as Error).message }, 502);
    }
  }

  // ---------- 建房间：只有全新的房间可以建（已经有账单的房间不能被别人「重新建」抢走） ----------
  if (op === "create") {
    const { trip_id, pw } = body, code = String(body.code ?? "").toUpperCase();
    if (typeof trip_id !== "string" || !ID.test(trip_id) || !CODE.test(code) || !HASH.test(String(pw))) return json({ error: "bad request" }, 400);
    if (await room(trip_id)) return json({ error: "exists" }, 409);
    const { count } = await sb.from("ts_rows").select("id", { count: "exact", head: true }).eq("trip_id", trip_id);
    if (count) return json({ error: "exists" }, 409);
    const token = newToken();
    const { error } = await sb.from("ts_rooms").insert({ trip_id, code, pw, token, created: now() });
    if (error) return json({ error: error.code === "23505" ? "code taken" : "db" }, error.code === "23505" ? 409 : 500);
    return json({ token });
  }

  // ---------- 用房间码 + 密码加入 ----------
  if (op === "join") {
    const code = String(body.code ?? "").toUpperCase(), pw = String(body.pw ?? "");
    if (!CODE.test(code)) return json({ error: "not found" }, 404);
    const { data: r } = await sb.from("ts_rooms").select("*").eq("code", code).maybeSingle();
    if (!r) return json({ error: "not found" }, 404);
    if (r.locked_until > now()) return json({ error: "locked", until: r.locked_until }, 429);
    if (!r.pw || !same(r.pw, pw)) {
      const fails = (r.fails ?? 0) + 1;
      const lock = fails >= MAX_FAILS;
      await sb.from("ts_rooms").update(lock ? { fails: 0, locked_until: now() + LOCK_MS } : { fails }).eq("trip_id", r.trip_id);
      return json(lock ? { error: "locked", until: now() + LOCK_MS } : { error: "wrong password", left: MAX_FAILS - fails }, lock ? 429 : 403);
    }
    let token = r.token;
    if (!token) token = newToken();
    await sb.from("ts_rooms").update({ fails: 0, token }).eq("trip_id", r.trip_id);
    return json({ trip_id: r.trip_id, token });
  }

  // 下面的都要房间钥匙
  if (op === "setpw") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    if (!HASH.test(String(body.pw))) return json({ error: "bad request" }, 400);
    await sb.from("ts_rooms").update({ pw: body.pw, fails: 0, locked_until: 0 }).eq("trip_id", r.trip_id);
    return json({ ok: true });
  }

  // ---------- 摆摊自动记账：开启 / 关闭「收款通知 → 营业额」，返回只能用来记收款的专用钥匙 ----------
  if (op === "hookset") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    if (!body.on) { await sb.from("ts_rooms").update({ hook_hash: null, hook_tpl: null }).eq("trip_id", r.trip_id); return json({ ok: true }); }
    const tpl = body.tpl ?? {};
    if (typeof tpl.payer !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(tpl.payer) || !/^[A-Z]{3}$/.test(String(tpl.currency)) || typeof tpl.split !== "object" || JSON.stringify(tpl).length > 3000) return json({ error: "bad request" }, 400);
    const key = newToken().slice(0, 24);
    await sb.from("ts_rooms").update({ hook_hash: await sha(key), hook_tpl: { payer: tpl.payer, currency: tpl.currency, split: tpl.split, title: clip(tpl.title || "TNG {1}", 60), wallet: clip(tpl.wallet || "TNG", 20) } }).eq("trip_id", r.trip_id);
    return json({ key });
  }

  if (op === "pull") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 500) : null;
    let all: unknown[] = [];
    for (let from = 0; ; from += 1000) {
      let q = sb.from("ts_rows").select("*").eq("trip_id", r.trip_id);
      if (ids) q = q.in("id", ids);
      if (!body.items) q = q.neq("kind", "item"); // 旧版 App 不认识冰箱物品，别发给它
      const { data, error } = await q.range(from, from + 999);
      if (error) return json({ error: "db" }, 500);
      all = all.concat(data ?? []);
      if (!data || data.length < 1000) break;
    }
    return json({ rows: all });
  }

  if (op === "push") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    const rows = (Array.isArray(body.rows) ? body.rows : []).filter((x: Record<string, unknown>) =>
      x && typeof x.id === "string" && ID.test(x.id) && x.trip_id === r.trip_id && KINDS.has(String(x.kind)) &&
      x.data && typeof x.data === "object" && Number.isFinite(x.updated_at) &&
      (x.kind !== "trip" || x.id === r.trip_id)
    ).slice(0, 500).map((x: Record<string, unknown>) => ({ id: x.id, trip_id: r.trip_id, kind: x.kind, data: x.data, updated_at: x.updated_at }));
    if (!rows.length) return json({ ok: true, n: 0 });
    // 同一个 id 不能是别的房间的（不能借机改别人的数据）
    const { data: clash } = await sb.from("ts_rows").select("id").in("id", rows.map((x: { id: string }) => x.id)).neq("trip_id", r.trip_id);
    const bad = new Set((clash ?? []).map((x: { id: string }) => x.id));
    const ok = rows.filter((x: { id: string }) => !bad.has(x.id));
    const { error } = await sb.from("ts_rows").upsert(ok);
    if (error) return json({ error: "db" }, 500);
    return json({ ok: true, n: ok.length });
  }

  // ---------- 锁屏推送 ----------
  if (op === "pushsub") {
    const endpoint = clip(body.endpoint, 1000), sub = body.sub;
    if (!/^https:\/\//.test(endpoint) || !sub || typeof sub !== "object") return json({ error: "bad request" }, 400);
    const rows = [];
    for (const x of (Array.isArray(body.rooms) ? body.rooms : []).slice(0, 50)) {
      if (await authed(x.trip_id, x.token)) rows.push({ endpoint, trip_id: x.trip_id, member: clip(x.member, 40), sub, created: now() });
    }
    if (rows.length) {
      const { error } = await sb.from("ts_push").upsert(rows);
      if (error) return json({ error: "db" }, 500);
    }
    return json({ n: rows.length });
  }
  if (op === "pushdel") {
    const endpoint = clip(body.endpoint, 1000);
    if (endpoint) await sb.from("ts_push").delete().eq("endpoint", endpoint);
    return json({ ok: true });
  }
  if (op === "pushcount") {
    const { count } = await sb.from("ts_push").select("trip_id", { count: "exact", head: true }).eq("endpoint", clip(body.endpoint, 1000));
    return json({ n: count ?? 0 });
  }

  // ---------- 每天早上（定时任务调用）：冰箱里今天 / 明天到期的东西，推送给这个房间的人 ----------
  if (op === "expiry") {
    const key = Deno.env.get("CRON_KEY") ?? "";
    if (!key || !same(String(body.key ?? ""), key)) return json({ error: "unauthorized" }, 401);
    const myt = (n: number) => new Date(now() + 8 * 3600e3 + n * 864e5).toISOString().slice(0, 10); // 马来西亚时间
    const d0 = myt(0), d1 = myt(1);
    const only = typeof body.only === "string" && ID.test(body.only) ? body.only : null; // 测试用：只处理这一个房间
    const firstDay = d0.endsWith("-01") || (only && body.report === true);
    let iq = sb.from("ts_rows").select("trip_id,data").eq("kind", "item").in("data->>exp", [d0, d1]);
    if (only) iq = iq.eq("trip_id", only);
    const { data: rows, error } = await iq;
    if (error) return json({ error: "db" }, 500);
    const by = new Map<string, { today: string[]; tomorrow: string[] }>();
    for (const r of (rows ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
      const x = r.data;
      if (x.deleted || (x.status ?? "in") !== "in") continue;
      const g = by.get(r.trip_id) ?? { today: [], tomorrow: [] };
      (x.exp === d0 ? g.today : g.tomorrow).push(clip(x.name, 30));
      by.set(r.trip_id, g);
    }
    const L: Record<string, { t: (n: number) => string; a: string; b: string; sep: string; mid: string }> = {
      zh: { t: (n) => `冰箱：${n} 样快到期`, a: "今天到期：", b: "明天到期：", sep: "、", mid: "；" },
      en: { t: (n) => `Fridge: ${n} item${n > 1 ? "s" : ""} expiring`, a: "Today: ", b: "Tomorrow: ", sep: ", ", mid: " · " },
      ms: { t: (n) => `Peti sejuk: ${n} barang hampir luput`, a: "Hari ini: ", b: "Esok: ", sep: ", ", mid: " · " },
    };
    let sent = 0;
    for (const [trip, g] of by) {
      const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", trip);
      for (const s of (subs ?? []) as Sub[]) {
        const l = L[String((s.sub as Record<string, unknown>)?.lang ?? "zh")] ?? L.zh;
        const parts = [g.today.length ? l.a + g.today.slice(0, 6).join(l.sep) : "", g.tomorrow.length ? l.b + g.tomorrow.slice(0, 6).join(l.sep) : ""].filter(Boolean);
        if (await send(s, { title: l.t(g.today.length + g.tomorrow.length), body: clip(parts.join(l.mid), 160), url: `?trip=${trip}&tab=fridge`, tag: "fridge-" + trip })) sent++;
      }
    }
    // 固定账单：今天 / 明天要付、这个月还没付的
    const m0 = d0.slice(0, 7);
    const nextM = (m: string) => { let [y, mo] = m.split("-").map(Number); mo++; if (mo > 12) { mo = 1; y++; } return `${y}-${String(mo).padStart(2, "0")}`; };
    const dim = (m: string) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();
    let tq = sb.from("ts_rows").select("trip_id,data").eq("kind", "trip").not("data->bills", "is", null);
    if (only) tq = tq.eq("trip_id", only);
    const { data: trips } = await tq;
    const BL: Record<string, { t: (n: number) => string; a: string; b: string; sep: string; mid: string }> = {
      zh: { t: (n) => `${n} 个账单快要付`, a: "今天：", b: "明天：", sep: "、", mid: "；" },
      en: { t: (n) => `${n} bill${n > 1 ? "s" : ""} due`, a: "Today: ", b: "Tomorrow: ", sep: ", ", mid: " · " },
      ms: { t: (n) => `${n} bil perlu dibayar`, a: "Hari ini: ", b: "Esok: ", sep: ", ", mid: " · " },
    };
    let billTrips = 0;
    for (const r of (trips ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
      const list = Array.isArray(r.data.bills) ? r.data.bills as Record<string, unknown>[] : [];
      const g = { today: [] as string[], tomorrow: [] as string[] };
      for (const x of list) {
        if (x.deleted || !x.day) continue;
        const paid = String(x.paid ?? "");
        const m = paid && paid >= m0 ? nextM(paid) : m0;
        const due = `${m}-${String(Math.min(Number(x.day), dim(m))).padStart(2, "0")}`;
        if (due === d0) g.today.push(clip(x.name, 30)); else if (due === d1) g.tomorrow.push(clip(x.name, 30));
      }
      const n = g.today.length + g.tomorrow.length;
      if (!n) continue;
      billTrips++;
      const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", r.trip_id);
      for (const s of (subs ?? []) as Sub[]) {
        const l = BL[String((s.sub as Record<string, unknown>)?.lang ?? "zh")] ?? BL.zh;
        const parts = [g.today.length ? l.a + g.today.slice(0, 6).join(l.sep) : "", g.tomorrow.length ? l.b + g.tomorrow.slice(0, 6).join(l.sep) : ""].filter(Boolean);
        if (await send(s, { title: l.t(n), body: clip(parts.join(l.mid), 160), url: `?trip=${r.trip_id}&tab=list`, tag: "bill-" + r.trip_id })) sent++;
      }
    }
    // 物品保修：还有 30 天 / 7 天到期
    let wq = sb.from("ts_rows").select("trip_id,data").eq("kind", "item").in("data->>wty", [myt(30), myt(7)]);
    if (only) wq = wq.eq("trip_id", only);
    const { data: wrows } = await wq;
    const WL: Record<string, (n: string, d: number) => [string, string]> = {
      zh: (n, d) => ["保修快到期", `${n} 的保修还有 ${d} 天到期，有问题趁现在拿去修`],
      en: (n, d) => ["Warranty ending soon", `${n}: warranty ends in ${d} days. Get any problems fixed now.`],
      ms: (n, d) => ["Waranti hampir tamat", `${n}: waranti tamat dalam ${d} hari. Baiki sebarang masalah sekarang.`],
    };
    let wsent = 0;
    for (const r of (wrows ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
      const x = r.data;
      if (x.deleted || x.status !== "own") continue;
      const d = x.wty === myt(30) ? 30 : 7;
      const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", r.trip_id);
      for (const s of (subs ?? []) as Sub[]) {
        const [tt, bb] = (WL[String((s.sub as Record<string, unknown>)?.lang ?? "zh")] ?? WL.zh)(clip(x.name, 40), d);
        if (await send(s, { title: tt, body: clip(bb, 160), url: `?trip=${r.trip_id}&tab=fridge`, tag: "wty-" + String(x.id) })) { sent++; wsent++; }
      }
    }
    // 每月 1 号：上个月月报
    let reports = 0;
    if (firstDay) {
      const ym = (d: string) => d.slice(0, 7);
      const prevM = (m: string) => { let [y, mo] = m.split("-").map(Number); mo--; if (!mo) { mo = 12; y--; } return `${y}-${String(mo).padStart(2, "0")}`; };
      const pm = only && body.report === true ? m0 : prevM(m0), ppm = prevM(pm);
      let bq = sb.from("ts_rows").select("trip_id,data").eq("kind", "trip").in("data->>mode", ["life", "biz"]);
      if (only) bq = bq.eq("trip_id", only);
      const { data: books } = await bq;
      const RL: Record<string, { life: (m: string, v: string, p: string) => string; biz: (m: string, v: string) => string; t: string; less: string; more: string }> = {
        zh: { life: (m, v, p) => `${m} 一共花了 ${v}${p}，点开看钱花去哪里`, biz: (m, v) => `${m} 利润 ${v}，点开看详细`, t: "月报出来了", less: "（比上个月少 {0}%）", more: "（比上个月多 {0}%）" },
        en: { life: (m, v, p) => `You spent ${v} in ${m}${p}. Tap to see where it went.`, biz: (m, v) => `${m} profit: ${v}. Tap for details.`, t: "Monthly report", less: " (down {0}% on the month before)", more: " (up {0}% on the month before)" },
        ms: { life: (m, v, p) => `Anda belanja ${v} pada ${m}${p}. Tekan untuk lihat ke mana.`, biz: (m, v) => `Untung ${m}: ${v}. Tekan untuk butiran.`, t: "Laporan bulanan", less: " (turun {0}% berbanding bulan sebelumnya)", more: " (naik {0}% berbanding bulan sebelumnya)" },
      };
      const MN: Record<string, string[]> = { zh: [], en: ["January","February","March","April","May","June","July","August","September","October","November","December"], ms: ["Januari","Februari","Mac","April","Mei","Jun","Julai","Ogos","September","Oktober","November","Disember"] };
      for (const b of (books ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
        const base = String(b.data.base ?? "MYR"), biz = b.data.mode === "biz";
        const { data: ex } = await sb.from("ts_rows").select("data").eq("trip_id", b.trip_id).eq("kind", "expense").or(`data->>date.like.${pm}%,data->>date.like.${ppm}%`);
        const sum = (m: string) => { let inc = 0, out = 0;
          for (const r of (ex ?? []) as { data: Record<string, unknown> }[]) { const e = r.data;
            if (e.deleted || e.type === "payment" || e.capital || !String(e.date ?? "").startsWith(m)) continue;
            const v = e.currency === base ? Number(e.amount) || 0 : Math.round((Number(e.amount) || 0) * (Number(e.rate) || 0));
            if (e.income) inc += v; else out += v; }
          return { inc, out, n: (ex ?? []).length }; };
        const a = sum(pm), p = sum(ppm);
        if (!a.inc && !a.out) continue;
        reports++;
        const money = (v: number) => `${base === "MYR" ? "RM" : base + " "}${(Math.abs(v) / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", b.trip_id);
        for (const s of (subs ?? []) as Sub[]) {
          const lg = String((s.sub as Record<string, unknown>)?.lang ?? "zh"), l = RL[lg] ?? RL.zh, mi = +pm.slice(5) - 1;
          const mname = lg === "zh" || !MN[lg] ? `${mi + 1} 月` : MN[lg][mi];
          let body2: string;
          if (biz) body2 = l.biz(mname, (a.inc - a.out < 0 ? "-" : "") + money(a.inc - a.out));
          else { const pc = p.out ? Math.round((a.out - p.out) / p.out * 100) : 0; body2 = l.life(mname, money(a.out), pc ? (pc < 0 ? l.less : l.more).replace("{0}", String(Math.abs(pc))) : ""); }
          if (await send(s, { title: `${clip(b.data.name, 30)} · ${l.t}`, body: clip(body2, 160), url: `?trip=${b.trip_id}&report=${pm}`, tag: "report-" + b.trip_id })) sent++;
        }
      }
    }
    return json({ trips: by.size, billTrips, reports, warranty: (wrows ?? []).length, sent });
  }

  // 测试：只发给这一台手机（推送地址本身就是这台手机独有的）
  if (body.endpoint) {
    const { data } = await sb.from("ts_push").select("*").eq("endpoint", clip(body.endpoint, 1000)).limit(1);
    if (!data?.length) return json({ sent: 0 });
    const ok = await send(data[0] as Sub, { title: clip(body.title || "测试通知", 80), body: clip(body.text, 160), url: clip(body.url, 300), tag: "test" });
    return json({ sent: ok ? 1 : 0 });
  }

  // 通知房间里的人：要房间钥匙
  const { trip, to, from, title, text, url, tag } = body;
  if (!trip || !title) return json({ error: "trip and title are required" }, 400);
  if (!(await authed(trip, body.token))) return json({ error: "unauthorized" }, 401);
  let q = sb.from("ts_push").select("*").eq("trip_id", trip);
  if (Array.isArray(to) && to.length) q = q.in("member", to.map(String).slice(0, 50));
  if (from) q = q.neq("member", String(from));
  const { data: subs } = await q;
  let sent = 0;
  for (const s of (subs ?? []) as Sub[]) {
    if (await send(s, { title: clip(title, 80), body: clip(text, 160), url: clip(url, 300), tag: clip(tag, 60) })) sent++;
  }
  return json({ sent });
});
