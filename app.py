import os
import json
import urllib.request

from flask import Flask, request, jsonify

app = Flask(__name__)

TG_BOT_TOKEN = os.environ.get("TG_BOT_TOKEN", "")
TG_CHAT_ID = os.environ.get("TG_CHAT_ID", "")
WEBHOOK_API_KEY = os.environ.get("WEBHOOK_API_KEY", "")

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


def send_telegram(text):
    if not TG_BOT_TOKEN or not TG_CHAT_ID:
        return
    url = f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage"
    body = json.dumps({"chat_id": TG_CHAT_ID, "text": text}).encode()
    req = urllib.request.Request(
        url, data=body, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        urllib.request.urlopen(req, timeout=10)
    except Exception:
        pass


@app.route("/", methods=["GET"])
def health():
    return "ok", 200


@app.route("/trendyol-webhook", methods=["POST"])
def trendyol_webhook():
    if WEBHOOK_API_KEY:
        incoming_key = request.headers.get("x-api-key") or request.headers.get("X-Api-Key")
        if incoming_key != WEBHOOK_API_KEY:
            return jsonify({"error": "unauthorized"}), 401

    data = request.get_json(force=True, silent=True) or {}

    status = data.get("status") or data.get("shipmentPackageStatus") or "?"
    order_no = data.get("orderNumber", "?")
    lines = data.get("lines", []) or []
    urunler = ", ".join(
        str(l.get("productName", "")) for l in lines if isinstance(l, dict)
    )[:200]
    tutar = data.get("totalPrice") or data.get("packageTotalPrice") or ""

    tr_status = STATUS_TR.get(status, status)
    mesaj = f"ALASIVAR Trendyol Bildirimi\n\nDurum: {tr_status}\nSiparis No: {order_no}"
    if urunler:
        mesaj += f"\nUrunler: {urunler}"
    if tutar:
        mesaj += f"\nTutar: {tutar} TL"

    send_telegram(mesaj)
    return jsonify({"ok": True}), 200


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)))
