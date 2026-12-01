const express = require('express');
const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const PORT = process.env.PORT || 3000;
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || 'https://cafe-default-rtdb.firebaseio.com').replace(/\/$/, '');
const FIREBASE_DB_AUTH = process.env.FIREBASE_DB_AUTH || 'G5uy6zH9h759v8v9v8v9v8v9v8v9v8v9';

function fbUrl(dbPath) {
  return `${FIREBASE_DB_URL}/${dbPath}.json${FIREBASE_DB_AUTH ? `?auth=${FIREBASE_DB_AUTH}` : ''}`;
}

let bridgeState = {
  online: false,
  qrCode: '',
  phoneNumber: '',
  lastSeen: Date.now(),
  statusText: 'Starting WhatsApp engine...'
};

let isPollingQueue = false;

function resolveChromePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  if (process.platform !== 'win32') return undefined;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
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
  const execPath = resolveChromePath();
  const puppeteerConfig = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--single-process',
      '--disable-gpu',
      '--disable-extensions'
    ]
  };

  if (execPath) {
    puppeteerConfig.executablePath = execPath;
  }

  return new Client({
    authStrategy: new LocalAuth({ clientId: 'roast-crumb-pos' }),
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    puppeteer: puppeteerConfig
  });
}

let client = createWhatsAppClient();

function bindClientEvents(waClient) {
  waClient.on('qr', async (qr) => {
    console.log('Fresh WhatsApp QR generated -> Synced to Website POS Dashboard!');
    await publishBridgeStatus({
      online: false,
      qrCode: qr,
      statusText: 'QR Ready - Scan via WhatsApp Linked Devices'
    });
  });

  waClient.on('authenticated', async () => {
    console.log('WhatsApp QR Scanned & Authenticated!');
    await publishBridgeStatus({
      online: false,
      qrCode: '',
      statusText: 'Authenticated! Loading chats...'
    });
  });

  waClient.on('auth_failure', async (msg) => {
    console.error('Auth Failure:', msg);
    await publishBridgeStatus({
      online: false,
      qrCode: '',
      statusText: 'Auth Failed - Click Reset QR on POS'
    });
  });

  waClient.on('ready', async () => {
    const info = waClient.info;
    const phone = info?.wid?.user || '';
    console.log(`WhatsApp Linked-Device Bridge Connected (+${phone})!`);
    await publishBridgeStatus({
      online: true,
      qrCode: '',
      phoneNumber: phone,
      statusText: `Connected (+${phone})`
    });

    if (!isPollingQueue) {
      isPollingQueue = true;
      pollFirebaseQueueLoop();
    }
  });

  waClient.on('disconnected', async (reason) => {
    console.log('WhatsApp disconnected:', reason);
    await publishBridgeStatus({
      online: false,
      qrCode: '',
      statusText: 'Disconnected - Reconnecting...'
    });
  });

  waClient.on('message', async (msg) => {
    try {
      const body = (msg.body || '').trim();
      const ratingMatch = body.match(/^([1-5])(?:\s*star|\s*★)?$/i);
      if (!ratingMatch) return;

      const rating = parseInt(ratingMatch[1], 10);
      const comment = body.slice(ratingMatch[0].length).trim();

      const qRes = await fetch(fbUrl('cafe_pos/whatsapp_queue'));
      const queue = await qRes.json();
      if (!queue) return;

      const matchingJob = Object.values(queue)
        .filter((j) => normalizePhone(j.phone) === normalizePhone(msg.from.replace('@c.us', '')))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];

      if (!matchingJob || matchingJob.length === 0) return;

      const fbId = `FB-${Date.now()}`;
      const billId = matchingJob.billId || 'POS-ORDER';
      const payload = {
        id: fbId,
        billId: billId,
        customerName: matchingJob.customerName || 'Guest',
        tableLabel: matchingJob.tableLabel || 'Table',
        phone: matchingJob.phone || '',
        rating: rating,
        comment: comment || `${rating} Star WhatsApp Rating`,
        amount: matchingJob.total || 0,
        items: [],
        source: 'WhatsApp Reply',
        createdAt: Date.now()
      };

      await fetch(fbUrl(`cafe_pos/feedbacks/${fbId}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      await msg.reply(`Thank you for rating us ${rating} ★! Your feedback for Bill #${billId} has been recorded.`);
    } catch (err) {
      console.error('Feedback listener error:', err.message);
    }
  });
}

async function resetWhatsAppSession() {
  try {
    await client.destroy();
  } catch (e) {}

  const authPath = path.join(__dirname, '.wwebjs_auth');
  try {
    fs.rmSync(authPath, { recursive: true, force: true });
  } catch (e) {}

  await publishBridgeStatus({
    online: false,
    qrCode: '',
    phoneNumber: '',
    statusText: 'Generating fresh QR code...'
  });

  client = createWhatsAppClient();
  bindClientEvents(client);
  client.initialize();
}

async function pollFirebaseQueueLoop() {
  try {
    const statusRes = await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'));
    const statusData = await statusRes.json();
    if (statusData && statusData.resetRequested) {
      await resetWhatsAppSession();
      return;
    }

    const res = await fetch(fbUrl('cafe_pos/whatsapp_queue'));
    const queue = await res.json();

    if (queue) {
      const pendingJobs = Object.entries(queue).filter(
        ([, job]) => job && job.status === 'pending' && job.phone && job.message
      );

      for (const [jobId, job] of pendingJobs) {
        const cleanPhone = normalizePhone(job.phone);
        const numberId = await client.getNumberId(cleanPhone);

        if (!numberId) {
          console.log(`Invalid WhatsApp number: ${cleanPhone}`);
          await fetch(fbUrl(`cafe_pos/whatsapp_queue/${jobId}`), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'invalid_number', sentAt: Date.now() })
          });
          continue;
        }

        await client.sendMessage(numberId._serialized, job.message);
        console.log(`E-Bill sent to +${cleanPhone} (Bill #${job.billId || jobId})`);

        await fetch(fbUrl(`cafe_pos/whatsapp_queue/${jobId}`), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'sent', sentAt: Date.now() })
        });
      }
    }
  } catch (err) {
    console.error('Queue loop error:', err.message);
  } finally {
    setTimeout(pollFirebaseQueueLoop, 3000);
  }
}

setInterval(() => {
  if (bridgeState.online) {
    publishBridgeStatus({});
  }
}, 4000);

app.get('/', (req, res) => {
  res.json({
    service: 'Roast & Crumb WhatsApp Linked-Device Bridge',
    status: bridgeState.online ? 'ONLINE' : 'WAITING_FOR_QR',
    statusText: bridgeState.statusText,
    phoneNumber: bridgeState.phoneNumber
  });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, online: bridgeState.online });
});

app.post('/api/reset-qr', async (req, res) => {
  res.json({ ok: true, message: 'Resetting session and generating fresh QR' });
  resetWhatsAppSession();
});

app.post('/api/send-ebill', async (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone || !message) {
    return res.status(400).json({ ok: false, error: 'phone and message required' });
  }
  if (!bridgeState.online) {
    return res.status(503).json({ ok: false, error: 'WhatsApp bridge offline' });
  }

  try {
    const cleanPhone = normalizePhone(phone);
    const numberId = await client.getNumberId(cleanPhone);
    if (!numberId) {
      return res.status(404).json({ ok: false, error: 'Number not registered on WhatsApp' });
    }
    await client.sendMessage(numberId._serialized, message);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`WhatsApp Bridge listening on port ${PORT}`);
  console.log('Starting Puppeteer (headless)... Launching Chrome for WhatsApp QR...');
  bindClientEvents(client);
  client.initialize();
});
