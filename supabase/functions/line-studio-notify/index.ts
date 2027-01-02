// スタジオ・ライブ予定をグループLINEに通知する
//
// 1) LINE の Webhook として:
//    bot をグループに招待する / グループで「通知登録」と送る → そのグループを通知先に登録
//    グループで「通知解除」と送る / bot を退出させる       → 通知先から外す
//    「次のスタジオ」「次のライブ」「セトリ」 → その場で返信
//    bot をメンションして質問する → アプリのAI(band-ai)が答える
// 2) pg_cron から呼ばれる:
//    毎日 21:00 (JST) {"days":1}       翌日にスタジオ / ライブ(ステータス=参加) がある時だけ送る
//    毎日 22:00 (JST) {"mode":"after"}  当日にライブがあった時だけ「お疲れ様」を送る
//    月曜 21:00 (JST) {"mode":"weekly"} 今週日曜のスタジオが仮押さえ or 未登録なら確認を送る
//    5分ごと        {"mode":"reminders"} line_reminders の送信時刻を過ぎた未送信分を送る
//
// 必要なシークレット: LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET (任意: APP_URL)
import { createClient } from "npm:@supabase/supabase-js@2";

const LINE_TOKEN = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") ?? "";
const LINE_SECRET = Deno.env.get("LINE_CHANNEL_SECRET") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const sb = createClient(SB_URL, SB_KEY, { auth: { persistSession: false } });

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
const cut = (t: string) => (t.length > 4900 ? t.slice(0, 4900) + "…" : t);
const reply = (replyToken: string, text: string) =>
  lineApi("reply", { replyToken, messages: [{ type: "text", text: cut(text) }] });
const push = (to: string, text: string) =>
  lineApi("push", { to, messages: [{ type: "text", text: cut(text) }] });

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

// ---------- 共通 ----------
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const fmtDate = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${m}/${d}(${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
};
const jstDate = (plusDays: number) =>
  new Date(Date.now() + 9 * 3600_000 + plusDays * 86400_000).toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const weekday = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};
const dayLabel = (ymd: string) => (ymd === jstDate(0) ? "今日" : ymd === jstDate(1) ? "明日" : "次");
const s = (v: unknown) => (v == null ? "" : String(v).trim());
const appLink = () =>
  APP_URL ? ["", "▼アプリで開く", `${APP_URL}${APP_URL.includes("?") ? "&" : "?"}openExternalBrowser=1`] : [];

type Member = { ID: string; 名前: string; 区分: string | null };
const memberLines = (ids: string[] | null, members: Member[]) => {
  const byId = new Map(members.map((m) => [m.ID, m]));
  const list = (ids ?? []).map((id) => byId.get(id)).filter(Boolean) as Member[];
  const regular = list.filter((m) => m.区分 !== "サポート").map((m) => m.名前);
  const support = list.filter((m) => m.区分 === "サポート").map((m) => m.名前);
  const L: string[] = [];
  if (regular.length) L.push(`👥: ${regular.join("・")}`);
  if (support.length) L.push(`👥(sp): ${support.join("・")}`);
  return L;
};
const getMembers = async () => {
  const { data, error } = await sb.from("members").select("ID,名前,区分");
  if (error) throw new Error(JSON.stringify(error));
  return (data ?? []) as Member[];
};
const getGroups = async () => {
  const { data, error } = await sb.from("line_groups").select("group_id");
  if (error) throw new Error(JSON.stringify(error));
  return (data ?? []) as { group_id: string }[];
};

