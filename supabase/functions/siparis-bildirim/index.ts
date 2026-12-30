// Supabase Edge Function: siparis-bildirim (ALASIVAR magazasi)
// POST /siparis-bildirim         : Trendyol siparis olayi. Kimlik: x-api-key = ALASIVAR_WEBHOOK_KEY.
//                                  Her siparis ve durum degisikligi Telegram'a bir kez yazilir.
// GET  /siparis-bildirim/kontrol : ayarlar tamam mi, mesaj gondermeden bakar.
// Gizli ayarlar: ALASIVAR_TG_BOT_TOKEN, ALASIVAR_TG_CHAT_ID, ALASIVAR_WEBHOOK_KEY
// Tablo: public.alasivar_bildirim. Projedeki diger uygulamalarin hicbir seyini kullanmaz.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

// deno-lint-ignore no-explicit-any
type Nesne = Record<string, any>;

const DURUM_TR: Record<string, string> = {
  Created: "Yeni siparis olusturuldu",
  Picking: "Hazirlaniyor",
  Invoiced: "Faturalandi",
  Shipped: "Kargoya verildi",
  Cancelled: "Iptal edildi",
  Delivered: "Teslim edildi",
  UnDelivered: "Teslim edilemedi",
  Returned: "Iade edildi",
  UnSupplied: "Tedarik edilemedi",
  Awaiting: "Onay bekliyor",
  Unpacked: "Paketlenmedi",
  AtCollectionPoint: "Toplama noktasinda",
  Verified: "Dogrulandi",
};
const DURUM_ADI = Object.fromEntries(Object.keys(DURUM_TR).map((k) => [k.toLowerCase(), k]));

// Bir pakette gercekten birden fazla kez yasanabilen durumlar; tekrarlari
// paket gecmisindeki tarihe bakarak ayirt edilir.
const TEKRARLANABILIR = new Set(["Shipped", "UnDelivered", "AtCollectionPoint"]);
const GEC_SAYILIR_MS = 3 * 3600 * 1000;

const ortam = (ad: string) => Deno.env.get(ad)?.trim() || "";
const nesneMi = (v: unknown): v is Nesne => typeof v === "object" && v !== null && !Array.isArray(v);
const json = (v: unknown, durum = 200) =>
  new Response(JSON.stringify(v), { status: durum, headers: { "content-type": "application/json" } });

function servisAnahtari(): string {
  const eski = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (eski) return eski;
  return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}")["default"] ?? "";
}
const db = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, servisAnahtari(), { auth: { persistSession: false } });

async function ozet(metin: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(metin));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function esit(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let f = 0;
  for (let i = 0; i < a.length; i++) f |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return f === 0;
}

// ---- hafiza ----
// Hafizaya ulasilamazsa bildirim yine gonderilir: tekrar, kayiptan iyidir.
async function al(anahtar: string): Promise<string> {
  const { data, error } = await db().rpc("alasivar_al", { p_anahtar: anahtar });
  if (error) console.error("hafiza hatasi: al", error.code ?? error.message);
  return error ? "yeni" : String(data);
}
async function hatirla(anahtarlar: string[]) {
  const satirlar = anahtarlar.map((anahtar) => ({ anahtar, durum: "gonderildi", zaman: new Date().toISOString() }));
  const { error } = await db().from("alasivar_bildirim").upsert(satirlar);
  if (error) console.error("hafiza hatasi: yaz", error.code ?? error.message);
}
async function birak(anahtar: string) {
  const { error } = await db().from("alasivar_bildirim").delete().eq("anahtar", anahtar).eq("durum", "gonderiliyor");
  if (error) console.error("hafiza hatasi: birak", error.code ?? error.message);
}
async function biliniyorMu(anahtar: string): Promise<boolean> {
  const { data } = await db().from("alasivar_bildirim").select("durum").eq("anahtar", anahtar).maybeSingle();
  return data?.durum === "gonderildi";
}

