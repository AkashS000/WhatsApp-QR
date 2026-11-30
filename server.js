const express = require('express');
const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const PORT = process.env.PORT || 3000;
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || "https://cafe-be13a-default-rtdb.firebaseio.com").replace(/\/$/, "");
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyCnxPHJw5pdL7NxqO3T9Roj6rgYnFuwfQg";

const fbUrl = (dbPath) => `${FIREBASE_DB_URL}/${dbPath}.json?auth=${FIREBASE_API_KEY}`;

let bridgeState = {
  online: false,
  qrCode: '',
  phoneNumber: '',
  lastSeen: Date.now(),
  statusText: 'Starting WhatsApp engine...'
};

let isPollingActive = false;

function resolveChromeExecutable() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  if (process.platform === 'win32') {
    const winPaths = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    ];
    for (const p of winPaths) {
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

async function publishBridgeStatus(patch) {
  bridgeState = { ...bridgeState, ...patch, lastSeen: Date.now() };
  try {
    await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bridgeState)
    });
  } catch (e) {
    console.error('Firebase status sync error:', e.message);
  }
}

function createWhatsAppClient() {
  return new Client({
    authStrategy: new LocalAuth({ clientId: "roast-crumb-pos" }),
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    puppeteer: {
      headless: true,
      executablePath: resolveChromeExecutable(),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
        '--disable-extensions'
      ]
    }
  });
}

let client = createWhatsAppClient();

