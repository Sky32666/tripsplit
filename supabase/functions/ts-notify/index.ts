// 管家 · 服务器函数（在 Supabase 里叫 hyper-function）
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

// Google 登录的用户：前端把 Supabase 的登录凭证（JWT）放在 body.ujwt，这里向 Supabase 核实是谁
async function userOf(body: Record<string, unknown>): Promise<null | { id: string; email: string }> {
  const ss = body.usess;
  if (typeof ss === "string" && ss.length >= 20 && ss.length <= 200) {
    const { data } = await sb.from("ts_sess").select("uid").eq("sess_hash", await sha("sess|" + ss)).maybeSingle();
    return data ? { id: String(data.uid), email: "" } : null;
  }
  const jwt = body.ujwt;
  if (typeof jwt !== "string" || jwt.length < 20 || jwt.length > 4000) return null;
  try { const { data, error } = await sb.auth.getUser(jwt); if (error || !data?.user) return null; return { id: data.user.id, email: data.user.email ?? "" }; }
  catch { return null; }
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

// 小管晚上 8 点提醒：今天还没打开礼物的手机，推一个通知（隔 1–14 天才推，太久没开就不吵了）
async function petNudge(onlyEp: string | null) {
  const d0 = mytDay();
  let q = sb.from("ts_push").select("*");
  if (onlyEp) q = q.eq("endpoint", onlyEp);
  const { data } = await q;
  const seen = new Set<string>(); let n = 0;
  for (const s of (data ?? []) as Sub[]) {
    if (seen.has(s.endpoint)) continue;
    const sx = s.sub as Record<string, unknown>, p = sx?.pet as Record<string, unknown> | undefined;
    if (!p || p.off || typeof p.last !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.last)) continue;
    seen.add(s.endpoint);
    const gap = Math.round((Date.parse(d0) - Date.parse(p.last)) / 864e5);
    if (gap < 1 || gap > 14) continue;
    const lang = String(sx.lang ?? "zh"), nm = clip(p.name, 12) || (lang === "zh" ? "小管" : "Xiao Guan");
    const L: Record<string, [string, string, string, string]> = {
      zh: [`🎁 ${nm}带了礼物给你`, "今天的礼物还没拆，点开看看", `🥹 ${nm}想你了`, "好几天没见，它帮你留了礼物"],
      en: [`🎁 ${nm} brought you a gift`, "Today's gift is still wrapped. Tap to open", `🥹 ${nm} misses you`, "It's been a few days. It saved you a gift"],
      ms: [`🎁 ${nm} bawa hadiah untuk awak`, "Hadiah hari ini belum dibuka. Tekan untuk buka", `🥹 ${nm} rindu awak`, "Dah beberapa hari. Ada hadiah untuk awak"],
    };
    const t = L[lang] ?? L.zh, far = gap >= 3;
    if (await send(s, { title: far ? t[2] : t[0], body: far ? t[3] : t[1], url: "?pet=1", tag: "pet" })) n++;
  }
  return n;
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

// ---------- WhatsApp 记账：家人在 WhatsApp 发「午餐 12」给记账号码，就记进连接好的账本 ----------
// Meta WhatsApp Cloud API 的 webhook：GET 是验证，POST 是收到的信息。
// 要的 secrets：WA_VERIFY（验证用的随机字）、WA_TOKEN（发回复用）、WA_APP_SECRET（检查信息真的是 Meta 发来的）、WA_NUMBER（显示给用户的号码）
const WA_VER = Deno.env.get("WA_VER") ?? "v27.0";
const waLang = (s: string) => /[一-鿿]/.test(s) ? "zh" : /\b(makan|minyak|beli|bayar|semalam|padam|tolong|kedai|barang|tambang)\b/i.test(s) ? "ms" : "en";
const WT: Record<string, Record<string, string>> = {
  zh: { help: "发「项目 金额」就会记下来，例如：\n午餐 12\ngrab 15.50\n昨天 菜市场 38\n一条信息可以写好几行。\n\n回「删除」撤销上一笔。\n\n📷 也可以直接发账单照片，打开 App 确认金额。\n连着好几个账本：发「切换」换账本，或在前面加账本名字，例如「摆摊 面粉 30」。", linked: "✅ 已连接「{0}」。现在发「午餐 12」试试看。", badcode: "这个连接码不对或已经过期。请在 App 的设置里重新按「连接 WhatsApp」。", notlinked: "还没连接账本。在管家 App → 账本 → 设置 → WhatsApp 记账，按「连接」，再把连接码发过来。", saved: "✓ 记好了", today: "今天一共 {0}", undo: "↩︎ 已删除：{0}", nothing: "没有可以删除的。", noamt: "看不懂金额 🙏 例如：午餐 12", income: "收入", yest: "昨天" },
  en: { help: "Send \"item amount\" to record it, e.g.\nlunch 12\ngrab 15.50\nyesterday groceries 38\nYou can put several lines in one message.\n\nReply \"undo\" to remove the last one.\n\n📷 You can also send a photo of the bill, then confirm the amount in the app.\nSeveral books linked: send \"switch\" to change book, or start with the book name, e.g. \"stall flour 30\".", linked: "✅ Linked to \"{0}\". Try sending \"lunch 12\".", badcode: "That link code is wrong or expired. Tap \"Connect WhatsApp\" in the app settings again.", notlinked: "Not linked yet. In the app: book → Settings → WhatsApp, tap Connect and send the code here.", saved: "✓ Saved", today: "Today so far {0}", undo: "↩︎ Removed: {0}", nothing: "Nothing to undo.", noamt: "Couldn't find an amount 🙏 e.g. lunch 12", income: "income", yest: "yesterday" },
  ms: { help: "Hantar \"barang jumlah\" untuk rekod, cth.\nmakan tengah hari 12\ngrab 15.50\nsemalam pasar 38\nBoleh tulis beberapa baris dalam satu mesej.\n\nBalas \"padam\" untuk buang yang terakhir.\n\n📷 Anda juga boleh hantar gambar bil, kemudian sahkan jumlah dalam app.\nBanyak buku disambung: hantar \"tukar\" untuk tukar buku, atau mulakan dengan nama buku, cth. \"gerai tepung 30\".", linked: "✅ Disambung ke \"{0}\". Cuba hantar \"makan 12\".", badcode: "Kod sambungan salah atau tamat tempoh. Tekan \"Sambung WhatsApp\" dalam tetapan app sekali lagi.", notlinked: "Belum disambung. Dalam app: buku → Tetapan → WhatsApp, tekan Sambung dan hantar kod ke sini.", saved: "✓ Disimpan", today: "Jumlah hari ini {0}", undo: "↩︎ Dipadam: {0}", nothing: "Tiada untuk dipadam.", noamt: "Tak jumpa jumlah 🙏 cth. makan 12", income: "pendapatan", yest: "semalam" },
};
const wf = (s: string, ...a: unknown[]) => s.replace(/\{(\d)\}/g, (_, i) => String(a[+i] ?? ""));
// 简单猜类别（和 App 里的类别名一样）
const WCAT: [RegExp, string][] = [
  [/早餐|午餐|晚餐|宵夜|吃|饭|面|咖啡|kopi|teh|makan|nasi|mee|roti|lunch|dinner|breakfast|supper|food|coffee|mamak|kfc|mcd|mcdonald|starbucks|restoran|restaurant/i, "food"],
  [/菜市|超市|买菜|groceries|grocery|pasar|lotus|tesco|aeon|jaya grocer|giant|mydin|99 ?speedmart|village grocer|nsk/i, "grocery"],
  [/油|petrol|minyak|grab|taxi|lrt|mrt|parking|停车|tol|toll|bas|bus|train|tambang|e-?hailing|car wash/i, "transport"],
  [/水费|电费|网|tnb|air selangor|unifi|maxis|celcom|digi|umobile|astro|bil|bill|rent|房租|sewa|wifi|indah water|cukai/i, "bills"],
  [/药|医|诊所|clinic|klinik|hospital|pharmacy|farmasi|guardian|watsons|doctor|doktor|dentist/i, "health"],
  [/电影|movie|wayang|netflix|spotify|game|karaoke|ktv|gym|holiday|cuti/i, "fun"],
  [/孩子|学费|补习|tuition|school|sekolah|diaper|lampin|susu bayi|奶粉|toys?|玩具/i, "kids"],
  [/红包|礼物|gift|hadiah|angpau|ang pao|duit raya/i, "gift"],
  [/饮料|奶茶|bubble tea|tealive|chagee|drink|minuman|bir|beer/i, "drink"],
  [/shopee|lazada|衣服|鞋|baju|kasut|uniqlo|ikea|mr ?diy|shopping|beli/i, "shop"],
];
const BCAT: [RegExp, string][] = [[/租|rent|sewa|tapak|摊位/i, "rent"], [/包装|袋|盒|杯|pack|bekas|plastik|cawan/i, "pack"], [/油|petrol|minyak|grab|parking|停车|transport/i, "transport"], [/人工|工钱|gaji|wage|salary/i, "wage"], [/广告|ads|iklan|宣传/i, "ads"], [/设备|equip|alat|machine|mesin/i, "equip"]];
const BIN = /^\+|收入|营业额|收到|卖了|sales|jualan|jual|terima|income/i;
async function waSend(phoneId: string, to: string, body: string) {
  const tok = Deno.env.get("WA_TOKEN");
  if (!tok || !phoneId) return;
  try {
    const r = await fetch(`https://graph.facebook.com/${WA_VER}/${phoneId}/messages`, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", ...(/^\d{6,16}$/.test(to) ? { to } : { recipient: to }), type: "text", text: { body: body.slice(0, 1500) } }) });
    if (!r.ok) console.error("wa send", r.status, (await r.text()).slice(0, 300));
  } catch (e) { console.error("wa send", (e as Error).message); }
}
async function hmacHex(key: string, msg: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const mytDay = (off = 0) => new Date(now() + 8 * 3600e3 + off * 86400e3).toISOString().slice(0, 10);
type WaLink = { phone_hash: string; trip_id: string; member: string; tpl: { payer: string; currency: string; split: unknown; splitIn?: unknown; biz?: boolean; name?: string; reply?: string }; last_ids: string[] | null };
// 一行 → { title, amt, date, income }
function waParse(line: string, biz: boolean) {
  let s = line.replace(/\s+/g, " ").trim(), date = mytDay(), income = false;
  const y = /^(昨天|昨日|yesterday|semalam)\s*|\s*(昨天|yesterday|semalam)$/i;
  if (y.test(s)) { date = mytDay(-1); s = s.replace(y, " ").trim(); }
  const all = [...s.matchAll(/(?<![\w.,])(?:rm\s*)?(\d{1,6}(?:[.,]\d{1,2})?)(?:\s*(?:rm|块|元|ringgit|令吉))?(?![\w.,])/gi)];
  const m = all.at(-1);
  if (!m) return null;
  const amt = Math.round(parseFloat(m[1].replace(",", ".")) * 100);
  if (!(amt > 0) || amt > 1e8) return null;
  let title = (s.slice(0, m.index) + " " + s.slice((m.index ?? 0) + m[0].length)).replace(/\brm\b/ig, "").replace(/\s+/g, " ").trim();
  if (biz && BIN.test(title)) { income = true; title = title.replace(/^\+\s*/, "").trim(); }
  title = title.replace(/^[-–:：,，]+|[-–:：,，]+$/g, "").trim().slice(0, 60);
  let category = "other";
  if (biz) category = income ? "sales" : (BCAT.find(([r]) => r.test(title))?.[1] ?? "stock");
  else category = WCAT.find(([r]) => r.test(title))?.[1] ?? "other";
  return { title, amt, date, income, category };
}
async function wa(req: Request, url: URL) {
  if (req.method === "GET") {
    const v = Deno.env.get("WA_VERIFY");
    if (v && url.searchParams.get("hub.mode") === "subscribe" && same(url.searchParams.get("hub.verify_token") ?? "", v)) return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    return new Response("forbidden", { status: 403 });
  }
  const raw = await req.text();
  const secret = Deno.env.get("WA_APP_SECRET");
  if (!secret) return json({ error: "not configured" }, 503);
  const sig = (req.headers.get("x-hub-signature-256") ?? "").replace(/^sha256=/, "");
  const sigOk = same(sig, await hmacHex(secret, raw));
  console.log("wa webhook", raw.length, "sig", sigOk ? "ok" : (sig ? "bad" : "missing"));
  if (!sigOk) return json({ error: "bad signature" }, 401);
  let body: any = {};
  try { body = JSON.parse(raw); } catch { return json({ ok: true }); }
  for (const en of body.entry ?? []) for (const ch of en.changes ?? []) {
    const v = ch.value ?? {}, phoneId = String(v.metadata?.phone_number_id ?? "");
    for (const msg of v.messages ?? []) {
      console.log("wa msg type", msg.type);
      if (msg.type !== "text" && msg.type !== "image") continue;
      // 新版（v27+）可能没有电话号码，只有 from_user_id（business-scoped user ID）
      const from = String(msg.from ?? msg.from_user_id ?? ""), img = msg.type === "image" && msg.image?.id ? { id: String(msg.image.id), mime: String(msg.image.mime_type ?? "image/jpeg") } : undefined;
      const text = clip(img ? msg.image?.caption : msg.text?.body, 1000).trim();
      if (!/^[A-Za-z0-9._:-]{3,80}$/.test(from) || (!text && !img)) { console.log("wa skip sender"); continue; }
      try { await waHandle(phoneId, from, text, String(msg.id ?? ""), img); } catch (e) { console.error("wa", (e as Error).message); }
    }
  }
  return json({ ok: true }); // 一定要回 200，不然 Meta 会一直重发
}
// 一个 WhatsApp 可以连好几个账本：ts_wa 每个（号码, 账本）一行；ts_wa_cur 记「现在用的账本」、上一次记的几笔（撤销用）、切换清单
type WaCur = { phone_hash: string; trip_id: string | null; last_ids: string[] | null; pick: string[] | null; pick_at: number | null; last_in?: number | null; phone_id?: string | null; ask_trip?: string | null; ask_at?: number | null };
const WX: Record<string, Record<string, string>> = {
  zh: { list: "你连着这些账本，回数字切换：", now: "现在记进「{0}」", tip: "\n\n临时记进别的账本：在前面加账本名字，例如「{0} 午餐 12」", into: "（{0}）", photo: "📷 收到照片，已放进「{0}」。打开管家 App 确认一下金额就记好了。", photoBig: "照片太大了，请截图或换一张小一点的。", linkedMore: "你现在连着 {0} 个账本，发「切换」可以换。" },
  en: { list: "Your linked books. Reply with a number to switch:", now: "Now recording into \"{0}\"", tip: "\n\nTo record into another book just once, start with its name, e.g. \"{0} lunch 12\"", into: " ({0})", photo: "📷 Photo received and saved to \"{0}\". Open the app to confirm the amount.", photoBig: "That photo is too large. Please send a screenshot or a smaller photo.", linkedMore: "You have {0} books linked. Send \"switch\" to change." },
  ms: { list: "Buku yang disambung. Balas dengan nombor untuk tukar:", now: "Kini merekod ke \"{0}\"", tip: "\n\nUntuk rekod ke buku lain sekali sahaja, mulakan dengan namanya, cth. \"{0} makan 12\"", into: " ({0})", photo: "📷 Gambar diterima dan disimpan ke \"{0}\". Buka app untuk sahkan jumlah.", photoBig: "Gambar terlalu besar. Sila hantar tangkapan skrin atau gambar lebih kecil.", linkedMore: "Anda ada {0} buku disambung. Hantar \"tukar\" untuk tukar." },
};
async function waLinks(ph: string) {
  const { data } = await sb.from("ts_wa").select("*").eq("phone_hash", ph);
  const out: WaLink[] = [];
  for (const l of (data ?? []) as WaLink[]) { if (await room(l.trip_id)) out.push(l); else await sb.from("ts_wa").delete().eq("phone_hash", ph).eq("trip_id", l.trip_id); }
  return out.sort((a, b) => (a.tpl?.name ?? "").localeCompare(b.tpl?.name ?? ""));
}
async function waCur(ph: string) {
  const { data } = await sb.from("ts_wa_cur").select("*").eq("phone_hash", ph).maybeSingle();
  return (data ?? { phone_hash: ph, trip_id: null, last_ids: [], pick: null, pick_at: null }) as WaCur;
}
const waSetCur = (ph: string, patch: Partial<WaCur>) => sb.from("ts_wa_cur").upsert({ phone_hash: ph, ...patch, updated: now() });
// 句子开头是不是某个账本的名字（至少 2 个字，只对上一个账本才算）
function waPrefix(line: string, links: WaLink[]) {
  const m = line.trim().match(/^(\S{2,20})\s+(.+)$/);
  if (!m || links.length < 2) return null;
  const w = m[1].toLowerCase(), hit = links.filter((l) => (l.tpl?.name ?? "").toLowerCase().includes(w));
  return hit.length === 1 ? { link: hit[0], rest: m[2] } : null;
}
const WS: Record<string, { t: (b: string, m: string) => string; spent: string; inc: string; cost: string; profit: string; top: string; none: string; vs: (p: number) => string }> = {
  zh: { t: (b, m) => `📊 ${b} · ${m}`, spent: "一共花了", inc: "营业额", cost: "成本", profit: "利润", top: "花最多的：", none: "这个月还没有记录。", vs: (p) => p < 0 ? `比上个月少 ${-p}%` : `比上个月多 ${p}%` },
  en: { t: (b, m) => `📊 ${b} · ${m}`, spent: "Spent", inc: "Sales", cost: "Costs", profit: "Profit", top: "Most spent on:", none: "No records for this month yet.", vs: (p) => p < 0 ? `down ${-p}% on the month before` : `up ${p}% on the month before` },
  ms: { t: (b, m) => `📊 ${b} · ${m}`, spent: "Jumlah belanja", inc: "Jualan", cost: "Kos", profit: "Untung", top: "Paling banyak:", none: "Belum ada rekod bulan ini.", vs: (p) => p < 0 ? `turun ${-p}% berbanding bulan sebelum` : `naik ${p}% berbanding bulan sebelum` },
};
const WCN: Record<string, string> = { food: "餐饮", grocery: "买菜", transport: "交通", home: "房租/房贷", bills: "水电网", daily: "日用品", shop: "购物", fun: "娱乐", health: "医疗", kids: "孩子/宠物", gift: "人情", other: "其他", stay: "住宿", ticket: "门票", drink: "饮品" };
const ymShift = (m: string, d: number) => { let [y, mo] = m.split("-").map(Number); mo += d; while (mo < 1) { mo += 12; y--; } while (mo > 12) { mo -= 12; y++; } return `${y}-${String(mo).padStart(2, "0")}`; };
async function waSummary(l: WaLink, lang: string, shift: number) {
  const X = WS[lang] ?? WS.zh, m = ymShift(mytDay().slice(0, 7), shift), pm = ymShift(m, -1), cur = l.tpl.currency;
  const { data: ex } = await sb.from("ts_rows").select("data").eq("trip_id", l.trip_id).eq("kind", "expense").or(`data->>date.like.${m}%,data->>date.like.${pm}%`);
  const agg = (mm: string) => { let inc = 0, out = 0; const cat: Record<string, number> = {};
    for (const r of (ex ?? []) as { data: Record<string, unknown> }[]) { const e = r.data;
      if (e.deleted || e.type === "payment" || e.capital || !String(e.date ?? "").startsWith(mm)) continue;
      const v = e.currency === cur ? Number(e.amount) || 0 : Math.round((Number(e.amount) || 0) * (Number(e.rate) || 0));
      if (e.income) inc += v; else { out += v; const c = String(e.category ?? "other"); cat[c] = (cat[c] ?? 0) + v; } }
    return { inc, out, cat }; };
  const a = agg(m), p = agg(pm), money = (v: number) => `${cur === "MYR" ? "RM" : cur + " "}${(v / 100).toFixed(2)}`;
  const head = X.t(l.tpl.name || "管家", m);
  if (!a.inc && !a.out) return `${head}\n${X.none}`;
  if (l.tpl.biz) return `${head}\n${X.inc} ${money(a.inc)}\n${X.cost} ${money(a.out)}\n${X.profit} ${money(a.inc - a.out)}`;
  const top = Object.entries(a.cat).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([c, v]) => `${lang === "zh" ? WCN[c] ?? c : c} ${money(v)}`).join("、");
  const pc = p.out ? Math.round((a.out - p.out) / p.out * 100) : 0;
  return `${head}\n${X.spent} ${money(a.out)}${pc ? `（${X.vs(pc)}）` : ""}\n${X.top}${top}`;
}
async function waHandle(phoneId: string, sender: string, text: string, msgId: string, image?: { id: string; mime: string }) {
  text = text.trim();
  let from = sender;
  const lang = waLang(text), L = WT[lang], X = WX[lang], ph = await sha("wa|" + sender);
  console.log("wa handle", /^(?:link|连接|sambung)\s*[A-Za-z0-9]{6}$/i.test(text) ? "link" : image ? "image" : "other", text.length);
  const lg = text.match(/^(?:login|登录|登入|log\s*masuk|masuk)\s*(\d{6})$/i);
  if (lg) {
    const { data: l } = await sb.from("ts_login").select("code,expires,uid").eq("code", lg[1]).maybeSingle();
    const msg = { zh: ["✓ 已登录管家，回到 App 就好。", "这个登录码过期了，请在 App 里重新按「用 WhatsApp 登录」。"], en: ["✓ Signed in to Guanjia. Go back to the app.", "This sign-in code has expired. Tap \"Sign in with WhatsApp\" in the app again."], ms: ["✓ Log masuk ke Guanjia. Kembali ke app.", "Kod log masuk ini telah tamat. Tekan \"Log masuk dengan WhatsApp\" dalam app sekali lagi."] }[lang] ?? [];
    if (!l || l.expires < now() || l.uid) return waSend(phoneId, from, msg[1]);
    await sb.from("ts_login").update({ uid: "wa:" + ph, label: "WhatsApp ••" + sender.slice(-4) }).eq("code", l.code);
    return waSend(phoneId, from, msg[0]);
  }
  const lk = text.match(/^(?:link|连接|sambung)\s*([A-Za-z0-9]{6})$/i);
  if (lk) {
    const code = lk[1].toUpperCase();
    const { data: c } = await sb.from("ts_wa_codes").select("*").eq("code", code).maybeSingle();
    if (!c || c.expires < now()) return waSend(phoneId, from, L.badcode);
    const to = c.tpl?.reply || from;
    await sb.from("ts_wa_codes").delete().eq("code", code);
    await sb.from("ts_wa").upsert({ phone_hash: ph, trip_id: c.trip_id, member: c.member, tpl: c.tpl, created: now(), wa_to: to, wa_phone: phoneId });
    await waSetCur(ph, { trip_id: c.trip_id, pick: null });
    const n = (await waLinks(ph)).length;
    return waSend(phoneId, to, wf(L.linked, c.tpl?.name ?? "") + (n > 1 ? "\n" + wf(X.linkedMore, n) : "") + "\n\n" + L.help);
  }
  const links = await waLinks(ph);
  if (!links.length) return waSend(phoneId, from, L.notlinked);
  for (const l of links) if (!(l as unknown as { wa_to?: string }).wa_to) await sb.from("ts_wa").update({ wa_to: l.tpl?.reply || sender, wa_phone: phoneId }).eq("phone_hash", ph).eq("trip_id", l.trip_id);
  const cur = await waCur(ph);
  await waSetCur(ph, { last_in: now(), phone_id: phoneId }); // 24 小时内才能主动发信息给对方
  let main = links.find((l) => l.trip_id === cur.trip_id) ?? links[0];
  // 晚上问了「今天营业额多少？」，直接回数字就记成那个摊位的营业额
  const ask = cur.ask_trip && (cur.ask_at ?? 0) > now() - 8 * 3600e3 ? links.find((l) => l.trip_id === cur.ask_trip) : null;
  if (ask && /^\+?\s*(?:rm\s*)?\d{1,6}(?:[.,]\d{1,2})?\s*(?:rm|块|元)?$/i.test(text)) {
    main = ask; text = "+ " + L.income + " " + text.replace(/^\+\s*/, "");
    await waSetCur(ph, { ask_trip: null });
  }
  from = main.tpl?.reply || links.find((l) => l.tpl?.reply)?.tpl.reply || from; // 测试号码只能回复允许名单里的电话号码
  const many = links.length > 1, nm = (l: WaLink) => l.tpl?.name || "管家";
  // 切换账本
  if (/^(切换|换账本|账本|switch|books?|tukar|buku)$/i.test(text)) {
    await waSetCur(ph, { trip_id: main.trip_id, pick: links.map((l) => l.trip_id), pick_at: now() });
    return waSend(phoneId, from, `${X.list}\n${links.map((l, i) => `${i + 1}. ${nm(l)}${l.trip_id === main.trip_id ? " ✓" : ""}`).join("\n")}${many ? wf(X.tip, nm(links.find((l) => l !== main) ?? main).slice(0, 4)) : ""}`);
  }
  const pk = text.match(/^([1-9])$/);
  if (pk && cur.pick && (cur.pick_at ?? 0) > now() - 15 * 60e3) {
    const tid = cur.pick[+pk[1] - 1], l = links.find((x) => x.trip_id === tid);
    if (l) { await waSetCur(ph, { trip_id: l.trip_id, pick: null }); return waSend(phoneId, from, "✓ " + wf(X.now, nm(l))); }
  }
  if (/^(帮助|help|tolong|\?|？|hi|hello|你好)$/i.test(text)) return waSend(phoneId, from, L.help + (many ? "\n\n" + wf(X.now, nm(main)) + "\n" + wf(X.linkedMore, links.length) : ""));
  if (/^(删除|撤销|取消|undo|delete|padam|batal)$/i.test(text)) {
    const ids = cur.last_ids ?? [];
    if (!ids.length) return waSend(phoneId, from, L.nothing);
    const mine = new Set(links.map((l) => l.trip_id));
    const { data: rows } = await sb.from("ts_rows").select("id,trip_id,data").in("id", ids);
    const names: string[] = [];
    for (const r of rows ?? []) {
      if (!mine.has(r.trip_id)) continue;
      const d = r.data as Record<string, unknown>;
      if (d.deleted) continue;
      names.push(d.status === "inbox" ? "📷" : `${d.title} ${(Number(d.amount) / 100).toFixed(2)}`);
      await sb.from("ts_rows").update({ data: { ...d, deleted: true, updatedAt: now() }, updated_at: now() }).eq("id", r.id);
    }
    await waSetCur(ph, { last_ids: [] });
    return waSend(phoneId, from, names.length ? wf(L.undo, names.join("、")) : L.nothing);
  }
  // 「这个月」「上个月」：回一份总结
  const sm = text.match(/^(这个月|本月|上个月|上月|总结|this month|last month|summary|bulan ini|bulan lepas)$/i);
  if (sm) { const last = /上|last|lepas/i.test(sm[1]); return waSend(phoneId, from, await waSummary(main, lang, last ? -1 : 0)); }
  // 照片：放进账本的「待确认」，打开 App 时用 App 里的收据识别
  if (image) {
    const pre = text ? waPrefix(text + " x", links) : null, l = pre?.link ?? main;
    const tok = Deno.env.get("WA_TOKEN");
    if (!tok) return;
    const meta = await fetch(`https://graph.facebook.com/${WA_VER}/${image.id}`, { headers: { Authorization: `Bearer ${tok}` } }).then((r) => r.json()).catch(() => null) as { url?: string; file_size?: number; mime_type?: string } | null;
    if (!meta?.url) { console.error("wa media meta"); return; }
    if ((meta.file_size ?? 0) > 1_500_000) return waSend(phoneId, from, X.photoBig);
    const bin = new Uint8Array(await (await fetch(meta.url, { headers: { Authorization: `Bearer ${tok}` } })).arrayBuffer());
    if (bin.length > 1_500_000) return waSend(phoneId, from, X.photoBig);
    let b64 = ""; for (let i = 0; i < bin.length; i += 0x8000) b64 += String.fromCharCode(...bin.subarray(i, i + 0x8000));
    const id = "wa" + (await sha(l.trip_id + "|" + msgId + "|img")).slice(0, 22);
    const data = { id, status: "inbox", img: `data:${meta.mime_type || image.mime || "image/jpeg"};base64,${btoa(b64)}`, caption: clip(pre ? pre.rest.replace(/\s*x$/, "") : text, 200), date: mytDay(), by: l.member, added: mytDay(), src: "wa", updatedAt: now() };
    const { data: old } = await sb.from("ts_rows").select("trip_id").eq("id", id).maybeSingle();
    if (!old) { const { error } = await sb.from("ts_rows").insert({ id, trip_id: l.trip_id, kind: "item", data, updated_at: now() }); if (error) { console.error("wa img insert", error.message); return; } }
    await waSetCur(ph, { last_ids: [id] });
    await waSend(phoneId, from, wf(X.photo, nm(l)));
    const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", l.trip_id).eq("member", l.member);
    for (const s of (subs ?? []) as Sub[]) await send(s, { title: clip(nm(l), 80), body: clip(wf(X.photo, nm(l)), 160), url: `?trip=${l.trip_id}&inbox=1`, tag: "wa-img-" + l.trip_id });
    return;
  }
  const lines = text.split(/\n+/).map((x) => x.trim()).filter(Boolean).slice(0, 20);
  const got = lines.map((line) => { const p = waPrefix(line, links), l = p?.link ?? main; return { l, g: waParse(p?.rest ?? line, !!l.tpl.biz) }; });
  if (!got.some((x) => x.g)) return waSend(phoneId, from, L.noamt);
  const ids: string[] = [], out: string[] = [], touched = new Map<string, { l: WaLink; lines: string[] }>();
  for (let i = 0; i < got.length; i++) {
    const { l, g } = got[i], tpl = l.tpl;
    if (!g) { out.push(`✗ ${lines[i]}`); continue; }
    const id = "wa" + (await sha(l.trip_id + "|" + msgId + "|" + i)).slice(0, 22); // Meta 重发同一条信息不会记两次
    const data = {
      id, type: "expense", title: g.title || (g.income ? L.income : "WhatsApp"), amount: g.amt, currency: tpl.currency, rate: 1,
      split: g.income && tpl.splitIn ? tpl.splitIn : tpl.split, payers: { [l.member]: g.amt }, category: g.category, date: g.date,
      ...(g.income ? { income: true } : {}), note: "WhatsApp", by: l.member, createdBy: l.member, createdAt: now(), updatedAt: now(), src: "wa",
    };
    const { data: old } = await sb.from("ts_rows").select("trip_id").eq("id", id).maybeSingle();
    if (old && old.trip_id !== l.trip_id) continue;
    if (!old) { const { error } = await sb.from("ts_rows").insert({ id, trip_id: l.trip_id, kind: "expense", data, updated_at: now() }); if (error) { console.error("wa insert", error.message); continue; } }
    ids.push(id);
    const ln = `${g.income ? "+" : ""}${g.title || "—"} ${tpl.currency} ${(g.amt / 100).toFixed(2)}${g.date !== mytDay() ? ` (${L.yest})` : ""}${many && l !== main ? wf(X.into, nm(l)) : ""}`;
    out.push(ln);
    const tt = touched.get(l.trip_id) ?? { l, lines: [] }; tt.lines.push(ln); touched.set(l.trip_id, tt);
  }
  await waSetCur(ph, { trip_id: main.trip_id, last_ids: ids });
  // 今天一共花了多少（现在用的账本，日常账本才显示）
  let tail = "";
  if (!main.tpl.biz && touched.has(main.trip_id)) {
    const { data: today } = await sb.from("ts_rows").select("data").eq("trip_id", main.trip_id).eq("kind", "expense").eq("data->>date", mytDay());
    let tot = 0;
    for (const r of today ?? []) { const d = r.data as Record<string, unknown>; if (!d.deleted && !d.income && d.type !== "payment" && !d.capital && d.currency === main.tpl.currency) tot += Number(d.amount) || 0; }
    tail = "\n" + wf(L.today, `${main.tpl.currency} ${(tot / 100).toFixed(2)}`);
  }
  await waSend(phoneId, from, `${L.saved}${many ? wf(X.into, nm(main)) : ""}\n${out.join("\n")}${tail}`);
  // 通知账本里的其他人
  for (const { l, lines: ls } of touched.values()) {
    const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", l.trip_id).neq("member", l.member);
    for (const s of (subs ?? []) as Sub[]) await send(s, { title: clip(nm(l), 80), body: clip("WhatsApp: " + ls.join(" · "), 160), url: `?trip=${l.trip_id}`, tag: "wa-" + l.trip_id });
  }
}
const rateCache = new Map<string, { at: number; v: unknown }>();
const KINDS = new Set(["trip", "member", "expense", "item"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const reqUrl = new URL(req.url);
  if (reqUrl.searchParams.get("op") === "wa") return wa(req, reqUrl);
  // 联系人卡片：手机存了之后，WhatsApp 里显示「管家 Guanjia」而不是 +1 555…
  if (reqUrl.searchParams.get("op") === "vcf") {
    const num = (Deno.env.get("WA_NUMBER") ?? "").replace(/[^\d+]/g, "");
    if (!num) return new Response("not ready", { status: 404 });
    const v = ["BEGIN:VCARD", "VERSION:3.0", "N:Guanjia;管家;;;", "FN:管家 Guanjia", "ORG:管家", `TEL;TYPE=CELL:${num.startsWith("+") ? num : "+" + num}`, "NOTE:WhatsApp 记账：发「帮助」看用法", "END:VCARD", ""].join("\r\n");
    return new Response(v, { headers: { "content-type": "text/vcard; charset=utf-8", "content-disposition": 'attachment; filename="guanjia.vcf"', "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" } });
  }
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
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

  // ---------- WhatsApp 记账：拿一个 15 分钟有效的连接码 / 取消连接 / 看有几个号码连着 ----------
  if (op === "walink" || op === "waoff" || op === "wastat") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    const member = String(body.member ?? "");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(member)) return json({ error: "bad request" }, 400);
    const ready = !!(Deno.env.get("WA_TOKEN") && Deno.env.get("WA_APP_SECRET")), number = Deno.env.get("WA_NUMBER") ?? "";
    if (op === "waoff") { await sb.from("ts_wa").delete().eq("trip_id", r.trip_id).eq("member", member); return json({ ok: true }); }
    const { count } = await sb.from("ts_wa").select("phone_hash", { count: "exact", head: true }).eq("trip_id", r.trip_id).eq("member", member);
    if (op === "wastat") return json({ ready, number, linked: count ?? 0 });
    const tpl = body.tpl ?? {};
    if (typeof tpl.payer !== "string" || !/^[A-Z]{3}$/.test(String(tpl.currency)) || typeof tpl.split !== "object" || JSON.stringify(tpl).length > 4000) return json({ error: "bad request" }, 400);
    const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", b = crypto.getRandomValues(new Uint8Array(6));
    const code = [...b].map((x) => A[x % A.length]).join("");
    await sb.from("ts_wa_codes").delete().lt("expires", now());
    const { error } = await sb.from("ts_wa_codes").insert({ code, trip_id: r.trip_id, member, expires: now() + 15 * 60e3,
      tpl: { payer: member, currency: tpl.currency, split: tpl.split, splitIn: tpl.splitIn ?? null, biz: !!tpl.biz, name: clip(tpl.name, 40), reply: /^\d{8,15}$/.test(String(tpl.reply ?? "")) ? String(tpl.reply) : null } });
    if (error) return json({ error: "db" }, 500);
    return json({ code, ready, number, linked: count ?? 0 });
  }

  // ---------- 快没货：用 WhatsApp 模板提醒连了 WhatsApp 的伙伴（模板要先经 Meta 审核） ----------
  // ---------- 云管家（Gemini）：手机只送统计数字和代号（M1、M2…），不送名字、电话、照片 ----------
  if (op === "ai_ask") {
    const ck0 = Deno.env.get("CRON_KEY");
    const r = await authed(body.trip_id, body.token) || (ck0 && body.key && same(String(body.key), ck0) ? {} : null);
    if (!r) return json({ error: "unauthorized" }, 401);
    const KEY = Deno.env.get("GEMINI_KEY");
    if (!KEY) return json({ error: "ai_off" }, 503);
    const q = String(body.q ?? "").slice(0, 500).trim();
    const ctx = JSON.stringify(body.ctx ?? {}).slice(0, 14000);
    const hist = (Array.isArray(body.hist) ? body.hist : []).slice(-6)
      .map((h: any) => ({ role: h?.r === "a" ? "model" : "user", parts: [{ text: String(h?.t ?? "").slice(0, 600) }] }));
    if (!q) return json({ error: "bad request" }, 400);
    const lang = ({ en: "English", ms: "Bahasa Melayu" } as Record<string, string>)[String(body.lang)] ?? "简体中文（马来西亚华人口吻）";
    const sys = `你是「管家」App 里的云管家，帮马来西亚的家庭、旅行团和小生意管钱、记账、分账。
用${lang}回答，口气亲切、简短（最多 5 句），用数字说话。只根据下面的资料回答，资料里没有的就说不知道，不要编。
钱的单位看 ctx.base。人用代号（M1、M2…），回答里也用代号，App 会换回名字。
如果用户想让你「做」事（记一笔、加购物清单、加固定账单、打开某个页面），放进 actions，App 会先给用户确认，你在 reply 里说「按下面的按钮确认」。不确定金额或类别时先问，不要乱猜。
category 只能用 ctx.cats 里的 key。今天是 ${String(body.today ?? "").slice(0, 10)}。
资料（JSON）：${ctx}`;
    const schema = {
      type: "OBJECT",
      properties: {
        reply: { type: "STRING" },
        actions: { type: "ARRAY", items: { type: "OBJECT", properties: {
          type: { type: "STRING", enum: ["add_expense", "add_list", "add_bill", "open"] },
          title: { type: "STRING" }, amount: { type: "NUMBER" }, category: { type: "STRING" },
          payer: { type: "STRING" }, split: { type: "ARRAY", items: { type: "STRING" } }, date: { type: "STRING" },
          items: { type: "ARRAY", items: { type: "STRING" } }, day: { type: "INTEGER" },
          page: { type: "STRING", enum: ["report", "tax", "stats", "bal", "kitty", "stock", "list", "bills"] },
        }, required: ["type"] } },
      },
      required: ["reply"],
    };
    // 先用最好的方式问；不行就换简单一点的方式、再换型号。失败时把 Google 的原因（不含 key）带回去，方便查
    const tries = [
      // Google 会定期下架旧型号（2.5 / 2.0 已经不给新用户用），所以留几个后备
      { m: "gemini-3.5-flash-lite", cfg: { responseMimeType: "application/json", responseSchema: schema } },
      { m: "gemini-3.5-flash-lite", cfg: { responseMimeType: "application/json" } },
      { m: "gemini-3.5-flash", cfg: { responseMimeType: "application/json" } },
      { m: "gemini-flash-lite-latest", cfg: { responseMimeType: "application/json" } },
    ];
    const sysJ = sys + `\n只回 JSON：{"reply":"…","actions":[…]}，actions 每项要有 type（add_expense / add_list / add_bill / open）。`;
    let last = "";
    for (const tr of tries) {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 20000);
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${tr.m}:generateContent`, {
          method: "POST", signal: ac.signal,
          headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: tr.cfg.responseSchema ? sys : sysJ }] },
            contents: [...hist, { role: "user", parts: [{ text: q }] }],
            generationConfig: { ...tr.cfg, temperature: 0.3, maxOutputTokens: 1200 },
          }),
        });
        const j = await res.json().catch(() => ({}));
        if (res.status === 429) return json({ error: "busy" }, 429);
        if (!res.ok) { last = `${tr.m} ${res.status} ${String(j?.error?.status ?? "")} ${String(j?.error?.message ?? "").slice(0, 160)}`; console.log("ai_ask fail", last); continue; }
        let txt = j?.candidates?.[0]?.content?.parts?.filter((x: any) => !x.thought).map((x: any) => x.text ?? "").join("") ?? "";
        txt = txt.replace(/^```(?:json)?\s*|\s*```$/g, "");
        if (!txt) { last = `${tr.m} empty ${String(j?.candidates?.[0]?.finishReason ?? j?.promptFeedback?.blockReason ?? "")}`; continue; }
        let out: any; try { out = JSON.parse(txt); } catch { out = { reply: txt.slice(0, 1500) }; }
        return json({ reply: String(out.reply ?? "").slice(0, 2000), actions: Array.isArray(out.actions) ? out.actions.slice(0, 5) : [] });
      } catch (e) { last = `${tr.m} ${(e as Error)?.name === "AbortError" ? "timeout" : "network"}`; }
      finally { clearTimeout(tm); }
    }
    return json({ error: "ai_fail", detail: last.replace(/AIza[0-9A-Za-z_-]+/g, "***") }, 502);
  }

  // ---------- 收据照片：私人储存空间（每个账本一个文件夹），要账本 token 才能存 / 拿 / 删 ----------
  if (op === "rcpt_put" || op === "rcpt_get" || op === "rcpt_del") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    const id = String(body.id ?? "");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return json({ error: "bad request" }, 400);
    const path = `${r.trip_id}/${id}.jpg`, bucket = sb.storage.from("receipts");
    if (op === "rcpt_put") {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data ?? ""));
      if (!m || m[1].length > 1_600_000) return json({ error: "bad request" }, 400);
      const bin = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
      let { error } = await bucket.upload(path, bin, { contentType: "image/jpeg", upsert: true });
      if (error && /not found/i.test(error.message)) { // 第一次用：建一个私人 bucket
        await sb.storage.createBucket("receipts", { public: false, fileSizeLimit: 2097152, allowedMimeTypes: ["image/jpeg"] });
        ({ error } = await bucket.upload(path, bin, { contentType: "image/jpeg", upsert: true }));
      }
      return error ? json({ error: "store" }, 500) : json({ ok: true });
    }
    if (op === "rcpt_del") { await bucket.remove([path]); return json({ ok: true }); }
    const { data, error } = await bucket.download(path);
    if (error || !data) return json({ error: "not found" }, 404);
    const u = new Uint8Array(await data.arrayBuffer());
    let b = ""; for (let i = 0; i < u.length; i += 0x8000) b += String.fromCharCode(...u.subarray(i, i + 0x8000));
    return json({ data: "data:image/jpeg;base64," + btoa(b) });
  }

  if (op === "stkalert") {
    const r = await authed(body.trip_id, body.token);
    if (!r) return json({ error: "unauthorized" }, 401);
    const tok = Deno.env.get("WA_TOKEN"), tplName = Deno.env.get("WA_TPL_STOCK") ?? "";
    if (!tok || !tplName) return json({ ok: true, sent: 0, why: "no template" });
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 8).map((x: Record<string, unknown>) => `${clip(x.n, 40)}（${Number(x.q) || 0} ${clip(x.u, 10)}）`).join("、");
    if (!items) return json({ error: "bad request" }, 400);
    const { data: rows } = await sb.from("ts_rows").select("data").eq("id", r.trip_id).maybeSingle();
    const name = clip((rows?.data as Record<string, unknown> | undefined)?.name ?? "管家", 40);
    const { data: links } = await sb.from("ts_wa").select("wa_to,wa_phone").eq("trip_id", r.trip_id);
    let sent = 0;
    for (const l of links ?? []) {
      if (!l.wa_to || !l.wa_phone) continue;
      const res = await fetch(`https://graph.facebook.com/${WA_VER}/${l.wa_phone}/messages`, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", to: l.wa_to, type: "template", template: { name: tplName, language: { code: "zh_CN" }, components: [{ type: "body", parameters: [{ type: "text", text: name }, { type: "text", text: items }] }] } }) });
      if (res.ok) sent++; else console.error("stk tpl", res.status, (await res.text()).slice(0, 300));
    }
    return json({ ok: true, sent });
  }
  // ---------- 管理员：检查 Gemini key 能不能用（要 CRON_KEY；只回 Google 的状态，不回 key） ----------
  if (op === "aidiag") {
    const ck = Deno.env.get("CRON_KEY");
    if (!ck || !same(String(body.key ?? ""), ck)) return json({ error: "unauthorized" }, 401);
    const KEY = Deno.env.get("GEMINI_KEY") ?? "";
    const out: Record<string, unknown> = { keyLen: KEY.length, keyStart: KEY.slice(0, 4), keyTrimmed: KEY === KEY.trim() };
    const lr = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": KEY.trim() } });
    const lj = await lr.json().catch(() => ({}));
    out.models = (lj.models ?? []).filter((x: any) => (x.supportedGenerationMethods ?? []).includes("generateContent")).map((x: any) => String(x.name).replace("models/", ""));
    for (const m of (Array.isArray(body.try) ? body.try.slice(0, 4).map(String) : [])) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": KEY.trim() }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "say hi" }] }] }) });
      out[m] = `${r.status} ${(await r.text()).replace(/AIza[0-9A-Za-z_-]+/g, "***").slice(0, 300)}`;
    }
    return json(out);
  }
  if (op === "watpl") {
    const ck = Deno.env.get("CRON_KEY");
    if (!ck || !same(String(body.key ?? ""), ck)) return json({ error: "unauthorized" }, 401);
    const waba = String(body.waba ?? ""), tok = Deno.env.get("WA_TOKEN");
    if (!/^\d{6,20}$/.test(waba) || !tok) return json({ error: "bad request" }, 400);
    const H = { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" };
    if (body.create) {
      const r = await fetch(`https://graph.facebook.com/${WA_VER}/${waba}/message_templates`, { method: "POST", headers: H, body: JSON.stringify({ name: "stock_alert", language: "zh_CN", category: "UTILITY",
        components: [{ type: "BODY", text: "📦 {{1}} 库存提醒：{{2}} 快没了，记得补货。", example: { body_text: [["绿豆与茶", "牛乳（剩 2 盒）"]] } }] }) });
      return json({ status: r.status, body: (await r.text()).slice(0, 600) });
    }
    const r = await fetch(`https://graph.facebook.com/${WA_VER}/${waba}/message_templates?name=stock_alert&fields=name,status,language,category`, { headers: H });
    return json({ status: r.status, body: (await r.text()).slice(0, 600) });
  }

  // ---------- 管理员：检查 / 修好 WhatsApp 账号有没有订阅这个 App（要 CRON_KEY） ----------
  if (op === "wasub") {
    const ck = Deno.env.get("CRON_KEY");
    if (!ck || !same(String(body.key ?? ""), ck)) return json({ error: "unauthorized" }, 401);
    const waba = String(body.waba ?? ""), tok = Deno.env.get("WA_TOKEN");
    if (!/^\d{6,20}$/.test(waba) || !tok) return json({ error: "bad request" }, 400);
    const G = (m: string, path: string) => fetch(`https://graph.facebook.com/${WA_VER}/${path}`, { method: m, headers: { Authorization: `Bearer ${tok}` } }).then(async (r) => ({ status: r.status, body: (await r.text()).slice(0, 600) }));
    const before = await G("GET", `${waba}/subscribed_apps`);
    const fix = body.fix ? await G("POST", `${waba}/subscribed_apps`) : null;
    const pid = String(body.phone ?? "");
    const reg = /^\d{6,20}$/.test(pid) && /^\d{6}$/.test(String(body.pin ?? "")) ? await fetch(`https://graph.facebook.com/${WA_VER}/${pid}/register`, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", pin: String(body.pin) }) }).then(async (r) => ({ status: r.status, body: (await r.text()).slice(0, 600) })) : null;
    const phones = await G("GET", `${waba}/phone_numbers?fields=display_phone_number,status,code_verification_status,platform_type`);
    return json({ before, fix, reg, phones });
  }

  // ---------- WhatsApp 登录：拿码 / 等用户在 WhatsApp 发出去 / 退出 ----------
  if (op === "walogin") {
    const nonce = String(body.nonce ?? "");
    if (nonce.length < 20 || nonce.length > 100) return json({ error: "bad request" }, 400);
    const ready = !!(Deno.env.get("WA_TOKEN") && Deno.env.get("WA_APP_SECRET")), number = Deno.env.get("WA_NUMBER") ?? "";
    if (!ready || !number) return json({ error: "not ready" }, 503);
    await sb.from("ts_login").delete().lt("expires", now());
    for (let i = 0; i < 5; i++) {
      const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const { error } = await sb.from("ts_login").insert({ code, nonce_hash: await sha("nonce|" + nonce), expires: now() + 15 * 60e3 });
      if (!error) return json({ code, number });
    }
    return json({ error: "busy" }, 503);
  }
  if (op === "walogin_poll") {
    const code = String(body.code ?? ""), nonce = String(body.nonce ?? "");
    if (!/^\d{6}$/.test(code)) return json({ error: "bad request" }, 400);
    const { data: l } = await sb.from("ts_login").select("*").eq("code", code).maybeSingle();
    if (!l || l.expires < now()) return json({ error: "expired" }, 404);
    if (!same(l.nonce_hash, await sha("nonce|" + nonce))) return json({ error: "unauthorized" }, 401);
    if (!l.uid) return json({ wait: true });
    const sess = newToken();
    await sb.from("ts_sess").insert({ sess_hash: await sha("sess|" + sess), uid: l.uid, label: l.label, created: now() });
    await sb.from("ts_login").delete().eq("code", code);
    return json({ sess, uid: l.uid, label: l.label });
  }
  if (op === "walogout") {
    if (typeof body.usess === "string") await sb.from("ts_sess").delete().eq("sess_hash", await sha("sess|" + body.usess));
    return json({ ok: true });
  }

  // ---------- 账号：记住这个 Google 账号有哪些账本（换手机登录就回来） ----------
  if (op === "acct_add" || op === "acct_list" || op === "acct_del") {
    const me = await userOf(body);
    if (!me) return json({ error: "login" }, 401);
    if (op === "acct_list") {
      const { data } = await sb.from("ts_accounts").select("trip_id,token").eq("uid", me.id).limit(200);
      const out = [];
      for (const x of data ?? []) { const r = await authed(x.trip_id, x.token); if (r) out.push({ trip_id: x.trip_id, token: x.token }); }
      return json({ books: out });
    }
    if (op === "acct_del") { await sb.from("ts_accounts").delete().eq("uid", me.id).eq("trip_id", String(body.trip_id ?? "")); return json({ ok: true }); }
    const list = (Array.isArray(body.books) ? body.books : []).slice(0, 100);
    let n = 0;
    for (const b of list) { const r = await authed(b?.trip_id, b?.token); if (!r) continue;
      await sb.from("ts_accounts").upsert({ uid: me.id, trip_id: r.trip_id, token: r.token, at: now() }); n++; }
    return json({ ok: true, n });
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
    // 认证过的名字（成员绑了 Google 账号 uid）：只有那个账号本人能改绑定；别人上传的成员资料保留原来的 uid
    const mem = ok.filter((x: { kind: string }) => x.kind === "member");
    if (mem.length) {
      const me = await userOf(body);
      const { data: old } = await sb.from("ts_rows").select("id,data").in("id", mem.map((x: { id: string }) => x.id)).eq("trip_id", r.trip_id);
      const was = new Map((old ?? []).map((x: { id: string; data: Record<string, unknown> }) => [x.id, x.data?.uid ?? null]));
      for (const x of mem as { id: string; data: Record<string, unknown> }[]) {
        const prev = was.get(x.id) ?? null, want = x.data.uid ?? null;
        if (prev && prev !== (me?.id ?? null)) { x.data.uid = prev; continue; }        // 别人的名字：不能抢、不能解绑
        if (want && want !== me?.id) { if (prev) x.data.uid = prev; else delete x.data.uid; } // 只能绑自己的账号
      }
    }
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
  if (op === "petseen") {
    const endpoint = clip(body.endpoint, 1000), p = body.pet as Record<string, unknown> | undefined;
    if (!endpoint || !p || typeof p !== "object") return json({ error: "bad request" }, 400);
    const pet = { last: /^\d{4}-\d{2}-\d{2}$/.test(String(p.last ?? "")) ? String(p.last) : "", name: clip(p.name, 12), off: !!p.off };
    const { data: rows } = await sb.from("ts_push").select("trip_id,sub").eq("endpoint", endpoint);
    for (const r of (rows ?? []) as { trip_id: string; sub: Record<string, unknown> }[])
      await sb.from("ts_push").update({ sub: { ...r.sub, pet } }).eq("endpoint", endpoint).eq("trip_id", r.trip_id);
    return json({ n: rows?.length ?? 0 });
  }
  if (op === "petnudge") {
    const key = Deno.env.get("CRON_KEY") ?? "";
    if (!key || !same(String(body.key ?? ""), key)) return json({ error: "unauthorized" }, 401);
    return json({ sent: await petNudge(typeof body.only_ep === "string" ? clip(body.only_ep, 1000) : "__none__") });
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
  // 每 15 分钟：到时间吃药了
  if (op === "meds") {
    const key = Deno.env.get("CRON_KEY") ?? "";
    if (!key || !same(String(body.key ?? ""), key)) return json({ error: "unauthorized" }, 401);
    const only = typeof body.only === "string" && ID.test(body.only) ? body.only : null;
    const myt = new Date(now() + 8 * 3600e3), d0 = myt.toISOString().slice(0, 10), mins = myt.getUTCHours() * 60 + myt.getUTCMinutes(), slot = mins - (mins % 15);
    if (slot === 1200 && !only) { try { await petNudge(null); } catch (e) { console.error("petNudge", (e as Error).message); } }
    let q = sb.from("ts_rows").select("trip_id,data").eq("kind", "item").eq("data->>status", "med");
    if (only) q = q.eq("trip_id", only);
    const { data: rows } = await q;
    const ML: Record<string, (who: string, n: string, tm: string, dose: string) => [string, string]> = {
      zh: (w, n, tm, d) => [`💊 ${tm} 吃药了`, `${w}：${n}${d ? "，" + d : ""}`], en: (w, n, tm, d) => [`💊 ${tm} medicine time`, `${w}: ${n}${d ? ", " + d : ""}`], ms: (w, n, tm, d) => [`💊 ${tm} masa makan ubat`, `${w}: ${n}${d ? ", " + d : ""}`] };
    let sent = 0;
    const kidName = new Map<string, string>(), memName = new Map<string, string>();
    for (const r of (rows ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
      const x = r.data; if (x.deleted || (x.until && String(x.until) < d0)) continue;
      const due = ((x.times ?? []) as string[]).filter((tm) => { const [h, m] = tm.split(":").map(Number); const v = h * 60 + m; return v >= slot && v < slot + 15; });
      if (!due.length) continue;
      const tm = due[0], log = (x.log ?? {}) as Record<string, unknown>;
      if (log[`${d0} ${tm}`]) continue; // 已经按了吃了
      const who = String(x.who ?? "");
      if (!kidName.has(r.trip_id + who) && !memName.has(r.trip_id + who)) {
        const { data: k } = await sb.from("ts_rows").select("kind,data").eq("trip_id", r.trip_id).eq("id", who).maybeSingle();
        const nm = k ? String((k.data as Record<string, unknown>).name ?? "") : ""; (k?.kind === "item" ? kidName : memName).set(r.trip_id + who, nm);
      }
      const wname = kidName.get(r.trip_id + who) || memName.get(r.trip_id + who) || "";
      const to = Array.isArray(x.notify) && x.notify.length ? x.notify as string[] : [who];
      const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", r.trip_id);
      for (const s of (subs ?? []) as Sub[]) {
        if (!to.includes(s.member)) continue;
        const [tt, bb] = (ML[String((s.sub as Record<string, unknown>)?.lang ?? "zh")] ?? ML.zh)(clip(wname, 20), clip(x.name, 40), tm, clip(x.dose, 40));
        if (await send(s, { title: tt, body: bb, url: `?trip=${r.trip_id}&tab=fridge&fs=fam`, tag: `med-${String(x.id)}-${tm}` })) sent++;
      }
    }
    return json({ ok: true, slot, sent });
  }
  // 每晚 9:30（马来西亚）：摆摊账本今天还没记营业额，问一句
  if (op === "closing") {
    const key = Deno.env.get("CRON_KEY") ?? "";
    if (!key || !same(String(body.key ?? ""), key)) return json({ error: "unauthorized" }, 401);
    const only = typeof body.only === "string" && ID.test(body.only) ? body.only : null;
    const d0 = mytDay(), since = mytDay(-7);
    let bq = sb.from("ts_rows").select("trip_id,data").eq("kind", "trip").eq("data->>mode", "biz");
    if (only) bq = bq.eq("trip_id", only);
    const { data: books } = await bq;
    const CL: Record<string, { wa: (n: string) => string; t: (n: string) => string; b: string }> = {
      zh: { wa: (n) => `🏪 ${n}：今天收档了吗？\n今天营业额多少？直接回数字就好，例如 350`, t: (n) => `🏪 ${n}：今天收档了吗？`, b: "今天营业额多少？点这里记一笔" },
      en: { wa: (n) => `🏪 ${n}: closed for the day?\nHow much were today's sales? Just reply with the number, e.g. 350`, t: (n) => `🏪 ${n}: closed for the day?`, b: "How much were today's sales? Tap to record" },
      ms: { wa: (n) => `🏪 ${n}: dah tutup kedai?\nBerapa jualan hari ini? Balas nombor sahaja, cth. 350`, t: (n) => `🏪 ${n}: dah tutup kedai?`, b: "Berapa jualan hari ini? Tekan untuk rekod" },
    };
    let wa = 0, pushed = 0;
    for (const b of (books ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
      const { data: ex } = await sb.from("ts_rows").select("data").eq("trip_id", b.trip_id).eq("kind", "expense").gte("data->>date", since);
      const days = new Set<string>();
      for (const r of (ex ?? []) as { data: Record<string, unknown> }[]) { const e = r.data; if (!e.deleted && e.income) days.add(String(e.date)); }
      if (days.has(d0)) continue; // 今天记过了
      if (!only && days.size < 3) continue; // 最近一个星期很少开档，就不吵
      const name = clip(b.data.name, 30), done = new Set<string>();
      const { data: links } = await sb.from("ts_wa").select("*").eq("trip_id", b.trip_id);
      for (const l of (links ?? []) as WaLink[]) {
        const c = await waCur(l.phone_hash);
        if (!l.tpl?.reply || !c.phone_id || (c.last_in ?? 0) < now() - 23 * 3600e3) continue; // WhatsApp 只能在对方 24 小时内发过信息时主动发
        await waSend(c.phone_id, l.tpl.reply, CL.zh.wa(name));
        await waSetCur(l.phone_hash, { ask_trip: b.trip_id, ask_at: now() });
        done.add(l.member); wa++;
      }
      const { data: subs } = await sb.from("ts_push").select("*").eq("trip_id", b.trip_id);
      for (const s of (subs ?? []) as Sub[]) {
        if (done.has(s.member)) continue;
        const l = CL[String((s.sub as Record<string, unknown>)?.lang ?? "zh")] ?? CL.zh;
        if (await send(s, { title: l.t(name), body: l.b, url: `?trip=${b.trip_id}&add=inc`, tag: "closing-" + b.trip_id })) pushed++;
      }
    }
    return json({ ok: true, wa, pushed });
  }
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
    const VAXM: [string, number, string][] = [["bcg", 0, "BCG"], ["hb1", 0, "Hep B 1"], ["hb2", 1, "Hep B 2"], ["hx1", 2, "六合一 1"], ["hx2", 3, "六合一 2"], ["pcv1", 4, "PCV 1"], ["hx3", 5, "六合一 3"], ["pcv2", 6, "PCV 2"], ["mmr1", 9, "MMR 1"], ["mmr2", 12, "MMR 2"], ["pcv3", 15, "PCV booster"], ["dtap", 18, "DTaP-IPV-Hib booster"], ["std1", 84, "MR + DT"], ["hpv", 156, "HPV"], ["tt", 180, "Tetanus booster"]];
    // 家庭日历、家务轮值、车子：每天早上提醒
    let fq = sb.from("ts_rows").select("trip_id,data").eq("kind", "item").in("data->>status", ["ev", "chore", "car", "debt", "goal", "kid"]);
    if (only) fq = fq.eq("trip_id", only);
    const { data: frows } = await fq;
    const dd = (a: string, b: string) => Math.round((Date.parse(a + "T00:00Z") - Date.parse(b + "T00:00Z")) / 864e5);
    const ymd = (y: number, m: number, d: number) => { const dim2 = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return new Date(Date.UTC(y, m, Math.min(d, dim2))).toISOString().slice(0, 10); };
    const nextOcc = (x: Record<string, unknown>) => { const d = String(x.date ?? ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
      if (!x.rep || x.rep === "none" || d >= d0) return d;
      const [, mo, da] = d.split("-").map(Number), [y0, m0n] = d0.split("-").map(Number);
      if (x.rep === "yearly") { const c = ymd(y0, mo - 1, da); return c >= d0 ? c : ymd(y0 + 1, mo - 1, da); }
      if (x.rep === "monthly") { const c = ymd(y0, m0n - 1, da); return c >= d0 ? c : ymd(y0, m0n, da); }
      if (x.rep === "weekly") { const w = (new Date(d + "T00:00Z").getUTCDay() - new Date(d0 + "T00:00Z").getUTCDay() + 7) % 7; return new Date(Date.parse(d0 + "T00:00Z") + w * 864e5).toISOString().slice(0, 10); }
      return d; };
    const FL: Record<string, { ev: (n: string, k: number, age: string) => string; chore: (n: string) => string; car: (n: string, w: string, k: number) => string; ins: string; tax: string; svc: string }> = {
      zh: { ev: (n, k, a) => `${k === 0 ? "今天" : k === 1 ? "明天" : `${k} 天后`}：${n}${a}`, chore: (n) => `今天轮到你：${n}`, car: (n, w, k) => `${n} ${w}还有 ${k} 天`, ins: "保险", tax: "路税", svc: "保养" },
      en: { ev: (n, k, a) => `${k === 0 ? "Today" : k === 1 ? "Tomorrow" : `In ${k} days`}: ${n}${a}`, chore: (n) => `Your turn today: ${n}`, car: (n, w, k) => `${n}: ${w} due in ${k} days`, ins: "insurance", tax: "road tax", svc: "service" },
      ms: { ev: (n, k, a) => `${k === 0 ? "Hari ini" : k === 1 ? "Esok" : `Dalam ${k} hari`}: ${n}${a}`, chore: (n) => `Giliran anda hari ini: ${n}`, car: (n, w, k) => `${n}: ${w} tamat dalam ${k} hari`, ins: "insurans", tax: "cukai jalan", svc: "servis" },
    };
    let fam = 0;
    const subsCache = new Map<string, Sub[]>();
    const subsOf = async (trip: string) => { if (!subsCache.has(trip)) { const { data } = await sb.from("ts_push").select("*").eq("trip_id", trip); subsCache.set(trip, (data ?? []) as Sub[]); } return subsCache.get(trip)!; };
    for (const r of (frows ?? []) as { trip_id: string; data: Record<string, unknown> }[]) {
      const x = r.data; if (x.deleted) continue;
      const name = clip(x.name, 40);
      let to: string[] | null = null, msg: ((l: typeof FL.zh) => string) | null = null, tag = "fam-" + String(x.id), tab = "cal";
      if (x.status === "ev") { const d = nextOcc(x); if (!d) continue; const k = dd(d, d0), rem = Number(x.remind ?? 1);
        if (k !== 0 && k !== rem) continue;
        const age = x.kind === "bday" && Number(x.year) > 1900 ? ` (${+d.slice(0, 4) - Number(x.year)})` : "";
        to = Array.isArray(x.who) && x.who.length ? x.who as string[] : null; msg = (l) => (x.kind === "bday" ? "🎂 " : "📅 ") + l.ev(name, k, age); }
      else if (x.status === "chore") { const P = (Array.isArray(x.people) ? x.people : []) as string[]; if (!P.length) continue;
        const per = x.every === "week" ? 7 : 1, n = Math.floor(dd(d0, String(x.start ?? d0)) / per);
        if (per === 7 && n * 7 !== dd(d0, String(x.start ?? d0))) continue; // 每星期的只在换人那天提醒
        to = [P[((n % P.length) + P.length) % P.length]]; msg = (l) => `${x.icon ?? "🧹"} ${l.chore(name)}`; tag = "chore-" + String(x.id) + "-" + d0; }
      else if (x.status === "car") { const hits: [string, number][] = [];
        for (const k of ["ins", "tax", "svc"]) { const d = String(x[k] ?? ""); if (!d) continue; const n = dd(d, d0); if ([30, 7, 1].includes(n)) hits.push([k, n]); }
        if (!hits.length) continue; tab = "car";
        msg = (l) => "🚗 " + hits.map(([k, n]) => l.car(name, (l as Record<string, unknown>)[k] as string, n)).join("；"); }
      else if (x.status === "debt") { if (String(x.paid ?? "") >= m0) continue;
        const day = Math.min(Number(x.day) || 1, dim(m0)), due = `${m0}-${String(day).padStart(2, "0")}`, k = dd(due, d0);
        if (k !== 3 && k !== 0) continue;
        const amt = Number(x.pay) > 0 ? ` RM${(Number(x.pay) / 100).toFixed(2)}` : "";
        tab = "stats"; msg = (l) => "💳 " + (l === FL.en ? `${k ? `Due in ${k} days` : "Due today"}: ${name}${amt}` : l === FL.ms ? `${k ? `Tamat dalam ${k} hari` : "Hari ini"}: ${name}${amt}` : `${k ? `${k} 天后要还` : "今天要还"}：${name}${amt}`); }
      else if (x.status === "kid") { const b = String(x.birth ?? ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(b)) continue;
        const skip = new Set((x.vaxSkip ?? []) as string[]), done = (x.vax ?? {}) as Record<string, string>, vd = (x.vaxDate ?? {}) as Record<string, string>;
        const addM = (d: string, m: number) => { const [y, mo, da] = d.split("-").map(Number); return ymd(y, mo - 1 + m, da); };
        const list = VAXM.filter(([c]) => !skip.has(c) && !done[c]).map(([c, m, n]) => ({ n, due: vd[c] || addM(b, m) }));
        for (const v of ((x.vaxCustom ?? []) as Record<string, unknown>[])) if (!v.done && v.date) list.push({ n: String(v.name), due: String(v.date) });
        const hit = list.filter((v) => [7, 0].includes(dd(v.due, d0)));
        if (!hit.length) continue; tab = "fam";
        msg = (l) => "💉 " + hit.map((v) => { const k = dd(v.due, d0); return l === FL.en ? `${name}: ${v.n} ${k ? `in ${k} days` : "today"}` : l === FL.ms ? `${name}: ${v.n} ${k ? `dalam ${k} hari` : "hari ini"}` : `${name}：${v.n}${k ? ` ${k} 天后` : " 今天"}要打`; }).join("；"); }
      else if (x.status === "goal") { if (!d0.endsWith("-01") || !(Number(x.monthly) > 0)) continue;
        const amt = `RM${(Number(x.monthly) / 100).toFixed(2)}`; tab = "stats";
        msg = (l) => "🏦 " + (l === FL.en ? `New month: put ${amt} into "${name}"` : l === FL.ms ? `Bulan baru: simpan ${amt} untuk "${name}"` : `新的一个月：记得存 ${amt} 进「${name}」`); }
      if (!msg) continue;
      for (const s of await subsOf(r.trip_id)) {
        if (to && !to.includes(s.member)) continue;
        const l = FL[String((s.sub as Record<string, unknown>)?.lang ?? "zh")] ?? FL.zh;
        if (await send(s, { title: clip(name, 60), body: clip(msg(l), 160), url: tab === "stats" ? `?trip=${r.trip_id}&tab=stats` : `?trip=${r.trip_id}&tab=fridge&fs=${tab}`, tag })) { sent++; fam++; }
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
    if (firstDay && !only) {
      // WhatsApp 也发一份（只有 24 小时内跟机器人说过话的人才发得到）
      const { data: links } = await sb.from("ts_wa").select("*");
      for (const l of (links ?? []) as WaLink[]) {
        if (!l.tpl?.reply) continue;
        const c = await waCur(l.phone_hash);
        if (!c.phone_id || (c.last_in ?? 0) < now() - 23 * 3600e3 || !(await room(l.trip_id))) continue;
        await waSend(c.phone_id, l.tpl.reply, await waSummary(l, "zh", -1));
      }
    }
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
    return json({ trips: by.size, billTrips, fam, reports, warranty: (wrows ?? []).length, sent });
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
