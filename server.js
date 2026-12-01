const express = require('express');
const { Client, LocalAuth } = require('whatsapp-web.js');

const app = express();
const PORT = process.env.PORT || 3000;

// आपका Firebase Realtime Database URL और API Key
const FIREBASE_DB_URL = process.env.FIREBASE_DB_URL || "https://cafe-be13a-default-rtdb.firebaseio.com";
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyCnxPHJw5pdL7NxqO3T9Roj6rgYnFuwfQg";
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL || "https://cafe-qr-c27v.onrender.com";

let bridgeState = {
  online: false,
  qrCode: "",
  phoneNumber: "",
  lastSeen: Date.now()
};

function fbUrl(path) {
  return `${FIREBASE_DB_URL.replace(/\/$/, '')}/${path}.json?auth=${FIREBASE_API_KEY}`;
}

async function fbGet(path) {
  try {
    const res = await fetch(fbUrl(path));
    return res.ok ? await res.json() : null;
  } catch (err) {
    return null;
  }
}

async function fbPut(path, data) {
  try {
    await fetch(fbUrl(path), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
  } catch (err) {
    console.error("Firebase PUT Error:", err.message);
  }
}

async function fbPatch(path, data) {
  try {
    await fetch(fbUrl(path), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
  } catch (err) {
    console.error("Firebase PATCH Error:", err.message);
  }
}

// Render पर Linux Sandbox एरर से बचने के लिए ज़रूरी Puppeteer Flags
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: './.wwebjs_auth' }),
  puppeteer: {
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--single-process',
      '--disable-gpu'
    ]
  }
});

// 1. QR Code जेनरेट होने पर सीधे वेबसाइट के Admin Panel में भेजें
client.on('qr', async (qr) => {
  console.log("New WhatsApp QR Code generated. Syncing to website...");
  bridgeState = {
    online: false,
    qrCode: qr,
    phoneNumber: "",
    lastSeen: Date.now()
  };
  await fbPut('cafe_pos/whatsapp_bridge_status', bridgeState);
});

// 2. WhatsApp लिंक हो जाने पर वेबसाइट पर "Connected" स्टेटस दिखाएं
client.on('ready', async () => {
  const connectedPhone = client.info && client.info.wid ? client.info.wid.user : "Linked";
  console.log(`WhatsApp Connected Successfully: +${connectedPhone}`);
  bridgeState = {
    online: true,
    qrCode: "",
    phoneNumber: connectedPhone,
    lastSeen: Date.now()
  };
  await fbPut('cafe_pos/whatsapp_bridge_status', bridgeState);
});

client.on('disconnected', async (reason) => {
  console.log("WhatsApp Disconnected:", reason);
  bridgeState = {
    online: false,
    qrCode: "",
    phoneNumber: "",
    lastSeen: Date.now()
  };
  await fbPut('cafe_pos/whatsapp_bridge_status', bridgeState);
  client.initialize();
});

// 3. कस्टमर के WhatsApp से भेजे गए 1-5 स्टार (★) रेटिंग रिप्लाई को कैप्चर करें
client.on('message', async (msg) => {
  try {
    if (msg.fromMe || msg.from.includes('@g.us')) return;
    const text = (msg.body || '').trim();
    const starMatch = text.match(/^([1-5])(?:\s*(?:star|stars|★|⭐|\*))?\s*(.*)$/i);
    if (!starMatch) return;

    const rating = parseInt(starMatch[1], 10);
    const extraComment = (starMatch[2] || '').trim();
    const senderDigits = msg.from.replace(/\D/g, '').slice(-10);
    if (senderDigits.length < 10) return;

    const bills = await fbGet('cafe_pos/bills');
    if (!bills) return;

    // कस्टमर का सबसे लेटेस्ट बिल ढूंढें
    const matchedBills = Object.values(bills)
      .filter(b => String(b.customerWhatsapp || '').replace(/\D/g, '').endsWith(senderDigits))
      .sort((a, z) => (z.updatedAt || z.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    if (matchedBills.length === 0) return;
    const latestBill = matchedBills[0];

    const feedbackPayload = {
      id: latestBill.id,
      billCode: latestBill.code,
      tableLabel: latestBill.tableLabel,
      customerName: latestBill.customerName || 'Guest',
      customerWhatsapp: senderDigits,
      amount: latestBill.total || 0,
      rating: rating,
      comment: extraComment,
      source: 'WhatsApp Reply',
      createdAt: Date.now()
    };

    await fbPut(`cafe_pos/feedbacks/${latestBill.id}`, feedbackPayload);
    await msg.reply(`⭐ Thank you ${latestBill.customerName || 'Guest'}! We received your *${rating}-Star* rating for Bill *${latestBill.code}*.`);
    console.log(`Captured ${rating}-star feedback from +${senderDigits} for Bill ${latestBill.code}`);
  } catch (err) {
    console.error("Feedback Capture Error:", err.message);
  }
});

// 4. वेबसाइट से आने वाले E-Bill मैसेज को हर 3 सेकंड में चेक कर भेजें
async function processWhatsAppQueue() {
  try {
    if (bridgeState.online) {
      bridgeState.lastSeen = Date.now();
      await fbPatch('cafe_pos/whatsapp_bridge_status', {
        online: true,
        phoneNumber: bridgeState.phoneNumber,
        lastSeen: bridgeState.lastSeen
      });

      const queue = await fbGet('cafe_pos/whatsapp_queue');
      if (queue) {
        const pendingJobs = Object.values(queue).filter(j => j && j.status === 'pending');
        for (const job of pendingJobs) {
          // लॉक लगाएं ताकि दो बार मैसेज न जाए
          await fbPatch(`cafe_pos/whatsapp_queue/${job.id}`, { status: 'sending' });

          const cleanPhone = String(job.phone || '').replace(/\D/g, '');
          const finalNumber = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
          const chatId = `${finalNumber}@c.us`;

          await client.sendMessage(chatId, job.message);
          await fbPatch(`cafe_pos/whatsapp_queue/${job.id}`, {
            status: 'sent',
            sentAt: Date.now()
          });
          console.log(`E-Bill sent to +${finalNumber} (${job.billCode})`);
        }
      }
    }
  } catch (err) {
    console.error("Queue Polling Error:", err.message);
  } finally {
    setTimeout(processWhatsAppQueue, 3000);
  }
}

// Express Health & Status Routes (Render के लिए ज़रूरी)
app.get('/', (req, res) => {
  res.json({
    service: "Roast & Crumb WhatsApp Bridge",
    online: bridgeState.online,
    phoneNumber: bridgeState.phoneNumber || null,
    hasQr: Boolean(bridgeState.qrCode),
    lastSeen: new Date(bridgeState.lastSeen).toISOString()
  });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

// Render Free Instance को स्लीप होने से रोकने के लिए Self-Ping (हर 10 मिनट में)
setInterval(() => {
  if (RENDER_EXTERNAL_URL) {
    fetch(`${RENDER_EXTERNAL_URL}/health`).catch(() => {});
  }
}, 10 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  client.initialize();
  processWhatsAppQueue();
});