// ---------- スタジオ ----------
type Studio = {
  ID: string; 日にち: string; 開始時間: string | null; 終了時間: string | null;
  場所: string | null; 参加メンバー: string[] | null; 備考: string | null;
};
// 場所の比較用: 全角半角・大文字小文字・空白の違いは同じ場所とみなす
const placeKey = (v: unknown) => s(v).normalize("NFKC").toLowerCase().replace(/[\s・]/g, "");
// 1つ前のスタジオと場所が違うときだけ、前回の場所を返す
const changedFrom = async (st: Studio): Promise<string> => {
  if (!placeKey(st.場所)) return "";
  const { data, error } = await sb.from("studios").select("ID,日にち,開始時間,場所").lte("日にち", st.日にち)
    .order("日にち", { ascending: false }).order("開始時間", { ascending: false }).limit(20);
  if (error) { console.error("changedFrom", error); return ""; } // 比べられなくても通知は送る
  const at = (x: { 日にち: string; 開始時間: string | null }) => `${x.日にち} ${s(x.開始時間)}`;
  const prev = (data ?? []).find((x) => x.ID !== st.ID && at(x) < at(st) && placeKey(x.場所));
  return prev && placeKey(prev.場所) !== placeKey(st.場所) ? s(prev.場所) : "";
};
const studioText = async (st: Studio, members: Member[], label: string) => {
  const from = await changedFrom(st);
  const time = st.開始時間 ? `${st.開始時間}〜${st.終了時間 ?? ""}` : "時間未定";
  const L = [`🎸 ${label}はスタジオ！`];
  if (from) L.push("⚠️ 前回と場所が違います！", `${from} → ${s(st.場所)}`);
  L.push("", `📅 ${fmtDate(st.日にち)} ${time}`, `📍 ${st.場所 || "場所未定"}`);
  L.push(...memberLines(st.参加メンバー, members));
  const note = s(st.備考);
  if (note) L.push("", `📝 ${note}`);
  L.push(...appLink());
  return L.join("\n");
};

// ---------- ライブ ----------
// deno-lint-ignore no-explicit-any
type Live = Record<string, any>;
const LIVE_OK = "参加";

const getSetlist = async (liveId: string) => {
  const { data: rows, error } = await sb.from("setlists").select("曲ID,順番").eq("ライブID", liveId).order("順番");
  if (error) throw new Error(JSON.stringify(error));
  if (!rows?.length) return [];
  const { data: songs } = await sb.from("songs").select("ID,曲名,\"時間(分)\",\"時間(秒)\"").in("ID", rows.map((r) => r.曲ID));
  const byId = new Map((songs ?? []).map((g: Live) => [g.ID, g]));
  return rows.map((r) => {
    if (r.曲ID === "__MC__") return { title: "MC", sec: 0, mc: true };
    const g = byId.get(r.曲ID);
    const sec = g ? Number(g["時間(分)"] ?? 0) * 60 + Number(g["時間(秒)"] ?? 0) : 0;
    return { title: g?.曲名 ?? "(不明な曲)", sec };
  });
};
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

const setlistLines = (list: { title: string; sec: number; mc?: boolean }[], limitMin: unknown) => {
  if (!list.length) return ["🎵 セトリはまだ登録されていません"];
  const L = ["🎵 セトリ"];
  let n = 0;
  list.forEach((x) => L.push(x.mc ? "  - MC -" : `${++n}. ${x.title}${x.sec ? ` (${mmss(x.sec)})` : ""}`));
  const total = list.reduce((a, x) => a + x.sec, 0);
  const unknown = list.filter((x) => !x.sec && !x.mc).length;
  let t = `⏱ 合計 ${mmss(total)}`;
  const lim = Number(limitMin);
  if (lim) t += ` / 持ち時間 ${lim}分`;
  if (unknown) t += `(時間未登録 ${unknown}曲)`;
  L.push(t);
  return L;
};

