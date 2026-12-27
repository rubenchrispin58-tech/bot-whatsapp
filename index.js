import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import pino from "pino";
import QRCode from "qrcode";
import * as baileys from "@whiskeysockets/baileys";

const B = {
  ...(baileys.default && typeof baileys.default === "object" ? baileys.default : {}),
  ...baileys,
};
const makeWASocket =
  B.makeWASocket ||
  (typeof baileys.default === "function" ? baileys.default : baileys.default?.default);
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  Browsers,
} = B;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, "sessions");
const MEDIA_DIR = path.join(__dirname, "media_saved");
const logger = pino({ level: "silent" });

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const sessions = new Map();
const msgCache = new Map();
const savedCache = new Map(); // médias déjà téléchargés : clé -> saved
const idIndex = new Map(); // messageId seul -> clé complète (jid:id), malgré les variantes @lid
const notifiedDeletes = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== TELEGRAM : approbation des nouvelles liaisons ====================
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const TELEGRAM_PASSWORD = (process.env.TELEGRAM_PASSWORD || "").trim();
const TG_API = BOT_TOKEN ? `https://api.telegram.org/bot${BOT_TOKEN}` : null;
const pendingApprovals = new Map(); // reqId -> { sessionId, resolveFn }
let tgOffset = 0;

// Numéros qui ont payé (accès illimité)
const VIP_FILE = path.join(SESSIONS_DIR, "vip.json");
const vip = new Set(fs.existsSync(VIP_FILE) ? JSON.parse(fs.readFileSync(VIP_FILE, "utf8")) : []);
function addVip(number) {
  vip.add(number);
  fs.writeFileSync(VIP_FILE, JSON.stringify([...vip]));
}

