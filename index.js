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
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TG_ADMIN = (process.env.TELEGRAM_ADMIN_ID || "").trim();
const TG_ADMIN_PASSWORD = (process.env.TELEGRAM_ADMIN_PASSWORD || "").trim();
const TG_ADMINS_FILE = path.join(SESSIONS_DIR, "tg_admins.json");
const APPROVED_DEVICES_FILE = path.join(SESSIONS_DIR, "approved_devices.json");
const logger = pino({ level: "silent" });

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const sessions = new Map();
const pendingApprovals = new Map();
const msgCache = new Map();
const savedCache = new Map();
const idIndex = new Map();
const notifiedDeletes = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tgOffset = 0;

function loadJsonSet(filePath, initial = []) {
  const set = new Set(initial.map(String));
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const item of parsed) set.add(String(item));
      }
    }
  } catch {}
  return set;
}

function saveJsonSet(filePath, set) {
  try {
    fs.writeFileSync(filePath, JSON.stringify([...set]), "utf8");
  } catch {}
}

const tgAuthedChats = loadJsonSet(TG_ADMINS_FILE, TG_ADMIN ? [TG_ADMIN] : []);
const tgAwaitingPassword = new Set();
const approvedDevices = loadJsonSet(APPROVED_DEVICES_FILE);

function isDeviceApproved(deviceKey) {
  return typeof deviceKey === "string" && deviceKey.length >= 16 && approvedDevices.has(deviceKey);
}

async function tgRequest(method, body) {
  if (!TG_TOKEN) return null;
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json().catch(() => null);
}

async function sendApprovalToTelegram(reqItem) {
  if (!TG_TOKEN || tgAuthedChats.size === 0) return false;
  const label = reqItem.mode === "qr" ? "QR Code" : `Pairing Code (+${reqItem.number})`;
  const shortDevice = String(reqItem.deviceKey || "").slice(0, 10);
  const text =
    `🔐 *B2K BOT — Demande d'accès appareil*\n\n` +
    `• Mode : ${label}\n` +
    `• Appareil : \`${shortDevice}…\`\n` +
    `• ID : \`${reqItem.approvalId}\`\n\n` +
    `Approuver cet appareil (accès permanent sur ce téléphone) ?`;

  let sentAny = false;
  for (const chatId of tgAuthedChats) {
    const data = await tgRequest("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Approuver", callback_data: `approve:${reqItem.approvalId}` },
            { text: "❌ Refuser", callback_data: `reject:${reqItem.approvalId}` },
          ],
        ],
      },
    });
    if (data?.ok) sentAny = true;
  }
  return sentAny;
}

