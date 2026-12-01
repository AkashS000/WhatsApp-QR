const { Client, LocalAuth } = require('whatsapp-web.js');

const FIREBASE_DB_URL = "https://cafe-be13a-default-rtdb.firebaseio.com";
const FIREBASE_API_KEY = "AIzaSyCnxPHJw5pdL7NxqO3T9Roj6rgYnFuwfQg";

const fbUrl = (path) => `${FIREBASE_DB_URL}/${path}.json?auth=${FIREBASE_API_KEY}`;

const client = new Client({
  authStrategy: new LocalAuth({ clientId: "roast-crumb-pos" }),
  puppeteer: {
    headless: true,
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  }
});

client.on('qr', async (qr) => {
  console.log('📲 New QR generated -> Website POS Dashboard par dikh raha hai!');
  await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ online: false, qrCode: qr, lastSeen: Date.now() })
  });
});

client.on('ready', async () => {
  console.log('✅ WhatsApp Linked-Device Bridge Connected!');
  await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      online: true,
      qrCode: '',
      phoneNumber: client.info?.wid?.user || 'Linked',
      lastSeen: Date.now()
    })
  });
  startPollingQueue();
});

// Listen for Customer WhatsApp Star Replies (e.g., "5" or "4 Amazing coffee!")
client.on('message', async (msg) => {
  try {
    if (msg.fromMe || !msg.from.endsWith('@c.us')) return;
    const senderPhone = msg.from.replace('@c.us', '');
    const body = (msg.body || '').trim();

    // Match 1-5 star rating at start of reply
    const match = body.match(/^([1-5])(?:\s*(?:star|stars|★|⭐)?\s*(.*))?$/i);
    if (!match) return;

    const rating = parseInt(match[1], 10);
    const comment = (match[2] || '').trim();

    // Find latest sent bill for this customer's phone number
    const qRes = await fetch(fbUrl('cafe_pos/whatsapp_queue'));
    const queue = await qRes.json();
    if (!queue) return;

    const matchingJobs = Object.values(queue)
      .filter(j => j && j.phone === senderPhone && j.billId)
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
      rating: rating,
      comment: comment,
      source: 'WhatsApp Reply',
      createdAt: Date.now()
    };

    await fetch(fbUrl(`cafe_pos/feedbacks/${latestJob.billId}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fbPayload)
    });

    await msg.reply(`🙏 Thank you for rating us *${'⭐'.repeat(rating)}* (${rating}/5)! Your feedback for Bill *${latestJob.billCode}* has been recorded.`);
    console.log(`⭐ Saved ${rating}-star WhatsApp feedback from +${senderPhone} for Bill ${latestJob.billCode}`);
  } catch (err) {
    console.error('Feedback listener error:', err.message);
  }
});

async function startPollingQueue() {
  setInterval(async () => {
    try {
      await fetch(fbUrl('cafe_pos/whatsapp_bridge_status'), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ online: true, lastSeen: Date.now() })
      });

      const res = await fetch(fbUrl('cafe_pos/whatsapp_queue'));
      const queue = await res.json();
      if (!queue) return;

      for (const [jobId, job] of Object.entries(queue)) {
        if (!job || job.status !== 'pending' || !job.phone || !job.message) continue;

        const chatId = `${job.phone}@c.us`;
        const isRegistered = await client.isRegisteredUser(chatId);

        if (isRegistered) {
          await client.sendMessage(chatId, job.message);
          console.log(`📤 Sent E-Bill & Feedback Link (${job.billCode}) to +${job.phone}`);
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
    } catch (err) {
      console.error('Sync loop error:', err.message);
    }
  }, 3000);
}

client.initialize();
