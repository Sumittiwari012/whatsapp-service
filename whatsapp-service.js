require('dotenv').config();
// ── Baileys 7.0.0-rc13 fix: WhatsApp rejects fresh pairings (405) when the client says it is Platform.WEB. ──
// Patched here at startup so it works even if the host skips npm "postinstall" or reuses an old node_modules.
(function patchBaileysPlatform() {
  try {
    const f = require('path').join(__dirname, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils', 'validate-connection.js');
    const src = require('fs').readFileSync(f, 'utf8');
    if (src.includes('Platform.WEB,')) {
      require('fs').writeFileSync(f, src.replace('Platform.WEB,', 'Platform.MACOS,'));
      console.log('Baileys patched: Platform.WEB -> Platform.MACOS');
    } else if (src.includes('Platform.MACOS,')) {
      console.log('Baileys platform patch already applied');
    } else {
      console.warn('Baileys platform patch: expected line not found (different Baileys version?)');
    }
  } catch (e) {
    console.warn('Baileys platform patch could not be applied:', e.message);
  }
})();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const pino = require('pino');

const app = express();
app.use(cors());
app.use(express.json());

// Files are received in-memory (as a Buffer) rather than saved to disk.
const upload = multer({ storage: multer.memoryStorage() });

const PORT = process.env.PORT || 4001;
const AUTH_FOLDER = 'auth_info';

let sock = null;
let latestQr = null;
let isReady = false;
let isStarting = false;

async function startSock() {
  if (isStarting) {
    console.log('startSock() already in progress — skipping duplicate call');
    return;
  }
  isStarting = true;
  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
    // fetchLatestBaileysVersion() can return a stale build that WhatsApp rejects (405), so never go below this one.
    const MIN_WA_VERSION = [2, 3000, 1044015310];
    let version = MIN_WA_VERSION;
    try {
      const latest = (await fetchLatestBaileysVersion()).version;
      const newer = latest[0] > MIN_WA_VERSION[0] ||
        (latest[0] === MIN_WA_VERSION[0] && (latest[1] > MIN_WA_VERSION[1] ||
        (latest[1] === MIN_WA_VERSION[1] && latest[2] > MIN_WA_VERSION[2])));
      if (newer) version = latest;
    } catch (e) {
      console.warn('fetchLatestBaileysVersion failed, using pinned version:', e.message);
    }
    console.log('Using Baileys/WA version:', version);

    const logger = pino({ level: 'silent' });

    sock = makeWASocket({
      // keys are cached in memory so they are not re-read from disk on every send
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      version,
      logger,
      printQRInTerminal: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQr = await qrcode.toDataURL(qr);
        isReady = false;
        console.log('New QR generated — waiting for scan via UI');
      }

      if (connection === 'open') {
        isReady = true;
        latestQr = null;
        console.log('✅ WhatsApp connected');
      }

      if (connection === 'close') {
        isReady = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log('Connection closed. Status code:', statusCode, 'Reconnecting:', shouldReconnect);
        isStarting = false;
        // wait before retrying so a failing connection is not hammered several times a second
        if (shouldReconnect) setTimeout(startSock, 5000);
      }
    });
  } catch (err) {
    console.error('startSock() failed:', err);
    isStarting = false;
  } finally {
    // Safety net in case no connection.update event ever fires to reset the flag.
    setTimeout(() => { isStarting = false; }, 30000);
  }
}

startSock();

function toJid(phoneNumber) {
  let number = String(phoneNumber).replace(/\D/g, '');
  if (number.length === 10) number = '91' + number; // default India code if missing
  return `${number}@s.whatsapp.net`;
}

// ── Serve the QR / test page from this same server (the page is in the docs folder) ──
app.get('/', (req, res) => {
  res.sendFile(require('path').join(__dirname, 'docs', 'index.html'));
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', ready: isReady });
});

app.get('/qr-status', (req, res) => {
  res.json({ ready: isReady, qr: isReady ? null : latestQr });
});