async function tgCall(method, body) {
  if (!TG_API) return null;
  try {
    const r = await fetch(`${TG_API}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return r.json();
  } catch (e) {
    console.error("[telegram]", method, e.message);
    return null;
  }
}

// Vous devenez l'administrateur en envoyant votre mot de passe au bot Telegram
const OWNER_FILE = path.join(SESSIONS_DIR, "owner.json");
let ownerId = fs.existsSync(OWNER_FILE) ? JSON.parse(fs.readFileSync(OWNER_FILE, "utf8")) : "";
const attempts = new Map(); // chat -> essais ratés

// Appareil lié "Android". En mode code, seule la demande de code se présente comme Chrome,
// sinon WhatsApp répond bad-request. Dépend de Baileys 7.3.1.
function androidBrowser(mode) {
  const browser = Browsers.android("Chrome");
  if (mode === "qr") return browser;
  const name = new String("Android");
  name.toLowerCase = () => "chrome";
  return [browser[0], name, browser[2]];
}

async function tgSendRequest(reqId, { number, mode }) {
  return tgCall("sendMessage", {
    chat_id: ownerId,
    text: `🔔 Quelqu'un veut avoir accès à votre bot.\nNuméro : +${number}\nMode : ${mode === "qr" ? "QR Code" : "Code"}\n\nVérifiez le paiement de 500 HTG avant d'approuver (accès illimité).`,
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ Approuver", callback_data: `ok:${reqId}` },
        { text: "❌ Refuser", callback_data: `no:${reqId}` },
      ]],
    },
  });
}

async function tgLogin(message) {
  const chat = String(message.chat.id);
  if (message.chat.type !== "private" || !message.text || !TELEGRAM_PASSWORD) return;
  const tries = attempts.get(chat) || 0;
  if (tries >= 5) return; // bloqué jusqu'au redémarrage
  const text = message.text.trim();
  if (text === "/start") {
    return tgCall("sendMessage", { chat_id: chat, text: "🔒 Envoyez le mot de passe administrateur." });
  }
  if (text !== TELEGRAM_PASSWORD) {
    attempts.set(chat, tries + 1);
    return tgCall("sendMessage", { chat_id: chat, text: "❌ Mot de passe incorrect." });
  }
  ownerId = chat;
  fs.writeFileSync(OWNER_FILE, JSON.stringify(ownerId));
  attempts.delete(chat);
  await tgCall("deleteMessage", { chat_id: chat, message_id: message.message_id });
  await tgCall("sendMessage", { chat_id: chat, text: "✅ Vous êtes l'administrateur. Les demandes arriveront ici." });
  for (const [reqId, p] of pendingApprovals) await tgSendRequest(reqId, p);
}

async function tgAskApproval({ sessionId, mode, number }) {
  // Une seule notification par numéro : un nouvel essai met juste la demande à jour
  for (const p of pendingApprovals.values()) {
    if (p.number === number) return Object.assign(p, { sessionId, mode });
  }
  const reqId = crypto.randomBytes(5).toString("hex");
  pendingApprovals.set(reqId, { sessionId, mode, number });
  if (!ownerId) return; // envoyée dès que vous entrez le mot de passe
  const r = await tgSendRequest(reqId, { number, mode });
  if (!r?.ok) pendingApprovals.delete(reqId);
}

async function tgPollLoop() {
  if (!TG_API) return;
  try {
    const res = await tgCall("getUpdates", { offset: tgOffset, timeout: 25 });
    const updates = res?.result || [];
    for (const u of updates) {
      tgOffset = u.update_id + 1;

      if (u.message) await tgLogin(u.message);

      if (u.callback_query && String(u.callback_query.from.id) === ownerId) {
        const data = u.callback_query.data || "";
        const [action, reqId] = data.split(":");
        const pending = pendingApprovals.get(reqId);
        await tgCall("answerCallbackQuery", {
          callback_query_id: u.callback_query.id,
          text: action === "ok" ? "Approuvé ✅" : "Refusé ❌",
        });
        if (!pending) continue;
        pendingApprovals.delete(reqId);
        if (action === "ok") addVip(pending.number);
        const s = sessions.get(pending.sessionId);
        if (!s) continue; // page fermée : le client réessaie et passe directement
        if (action === "ok") {
          startSocket(pending.sessionId, { number: s.number, mode: s.mode }).catch((e) =>
            console.error("[approve]", e.message)
          );
        } else {
          s.status = "error";
          s.error = "Connexion refusée par le propriétaire.";
        }
      }
    }
  } catch (e) {
    console.error("[tg-poll]", e.message);
  } finally {
    setImmediate(tgPollLoop);
  }
}

// ==================== UTILITAIRES MÉDIA / CACHE ====================

function getMsgKey(jid, id) {
  return `${jid}:${id}`;
}

function cacheMsg(key, value) {
  msgCache.set(key, value);
  if (msgCache.size > 2000) msgCache.delete(msgCache.keys().next().value);
  const id = key.split(":").pop();
  if (id) {
    idIndex.set(id, key);
    if (idIndex.size > 3000) idIndex.delete(idIndex.keys().next().value);
  }
}

function cacheSaved(key, saved) {
  savedCache.set(key, saved);
  if (savedCache.size > 30) savedCache.delete(savedCache.keys().next().value);
  const id = key.split(":").pop();
  if (id) idIndex.set("saved:" + id, key);
}

function findByMsgId(id) {
  if (!id) return { msg: null, saved: null };
  const directKey = idIndex.get(id);
  const savedKey = idIndex.get("saved:" + id) || directKey;
  return {
    msg: directKey ? msgCache.get(directKey)?.msg : null,
    saved: savedKey ? savedCache.get(savedKey) : null,
  };
}

function unwrapEphemeral(message) {
  if (!message) return message;
  return message.ephemeralMessage?.message || message.documentWithCaptionMessage?.message || message;
}

function unwrapViewOnce(message) {
  if (!message) return null;
  return (
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.viewOnceMessageV2Extension?.message ||
    null
  );
}

function getInner(message) {
  const base = unwrapEphemeral(message);
  return unwrapViewOnce(base) || base;
}

function isViewOnce(message) {
  const base = unwrapEphemeral(message);
  if (!base) return false;
  if (unwrapViewOnce(base)) return true;
  return Boolean(base.imageMessage?.viewOnce || base.videoMessage?.viewOnce || base.audioMessage?.viewOnce);
}

function detectMedia(msg) {
  const raw = msg?.message;
  if (!raw) return null;
  const inner = getInner(raw);
  if (inner?.imageMessage) return "image";
  if (inner?.videoMessage) return "video";
  if (inner?.audioMessage) return "audio";
  return null;
}

function getExtension(mime = "", mediaType = "") {
  if (mime.includes("jpeg") || mime.includes("jpg") || mediaType === "image") return "jpg";
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("mp4") || mediaType === "video") return "mp4";
  if (mime.includes("ogg") || mime.includes("opus") || mediaType === "audio") return "ogg";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  return "bin";
}

// Nom lisible de l'expéditeur : son nom affiché (pushName) + son jid en repère
function senderLabel(msg, fallbackJid) {
  const jid = msg?.key?.participant || fallbackJid || "inconnu";
  const name = msg?.pushName;
  return name ? `${name} (${jid})` : jid;
}

async function saveMediaBuffer(sock, msg, prefix = "b2k") {
  const mediaType = detectMedia(msg);
  if (!mediaType) return null;

  const inner = getInner(msg.message);
  const mime =
    inner?.imageMessage?.mimetype || inner?.videoMessage?.mimetype || inner?.audioMessage?.mimetype || "";

  const buf = await downloadMediaMessage(
    { ...msg, message: inner },
    "buffer",
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );

  const ext = getExtension(mime, mediaType);
  const fileName = `${prefix}_${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(MEDIA_DIR, fileName), buf);

  return { fileName, buf, mime, mediaType, inner };
}

async function sendMedia(sock, jid, saved, caption) {
  if (saved.mediaType === "image") await sock.sendMessage(jid, { image: saved.buf, caption });
  else if (saved.mediaType === "video") await sock.sendMessage(jid, { video: saved.buf, caption });
  else if (saved.mediaType === "audio")
    await sock.sendMessage(jid, { audio: saved.buf, mimetype: saved.mime || "audio/ogg; codecs=opus" });
}

async function relayMedia(sock, jid, message) {
  const inner = getInner(message);
  const k = inner?.imageMessage ? "imageMessage" : inner?.videoMessage ? "videoMessage" : inner?.audioMessage ? "audioMessage" : null;
  if (!k) return false;
  const content = { [k]: { ...inner[k], viewOnce: false } };
  const messageId = (B.generateMessageID && B.generateMessageID()) || "B2K" + crypto.randomBytes(8).toString("hex").toUpperCase();
  await sock.relayMessage(jid, content, { messageId });
  return true;
}

async function revealMedia(sock, jid, { msg, savedMedia, prefix, caption }) {
  try {
    const saved = savedMedia || (msg?.message ? await saveMediaBuffer(sock, msg, prefix) : null);
    if (saved) {
      await sendMedia(sock, jid, saved, caption);
      return saved;
    }
  } catch (e) {
    console.error(`[${prefix}]`, "téléchargement impossible :", e.message);
  }
  try {
    if (msg?.message && (await relayMedia(sock, jid, msg.message))) return true;
  } catch (e) {
    console.error(`[${prefix}]`, "relais impossible :", e.message);
  }
  return false;
}

async function fetchProfilePic(sock, jid) {
  try {
    const url = await sock.profilePictureUrl(jid, "image");
    if (!url) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

function cleanup(id) {
  const s = sessions.get(id);
  if (s) {
    s.closed = true;
    clearInterval(s.hb);
    try {
      s.sock?.ws?.close();
    } catch {}
    sessions.delete(id);
  }
  fs.rmSync(path.join(SESSIONS_DIR, id), { recursive: true, force: true });
}

// ==================== LE MENU ENVOYÉ À LA CONNEXION ====================
const MENU_TEXT = `✅ *B2K BOT connecté.*

📋 *Commandes disponibles*

• *.vv2* — répondez à une vue unique ou un média : révèle vers "Vous" (silencieux, rien dans la discussion).
• *.save* — répondez à un média ou un statut : l'enregistre et vous l'envoie vers "Vous".
• *.pp* — tapez-le dans une discussion : vous envoie la photo de profil actuelle du contact.
• *.anti-vv on* / *.anti-vv off* — active/désactive la capture automatique des vues unique reçues.
• *.anti-delete on* / *.anti-delete off* — active/désactive l'alerte des messages supprimés.

Tout est envoyé vers votre propre discussion "Vous", jamais ailleurs.`;

function attachBotHandlers(sock, entry) {
  if (entry.antiDelete === undefined) entry.antiDelete = true;
  if (entry.antiVV === undefined) entry.antiVV = true;

  const getOwnJid = () => (sock.user?.id ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : null);

  async function notifyDeleted(from, msgId) {
    if (!entry.antiDelete) return;
    const ownJid = getOwnJid();
    if (!ownJid || !from || !msgId || from === "status@broadcast") return;

    const k = getMsgKey(from, msgId);
    if (notifiedDeletes.has(k)) return;
    notifiedDeletes.add(k);
    if (notifiedDeletes.size > 2000) notifiedDeletes.delete(notifiedDeletes.values().next().value);

    const cached = msgCache.get(k);
    if (!cached) {
      await sock.sendMessage(ownJid, { text: `🗑️ *Message supprimé*\nChat : ${from}\n*(Non trouvé dans le cache)*` });
      return;
    }
    const header = `🗑️ *Message supprimé*\nChat : ${from}\nAuteur : ${cached.sender}`;
    if (cached.mediaType) {
      await sock.sendMessage(ownJid, { text: `${header}\nType : ${cached.mediaType}` });
      const ok = await revealMedia(sock, ownJid, {
        msg: cached.msg,
        savedMedia: savedCache.get(k),
        prefix: "deleted",
        caption: "🗑️ Média supprimé",
      });
      if (!ok) await sock.sendMessage(ownJid, { text: "⚠️ Média supprimé non récupérable." });
    } else {
      await sock.sendMessage(ownJid, { text: `${header}\nContenu : ${cached.text || "(vide)"}` });
    }
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;

    for (const msg of messages) {
      try {
        const ts = Number(msg.messageTimestamp || 0);
        if (type === "append" && ts && Date.now() / 1000 - ts > 120) continue;
        if (!msg.message) continue;

        const from = msg.key.remoteJid;
        if (!from) continue;

        const proto = msg.message?.protocolMessage;
        if (proto && proto.type === 0 && proto.key?.id) {
          await notifyDeleted(from, proto.key.id);
          continue;
        }

        const ownJid = getOwnJid();
        const base = unwrapEphemeral(msg.message);
        const text =
          base?.conversation || base?.extendedTextMessage?.text || base?.imageMessage?.caption || base?.videoMessage?.caption || "";
        const cmd = text.trim().toLowerCase();
        const mediaType = detectMedia(msg);
        const key = getMsgKey(from, msg.key.id);

        cacheMsg(key, { msg, text, mediaType, sender: senderLabel(msg, from) });

        if (from === "status@broadcast") continue;

        // 1. Vue unique reçue -> vers "Vous", si activé
        if (!msg.key.fromMe && ownJid && entry.antiVV && isViewOnce(msg.message)) {
          const caption = `👁️ *Vue unique*\nDe : ${senderLabel(msg, from)}`;
          const res = await revealMedia(sock, ownJid, { msg, prefix: "vv", caption });
          if (res && typeof res === "object") cacheSaved(key, res);
          if (!res) {
            try {
              await sock.sendMessage(ownJid, { text: `⚠️ Vue unique reçue de ${senderLabel(msg, from)}, mais impossible de la récupérer.` });
            } catch {}
          }
          continue;
        }

        if (!msg.key.fromMe) continue; // le reste n'est utilisable que par vous

        const getTargetMsg = () => {
          const ctx = base?.extendedTextMessage?.contextInfo || base?.imageMessage?.contextInfo || base?.videoMessage?.contextInfo;
          const quotedId = ctx?.stanzaId;
          const quotedRemote = ctx?.remoteJid || from;
          const quotedRaw = ctx?.quotedMessage;
          const qKeyExact = quotedId ? getMsgKey(quotedRemote, quotedId) : null;
          const exact = qKeyExact ? msgCache.get(qKeyExact) : null;
          const byId = !exact ? findByMsgId(quotedId) : null;
          const fromCtx = quotedRaw
            ? { key: { remoteJid: quotedRemote, id: quotedId, participant: ctx?.participant }, message: quotedRaw }
            : null;
          return {
            quotedRemote,
            savedMedia: (qKeyExact ? savedCache.get(qKeyExact) : null) || byId?.saved || null,
            candidates: [exact?.msg, byId?.msg, fromCtx].filter((m) => m?.message),
          };
        };

        async function revealFromQuoted(jid, prefix, caption) {
          const { savedMedia, candidates } = getTargetMsg();
          if (!savedMedia && candidates.length === 0) return null;
          if (savedMedia) {
            await sendMedia(sock, jid, savedMedia, caption);
            return true;
          }
          for (const c of candidates) {
            const ok = await revealMedia(sock, jid, { msg: c, prefix, caption });
            if (ok) return true;
          }
          return false;
        }

        // .anti-vv on / off
        if (cmd === ".anti-vv on" || cmd === ".anti-vv off") {
          entry.antiVV = cmd.endsWith("on");
          await sock.sendMessage(from, { text: entry.antiVV ? "👁️ Anti-vv on" : "👁️ Anti-vv off" });
          continue;
        }

        // .anti-delete on / off
        if (cmd === ".anti-delete on" || cmd === ".anti-delete off") {
          entry.antiDelete = cmd.endsWith("on");
          await sock.sendMessage(from, { text: entry.antiDelete ? "🕵️ Anti-delete on" : "🕵️ Anti-delete off" });
          continue;
        }

        // .pp -> photo de profil du contact de cette discussion, vers "Vous"
        if (cmd === ".pp" && ownJid) {
          const buf = await fetchProfilePic(sock, from);
          if (buf) {
            await sock.sendMessage(ownJid, { image: buf, caption: `🖼️ *Photo de profil*\nContact : ${from}` });
          } else {
            await sock.sendMessage(ownJid, { text: `⚠️ Aucune photo de profil récupérable pour ${from}.` });
          }
          continue;
        }

        // .vv2 / .save -> vers "Vous", silencieux
        if ((cmd === ".vv2" || cmd === ".save") && ownJid) {
          try {
            const { quotedRemote } = getTargetMsg();
            const label = quotedRemote === "status@broadcast" ? "Statut" : cmd;
            const caption = `📥 *${label}*\nSource : ${quotedRemote}`;
            const r = await revealFromQuoted(ownJid, cmd.replace(".", ""), caption);
            if (r === null) {
              await sock.sendMessage(ownJid, { text: `⚠️ *${cmd}* : réponds à une vue unique, une photo, une vidéo ou un statut.` });
            } else if (!r) {
              await sock.sendMessage(ownJid, { text: `⚠️ *${cmd}* : aucun média récupérable dans ce message.` });
            }
          } catch (err) {
            console.error(`[${cmd}]`, err.message);
            await sock.sendMessage(ownJid, { text: `❌ *${cmd}* erreur : ${err.message}` });
          }
          continue;
        }
      } catch (err) {
        console.error("[upsert]", err.message);
      }
    }
  });

  sock.ev.on("messages.update", async (updates) => {
    for (const item of updates) {
      try {
        const isDeleted = item.update?.message === null || item.update?.messageStubType === 1;
        if (!isDeleted) continue;
        await notifyDeleted(item.key?.remoteJid, item.key?.id);
      } catch (err) {
        console.error("[anti-delete]", err.message);
      }
    }
  });
}

async function startSocket(id, { number, mode }) {
  const dir = path.join(SESSIONS_DIR, id);
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    browser: androidBrowser(mode),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    markOnlineOnConnect: true,
    syncFullHistory: false,
  });

  const entry = sessions.get(id);
  if (!entry) return;
  entry.sock = sock;
  entry.status = "starting";

  sock.ev.on("creds.update", saveCreds);
  attachBotHandlers(sock, entry);

  let codeRequested = false;

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    console.log("[wa]", connection || "-", lastDisconnect?.error?.output?.statusCode || "", lastDisconnect?.error?.message || "");

    if (qr) {
      if (mode === "qr") {
        entry.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        entry.status = "qr";
      } else if (mode === "code" && !codeRequested && !sock.authState.creds.registered) {
        codeRequested = true;
        try {
          const raw = await sock.requestPairingCode(number, "B2KRUBEN");
          entry.code = raw.match(/.{1,4}/g).join("-");
          entry.status = "code";
        } catch (e) {
          entry.status = "error";
          entry.error = "Impossible de générer le code : " + e.message;
        }
      }
    }

    if (connection === "open") {
      // En QR, seul le numéro abonné peut se connecter
      if (mode === "qr" && sock.user.id.split(":")[0] !== entry.number) {
        entry.closed = true;
        entry.status = "error";
        entry.error = "Ce WhatsApp ne correspond pas au numéro abonné.";
        await sock.logout().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      }
      entry.status = "connected";
      await saveCreds();
      const credsPath = path.join(dir, "creds.json");
      if (fs.existsSync(credsPath)) entry.sessionId = Buffer.from(fs.readFileSync(credsPath)).toString("base64");

      clearInterval(entry.hb);
      entry.hb = setInterval(() => sock.sendPresenceUpdate("available").catch(() => {}), 25_000);

      if (mode !== "restore") {
        try {
          const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
          await sock.sendMessage(me, { text: MENU_TEXT });
        } catch {}
      }
    }

    if (connection === "close") clearInterval(entry.hb);

    if (connection === "close" && !entry.closed) {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        entry.status = "error";
        entry.error = "Déconnecté par WhatsApp. Recommencez.";
        return;
      }
      if (code === DisconnectReason.restartRequired || entry.status === "connected" || mode === "restore") {
        await sleep(3000);
        if (!entry.closed) startSocket(id, { number, mode }).catch((e) => console.error("[reconnect]", e.message));
      } else if (entry.status !== "connected") {
        entry.status = "error";
        entry.error = "Connexion fermée (" + (code ?? "inconnue") + "). Recommencez.";
      }
    }
  });
}

