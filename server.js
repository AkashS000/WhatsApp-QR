const express = require('express');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const PDFDocument = require('pdfkit');

const app = express();
const PORT = process.env.PORT || 10000;

const FIREBASE_DB_URL = "https://cafe-be13a-default-rtdb.firebaseio.com";
const FIREBASE_API_KEY = "AIzaSyCnxPHJw5pdL7NxqO3T9Roj6rgYnFuwfQg";

function fbUrl(path) {
  return `${FIREBASE_DB_URL}/${path}.json?auth=${FIREBASE_API_KEY}`;
}

async function fbGet(path) {
  try {
    const res = await fetch(fbUrl(path));
    return res.ok ? await res.json() : null;
  } catch (e) {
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
  } catch (e) {}
}

async function fbPatch(path, data) {
  try {
    await fetch(fbUrl(path), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
  } catch (e) {}
}

let bridgeState = {
  online: false,
  qrCode: '',
  phoneNumber: '',
  statusText: 'Starting WhatsApp Engine...',
  lastSeen: Date.now()
};

async function syncBridgeStatus() {
  bridgeState.lastSeen = Date.now();
  await fbPut('cafe_pos/whatsapp_bridge_status', bridgeState);
}

// Keep heartbeat alive every 8 seconds so the website never drops the QR
setInterval(syncBridgeStatus, 8000);

function createBillPdfBase64(bill) {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: [226, 480], margin: 14 });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks).toString('base64')));

    doc.fontSize(13).font('Helvetica-Bold').text(bill.cafeName || 'Roast & Crumb Cafe', { align: 'center' });
    if (bill.cafeAddress) doc.fontSize(8).font('Helvetica').text(bill.cafeAddress, { align: 'center' });
    if (bill.gstin) doc.fontSize(8).text(`GSTIN: ${bill.gstin}`, { align: 'center' });
    doc.moveDown(0.5);

    doc.fontSize(9).font('Helvetica-Bold').text(`Bill: ${bill.code}  |  ${bill.tableLabel}`);
    doc.fontSize(8).font('Helvetica').text(`Customer: ${bill.customerName}  |  Mode: ${bill.paymentMode}`);
    doc.text('------------------------------------------');

    (bill.items || []).forEach(item => {
      doc.text(`${item.qty}x ${item.name} - Rs.${item.price * item.qty}`);
    });

    doc.text('------------------------------------------');
    doc.text(`Subtotal: Rs.${bill.subtotal}`);
    if (Number(bill.gst || 0) > 0) doc.text(`GST (${bill.gstRate || 5}%): Rs.${bill.gst}`);
    doc.fontSize(11).font('Helvetica-Bold').text(`Grand Total: Rs.${bill.total}`);
    doc.moveDown(0.5);
    doc.fontSize(8).font('Helvetica').text(bill.invoiceFooter || 'Thank you for visiting!', { align: 'center' });
    doc.end();
  });
}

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

client.on('qr', async (qr) => {
  console.log('New QR Generated for Link Device');
  bridgeState = {
    online: false,
    qrCode: qr,
    phoneNumber: '',
    statusText: 'QR Ready - Scan in Admin POS',
    lastSeen: Date.now()
  };
  await syncBridgeStatus();
});

client.on('ready', async () => {
  const wid = client.info && client.info.wid ? client.info.wid.user : '';
  console.log('WhatsApp Linked Successfully:', wid);
  bridgeState = {
    online: true,
    qrCode: '',
    phoneNumber: wid,
    statusText: 'Connected',
    lastSeen: Date.now()
  };
  await syncBridgeStatus();
});

client.on('disconnected', async (reason) => {
  console.log('WhatsApp Disconnected:', reason);
  bridgeState = {
    online: false,
    qrCode: '',
    phoneNumber: '',
    statusText: 'Disconnected - Reinitializing...',
    lastSeen: Date.now()
  };
  await syncBridgeStatus();
  client.initialize();
});

// Capture 1-5 Star Replies on WhatsApp
client.on('message', async (msg) => {
  const body = (msg.body || '').trim();
  if (/^[1-5]$/.test(body)) {
    const senderPhone = msg.from.replace('@c.us', '');
    const queue = await fbGet('cafe_pos/whatsapp_queue');
    if (!queue) return;

    const matchingJobs = Object.values(queue)
      .filter(j => j.phone === senderPhone)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    if (matchingJobs.length > 0) {
      const latest = matchingJobs[0];
      await fbPut(`cafe_pos/feedbacks/${latest.billId}`, {
        id: latest.billId,
        billCode: latest.billCode,
        tableLabel: latest.tableLabel,
        customerName: latest.customerName,
        rating: Number(body),
        comment: '',
        source: 'WhatsApp Reply',
        createdAt: Date.now()
      });
      await msg.reply(`Thank you for rating *Roast & Crumb Cafe* ${body}★!`);
    }
  }
});

// Poll WhatsApp PDF Queue every 4 seconds
setInterval(async () => {
  if (!bridgeState.online) return;
  const queue = await fbGet('cafe_pos/whatsapp_queue');
  if (!queue) return;

  for (const [jobId, job] of Object.entries(queue)) {
    if (job && job.status === 'pending' && job.phone) {
      try {
        await fbPatch(`cafe_pos/whatsapp_queue/${jobId}`, { status: 'sending' });
        const chatId = `${job.phone}@c.us`;

        if (job.sendAsPdf && job.billPayload) {
          const base64Pdf = await createBillPdfBase64(job.billPayload);
          const media = new MessageMedia('application/pdf', base64Pdf, job.pdfFileName || 'Cafe_Bill.pdf');
          await client.sendMessage(chatId, media, { caption: job.message });
        } else {
          await client.sendMessage(chatId, job.message);
        }

        await fbPatch(`cafe_pos/whatsapp_queue/${jobId}`, { status: 'sent', sentAt: Date.now() });
      } catch (err) {
        console.error('Failed to send WA message:', err);
        await fbPatch(`cafe_pos/whatsapp_queue/${jobId}`, { status: 'pending' });
      }
    }
  }
}, 4000);

// Health & Wake-Up Endpoint for Website
app.get('/', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json({ ok: true, bridge: bridgeState });
});

app.get('/reset-session', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    await client.logout();
  } catch (e) {}
  bridgeState = { online: false, qrCode: '', phoneNumber: '', statusText: 'Resetting QR...', lastSeen: Date.now() };
  await syncBridgeStatus();
  client.initialize();
  res.json({ ok: true, message: 'Session reset triggered. New QR coming shortly.' });
});

app.listen(PORT, async () => {
  console.log(`Bridge server running on port ${PORT}`);
  await syncBridgeStatus();
  client.initialize();
});