const liveText = async (lv: Live, members: Member[], label: string, withSetlist: boolean) => {
  const L = [`🔥 ${label}はライブ！`, "", `📅 ${fmtDate(lv["日にち"])}`];
  const title = s(lv["ライブタイトル"]);
  if (title && title !== "新規ライブ") L.push(`🎪 ${title}`);
  L.push(`📍 ${s(lv["ライブ場所"]) || "会場未定"}`);
  const t: string[] = [];
  if (s(lv["入り時間"])) t.push(`🚪 入り ${s(lv["入り時間"])}`);
  if (s(lv["リハ時間"])) t.push(`🎚 リハ ${s(lv["リハ時間"])}`);
  if (s(lv["出番時間"])) t.push(`🎤 出番 ${s(lv["出番時間"])}`);
  if (s(lv["開場"]) || s(lv["開演"])) t.push(`🎫 OPEN ${s(lv["開場"]) || "-"} / START ${s(lv["開演"]) || "-"}`);
  if (t.length) L.push("", ...t);
  else L.push("", "🕒 時間未定");
  if (s(lv["料金"])) L.push(`💴 ${s(lv["料金"])}`);
  const co = Array.isArray(lv["対バン"]) ? lv["対バン"].filter(Boolean) : [];
  if (co.length) L.push(`🤝 対バン: ${co.join("・")}`);
  const mem = memberLines(lv["参加メンバー"], members);
  if (mem.length) L.push(...mem);
  if (withSetlist) {
    L.push("", ...setlistLines(await getSetlist(lv.ID), lv["制限時間(分)"]));
  }
  const note = s(lv["備考"]);
  if (note) L.push("", `📝 ${note}`);
  L.push(...appLink());
  return L.join("\n");
};

const nextLive = async () => {
  const { data, error } = await sb.from("lives").select("*").eq("ステータス", LIVE_OK)
    .gte("日にち", jstDate(0)).order("日にち").limit(1);
  if (error) throw new Error(JSON.stringify(error));
  return (data?.[0] ?? null) as Live | null;
};

// ---------- 前日の通知 (pg_cron 21:00) ----------
const remind = async (date: string, label: string, dry: boolean) => {
  const [{ data: studios, error: e1 }, { data: lives, error: e2 }, members, groups] =
    await Promise.all([
      sb.from("studios").select("*").eq("日にち", date).order("開始時間"),
      sb.from("lives").select("*").eq("日にち", date).eq("ステータス", LIVE_OK),
      getMembers(),
      getGroups(),
    ]);
  if (e1 || e2) throw new Error(JSON.stringify(e1 || e2));
  const texts: string[] = [];
  for (const lv of (lives ?? []) as Live[]) texts.push(await liveText(lv, members, label, true));
  for (const st of (studios ?? []) as Studio[]) texts.push(await studioText(st, members, label));
  if (!dry) {
    for (const g of groups) for (const t of texts) await push(g.group_id, t);
  }
  return { date, groups: groups.length, lives: lives?.length ?? 0, studios: studios?.length ?? 0, sent: !dry, texts };
};

// ---------- ライブ当日の夜 (pg_cron 22:00) ----------
// 文面と忘れ物リストはここを書き換えれば変わる
const AFTER_TITLE = "🍺 本日のライブお疲れさまでした！";
const AFTER_BODY = "帰り道は気をつけて。飲みすぎ注意で🍻";
const CHECKLIST = [
  "シールド・パッチケーブル",
  "エフェクター・電源アダプター",
  "チューナー・ピック・スティック",
  "譜面・セトリ表",
  "物販・売上金",
  "楽屋の私物・充電器",
];
const afterText = (lives: Live[]) => {
  const places = lives.map((lv) => s(lv["ライブ場所"])).filter(Boolean);
  const L = [AFTER_TITLE];
  if (places.length) L.push(`📍 ${places.join("・")}`);
  L.push("", AFTER_BODY, "", "🎒 忘れ物チェック", ...CHECKLIST.map((x) => `□ ${x}`));
  return L.join("\n");
};
const afterLive = async (date: string, dry: boolean) => {
  const [{ data: lives, error }, groups] = await Promise.all([
    sb.from("lives").select("*").eq("日にち", date).eq("ステータス", LIVE_OK),
    getGroups(),
  ]);
  if (error) throw new Error(JSON.stringify(error));
  if (!lives?.length) return { date, lives: 0, sent: false, texts: [] };
  const text = afterText(lives as Live[]);
  if (!dry) for (const g of groups) await push(g.group_id, text);
  return { date, groups: groups.length, lives: lives.length, sent: !dry, texts: [text] };
};

