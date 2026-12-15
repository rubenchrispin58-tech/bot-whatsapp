const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const express = require('express');
const P = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.status(200).send('Bot WhatsApp actif');
});

app.listen(PORT, () => {
  console.log(`🌐 Serveur HTTP actif sur le port ${PORT}`);
});

const logger = P({ level: 'silent' });
const AUTH_DIR = path.join(__dirname, 'auth_info');
const MEDIA_DIR = path.join(__dirname, 'media_saved');
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/[^0-9]/g, '');

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const msgCache = new Map();

function getMsgKey(jid, id) {
  return `${jid}:${id}`;
}

function detectMedia(msg) {
  const m = msg?.message;
  if (!m) return null;
  if (m.imageMessage) return 'image';
  if (m.videoMessage) return 'video';
  if (m.audioMessage) return 'audio';

  const vv =
    m.viewOnceMessage?.message ||
    m.viewOnceMessageV2?.message ||
    m.viewOnceMessageV2Extension?.message;
  if (vv?.imageMessage) return 'image';
  if (vv?.videoMessage) return 'video';
  if (vv?.audioMessage) return 'audio';
  return null;
}

function getExtension(mime = '', mediaType = '') {
  if (mime.includes('jpeg') || mime.includes('jpg') || mediaType === 'image') return 'jpg';
  if (mime.includes('png')) return 'png';
  if (mime.includes('mp4') || mediaType === 'video') return 'mp4';
  if (mime.includes('ogg') || mime.includes('opus') || mediaType === 'audio') return 'ogg';
  return 'bin';
}

async function saveMedia(msg, prefix = 'media') {
  const mediaType = detectMedia(msg);
  if (!mediaType) return null;

  const inner =
    msg.message?.viewOnceMessage?.message ||
    msg.message?.viewOnceMessageV2?.message ||
    msg.message?.viewOnceMessageV2Extension?.message ||
    msg.message;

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
  return fullPath;
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  if (PHONE_NUMBER && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PHONE_NUMBER);
        console.log(`🔑 Pairing code pour +${PHONE_NUMBER} : ${code}`);
      } catch (err) {
        console.error('Erreur pairing code:', err.message);
      }
    }, 3000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !PHONE_NUMBER) {
      console.log('📱 Scanne ce QR code dans WhatsApp :');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.log('✅ Bot WhatsApp connecté !');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`⚠️ Déconnexion (code: ${statusCode}). Reconnexion: ${shouldReconnect}`);
      if (shouldReconnect) {
        startBot();
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;
      const from = msg.key.remoteJid;
      if (!from) continue;

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';
      const mediaType = detectMedia(msg);

      msgCache.set(getMsgKey(from, msg.key.id), {
        msg,
        text,
        mediaType,
      });

      // Vue unique reçue
      const vvMsg =
        msg.message?.viewOnceMessage?.message ||
        msg.message?.viewOnceMessageV2?.message ||
        msg.message?.viewOnceMessageV2Extension?.message;

      if (vvMsg) {
        try {
          const inner = { ...msg, message: vvMsg };
          const saved = await saveMedia(inner, 'vv');
          if (saved) {
            console.log(`👁️ Vue unique sauvegardée : ${saved}`);
            await sock.sendMessage(from, {
              text: `👁️ Vue unique sauvegardée : ${path.basename(saved)}`,
            });
          }
        } catch (e) {
          console.error('Erreur sauvegarde vue unique:', e.message);
        }
        continue;
      }

      // Commande .vv2
      if (text.trim() === '.vv2') {
        const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
        const quotedId = ctxInfo?.stanzaId;
        const quoted = quotedId ? msgCache.get(getMsgKey(from, quotedId)) : null;

        if (quoted?.msg) {
          const qMsg = quoted.msg;
          const qVV =
            qMsg.message?.viewOnceMessage?.message ||
            qMsg.message?.viewOnceMessageV2?.message ||
            qMsg.message?.viewOnceMessageV2Extension?.message ||
            qMsg.message;

          try {
            const inner = { ...qMsg, message: qVV };
            const saved = await saveMedia(inner, 'vv2');
            if (saved) {
              await sock.sendMessage(from, {
                text: `📥 Média .vv2 sauvegardé : ${path.basename(saved)}`,
              });

              const mime =
                qVV?.imageMessage?.mimetype ||
                qVV?.videoMessage?.mimetype ||
                qVV?.audioMessage?.mimetype ||
                '';
              const buf = fs.readFileSync(saved);

              if (mime.includes('image')) {
                await sock.sendMessage(from, { image: buf, caption: '.vv2 📸' });
              } else if (mime.includes('video')) {
                await sock.sendMessage(from, { video: buf, caption: '.vv2 🎥' });
              } else if (mime.includes('audio')) {
                await sock.sendMessage(from, { audio: buf, mimetype: mime });
              }
            } else {
              await sock.sendMessage(from, { text: '❌ Impossible de récupérer le média' });
            }
          } catch (e) {
            console.error('Erreur .vv2:', e.message);
            await sock.sendMessage(from, { text: '❌ Erreur lors de la récupération du média' });
          }
        } else {
          await sock.sendMessage(from, {
            text: '❌ Réponds à un message valide avec .vv2',
          });
        }
      }
    }
  });

  // Anti-delete
  sock.ev.on('messages.update', async (updates) => {
    for (const item of updates) {
      const isRevoked =
        item.update?.message === null ||
        item.update?.stubType === 1;
      if (!isRevoked) continue;

      const from = item.key?.remoteJid;
      const msgId = item.key?.id;
      if (!from || !msgId) continue;

      const cached = msgCache.get(getMsgKey(from, msgId));

      if (cached) {
        const label = cached.mediaType
          ? `📎 Média (${cached.mediaType})`
          : `💬 ${cached.text || '(vide)'}`;

        await sock.sendMessage(from, {
          text: `🕵️ *Anti-delete* :\n${label}`,
        });

        if (cached.mediaType) {
          try {
            const buf = await downloadMediaMessage(
              cached.msg,
              'buffer',
              {},
              { logger, reuploadRequest: null }
            );
            const mime =
              cached.msg.message?.imageMessage?.mimetype ||
              cached.msg.message?.videoMessage?.mimetype ||
              cached.msg.message?.audioMessage?.mimetype ||
              '';

            if (cached.mediaType === 'image') {
              await sock.sendMessage(from, { image: buf, caption: '🕵️ Restauré' });
            } else if (cached.mediaType === 'video') {
              await sock.sendMessage(from, { video: buf, caption: '🕵️ Restauré' });
            } else if (cached.mediaType === 'audio') {
              await sock.sendMessage(from, { audio: buf, mimetype: mime });
            }
          } catch (e) {
            console.error('Anti-delete media err:', e.message);
          }
        }
      } else {
        await sock.sendMessage(from, {
          text: '🕵️ Message supprimé (non trouvé dans le cache)',
        });
      }
    }
  });

  // Présence "available"
  setInterval(async () => {
    try {
      await sock.sendPresenceUpdate('available');
    } catch {}
  }, 25_000);

  return sock;
}

startBot();