// ---- Telegram ----
async function telegram(yontem: string, govde: Nesne): Promise<Nesne> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${ortam("ALASIVAR_TG_BOT_TOKEN")}/${yontem}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(govde),
      signal: AbortSignal.timeout(10_000),
    });
    const j = await r.json().catch(() => ({}));
    // Hata metni adres (dolayisiyla bot anahtari) icermez; yalnizca kod yazilir.
    if (!j.ok) console.error("Telegram hatasi", yontem, r.status);
    return j;
  } catch (e) {
    console.error("Telegram hatasi", yontem, e instanceof Error ? e.name : "");
    return {};
  }
}
async function gonder(text: string): Promise<boolean> {
  const chat_id = ortam("ALASIVAR_TG_CHAT_ID");
  const j = await telegram("sendMessage", { chat_id, text });
  // Grup super gruba gecmisse Telegram yeni kimligi soyler.
  const yeni = j.parameters?.migrate_to_chat_id;
  if (!j.ok && yeni) return !!(await telegram("sendMessage", { chat_id: yeni, text })).ok;
  return !!j.ok;
}

// ---- siparis ----
function durumAdi(ham: unknown): string {
  const s = String(ham || "?");
  return DURUM_ADI[s.replaceAll("_", "").toLowerCase()] ?? s;
}

function olayAnahtari(p: Nesne, durum: string, ham: string): string {
  const paket = p.shipmentPackageId || p.id;
  if (!p.orderNumber && !paket) return `olay:${ham}`;
  let a = `olay:${p.orderNumber}:${paket}:${durum}`;
  if (TEKRARLANABILIR.has(durum) && Array.isArray(p.packageHistories)) {
    const tarihler = p.packageHistories
      .filter((h: unknown) => nesneMi(h) && durumAdi(h.status) === durum)
      .map((h: Nesne) => Number(h.createdDate) || 0);
    if (tarihler.length) a += `:${Math.max(...tarihler)}`;
  }
  return a;
}

// Siparis eskiyse tarihi (gg.aa.yyyy), degilse null. Trendyol orderDate'i GMT+3
// olarak yollar; UTC gibi okununca Turkiye saati cikar.
function gecTarih(p: Nesne): string | null {
  const ms = Number(p.orderDate);
  if (!(ms > 0) || Date.now() - ms < GEC_SAYILIR_MS) return null;
  const t = new Date(ms);
  if (isNaN(t.getTime())) return null;
  const [y, a, g] = t.toISOString().slice(0, 10).split("-");
  return `${g}.${a}.${y}`;
}

function mesajYaz(p: Nesne, durum: string, siparisBiliniyor: boolean): string {
  let d = DURUM_TR[durum] ?? durum;
  if (durum === "Created") {
    if (siparisBiliniyor || ["split", "cancel"].includes(p.createdBy)) {
      d = "Mevcut siparis icin yeni paket olusturuldu";
    } else {
      const tarih = gecTarih(p);
      if (tarih) d += ` (gec gelen bildirim, siparis tarihi ${tarih})`;
    }
  }
  const satirlar = Array.isArray(p.lines) ? p.lines : [];
  const urunler = satirlar.filter(nesneMi).map((l: Nesne) => String(l.productName ?? "")).join(", ").slice(0, 200);
  const tutar = p.totalPrice || p.packageTotalPrice || "";
  let m = `ALASIVAR Trendyol Bildirimi\n\nDurum: ${d}\nSiparis No: ${p.orderNumber ?? "?"}`;
  if (urunler) m += `\nUrunler: ${urunler}`;
  if (tutar) m += `\nTutar: ${tutar} TL`;
  return m;
}

