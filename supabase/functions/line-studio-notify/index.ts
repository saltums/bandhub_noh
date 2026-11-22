// スタジオ予定をグループLINEに通知する
//
// 1) LINE の Webhook として:
//    bot をグループに招待する / グループで「通知登録」と送る → そのグループを通知先に登録
//    グループで「通知解除」と送る / bot を退出させる       → 通知先から外す
// 2) 毎日 21:00 (JST) に pg_cron から呼ばれる:
//    翌日のスタジオ(本登録のみ)を、登録済みのグループに送る
//
// 必要なシークレット: LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET
// (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY は自動で入る)
import { createClient } from "npm:@supabase/supabase-js@2";

const LINE_TOKEN = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") ?? "";
const LINE_SECRET = Deno.env.get("LINE_CHANNEL_SECRET") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "";

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// ---------- LINE API ----------
const lineApi = async (path: string, body: unknown) => {
  const res = await fetch(`https://api.line.me/v2/bot/message/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${LINE_TOKEN}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`LINE ${path} ${res.status}: ${await res.text()}`);
};
const reply = (replyToken: string, text: string) =>
  lineApi("reply", { replyToken, messages: [{ type: "text", text }] });
const push = (to: string, text: string) =>
  lineApi("push", { to, messages: [{ type: "text", text }] });

const verifySignature = async (body: string, signature: string | null) => {
  if (!signature || !LINE_SECRET) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(LINE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
};

// ---------- 文面 ----------
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const fmtDate = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${m}/${d}(${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
};
// JST の「今日 + n 日」を YYYY-MM-DD で
const jstDate = (plusDays: number) =>
  new Date(Date.now() + 9 * 3600_000 + plusDays * 86400_000).toISOString().slice(0, 10);

type Studio = {
  ID: string; 日にち: string; 開始時間: string | null; 終了時間: string | null;
  場所: string | null; 参加メンバー: string[] | null; 備考: string | null;
};
type Member = { ID: string; 名前: string; 区分: string | null };

const studioText = (st: Studio, members: Member[], label: string) => {
  const byId = new Map(members.map((m) => [m.ID, m]));
  const ids = st.参加メンバー ?? [];
  const regular = ids.map((id) => byId.get(id)).filter((m) => m && m.区分 !== "サポート").map((m) => m!.名前);
  const support = ids.map((id) => byId.get(id)).filter((m) => m && m.区分 === "サポート").map((m) => m!.名前);
  const time = st.開始時間 ? `${st.開始時間}〜${st.終了時間 ?? ""}` : "時間未定";
  const L = [`🎸 ${label}はスタジオ！`, "", `📅 ${fmtDate(st.日にち)} ${time}`, `📍 ${st.場所 || "場所未定"}`];
  if (regular.length) L.push(`👥: ${regular.join("・")}`);
  if (support.length) L.push(`👥(sp): ${support.join("・")}`);
  const note = (st.備考 ?? "").trim();
  if (note) L.push("", `📝 ${note}`);
  if (APP_URL) L.push("", "▼アプリで開く", `${APP_URL}${APP_URL.includes("?") ? "&" : "?"}openExternalBrowser=1`);
  return L.join("\n");
};

// ---------- 通知 (pg_cron から) ----------
const remind = async (date: string, label: string, dry: boolean) => {
  const [{ data: studios, error: e1 }, { data: members, error: e2 }, { data: groups, error: e3 }] =
    await Promise.all([
      sb.from("studios").select("*").eq("日にち", date).order("開始時間"),
      sb.from("members").select("ID,名前,区分"),
      sb.from("line_groups").select("group_id"),
    ]);
  if (e1 || e2 || e3) throw new Error(JSON.stringify(e1 || e2 || e3));
  const texts = (studios as Studio[]).map((st) => studioText(st, members as Member[], label));
  if (!dry) {
    for (const g of groups!) for (const t of texts) await push(g.group_id, t);
  }
  return { date, groups: groups!.length, studios: texts.length, sent: !dry, texts };
};

// ---------- Webhook (LINE から) ----------
// deno-lint-ignore no-explicit-any
const handleEvent = async (ev: any) => {
  const src = ev.source ?? {};
  const target: string | undefined = src.groupId ?? src.roomId;
  if (!target) {
    if (ev.type === "message" && ev.replyToken) {
      await reply(ev.replyToken, "スタジオ通知はグループで使えます。\nこのbotをバンドのグループLINEに招待してください。");
    }
    return;
  }
  const register = async () => {
    await sb.from("line_groups").upsert({ group_id: target }, { onConflict: "group_id" });
    if (ev.replyToken) {
      await reply(ev.replyToken,
        "🎸 このグループをスタジオ通知先に登録しました。\nスタジオの前日21時にお知らせします。\n\n(止めるときは「通知解除」と送ってください)");
    }
  };
  if (ev.type === "join") return register();
  if (ev.type === "leave") {
    await sb.from("line_groups").delete().eq("group_id", target);
    return;
  }
  if (ev.type === "message" && ev.message?.type === "text") {
    const text = String(ev.message.text).trim();
    if (text === "通知登録") return register();
    if (text === "通知解除") {
      await sb.from("line_groups").delete().eq("group_id", target);
      return reply(ev.replyToken, "スタジオ通知を止めました。(また使うときは「通知登録」と送ってください)");
    }
    if (text === "次のスタジオ") {
      const { data } = await sb.from("studios").select("*").gte("日にち", jstDate(0)).order("日にち").order("開始時間").limit(1);
      const { data: members } = await sb.from("members").select("ID,名前,区分");
      if (!data?.length) return reply(ev.replyToken, "決まっているスタジオはありません");
      const st = data[0] as Studio;
      const label = st.日にち === jstDate(0) ? "今日" : st.日にち === jstDate(1) ? "明日" : "次";
      return reply(ev.replyToken, studioText(st, (members ?? []) as Member[], label));
    }
  }
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: true });
  const body = await req.text();

  // pg_cron からの呼び出し
  const cronSecret = req.headers.get("x-cron-secret");
  if (cronSecret) {
    const { data } = await sb.from("line_settings").select("value").eq("key", "cron_secret").maybeSingle();
    if (!data || data.value !== cronSecret) return json({ error: "forbidden" }, 403);
    const p = body ? JSON.parse(body) : {};
    const days = Number(p.days ?? 1);
    const date = p.date ?? jstDate(days);
    const label = p.label ?? (days === 0 ? "今日" : days === 1 ? "明日" : fmtDate(date));
    try {
      return json(await remind(date, label, !!p.dry));
    } catch (e) {
      console.error(e);
      return json({ error: String(e) }, 500);
    }
  }

  // LINE の Webhook
  if (!(await verifySignature(body, req.headers.get("x-line-signature")))) {
    return json({ error: "bad signature" }, 401);
  }
  const { events = [] } = JSON.parse(body);
  for (const ev of events) {
    try { await handleEvent(ev); } catch (e) { console.error(e); }
  }
  return json({ ok: true });
});