// ── Disconnect WhatsApp and remove the local auth_info folder ──
app.post('/logout', async (req, res) => {
  try {
    try {
      await sock.logout();
    } catch (logoutErr) {
      // logout() can throw if the socket is already in a bad state — that's fine,
      // we still want to clear local creds and restart below.
      console.warn('sock.logout() error (continuing anyway):', logoutErr.message);
    }
    isReady = false;

    // Remove the auth_info folder from disk so old/invalid creds can't be reused —
    // without this, Baileys tries to reconnect with stale creds instead of
    // generating a fresh QR code.
    await fs.promises.rm(AUTH_FOLDER, { recursive: true, force: true });
    console.log('auth_info folder removed');

    res.json({ success: true, message: 'WhatsApp disconnected and auth_info removed. Scan a new QR code to reconnect.' });
    startSock();
  } catch (err) {
    console.error('Logout failed:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Check whether a number is registered on WhatsApp (sends nothing) ──
// Body: { phoneNumber }  ->  { exists: true|false }
// 503 when the session is down, so callers can tell "couldn't check" apart from "not on WhatsApp".
app.post('/check-number', async (req, res) => {
  const { phoneNumber } = req.body;

  if (!isReady) {
    return res.status(503).json({ success: false, message: 'WhatsApp not connected yet' });
  }
  if (!phoneNumber) {
    return res.status(400).json({ success: false, message: 'phoneNumber is required' });
  }

  try {
    const [check] = (await sock.onWhatsApp(toJid(phoneNumber))) || [];
    res.json({ exists: !!check?.exists });
  } catch (err) {
    console.error('Check failed:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Send a text-only message — just phoneNumber + message, no API key required ──
// No registration check here (faster). Use /check-number if you need to verify a number.
app.post('/send-text', async (req, res) => {
  const { phoneNumber, message } = req.body;

  if (!isReady) {
    return res.status(503).json({ success: false, message: 'WhatsApp not connected yet' });
  }
  if (!phoneNumber || !message) {
    return res.status(400).json({ success: false, message: 'phoneNumber and message are required' });
  }

  const jid = toJid(phoneNumber);

  try {
    console.time(`send ${jid}`);
    await sock.sendMessage(jid, { text: message });
    console.timeEnd(`send ${jid}`);
    res.json({ success: true, message: 'Text sent successfully' });
  } catch (err) {
    console.error('Send failed:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Send the invoice PDF as an actual file attachment (uploaded directly, no URL) ──
app.post('/send-invoice', upload.single('invoicePdf'), async (req, res) => {
  const { phoneNumber, invoiceNumber, customerName } = req.body;
  const file = req.file;

  if (!isReady) {
    return res.status(503).json({ success: false, message: 'WhatsApp not connected yet' });
  }
  if (!phoneNumber || !file) {
    return res.status(400).json({ success: false, message: 'phoneNumber and invoicePdf file are required' });
  }

  const jid = toJid(phoneNumber);
  const fileName = `Invoice_${invoiceNumber || 'bill'}.pdf`;
  const caption = `Hi Customer, here's your invoice #${invoiceNumber || ''}. Thank you for your purchase!.Shop again at GripStyle.`;

  try {
    const [check] = await sock.onWhatsApp(jid);
    if (!check?.exists) {
      return res.status(400).json({ success: false, message: 'This number is not registered on WhatsApp' });
    }

    await sock.sendMessage(jid, {
      document: file.buffer, // the actual uploaded PDF bytes, no URL fetch involved
      mimetype: 'application/pdf',
      fileName,
      caption
    });

    res.json({ success: true, message: 'Invoice file sent successfully' });
  } catch (err) {
    console.error('Send failed:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Send an image from a link, with an optional caption ──
// Body: { phoneNumber, imageUrl, caption }  ->  sends the image with the caption under it.
app.post('/send-image', async (req, res) => {
  const { phoneNumber, imageUrl, caption } = req.body;

  if (!isReady) {
    return res.status(503).json({ success: false, message: 'WhatsApp not connected yet' });
  }
  if (!phoneNumber || !imageUrl) {
    return res.status(400).json({ success: false, message: 'phoneNumber and imageUrl are required' });
  }
  if (!/^https?:\/\//i.test(String(imageUrl))) {
    return res.status(400).json({ success: false, message: 'imageUrl must start with http:// or https://' });
  }

  const jid = toJid(phoneNumber);

  try {
    const [check] = await sock.onWhatsApp(jid);
    if (!check?.exists) {
      return res.status(400).json({ success: false, message: 'This number is not registered on WhatsApp' });
    }

    // Baileys downloads the image from the link itself.
    await sock.sendMessage(jid, {
      image: { url: String(imageUrl) },
      caption: caption ? String(caption) : undefined
    });

    res.json({ success: true, message: 'Image sent successfully' });
  } catch (err) {
    console.error('Send image failed:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`WhatsApp invoice service (Baileys) running on port ${PORT}`);
});