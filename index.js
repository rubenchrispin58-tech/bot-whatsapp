import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  Browsers,
} from "@whiskeysockets/baileys";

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getMsgKey(jid, id) {
  return `${jid}:${id}`;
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

function detectMedia(msg) {
  const raw = msg?.message;
  if (!raw) return null;
  const inner = unwrapViewOnce(raw) || raw;
  if (inner.imageMessage) return "image";
  if (inner.videoMessage) return "video";
  if (inner.audioMessage) return "audio";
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

async function saveMediaBuffer(msg, prefix = "b2k") {
  const mediaType = detectMedia(msg);
  if (!mediaType) return null;

  const inner = unwrapViewOnce(msg.message) || msg.message;
  const mime =
    inner?.imageMessage?.mimetype ||
    inner?.videoMessage?.mimetype ||
    inner?.audioMessage?.mimetype ||
    "";

  const buf = await downloadMediaMessage(
    { ...msg, message: inner },
    "buffer",
    {},
    { logger, reuploadRequest: null }
  );

  const ext = getExtension(mime, mediaType);
  const fileName = `${prefix}_${Date.now()}.${ext}`;
  const fullPath = path.join(MEDIA_DIR, fileName);
  fs.writeFileSync(fullPath, buf);

  return { fullPath, fileName, buf, mime, mediaType, inner };
}

function cleanup(id) {
  const s = sessions.get(id);
  if (s) {
    s.closed = true;
    try { s.sock?.ws?.close(); } catch {}
    sessions.delete(id);
  }
  fs.rmSync(path.join(SESSIONS_DIR, id), { recursive: true, force: true });
}

function attachBotHandlers(sock) {
  const getOwnJid = () =>
    sock.user?.id ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : null;

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message) continue;
      const from = msg.key.remoteJid;
      if (!from) continue;

      const ownJid = getOwnJid();
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        "";
      const cmd = text.trim().toLowerCase();
      const mediaType = detectMedia(msg);

      // Cache pour anti-delete, .vv, .vv2 et statuts
      msgCache.set(getMsgKey(from, msg.key.id), {
        msg,
        text,
        mediaType,
        sender: msg.key.participant || from,
      });

      // Ignore le reste des traitements auto pour les statuts bruts
      if (from === "status@broadcast") continue;

      // 1. Vue unique reçue -> envoyé vers TOI-MÊME ("Vous")
      const vvInner = unwrapViewOnce(msg.message);
      if (vvInner && ownJid) {
        try {
          const saved = await saveMediaBuffer({ ...msg, message: vvInner }, "vv");
          if (saved) {
            const caption = `👁️ *B2K BOT — Vue unique*\nDe : ${msg.key.participant || from}\nFichier : ${saved.fileName}`;
            if (saved.mediaType === "image") {
              await sock.sendMessage(ownJid, { image: saved.buf, caption });
            } else if (saved.mediaType === "video") {
              await sock.sendMessage(ownJid, { video: saved.buf, caption });
            } else if (saved.mediaType === "audio") {
              await sock.sendMessage(ownJid, { audio: saved.buf, mimetype: saved.mime });
            }
          }
        } catch (err) {
          console.error("[vue-unique]", err.message);
        }
        continue;
      }

      // Helper pour récupérer le message cité (cache ou quotedMessage direct)
      const getTargetMsg = () => {
        const ctx = msg.message?.extendedTextMessage?.contextInfo;
        const quotedId = ctx?.stanzaId;
        const quotedRemote = ctx?.remoteJid || from;
        const quotedRaw = ctx?.quotedMessage;
        const cached = quotedId
          ? msgCache.get(getMsgKey(quotedRemote, quotedId))
          : null;
        return {
          quotedRemote,
          targetMsg:
            cached?.msg ||
            (quotedRaw
              ? { key: { remoteJid: quotedRemote, id: quotedId }, message: quotedRaw }
              : null),
        };
      };

      // 2. Commande .vv -> renvoie le média dans la discussion actuelle
      if (cmd === ".vv") {
        const { targetMsg } = getTargetMsg();
        if (!targetMsg?.message) {
          await sock.sendMessage(from, { text: "⚠️ Réponds à une vue unique ou un média avec .vv" });
          continue;
        }
        try {
          const saved = await saveMediaBuffer(targetMsg, "vv_cmd");
          if (!saved) {
            await sock.sendMessage(from, { text: "❌ Aucun média trouvé dans ce message." });
            continue;
          }
          if (saved.mediaType === "image") {
            await sock.sendMessage(from, { image: saved.buf, caption: "👁️ .vv" });
          } else if (saved.mediaType === "video") {
            await sock.sendMessage(from, { video: saved.buf, caption: "👁️ .vv" });
          } else if (saved.mediaType === "audio") {
            await sock.sendMessage(from, { audio: saved.buf, mimetype: saved.mime });
          }
        } catch (err) {
          console.error("[vv]", err.message);
          await sock.sendMessage(from, { text: `❌ Erreur .vv : ${err.message}` });
        }
        continue;
      }

      // 3. Commande .vv2 ou .save -> silencieux, envoie uniquement vers "Vous"
      if (cmd === ".vv2" || cmd === ".save" || cmd === ".status") {
        if (!msg.key.fromMe || !ownJid) continue;
        const { quotedRemote, targetMsg } = getTargetMsg();

        if (!targetMsg?.message) {
          await sock.sendMessage(ownJid, {
            text: `⚠️ *${cmd}* : réponds à une vue unique, une photo, une vidéo ou un statut.`,
          });
          continue;
        }

        try {
          const saved = await saveMediaBuffer(targetMsg, cmd.replace(".", ""));
          if (saved) {
            const label = quotedRemote === "status@broadcast" ? "Statut" : cmd;
            const caption = `📥 *B2K BOT — ${label}*\nSource : ${quotedRemote}\nFichier : ${saved.fileName}`;
            if (saved.mediaType === "image") {
              await sock.sendMessage(ownJid, { image: saved.buf, caption });
            } else if (saved.mediaType === "video") {
              await sock.sendMessage(ownJid, { video: saved.buf, caption });
            } else if (saved.mediaType === "audio") {
              await sock.sendMessage(ownJid, { audio: saved.buf, mimetype: saved.mime });
            }
            continue;
          }

          // Fallback relais si téléchargement direct impossible
          const inner = unwrapViewOnce(targetMsg.message) || targetMsg.message;
          if (inner?.imageMessage || inner?.videoMessage || inner?.audioMessage) {
            await sock.relayMessage(ownJid, inner, { messageId: targetMsg.key?.id });
            continue;
          }

          await sock.sendMessage(ownJid, {
            text: `⚠️ *${cmd}* : aucun média récupérable dans ce message.`,
          });
        } catch (err) {
          console.error(`[${cmd}]`, err.message);
          await sock.sendMessage(ownJid, { text: `❌ *${cmd}* erreur : ${err.message}` });
        }
        continue;
      }
    }
  });

  // 4. Anti-delete -> envoyé vers "Vous"
  sock.ev.on("messages.update", async (updates) => {
    const ownJid = getOwnJid();
    if (!ownJid) return;

    for (const item of updates) {
      const isDeleted =
        item.update?.message === null ||
        item.update?.stubType === 1 ||
        Boolean(item.update?.messageStubType);
      if (!isDeleted) continue;

      const from = item.key?.remoteJid;
      const msgId = item.key?.id;
      if (!from || !msgId || from === "status@broadcast") continue;

      const cached = msgCache.get(getMsgKey(from, msgId));
      if (!cached) {
        await sock.sendMessage(ownJid, {
          text: `🗑️ *B2K BOT — Message supprimé*\nChat : ${from}\n*(Non trouvé dans le cache)*`,
        });
        continue;
      }

      const header = `🗑️ *B2K BOT — Message supprimé*\nChat : ${from}\nAuteur : ${cached.sender}`;
      if (cached.mediaType) {
        try {
          const saved = await saveMediaBuffer(cached.msg, "deleted");
          await sock.sendMessage(ownJid, { text: `${header}\nType : ${cached.mediaType}` });
          if (saved) {
            if (saved.mediaType === "image") {
              await sock.sendMessage(ownJid, { image: saved.buf, caption: "🗑️ Média supprimé" });
            } else if (saved.mediaType === "video") {
              await sock.sendMessage(ownJid, { video: saved.buf, caption: "🗑️ Média supprimé" });
            } else if (saved.mediaType === "audio") {
              await sock.sendMessage(ownJid, { audio: saved.buf, mimetype: saved.mime });
            }
          }
        } catch (err) {
          await sock.sendMessage(ownJid, { text: `${header}\n⚠️ Erreur média : ${err.message}` });
        }
      } else {
        await sock.sendMessage(ownJid, {
          text: `${header}\nContenu : ${cached.text || "(vide)"}`,
        });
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
    browser: Browsers.ubuntu("Chrome"),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  const entry = sessions.get(id);
  if (!entry) return;
  entry.sock = sock;

  sock.ev.on("creds.update", saveCreds);
  attachBotHandlers(sock);

  let codeRequested = false;

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      if (mode === "qr") {
        entry.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        entry.status = "qr";
      } else if (!codeRequested && !sock.authState.creds.registered) {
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
      try {
        const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
        await sock.sendMessage(me, {
          text: "✅ *B2K BOT connecté.*\n\nCommandes prêtes :\n• Vue unique → auto vers Vous\n• .vv → révèle dans la discussion\n• .vv2 → révèle vers Vous (silencieux)\n• .save → enregistre un statut/média vers Vous\n• Anti-delete → auto vers Vous",
        });
      } catch {}
    }

    if (connection === "close" && !entry.closed) {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.restartRequired) {
        await sleep(500);
        startSocket(id, { number, mode }).catch(() => {});
      } else if (code === DisconnectReason.loggedOut) {
        entry.status = "error";
        entry.error = "Déconnecté par WhatsApp. Recommencez.";
      } else if (entry.status !== "connected") {
        entry.status = "error";
        entry.error = "Connexion fermée (" + (code ?? "inconnue") + "). Recommencez.";
      }
    }
  });
}

async function createSession({ number, mode }) {
  for (const existingId of sessions.keys()) {
    const s = sessions.get(existingId);
    if (s && s.status !== "connected") cleanup(existingId);
  }
  const id = crypto.randomBytes(6).toString("hex");
  sessions.set(id, { status: "starting", number, mode });
  setTimeout(() => {
    const s = sessions.get(id);
    if (s && s.status !== "connected") cleanup(id);
  }, 5 * 60 * 1000);
  await startSocket(id, { number, mode });
  return id;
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

app.post("/api/qr", async (_req, res) => {
  try {
    const id = await createSession({ number: null, mode: "qr" });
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
  cleanup(req.params.id);
  res.json({ ok: true });
});

app.get("/health", (_req, res) => res.send("ok"));

app.listen(PORT, () => console.log("B2K BOT en ligne sur le port " + PORT));