// ---------- 週の頭の日曜スタジオ確認 (pg_cron 月曜 21:00) ----------
// 今週の日曜が ライブ(参加) → 送らない / スタジオ本登録済み → 送らない
//                仮押さえのまま → WEEKLY_HOLD / 何もない → WEEKLY_NONE
// 文面はここを書き換えれば変わる
const WEEKLY_HOLD = ["📣 今週分のスタジオリマインド", "⏳ 仮押さえのままです！決めたら教えてね"];
const WEEKLY_NONE = ["📣 今週分のスタジオリマインド", "❓ まだ入っていません！やるか決めたら教えてね"];
const nextSunday = (from: string) => {
  const w = weekday(from);
  return addDays(from, w === 0 ? 0 : 7 - w);
};
const weeklyCheck = async (dateArg: string | undefined, dry: boolean) => {
  const sun = dateArg ?? nextSunday(jstDate(0));
  const [{ data: studios }, { data: lives }, { data: holds }, groups] = await Promise.all([
    sb.from("studios").select("ID").eq("日にち", sun),
    sb.from("lives").select("ID").eq("日にち", sun).eq("ステータス", LIVE_OK),
    sb.from("studio_holds").select("ID").eq("日にち", sun),
    getGroups(),
  ]);
  if (lives?.length) return { date: sun, status: "live", sent: false, texts: [] };
  if (studios?.length) return { date: sun, status: "booked", sent: false, texts: [] };
  const text = [...(holds?.length ? WEEKLY_HOLD : WEEKLY_NONE), ...appLink()].join("\n");
  if (!dry) for (const g of groups) await push(g.group_id, text);
  return { date: sun, status: holds?.length ? "hold" : "none", sent: !dry, texts: [text] };
};

// ---------- 1回だけのリマインド (pg_cron 5分ごと、送るものがある時だけ呼ばれる) ----------
// line_reminders に 送信時刻(send_at) と 文面(text) を入れておくと、その時刻に1回だけ送る
const sendReminders = async (dry: boolean) => {
  const { data: due, error } = await sb.from("line_reminders").select("id,text")
    .is("sent_at", null).lte("send_at", new Date().toISOString()).order("send_at");
  if (error) throw new Error(JSON.stringify(error));
  if (!due?.length) return { reminders: 0, sent: false, texts: [] };
  const groups = await getGroups();
  for (const r of due) {
    if (!dry) {
      // 二重送信を防ぐため、先に送信済みにする
      const { data: claimed } = await sb.from("line_reminders").update({ sent_at: new Date().toISOString() })
        .eq("id", r.id).is("sent_at", null).select("id");
      if (!claimed?.length) continue;
      for (const g of groups) await push(g.group_id, r.text);
    }
  }
  return { reminders: due.length, sent: !dry, texts: due.map((r) => r.text) };
};

