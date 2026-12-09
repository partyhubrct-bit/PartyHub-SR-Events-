// Vercel Serverless Function: /api/zoho-webhook.js
// Receives invoice & payment webhook events from Zoho Billing (.in)

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const expectedSecret = process.env.ZOHO_WEBHOOK_SECRET || '';
  if (expectedSecret) {
    const provided = req.headers['x-zoho-webhook-secret'] || req.query?.secret || '';
    if (provided !== expectedSecret) {
      return res.status(401).json({ error: 'Unauthorized webhook caller' });
    }
  }

  try {
    const payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const eventType = payload.event_type || payload.event || 'unknown';
    const data = payload.data || payload;
    const invoice = data.invoice || {};
    const payment = data.payment || {};

    const bookingId = invoice.reference_number || payment.reference_number || '';
    const invoiceId = invoice.invoice_id || '';
    const invoiceStatus = invoice.status || '';
    const balanceDue = typeof invoice.balance === 'number' ? invoice.balance : null;
    const paidAmount = typeof payment.amount === 'number' ? payment.amount : null;

    // Persist to Firestore / database here when connected
    console.log('[Zoho Webhook]', {
      eventType,
      bookingId,
      invoiceId,
      invoiceStatus,
      balanceDue,
      paidAmount,
    });

    return res.status(200).json({
      received: true,
      eventType,
      bookingId,
      invoiceId,
      invoiceStatus,
      balanceDue,
      paidAmount,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Invalid webhook payload' });
  }
}
