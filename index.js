const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  jidNormalizedUser,
} = require('@whiskeysockets/baileys');
const express = require('express');
const P = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const logger = P({ level: 'silent' });
const AUTH_DIR = path.join(__dirname, 'auth_info');
const MEDIA_DIR = path.join(__dirname, 'media_saved');

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const msgCache = new Map();
let sock = null;
let latestQrDataUrl = null;
let connectionStatus = 'disconnected'; // 'disconnected' | 'qr' | 'connecting' | 'open'
let isBooting = false;

function getSelfJid() {
  if (!sock?.user?.id) return null;
  return jidNormalizedUser(sock.user.id);
}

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
  if (inner.imageMessage) return 'image';
  if (inner.videoMessage) return 'video';
  if (inner.audioMessage) return 'audio';
  return null;
}

function getExtension(mime = '', mediaType = '') {
  if (mime.includes('jpeg') || mime.includes('jpg') || mediaType === 'image') return 'jpg';
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('mp4') || mediaType === 'video') return 'mp4';
  if (mime.includes('ogg') || mime.includes('opus') || mediaType === 'audio') return 'ogg';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  return 'bin';
}

async function saveMediaBuffer(msg, prefix = 'b2k') {
  const mediaType = detectMedia(msg);
  if (!mediaType) return null;

  const inner = unwrapViewOnce(msg.message) || msg.message;
  const mime =
    inner?.imageMessage?.mimetype ||
    inner?.videoMessage?.mimetype ||
    inner?.audioMessage?.mimetype ||
    '';

  const buf = await downloadMediaMessage(
    { ...msg, message: inner },
    'buffer',
    {},
    { logger, reuploadRequest: null }
  );

  const ext = getExtension(mime, mediaType);
  const fileName = `${prefix}_${Date.now()}.${ext}`;
  const fullPath = path.join(MEDIA_DIR, fileName);
  fs.writeFileSync(fullPath, buf);

  return { fullPath, fileName, buf, mime, mediaType, inner };
}

async function sendToSelf(payload) {
  const selfJid = getSelfJid();
  if (!sock || !selfJid) return false;
  await sock.sendMessage(selfJid, payload);
  return true;
}

