
// Kayenn City - petit serveur PayPal + Redis
import express from "express";
import cors from "cors";
import { Redis } from "@upstash/redis";

const app = express();
const PORT = process.env.PORT || 3000;

// Autorise ton jeu à appeler le serveur
const allowed = (process.env.ALLOWED_ORIGIN || "*").split(",");
app.use(cors({ origin: (o, cb) => {
  if (!o || allowed.includes("*") || allowed.includes(o)) return cb(null, true);
  return cb(new Error("Origin non autorise"));
}}));
app.use(express.json());

// Redis Upstash
const redis = new Redis({
  url: process.env.UPSTASH_URL,
  token: process.env.UPSTASH_TOKEN,
});

function paypalBase() {
  return process.env.PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

async function getToken() {
  const id = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_SECRET;
  const r = await fetch(paypalBase() + "/v1/oauth2/token", {
    method: "POST",
    headers: {
      "Authorization": "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("PayPal token erreur: " + JSON.stringify(j));
  return j.access_token;
}

// Accueil pour tester
app.get("/", (req, res) => res.send("Kayenn City serveur OK"));

// 1. Créer une commande PayPal
app.post("/orders", async (req, res) => {
  try {
    const { amount, currency, playerId } = req.body;
    if (!amount || !playerId) return res.status(400).json({ error: "amount et playerId requis" });
    const token = await getToken();
    const r = await fetch(paypalBase() + "/v2/checkout/orders", {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{
          amount: { currency_code: currency || "USD", value: String(amount) },
          custom_id: String(playerId),
          description: "Kayenn City coins"
        }]
      })
    });
    const j = await r.json();
    res.json(j);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// 2. Encaisser une commande
app.post("/orders/:id/capture", async (req, res) => {
  try {
    const token = await getToken();
    const r = await fetch(paypalBase() + `/v2/checkout/orders/${req.params.id}/capture`, {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: "{}"
    });
    const j = await r.json();
    // Si payé, on crédite tout de suite aussi (le webhook fera pareil sans doublon)
    try {
      const pu = j.purchase_units?.[0];
      const cap = pu?.payments?.captures?.[0];
      if (j.status === "COMPLETED" && cap?.status === "COMPLETED") {
        const playerId = pu.custom_id || req.body?.playerId;
        const val = parseFloat(cap.amount?.value || "0");
        if (playerId && val > 0) await creditPlayer(String(playerId), val, cap.id);
      }
    } catch {}
    res.json(j);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

async function creditPlayer(playerId, amountUSD, captureId) {
  if (captureId) {
    const done = await redis.sismember("processed:captures", captureId);
    if (done) return await getBalance(playerId);
    await redis.sadd("processed:captures", captureId);
  }
  const coins = Math.round(amountUSD * 100); // 1 USD = 100 coins
  await redis.incrby("balance:" + playerId, coins);
  return await getBalance(playerId);
}

async function getBalance(playerId) {
  const b = await redis.get("balance:" + playerId);
  const skins = await redis.smembers("skins:" + playerId);
  return { balance: Number(b || 0), skins: skins || [] };
}

// 3. Webhook PayPal
app.post("/paypal-webhook", async (req, res) => {
  try {
    const token = await getToken();
    const verify = await fetch(paypalBase() + "/v1/notifications/verify-webhook-signature", {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        transmission_id: req.headers["paypal-transmission-id"],
        transmission_time: req.headers["paypal-transmission-time"],
        cert_url: req.headers["paypal-cert-url"],
        auth_algo: req.headers["paypal-auth-algo"],
        transmission_sig: req.headers["paypal-transmission-sig"],
        webhook_id: process.env.PAYPAL_WEBHOOK_ID,
        webhook_event: req.body
      })
    });
    const v = await verify.json();
    if (v.verification_status !== "SUCCESS") return res.status(400).json({ error: "signature invalide", v });

    const ev = req.body;
    if (ev.event_type === "PAYMENT.CAPTURE.COMPLETED") {
      const res2 = ev.resource || {};
      const playerId = res2.custom_id;
      const val = parseFloat(res2.amount?.value || "0");
      if (playerId && val > 0) await creditPlayer(String(playerId), val, res2.id);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// 4. Solde d'un joueur
app.get("/balance/:playerId", async (req, res) => {
  try { res.json(await getBalance(req.params.playerId)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// 5. Acheter un skin avec les coins
app.post("/spend", async (req, res) => {
  try {
    const { playerId, skinId, price } = req.body;
    if (!playerId || !skinId || !price) return res.status(400).json({ error: "playerId, skinId, price requis" });
    const bal = Number(await redis.get("balance:" + playerId) || 0);
    if (bal < Number(price)) return res.status(400).json({ error: "pas assez de coins", balance: bal });
    await redis.decrby("balance:" + playerId, Number(price));
    await redis.sadd("skins:" + playerId, String(skinId));
    res.json(await getBalance(String(playerId)));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.listen(PORT, () => console.log("Serveur sur port " + PORT));
Dis-moi quand c'est collé, on validera ensemble.