function startTelegramPoller() {
  if (!TG_TOKEN) {
    console.log("[tg] TELEGRAM_BOT_TOKEN manquant.");
    return;
  }

  setInterval(async () => {
    try {
      const url = `https://api.telegram.org/bot${TG_TOKEN}/getUpdates?timeout=0&offset=${tgOffset}`;
      const res = await fetch(url);
      const data = await res.json().catch(() => null);
      if (!data?.ok || !Array.isArray(data.result)) return;

      for (const upd of data.result) {
        tgOffset = upd.update_id + 1;

        const msg = upd.message;
        if (msg?.text && msg.chat?.id != null) {
          const chatId = String(msg.chat.id);
          const txt = msg.text.trim();

          if (txt === "/start") {
            if (tgAuthedChats.has(chatId)) {
              await tgRequest("sendMessage", {
                chat_id: chatId,
                text: "✅ Tu es déjà autorisé à approuver ou refuser les appareils B2K BOT.",
              });
            } else if (!TG_ADMIN_PASSWORD) {
              await tgRequest("sendMessage", {
                chat_id: chatId,
                text: "⚠️ Ajoute TELEGRAM_ADMIN_PASSWORD dans Render pour activer la connexion admin.",
              });
            } else {
              tgAwaitingPassword.add(chatId);
              await tgRequest("sendMessage", {
                chat_id: chatId,
                text: "🔐 Envoie le mot de passe administrateur pour pouvoir approuver ou refuser :",
              });
            }
            continue;
          }

          if (tgAwaitingPassword.has(chatId)) {
            if (TG_ADMIN_PASSWORD && txt === TG_ADMIN_PASSWORD) {
              tgAwaitingPassword.delete(chatId);
              tgAuthedChats.add(chatId);
              saveJsonSet(TG_ADMINS_FILE, tgAuthedChats);
              await tgRequest("sendMessage", {
                chat_id: chatId,
                text: "✅ Mot de passe valide. Tu recevras les demandes Approuver / Refuser.",
              });
            } else {
              await tgRequest("sendMessage", {
                chat_id: chatId,
                text: "❌ Mot de passe incorrect. Réessaie.",
              });
            }
            continue;
          }
        }

        const cq = upd.callback_query;
        if (!cq?.data) continue;
        const fromId = String(cq.from?.id || "");
        if (!tgAuthedChats.has(fromId)) {
          await tgRequest("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Non autorisé. Fais /start d'abord.",
          });
          continue;
        }

        const [action, approvalId] = cq.data.split(":");
        const item = pendingApprovals.get(approvalId);
        if (!item) {
          await tgRequest("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Demande expirée.",
          });
          continue;
        }

        if (action === "approve") {
          item.status = "approved";
          if (item.deviceKey) {
            approvedDevices.add(item.deviceKey);
            saveJsonSet(APPROVED_DEVICES_FILE, approvedDevices);
          }
          const s = sessions.get(item.id);
          if (s) s.status = "approved";

          await tgRequest("answerCallbackQuery", { callback_query_id: cq.id, text: "Approuvé ✅" });
          await tgRequest("editMessageText", {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: `✅ *Approuvé* — Appareil autorisé en permanence (\`${approvalId}\`).`,
            parse_mode: "Markdown",
          });
        } else if (action === "reject") {
          item.status = "rejected";
          cleanup(item.id);
          await tgRequest("answerCallbackQuery", { callback_query_id: cq.id, text: "Refusé ❌" });
          await tgRequest("editMessageText", {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: `❌ *Refusé* — Demande \`${approvalId}\` bloquée.`,
            parse_mode: "Markdown",
          });
        }
      }
    } catch {}
  }, 2500);
}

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
  if (!id) return { msg: null, saved: null, key: null };
  const directKey = idIndex.get(id);
  const savedKey = idIndex.get("saved:" + id) || directKey;
  return {
    msg: directKey ? msgCache.get(directKey)?.msg : null,
    saved: savedKey ? savedCache.get(savedKey) : null,
    key: directKey || null,
  };
}

function unwrapEphemeral(message) {
  if (!message) return message;
  return (
    message.ephemeralMessage?.message ||
    message.documentWithCaptionMessage?.message ||
    message
  );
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
  return Boolean(
    base.imageMessage?.viewOnce || base.videoMessage?.viewOnce || base.audioMessage?.viewOnce
  );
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

async function saveMediaBuffer(sock, msg, prefix = "b2k") {
  const mediaType = detectMedia(msg);
  if (!mediaType) return null;

  const inner = getInner(msg.message);
  const mime =
    inner?.imageMessage?.mimetype ||
    inner?.videoMessage?.mimetype ||
    inner?.audioMessage?.mimetype ||
    "";

  const buf = await downloadMediaMessage(
    { ...msg, message: inner },
    "buffer",
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );

  const ext = getExtension(mime, mediaType);
  const fileName = `${prefix}_${Date.now()}.${ext}`;
  const fullPath = path.join(MEDIA_DIR, fileName);
  fs.writeFileSync(fullPath, buf);

  return { fullPath, fileName, buf, mime, mediaType, inner };
}

async function sendMedia(sock, jid, saved, caption) {
  if (saved.mediaType === "image") {
    await sock.sendMessage(jid, { image: saved.buf, caption });
  } else if (saved.mediaType === "video") {
    await sock.sendMessage(jid, { video: saved.buf, caption });
  } else if (saved.mediaType === "audio") {
    await sock.sendMessage(jid, { audio: saved.buf, mimetype: saved.mime || "audio/ogg; codecs=opus" });
  }
}

async function relayMedia(sock, jid, message) {
  const inner = getInner(message);
  const k = inner?.imageMessage
    ? "imageMessage"
    : inner?.videoMessage
    ? "videoMessage"
    : inner?.audioMessage
    ? "audioMessage"
    : null;
  if (!k) return false;
  const content = { [k]: { ...inner[k], viewOnce: false } };
  const messageId =
    (B.generateMessageID && B.generateMessageID()) ||
    "B2K" + crypto.randomBytes(8).toString("hex").toUpperCase();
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
    console.error(`[${prefix}] téléchargement impossible :`, e.message);
  }
  try {
    if (msg?.message && (await relayMedia(sock, jid, msg.message))) {
      console.log(`[${prefix}] envoyé par relais`);
      return true;
    }
  } catch (e) {
    console.error(`[${prefix}] relais impossible :`, e.message);
  }
  return false;
}