// false: gonderilemedi, Trendyol yeniden denemeli.
async function paketIsle(p: Nesne, ham: string): Promise<boolean> {
  const durum = durumAdi(p.status || p.shipmentPackageStatus);
  const anahtar = await ozet(olayAnahtari(p, durum, ham));
  const siparis = durum === "Created" && p.orderNumber ? await ozet(`siparis:${p.orderNumber}`) : null;
  // Musteri bilgisi yazilmaz; siparis ve paket numarasinin yalnizca son 4 hanesi.
  const iz = `siparis=..${String(p.orderNumber ?? "?").slice(-4)} paket=..${
    String(p.shipmentPackageId || p.id || "?").slice(-4)
  } durum=${durum} olusturan=${p.createdBy} degisim=${p.lastModifiedDate}`;

  const sonuc = await al(anahtar);
  if (sonuc === "gonderildi") {
    console.log("tekrar, gonderilmedi:", iz);
    return true;
  }
  if (sonuc === "mesgul") {
    console.log("su an gonderiliyor, sonra tekrar denensin:", iz);
    return false;
  }
  const biliniyor = siparis ? await biliniyorMu(siparis) : false;
  if (!(await gonder(mesajYaz(p, durum, biliniyor)))) {
    await birak(anahtar);
    console.error("GONDERILEMEDI, Trendyol tekrar deneyecek:", iz);
    return false;
  }
  await hatirla(siparis ? [anahtar, siparis] : [anahtar]);
  console.log("gonderildi:", iz);
  return true;
}

async function olay(req: Request): Promise<Response> {
  const beklenen = ortam("ALASIVAR_WEBHOOK_KEY");
  if (!beklenen || !ortam("ALASIVAR_TG_BOT_TOKEN") || !ortam("ALASIVAR_TG_CHAT_ID")) {
    console.error("gizli ayarlar eksik");
    return json({ error: "ayar eksik" }, 503);
  }
  if (!esit(req.headers.get("x-api-key") ?? "", beklenen)) return json({ error: "unauthorized" }, 401);

  const metin = await req.text();
  let g: unknown = null;
  try {
    g = JSON.parse(metin);
  } catch { /* okunamayan govde asagida tek olay sayilir */ }
  const paketler: Nesne[] = nesneMi(g) ? (Array.isArray(g.content) ? g.content.filter(nesneMi) : [g]) : [{}];

  let tamam = true;
  for (const p of paketler) {
    const ham = nesneMi(g) ? JSON.stringify(p) : metin;
    if (!(await paketIsle(p, ham))) tamam = false;
  }
  // 2xx disi cevap: Trendyol bildirimi 5 dakikada bir yeniden yollar.
  return tamam ? json({ ok: true }) : json({ ok: false }, 503);
}

async function kontrol(): Promise<Response> {
  const satirlar: string[] = [];
  const yaz = (ad: string, iyi: boolean, yoksa: string) => satirlar.push(`${iyi ? "TAMAM" : "EKSİK"}  ${ad}${iyi ? "" : ": " + yoksa}`);
  const token = ortam("ALASIVAR_TG_BOT_TOKEN"), chat_id = ortam("ALASIVAR_TG_CHAT_ID");
  const { error } = await db().from("alasivar_bildirim").select("anahtar").limit(1);
  yaz("Hafıza", !error, "tabloya ulaşılamıyor");
  const bot = !!token && !!(await telegram("getMe", {})).ok;
  yaz("Telegram botu", bot, token ? "ALASIVAR_TG_BOT_TOKEN yanlış" : "ALASIVAR_TG_BOT_TOKEN girilmemiş");
  const grup = bot && !!chat_id && !!(await telegram("getChat", { chat_id })).ok;
  yaz("Telegram grubu", grup, !chat_id ? "ALASIVAR_TG_CHAT_ID girilmemiş" : bot ? "bot gruba ulaşamıyor" : "önce bot düzelmeli");
  const anahtar = !!ortam("ALASIVAR_WEBHOOK_KEY");
  yaz("Bildirim anahtarı", anahtar, "ALASIVAR_WEBHOOK_KEY girilmemiş");
  satirlar.push("", !error && bot && grup && anahtar ? "Her şey hazır." : "Henüz hazır değil.");
  return new Response(satirlar.join("\n"), { headers: { "content-type": "text/plain; charset=utf-8" } });
}

Deno.serve(async (req: Request) => {
  const yol = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop() ?? "";
  try {
    if (req.method === "GET" && yol === "kontrol") return await kontrol();
    if (req.method === "POST" && yol === "siparis-bildirim") return await olay(req);
    return json({ hata: "yok" }, 404);
  } catch (e) {
    console.error("sunucu hatasi", e instanceof Error ? e.name : "");
    return json({ hata: "sunucu hatası" }, 500);
  }
});