function bindClientEvents(waClient) {
  waClient.on('qr', async (qr) => {
    console.log('📲 Fresh WhatsApp QR generated -> Synced to Website POS Dashboard!');
    await publishBridgeStatus({
      online: false,
      qrCode: qr,
      phoneNumber: '',
      statusText: 'QR Ready — Scan via WhatsApp Linked Devices'
    });
  });

  waClient.on('authenticated', async () => {
    console.log('🔐 WhatsApp QR Scanned & Authenticated!');
    await publishBridgeStatus({
      online: false,
      qrCode: '',
      statusText: 'Authenticated! Loading chats...'
    });
  });

  waClient.on('auth_failure', async (msg) => {
    console.error('❌ Auth failure:', msg);
    await publishBridgeStatus({
      online: false,
      qrCode: '',
      statusText: 'Auth failed — Click Reset QR on POS'
    });
  });

  waClient.on('ready', async () => {
    const phone = waClient.info?.wid?.user || 'Linked';
    console.log(`✅ WhatsApp Linked-Device Bridge Connected (+${phone})!`);
    await publishBridgeStatus({
      online: true,
      qrCode: '',
      phoneNumber: phone,
      statusText: `Connected (+${phone})`
    });
    if (!isPollingActive) {
      isPollingActive = true;
      pollQueueSequentially();
    }
  });

  waClient.on('disconnected', async (reason) => {
    console.log('⚠️ WhatsApp Disconnected:', reason);
    isPollingActive = false;
    await publishBridgeStatus({
      online: false,
      qrCode: '',
      phoneNumber: '',
      statusText: 'Disconnected — Reinitializing...'
    });
    try { await waClient.destroy(); } catch (_) {}
    setTimeout(() => {
      client = createWhatsAppClient();
      bindClientEvents(client);
      client.initialize();
    }, 3000);
  });

  waClient.on('message', async (msg) => {
    try {
      if (msg.fromMe || !msg.from.endsWith('@c.us')) return;
      const senderPhone = msg.from.replace('@c.us', '');
      const body = (msg.body || '').trim();

      const match = body.match(/^([1-5])(?:\s*(?:star|stars|★|⭐)?\s*(.*))?$/i);
      if (!match) return;

      const rating = parseInt(match[1], 10);
      const comment = (match[2] || '').trim();

      const qRes = await fetch(fbUrl('cafe_pos/whatsapp_queue'));
      const queue = await qRes.json();
      if (!queue) return;

      const matchingJobs = Object.values(queue)
        .filter(j => j && normalizePhone(j.phone) === senderPhone && j.billId)
        .sort((a, b) => (b.sentAt || b.createdAt || 0) - (a.sentAt || a.createdAt || 0));

      if (matchingJobs.length === 0) return;
      const latestJob = matchingJobs[0];

      const billRes = await fetch(fbUrl(`cafe_pos/bills/${latestJob.billId}`));
      const bill = await billRes.json();

      const fbPayload = {
        id: latestJob.billId,
        billCode: latestJob.billCode || '#0000',
        tableLabel: latestJob.tableLabel || 'Table',
        customerName: latestJob.customerName || 'Guest',
        customerWhatsapp: senderPhone,
        amount: bill?.total || 0,
        rating,
        comment,
        source: 'WhatsApp Reply',
        createdAt: Date.now()
      };

      await fetch(fbUrl(`cafe_pos/feedbacks/${latestJob.billId}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fbPayload)
      });

      await msg.reply(`🙏 Thank you for rating us *${'⭐'.repeat(rating)}* (${rating}/5)! Your feedback for Bill *${latestJob.billCode}* has been recorded.`);
    } catch (err) {
      console.error('Feedback listener error:', err.message);
    }
  });
}

async function resetWhatsAppSession() {
  console.log('🔄 Resetting WhatsApp session to generate fresh QR...');
  isPollingActive = false;
  try { await client.destroy(); } catch (_) {}

  const authDir = path.join(__dirname, '.wwebjs_auth');
  const cacheDir = path.join(__dirname, '.wwebjs_cache');
  try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch (_) {}

  await publishBridgeStatus({
    online: false,
    qrCode: '',
    phoneNumber: '',
    resetRequested: false,
    statusText: 'Generating fresh QR code...'
  });

  client = createWhatsAppClient();
  bindClientEvents(client);
  client.initialize();
}

async function pollQueueSequentially() {
  if (!isPollingActive) return;
  try {
    const statusRes = await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'));
    const remoteStatus = await statusRes.json();
    if (remoteStatus && remoteStatus.resetRequested) {
      await resetWhatsAppSession();
      return;
    }

    bridgeState.lastSeen = Date.now();
    await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ online: true, lastSeen: bridgeState.lastSeen })
    });

    const res = await fetch(fbUrl('cafe_pos/whatsapp_queue'));
    const queue = await res.json();

    if (queue) {
      for (const [jobId, job] of Object.entries(queue)) {
        if (!job || job.status !== 'pending' || !job.phone || !job.message) continue;

        await fetch(fbUrl(`cafe_pos/whatsapp_queue/${jobId}`), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'sending', lockedAt: Date.now() })
        });

        const cleanPhone = normalizePhone(job.phone);
        const chatId = `${cleanPhone}@c.us`;
        const isRegistered = await client.isRegisteredUser(chatId);

        if (isRegistered) {
          await client.sendMessage(chatId, job.message);
          console.log(`📤 Sent WhatsApp E-Bill (${job.billCode || jobId}) to +${cleanPhone}`);
          await fetch(fbUrl(`cafe_pos/whatsapp_queue/${jobId}`), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'sent', sentAt: Date.now() })
          });
        } else {
          await fetch(fbUrl(`cafe_pos/whatsapp_queue/${jobId}`), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'invalid_number', sentAt: Date.now() })
          });
        }
      }
    }
  } catch (err) {
    console.error('Sync loop error:', err.message);
  } finally {
    if (isPollingActive) setTimeout(pollQueueSequentially, 3000);
  }
}

setInterval(async () => {
  if (isPollingActive) return;
  try {
    await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastSeen: Date.now() })
    });
    const r = await fetch(fbUrl('cafe_pos/whatsapp_bridge_status/resetRequested'));
    const shouldReset = await r.json();
    if (shouldReset === true) {
      await resetWhatsAppSession();
    }
  } catch (_) {}
}, 4000);

app.get('/', (req, res) => {
  res.json({
    service: 'Roast & Crumb WhatsApp Linked-Device Bridge',
    online: bridgeState.online,
    statusText: bridgeState.statusText,
    phoneNumber: bridgeState.phoneNumber || null,
    hasPendingQr: Boolean(bridgeState.qrCode),
    lastSeen: new Date(bridgeState.lastSeen).toISOString()
  });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

app.post('/api/reset-qr', async (req, res) => {
  resetWhatsAppSession();
  res.json({ ok: true, message: 'Resetting session and generating fresh QR' });
});

app.post('/api/send-whatsapp', async (req, res) => {
  try {
    const { phone, message } = req.body || {};
    if (!phone || !message) return res.status(400).json({ ok: false, error: 'phone and message required' });
    if (!bridgeState.online) return res.status(503).json({ ok: false, error: 'WhatsApp not linked' });

    const cleanPhone = normalizePhone(phone);
    const chatId = `${cleanPhone}@c.us`;
    if (!(await client.isRegisteredUser(chatId))) {
      return res.status(404).json({ ok: false, error: 'Number not registered on WhatsApp' });
    }
    await client.sendMessage(chatId, message);
    return res.json({ ok: true, phone: cleanPhone });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, async () => {
  console.log(`🚀 WhatsApp Bridge listening on port ${PORT}`);
  await publishBridgeStatus({ online: false, statusText: 'Launching Chrome for WhatsApp QR...' });
  bindClientEvents(client);
  client.initialize();
});