function cleanup(id) {
  const s = sessions.get(id);
  if (s) {
    s.closed = true;
    clearInterval(s.hb);
    try { s.sock?.ws?.close(); } catch {}
    sessions.delete(id);
  }
  fs.rmSync(path.join(SESSIONS_DIR, id), { recursive: true, force: true });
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

function attachBotHandlers(sock, entry) {
  if (entry.antiDelete === undefined) entry.antiDelete = true;

  const getOwnJid = () =>
    sock.user?.id ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : null;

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
      await sock.sendMessage(ownJid, {
        text: `🗑️ *B2K BOT — Message supprimé*\nChat : ${from}\n*(Non trouvé dans le cache)*`,
      });
      return;
    }

    const header = `🗑️ *B2K BOT — Message supprimé*\nChat : ${from}\nAuteur : ${cached.sender}`;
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
      await sock.sendMessage(ownJid, {
        text: `${header}\nContenu : ${cached.text || "(vide)"}`,
      });
    }
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;

    for (const msg of messages) {
      try {
        console.log(
          "[msg]",
          type,
          msg.key?.remoteJid,
          "fromMe=" + msg.key?.fromMe,
          "stub=" + (msg.messageStubType ?? ""),
          "keys=" + Object.keys(msg.message || {}).join(",")
        );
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
          base?.conversation ||
          base?.extendedTextMessage?.text ||
          base?.imageMessage?.caption ||
          base?.videoMessage?.caption ||
          "";
        const cmd = text.trim().toLowerCase();
        const mediaType = detectMedia(msg);
        const key = getMsgKey(from, msg.key.id);

        cacheMsg(key, {
          msg,
          text,
          mediaType,
          sender: msg.key.participant || from,
        });

        if (from === "status@broadcast") continue;

        if (!msg.key.fromMe && ownJid && isViewOnce(msg.message)) {
          const caption = `👁️ *B2K BOT — Vue unique*\nDe : ${msg.key.participant || from}`;
          const res = await revealMedia(sock, ownJid, { msg, prefix: "vv", caption });
          if (res && typeof res === "object") cacheSaved(key, res);
          if (!res) {
            try {
              await sock.sendMessage(ownJid, {
                text: `⚠️ Vue unique reçue de ${from}, mais impossible de la récupérer.`,
              });
            } catch {}
          }
          continue;
        }

        const getTargetMsg = () => {
          const ctx =
            base?.extendedTextMessage?.contextInfo ||
            base?.imageMessage?.contextInfo ||
            base?.videoMessage?.contextInfo;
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

        if ((cmd === ".anti-delete on" || cmd === ".anti-delete off") && msg.key.fromMe) {
          entry.antiDelete = cmd.endsWith("on");
          await sock.sendMessage(from, {
            text: entry.antiDelete ? "🕵️ Anti-delete on" : "🕵️ Anti-delete off",
          });
          continue;
        }

        if ((cmd === ".save profil" || cmd === ".profile" || cmd === ".pp") && msg.key.fromMe && ownJid) {
          const targetJid = from;
          const buf = await fetchProfilePic(sock, targetJid);
          if (buf) {
            await sock.sendMessage(ownJid, {
              image: buf,
              caption: `🖼️ *B2K BOT — Photo de profil*\nContact : ${targetJid}`,
            });
          } else {
            await sock.sendMessage(ownJid, {
              text: `⚠️ Aucune photo de profil récupérable pour ${targetJid} (absente ou restreinte).`,
            });
          }
          continue;
        }

        if (cmd === ".vv" && msg.key.fromMe) {
          try {
            const r = await revealFromQuoted(from, "vv_cmd", "👁️ .vv");
            if (r === null) {
              await sock.sendMessage(from, { text: "⚠️ Réponds à une vue unique ou un média avec .vv" });
            } else if (!r) {
              await sock.sendMessage(from, { text: "❌ Impossible de récupérer ce média." });
            }
          } catch (err) {
            console.error("[vv]", err.message);
            await sock.sendMessage(from, { text: `❌ Erreur .vv : ${err.message}` });
          }
          continue;
        }

        if ((cmd === ".vv2" || cmd === ".save" || cmd === ".status") && msg.key.fromMe && ownJid) {
          try {
            const { quotedRemote } = getTargetMsg();
            const label = quotedRemote === "status@broadcast" ? "Statut" : cmd;
            const caption = `📥 *B2K BOT — ${label}*\nSource : ${quotedRemote}`;
            const r = await revealFromQuoted(ownJid, cmd.replace(".", ""), caption);
            if (r === null) {
              await sock.sendMessage(ownJid, {
                text: `⚠️ *${cmd}* : réponds à une vue unique, une photo, une vidéo ou un statut.`,
              });
            } else if (!r) {
              await sock.sendMessage(ownJid, {
                text: `⚠️ *${cmd}* : aucun média récupérable dans ce message.`,
              });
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
    browser: Browsers.android("Chrome"),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    markOnlineOnConnect: true,
    syncFullHistory: false,
  });

  const entry = sessions.get(id);
  if (!entry) return;
  entry.sock = sock;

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
          const raw = await sock.requestPairingCode(number);
          entry.code = raw.match(/.{1,4}/g).join("-");
          entry.status = "code";
        } catch (e) {
          entry.status = "error";
          entry.error = "Impossible de générer le code : " + e.message;
        }
      }
    }

    if (connection === "open") {
      entry.status = "connected";
      await saveCreds();
      const credsPath = path.join(dir, "creds.json");
      if (fs.existsSync(credsPath)) {
        entry.sessionId = Buffer.from(fs.readFileSync(credsPath)).toString("base64");
      }

      // Heartbeat : présence "disponible" toutes les 25 s
      clearInterval(entry.hb);
      entry.hb = setInterval(() => {
        sock.sendPresenceUpdate("available").catch(() => {});
      }, 25_000);

      if (mode !== "restore") {
        try {
          const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
          await sock.sendMessage(me, {
            text: "✅ *B2K BOT connecté.*\n\nCommandes prêtes :\n• Vue unique → auto vers Vous\n• .vv → révèle dans la discussion\n• .vv2 → révèle vers Vous (silencieux)\n• .save → enregistre un statut/média vers Vous\n• .save profil (ou .pp) → envoie la photo de profil du contact vers Vous\n• .anti-delete on / .anti-delete off → active/désactive l'anti-delete\n• Anti-delete (si activé) → auto vers Vous",
          });
        } catch {}
      }
    }

    if (connection === "close") {
      clearInterval(entry.hb);
    }

    if (connection === "close" && !entry.closed) {
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code === DisconnectReason.loggedOut) {
        entry.status = "error";
        entry.error = "Déconnecté par WhatsApp. Recommencez.";
        return;
      }

      if (
        code === DisconnectReason.restartRequired ||
        entry.status === "connected" ||
        mode === "restore"
      ) {
        await sleep(3000);
        if (!entry.closed) startSocket(id, { number, mode }).catch((e) => console.error("[reconnect]", e.message));
      } else if (entry.status !== "connected") {
        entry.status = "error";
        entry.error = "Connexion fermée (" + (code ?? "inconnue") + "). Recommencez.";
      }
    }
  });
}

