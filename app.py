import datetime
import hashlib
import json
import os
import time
import urllib.request

import redis
from flask import Flask, request, jsonify

app = Flask(__name__)

TG_BOT_TOKEN = os.environ.get("TG_BOT_TOKEN", "")
TG_CHAT_ID = os.environ.get("TG_CHAT_ID", "")
WEBHOOK_API_KEY = os.environ.get("WEBHOOK_API_KEY", "")
REDIS_URL = os.environ.get("REDIS_URL", "")

STATUS_TR = {
    "Created": "Yeni siparis olusturuldu",
    "Picking": "Hazirlaniyor",
    "Invoiced": "Faturalandi",
    "Shipped": "Kargoya verildi",
    "Cancelled": "Iptal edildi",
    "Delivered": "Teslim edildi",
    "UnDelivered": "Teslim edilemedi",
    "Returned": "Iade edildi",
    "UnSupplied": "Tedarik edilemedi",
    "Awaiting": "Onay bekliyor",
    "Unpacked": "Paketlenmedi",
    "AtCollectionPoint": "Toplama noktasinda",
    "Verified": "Dogrulandi",
}


STATUS_BY_NORM = {k.lower(): k for k in STATUS_TR}

# Bu durumlar bir pakette gercekten birden fazla kez yasanabilir (ornegin ikinci
# teslimat denemesi); tekrarlari paket gecmisindeki tarihe bakarak ayirt edilir.
REPEATABLE = {"Shipped", "UnDelivered", "AtCollectionPoint"}

SENT_TTL = 90 * 24 * 3600   # gonderilen bildirim 90 gun hatirlanir
CLAIM_TTL = 60              # gonderim yarida kalirsa kilit 60 saniyede acilir
LATE_AFTER = 3 * 3600       # siparisten bu kadar sonra gelen ilk bildirim "gec"

# Hafiza iki katli: program ici (uyuyunca silinir) + Render Key Value (uyumaz).
# Key Value'ya ulasilamazsa bildirim yine gonderilir: tekrar, kayiptan iyidir.
_local = {}
_kv = None
if REDIS_URL:
    _kv = redis.Redis.from_url(
        REDIS_URL, socket_connect_timeout=2, socket_timeout=2, decode_responses=True
    )


def log(text):
    print(text, flush=True)


def _kv_call(name, *args, **kwargs):
    if _kv is None:
        return None
    try:
        return getattr(_kv, name)(*args, **kwargs)
    except Exception as exc:
        log(f"hafiza hatasi: {name} {type(exc).__name__}")
        return None


# Acilista kayda yazilir; baglanti sorunu Render kayitlarindan gorulsun diye.
log(f"hafiza baglantisi: {'tamam' if _kv_call('ping') else 'YOK'}")


def claim(key):
    """'new': gonder, 'sent': daha once gonderildi, 'busy': su an gonderiliyor."""
    if key in _local:
        return "sent"
    if _kv_call("set", key, "busy", nx=True, ex=CLAIM_TTL):
        return "new"
    value = _kv_call("get", key)
    if value == "sent":
        return "sent"
    return "busy" if value == "busy" else "new"


def remember(key):
    if len(_local) > 5000:
        _local.clear()
    _local[key] = True
    _kv_call("set", key, "sent", ex=SENT_TTL)


def is_known(key):
    return key in _local or _kv_call("get", key) == "sent"