async function createSession({ number, mode }) {
  // On remplace seulement l'essai précédent du même numéro, pas ceux des autres clients
  for (const [existingId, s] of [...sessions]) {
    if (s.number === number && s.status !== "connected") cleanup(existingId);
  }
  const id = crypto.randomBytes(6).toString("hex");
  sessions.set(id, { status: "waiting_approval", number, mode });
  setTimeout(() => {
    const s = sessions.get(id);
    if (s && s.status !== "connected") cleanup(id);
  }, 10 * 60 * 1000);

  if (vip.has(number)) await startSocket(id, { number, mode });
  else await tgAskApproval({ sessionId: id, mode, number });
  return id;
}

async function restoreSession() {
  const b64 = process.env.SESSION_ID;
  if (!b64) return;
  const id = "main";
  const dir = path.join(SESSIONS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "creds.json"), Buffer.from(b64.trim(), "base64"));
  sessions.set(id, { status: "connected", mode: "restore" });
  await startSocket(id, { number: null, mode: "restore" });
  console.log("Session restaurée depuis SESSION_ID");
}

app.post("/api/pair", async (req, res) => {
  const number = String(req.body.number || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) {
    return res.status(400).json({ error: "Numéro invalide (indicatif + numéro, sans + ni espaces)." });
  }
  try {
    const id = await createSession({ number, mode: "code" });
    res.json({ id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/qr", async (req, res) => {
  const number = String(req.body.number || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) {
    return res.status(400).json({ error: "Entrez d'abord votre numéro WhatsApp." });
  }
  try {
    const id = await createSession({ number, mode: "qr" });
    res.json({ id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/status/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ status: "expired" });
  res.json({ status: s.status, code: s.code, qr: s.qr, sessionId: s.sessionId, error: s.error });
});

app.post("/api/close/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (s && s.status !== "connected") cleanup(req.params.id);
  res.json({ ok: true });
});

app.get("/health", (_req, res) => res.send("ok"));

app.listen(PORT, () => {
  console.log("B2K BOT en ligne sur le port " + PORT);
  restoreSession().catch((e) => console.error("[restore]", e.message));
  if (!TG_API || !TELEGRAM_PASSWORD) console.error("Ajoutez BOT_TOKEN et TELEGRAM_PASSWORD sur Render.");
  if (TG_API) tgPollLoop();
});