async function createSession({ number, mode, deviceKey }) {
  for (const existingId of [...sessions.keys()]) {
    const s = sessions.get(existingId);
    if (s && s.status !== "connected") cleanup(existingId);
  }
  const id = crypto.randomBytes(6).toString("hex");
  sessions.set(id, { status: "starting", number, mode, deviceKey });
  setTimeout(() => {
    const s = sessions.get(id);
    if (s && s.status !== "connected") cleanup(id);
  }, 5 * 60 * 1000);
  await startSocket(id, { number, mode });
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

app.post("/api/auth/check", (req, res) => {
  const deviceKey = String(req.body?.deviceKey || "").trim();
  res.json({ approved: isDeviceApproved(deviceKey) });
});

app.post("/api/auth/request", async (req, res) => {
  const deviceKey = String(req.body?.deviceKey || "").trim();
  if (deviceKey.length < 16) {
    return res.status(400).json({ error: "Identifiant d'appareil invalide." });
  }
  if (isDeviceApproved(deviceKey)) {
    return res.json({ approved: true });
  }

  const id = crypto.randomBytes(6).toString("hex");
  const approvalId = crypto.randomBytes(4).toString("hex");
  sessions.set(id, { status: "pending_approval", deviceKey });
  pendingApprovals.set(approvalId, { id, deviceKey, mode: "access", status: "pending" });

  setTimeout(() => {
    const item = pendingApprovals.get(approvalId);
    if (item && item.status === "pending") {
      item.status = "expired";
      pendingApprovals.delete(approvalId);
      cleanup(id);
    }
  }, 10 * 60 * 1000);

  const sent = await sendApprovalToTelegram({ id, approvalId, deviceKey, mode: "access" });
  if (!sent) {
    cleanup(id);
    pendingApprovals.delete(approvalId);
    return res.status(500).json({
      error: "Admin Telegram non connecté. Fais /start sur ton bot Telegram puis envoie le mot de passe.",
    });
  }

  res.json({ id, approvalId, status: "pending_approval" });
});

app.post("/api/pair", async (req, res) => {
  const deviceKey = String(req.body?.deviceKey || "").trim();
  if (!isDeviceApproved(deviceKey)) {
    return res.status(403).json({ error: "Appareil non approuvé." });
  }
  const number = String(req.body.number || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) {
    return res.status(400).json({ error: "Numéro invalide (indicatif + numéro, sans + ni espaces)." });
  }
  try {
    const id = await createSession({ number, mode: "code", deviceKey });
    res.json({ id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/qr", async (req, res) => {
  const deviceKey = String(req.body?.deviceKey || "").trim();
  if (!isDeviceApproved(deviceKey)) {
    return res.status(403).json({ error: "Appareil non approuvé." });
  }
  try {
    const id = await createSession({ number: null, mode: "qr", deviceKey });
    res.json({ id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/status/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ status: "expired" });
  res.json({
    status: s.status,
    code: s.code,
    qr: s.qr,
    sessionId: s.sessionId,
    error: s.error,
  });
});

app.post("/api/close/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (s && s.status !== "connected") cleanup(req.params.id);
  res.json({ ok: true });
});

app.get("/health", (_req, res) => res.send("ok"));

app.listen(PORT, () => {
  console.log("B2K BOT en ligne sur le port " + PORT);
  startTelegramPoller();
  restoreSession().catch((e) => console.error("[restore]", e.message));
});