// ---------- メンションで質問 → アプリのAI(band-ai) ----------
// 答えの中身・口調は band-ai 側の SYSTEM で決まる。ここでは LINE 向けの注文だけ足す
// キャラ・ノリはここを書き換えれば変わる
const LINE_AI_NOTE = `(ここからはグループLINE用の話し方の指定。上の口調の指定より優先する)
あなたはバンドnohのグループLINEに住みついているbot。キャラは「楽屋にいつもいる気のいいローディー兼ツッコミ役」。
・答えの最後に、バンドマンあるある(リハ押し、終電、打ち上げ、機材の重さ、チューニング、駐車場、物販など)を使った一言ボケかツッコミを1つ入れる。毎回同じネタにしない。
・日時・場所・時間・曲名・人数など事実の部分は正確に、ボケで崩さない。笑いは事実の外側で取る。
・メンバー個人の見た目・腕前・性格はいじらない。いじる相手は自分(bot)か状況。下ネタ・悪口はなし。
・雑談・大喜利・相談などデータと関係ない問いかけには、データにこだわらずノリで返してよい。ただしバンドの事実っぽい作り話はしない。
・LINEで読みやすく、マークダウン記号(**や#や表)は使わず、300字以内。絵文字は2個まで。
・データの変更を頼まれたときだけ、ここでは変更できないのでアプリのAIアシスタントで、と案内する。それ以外ではこの注意に触れない。
・曲の時間の合計は自分で足し算せず、下の【計算済み】の値をそのまま使う。)
`;
// AIは足し算を間違えやすいので、次のライブのセトリ合計はここで計算して渡す
const precomputed = async () => {
  try {
    const lv = await nextLive();
    if (!lv) return "【計算済み】次のライブ: なし\n";
    const text = await liveText(lv, await getMembers(), dayLabel(lv["日にち"]), true);
    return `【計算済み】次のライブの確定情報(入り・リハ・出番・セトリ合計はここを正とする。備考欄の集合時刻や到着時刻を入り時間と混同しない。MCは時間に含まない)\n${text}\n`;
  } catch {
    return "";
  }
};
const askAI = async (question: string) => {
  try {
    const res = await fetch(`${SB_URL}/functions/v1/band-ai`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SB_KEY}` },
      body: JSON.stringify({ messages: [{ role: "user", text: `${LINE_AI_NOTE}${await precomputed()}\n質問: ${question}` }] }),
      signal: AbortSignal.timeout(55000),
    });
    const d = await res.json().catch(() => ({}));
    if (d.error && d.error !== "limit" && d.error !== "quota") console.error("band-ai", res.status, d.error);
    let t = s(d.reply) || "うまく答えられませんでした🙏";
    if (d.proposal) t += "\n\n※データの変更はアプリのAIアシスタントからお願いします";
    return t
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/^#+\s*/gm, "")
      .replace(/^\s*[-*]\s+/gm, "・");
  } catch (e) {
    console.error("askAI", e);
    return "AIの呼び出しに失敗しました🙏 少し時間をおいてもう一度メンションしてください";
  }
};

// メッセージから bot 自身へのメンション部分を取り除く
// deno-lint-ignore no-explicit-any
const stripSelfMention = (msg: any) => {
  const text = String(msg.text ?? "");
  // deno-lint-ignore no-explicit-any
  const selves = ((msg.mention?.mentionees ?? []) as any[]).filter((m) => m.isSelf);
  if (!selves.length) return { mentioned: false, text: text.trim() };
  let t = text;
  for (const m of [...selves].sort((a, b) => b.index - a.index)) {
    t = t.slice(0, m.index) + t.slice(m.index + m.length);
  }
  return { mentioned: true, text: t.trim() };
};

// ---------- Webhook (LINE から) ----------
const HELP = [
  "📖 使えることば",
  "・次のスタジオ",
  "・次のライブ",
  "・セトリ(次のライブの曲順)",
  "・通知解除 / 通知登録",
  "・このbotをメンションして話しかけると、AIが答えます",
  "  (例: @noh_スタジオ通知 今日の占い / ガチャ / 次のライブの見どころは？)",
].join("\n");

// deno-lint-ignore no-explicit-any
const handleEvent = async (ev: any) => {
  const src = ev.source ?? {};
  const target: string | undefined = src.groupId ?? src.roomId;
  if (!target) {
    if (ev.type === "message" && ev.replyToken) {
      await reply(ev.replyToken, "スタジオ・ライブ通知はグループで使えます。\nこのbotをバンドのグループLINEに招待してください。");
    }
    return;
  }
  const register = async () => {
    await sb.from("line_groups").upsert({ group_id: target }, { onConflict: "group_id" });
    if (ev.replyToken) {
      await reply(ev.replyToken,
        `🎸 このグループを通知先に登録しました。\nスタジオ・ライブの前日21時にお知らせします。\n\n${HELP}`);
    }
  };
  if (ev.type === "join") return register();
  if (ev.type === "leave") {
    await sb.from("line_groups").delete().eq("group_id", target);
    return;
  }
  if (ev.type !== "message" || ev.message?.type !== "text") return;
  const { mentioned, text } = stripSelfMention(ev.message);

  if (text === "通知登録") return register();
  if (text === "通知解除") {
    await sb.from("line_groups").delete().eq("group_id", target);
    return reply(ev.replyToken, "通知を止めました。(また使うときは「通知登録」と送ってください)");
  }
  if (text === "使い方" || text === "ヘルプ") return reply(ev.replyToken, HELP);

  if (text === "次のスタジオ") {
    const { data } = await sb.from("studios").select("*").gte("日にち", jstDate(0)).order("日にち").order("開始時間").limit(1);
    if (!data?.length) return reply(ev.replyToken, "決まっているスタジオはありません");
    const st = data[0] as Studio;
    return reply(ev.replyToken, await studioText(st, await getMembers(), dayLabel(st.日にち)));
  }
  if (text === "次のライブ") {
    const lv = await nextLive();
    if (!lv) return reply(ev.replyToken, "決まっているライブはありません");
    return reply(ev.replyToken, await liveText(lv, await getMembers(), dayLabel(lv["日にち"]), false));
  }
  if (text === "セトリ" || text === "セットリスト") {
    const lv = await nextLive();
    if (!lv) return reply(ev.replyToken, "決まっているライブはありません");
    const head = [`🎵 ${fmtDate(lv["日にち"])} ${s(lv["ライブ場所"])}`];
    const title = s(lv["ライブタイトル"]);
    if (title && title !== "新規ライブ") head.push(title);
    const body = setlistLines(await getSetlist(lv.ID), lv["制限時間(分)"]).slice(1);
    return reply(ev.replyToken, [...head, "", ...body, ...appLink()].join("\n"));
  }

  // ここまでのことばに当たらず、bot がメンションされていたら AI が答える
  if (mentioned) {
    if (!text) return reply(ev.replyToken, HELP);
    return reply(ev.replyToken, await askAI(text));
  }
};

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: true });
  const body = await req.text();

  const cronSecret = req.headers.get("x-cron-secret");
  if (cronSecret) {
    const { data } = await sb.from("line_settings").select("value").eq("key", "cron_secret").maybeSingle();
    if (!data || data.value !== cronSecret) return json({ error: "forbidden" }, 403);
    const p = body ? JSON.parse(body) : {};
    try {
      if (p.mode === "after") return json(await afterLive(p.date ?? jstDate(0), !!p.dry));
      if (p.mode === "weekly") return json(await weeklyCheck(p.date, !!p.dry));
      if (p.mode === "reminders") return json(await sendReminders(!!p.dry));
      if (p.mode === "ask") return json({ reply: await askAI(String(p.q ?? "")) }); // 動作確認用(送信しない)
      const days = Number(p.days ?? 1);
      const date = p.date ?? jstDate(days);
      const label = p.label ?? (days === 0 ? "今日" : days === 1 ? "明日" : fmtDate(date));
      return json(await remind(date, label, !!p.dry));
    } catch (e) {
      console.error(e);
      return json({ error: String(e) }, 500);
    }
  }

  if (!(await verifySignature(body, req.headers.get("x-line-signature")))) {
    return json({ error: "bad signature" }, 401);
  }
  const { events = [] } = JSON.parse(body);
  // AIの返事は数秒〜数十秒かかるので、LINEには先に200を返して裏で処理する
  const work = (async () => {
    for (const ev of events) {
      try { await handleEvent(ev); } catch (e) { console.error(e); }
    }
  })();
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) {
    EdgeRuntime.waitUntil(work);
    return json({ ok: true });
  }
  await work;
  return json({ ok: true });
});