def send_telegram(text):
    """Telegram mesaji kabul ettiyse True."""
    if not TG_BOT_TOKEN or not TG_CHAT_ID:
        log("Telegram ayari eksik")
        return False
    url = f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage"
    body = json.dumps({"chat_id": TG_CHAT_ID, "text": text}).encode()
    req = urllib.request.Request(
        url, data=body, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status == 200
    except Exception as exc:
        log(f"Telegram hatasi: {type(exc).__name__} {getattr(exc, 'code', '')}")
        return False


def normalize_status(raw):
    raw = str(raw or "?")
    return STATUS_BY_NORM.get(raw.replace("_", "").lower(), raw)


def event_key(pkg, status):
    order_no = pkg.get("orderNumber")
    package_id = pkg.get("shipmentPackageId") or pkg.get("id")
    if not order_no and not package_id:
        raw = json.dumps(pkg, sort_keys=True).encode()
        return "olay:" + hashlib.sha256(raw).hexdigest()
    key = f"olay:{order_no}:{package_id}:{status}"
    if status in REPEATABLE:
        dates = [
            h.get("createdDate") or 0
            for h in pkg.get("packageHistories") or []
            if isinstance(h, dict) and normalize_status(h.get("status")) == status
        ]
        if dates:
            key += f":{max(dates)}"
    return key


def late_order_date(pkg):
    """Siparis eskiyse tarihini (gg.aa.yyyy) dondurur, degilse None.

    Trendyol orderDate'i GMT+3 olarak yollar; UTC gibi okununca Turkiye saati cikar.
    """
    try:
        seconds = int(pkg.get("orderDate")) / 1000
        if seconds <= 0 or time.time() - seconds < LATE_AFTER:
            return None
        day = datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc)
        return day.strftime("%d.%m.%Y")
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def build_message(pkg, status, order_known):
    order_no = pkg.get("orderNumber", "?")
    lines = pkg.get("lines", []) or []
    urunler = ", ".join(
        str(l.get("productName", "")) for l in lines if isinstance(l, dict)
    )[:200]
    tutar = pkg.get("totalPrice") or pkg.get("packageTotalPrice") or ""

    tr_status = STATUS_TR.get(status, status)
    if status == "Created":
        if order_known or pkg.get("createdBy") in ("split", "cancel"):
            tr_status = "Mevcut siparis icin yeni paket olusturuldu"
        else:
            tarih = late_order_date(pkg)
            if tarih:
                tr_status += f" (gec gelen bildirim, siparis tarihi {tarih})"

    mesaj = f"ALASIVAR Trendyol Bildirimi\n\nDurum: {tr_status}\nSiparis No: {order_no}"
    if urunler:
        mesaj += f"\nUrunler: {urunler}"
    if tutar:
        mesaj += f"\nTutar: {tutar} TL"
    return mesaj


def handle_package(pkg):
    """Bildirimi en fazla bir kez gonderir. Trendyol tekrar denemeliyse False."""
    status = normalize_status(pkg.get("status") or pkg.get("shipmentPackageStatus"))
    key = event_key(pkg, status)
    order_key = f"siparis:{pkg.get('orderNumber')}" if pkg.get("orderNumber") else None
    # Musteri bilgisi yazilmaz; siparis ve paket numarasinin yalnizca son 4 hanesi.
    tag = (
        f"siparis=..{str(pkg.get('orderNumber', '?'))[-4:]}"
        f" paket=..{str(pkg.get('shipmentPackageId') or pkg.get('id') or '?')[-4:]}"
        f" durum={status} olusturan={pkg.get('createdBy')}"
        f" degisim={pkg.get('lastModifiedDate')}"
    )

    state = claim(key)
    if state == "sent":
        log(f"tekrar, gonderilmedi: {tag}")
        return True
    if state == "busy":
        log(f"su an gonderiliyor, sonra tekrar denensin: {tag}")
        return False

    order_known = status == "Created" and order_key is not None and is_known(order_key)
    if not send_telegram(build_message(pkg, status, order_known)):
        _kv_call("delete", key)
        log(f"GONDERILEMEDI, Trendyol tekrar deneyecek: {tag}")
        return False

    remember(key)
    if status == "Created" and order_key:
        remember(order_key)
    log(f"gonderildi: {tag}")
    return True


@app.route("/", methods=["GET"])
def health():
    return "ok", 200


@app.route("/webhook", methods=["POST"])
def trendyol_webhook():
    if WEBHOOK_API_KEY:
        incoming_key = request.headers.get("x-api-key") or request.headers.get("X-Api-Key")
        if incoming_key != WEBHOOK_API_KEY:
            return jsonify({"error": "unauthorized"}), 401

    data = request.get_json(force=True, silent=True)
    if not isinstance(data, dict):
        # Okunamayan govdeler birbirinin tekrari sayilmasin.
        data = {"okunamayan": hashlib.sha256(request.get_data()).hexdigest()}
    # Trendyol siparisi dogrudan ya da "content" listesi icinde yollayabilir.
    content = data.get("content")
    if isinstance(content, list):
        packages = [p for p in content if isinstance(p, dict)]
    else:
        packages = [data]

    results = [handle_package(p) for p in packages]
    if not all(results):
        # 2xx disi cevap: Trendyol bildirimi 5 dakikada bir yeniden yollar.
        return jsonify({"ok": False}), 503
    return jsonify({"ok": True}), 200


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)))