async function initSocket(allowReconnect = true) {
  if (isBooting) return sock;
  isBooting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const instance = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ['B2K-BOT', 'Chrome', '120.0.0'],
    });

    sock = instance;
    instance.ev.on('creds.update', saveCreds);

    instance.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        connectionStatus = 'qr';
        try {
          latestQrDataUrl = await QRCode.toDataURL(qr, {
            margin: 2,
            color: { dark: '#ffffff', light: '#09090b' },
          });
        } catch {
          latestQrDataUrl = null;
        }
      }

      if (connection === 'connecting') {
        connectionStatus = 'connecting';
      }

      if (connection === 'open') {
        connectionStatus = 'open';
        latestQrDataUrl = null;
        console.log('✅ B2K BOT connecté :', getSelfJid());
      }

      if (connection === 'close') {
        connectionStatus = 'disconnected';
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        const rejected = code === 405 || code === 401;

        console.log(`⚠️ Déconnexion (code: ${code || 'inconnu'})`);

        if (loggedOut || rejected) {
          console.log('🛑 Session fermée ou rejetée (pas de boucle infinie).');
          return;
        }

        if (allowReconnect) {
          setTimeout(() => {
            initSocket(true);
          }, 4000);
        }
      }
    });

    instance.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message) continue;
        const from = msg.key.remoteJid;
        if (!from || from === 'status@broadcast') continue;

        const text =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          msg.message?.imageMessage?.caption ||
          msg.message?.videoMessage?.caption ||
          '';
        const mediaType = detectMedia(msg);

        msgCache.set(getMsgKey(from, msg.key.id), {
          msg,
          text,
          mediaType,
          sender: msg.key.participant || from,
        });

        // 1. Vue unique reçue -> envoyé directement vers TOI-MÊME ("Vous")
        const vvInner = unwrapViewOnce(msg.message);
        if (vvInner) {
          try {
            const saved = await saveMediaBuffer({ ...msg, message: vvInner }, 'vv');
            if (saved) {
              const caption = `👁️ *B2K BOT — Vue unique*\nDe : ${msg.key.participant || from}\nFichier : ${saved.fileName}`;
              if (saved.mediaType === 'image') {
                await sendToSelf({ image: saved.buf, caption });
              } else if (saved.mediaType === 'video') {
                await sendToSelf({ video: saved.buf, caption });
              } else if (saved.mediaType === 'audio') {
                await sendToSelf({ audio: saved.buf, mimetype: saved.mime });
              }
            }
          } catch (err) {
            console.error('Erreur vue unique:', err.message);
          }
          continue;
        }

        // 2. Commande .vv2 -> récupère le média cité et l'envoie vers TOI-MÊME ("Vous")
        if (text.trim().toLowerCase() === '.vv2') {
          const ctx = msg.message?.extendedTextMessage?.contextInfo;
          const quotedId = ctx?.stanzaId;
          const quoted = quotedId ? msgCache.get(getMsgKey(from, quotedId)) : null;

          if (!quoted?.msg) {
            await sendToSelf({
              text: '⚠️ *.vv2* : aucun message trouvé en cache (réponds bien à un message récent).',
            });
            continue;
          }

          try {
            const saved = await saveMediaBuffer(quoted.msg, 'vv2');
            if (!saved) {
              await sendToSelf({
                text: `⚠️ *.vv2* : le message cité ne contenait pas de média.\nTexte : ${quoted.text || '(aucun)'}`,
              });
              continue;
            }

            const caption = `📥 *B2K BOT — .vv2*\nSource : ${from}\nFichier : ${saved.fileName}`;
            if (saved.mediaType === 'image') {
              await sendToSelf({ image: saved.buf, caption });
            } else if (saved.mediaType === 'video') {
              await sendToSelf({ video: saved.buf, caption });
            } else if (saved.mediaType === 'audio') {
              await sendToSelf({ audio: saved.buf, mimetype: saved.mime });
            }
          } catch (err) {
            console.error('Erreur .vv2:', err.message);
            await sendToSelf({ text: `❌ Erreur .vv2 : ${err.message}` });
          }
        }
      }
    });

    // 3. Anti-suppression (corbeille / message supprimé) -> envoyé vers TOI-MÊME ("Vous")
    instance.ev.on('messages.update', async (updates) => {
      for (const item of updates) {
        const isDeleted =
          item.update?.message === null ||
          item.update?.stubType === 1 ||
          Boolean(item.update?.messageStubType);

        if (!isDeleted) continue;

        const from = item.key?.remoteJid;
        const msgId = item.key?.id;
        if (!from || !msgId) continue;

        const cached = msgCache.get(getMsgKey(from, msgId));

        if (!cached) {
          await sendToSelf({
            text: `🗑️ *B2K BOT — Message supprimé*\nChat : ${from}\n*(Non trouvé dans le cache)*`,
          });
          continue;
        }

        const header = `🗑️ *B2K BOT — Message supprimé*\nChat : ${from}\nAuteur : ${cached.sender}`;

        if (cached.mediaType) {
          try {
            const saved = await saveMediaBuffer(cached.msg, 'deleted');
            await sendToSelf({ text: `${header}\nType : ${cached.mediaType}` });
            if (saved) {
              if (saved.mediaType === 'image') {
                await sendToSelf({ image: saved.buf, caption: '🗑️ Média supprimé récupéré' });
              } else if (saved.mediaType === 'video') {
                await sendToSelf({ video: saved.buf, caption: '🗑️ Média supprimé récupéré' });
              } else if (saved.mediaType === 'audio') {
                await sendToSelf({ audio: saved.buf, mimetype: saved.mime });
              }
            }
          } catch (err) {
            await sendToSelf({ text: `${header}\n⚠️ Média non récupérable : ${err.message}` });
          }
        } else {
          await sendToSelf({
            text: `${header}\nContenu : ${cached.text || '(vide)'}`,
          });
        }
      }
    });

    return instance;
  } finally {
    isBooting = false;
  }
}

app.get('/api/status', (req, res) => {
  res.json({
    status: connectionStatus,
    qr: latestQrDataUrl,
    connectedUser: getSelfJid(),
  });
});

app.post('/api/pair', async (req, res) => {
  const cleanPhone = String(req.body?.phone || '').replace(/[^0-9]/g, '');
  if (cleanPhone.length < 7) {
    return res.status(400).json({ error: 'Numéro invalide. Vérifie l’indicatif et le numéro.' });
  }

  try {
    const active = await initSocket(false);
    await new Promise((r) => setTimeout(r, 2000));
    const code = await active.requestPairingCode(cleanPhone);
    return res.json({ code });
  } catch (err) {
    console.error('Erreur /api/pair:', err.message);
    return res.status(500).json({
      error: err.message || 'Impossible de générer le pairing code pour le moment.',
    });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🔥 B2K BOT actif sur le port ${PORT}`);
  initSocket(true);
});
