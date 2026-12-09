// Vercel Serverless Function: /api/zoho-sync.js
// Syncs confirmed bookings and installment payments from PartyHub - SR Events to Zoho Billing (.in)

const ZOHO_ACCOUNTS_URL = 'https://accounts.zoho.in/oauth/v2/token';
const ZOHO_BILLING_BASE = 'https://www.zohoapis.in/billing/v1';

// In-memory map to avoid creating duplicate invoices on balance updates (use Firestore/KV in production)
const bookingInvoiceMap = new Map();

function normalizeIndianPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^(91|0)/, '');
  return digits.length === 10 ? digits : '';
}

async function getAccessToken() {
  const params = new URLSearchParams({
    refresh_token: process.env.ZOHO_REFRESH_TOKEN || '',
    client_id: process.env.ZOHO_CLIENT_ID || '',
    client_secret: process.env.ZOHO_CLIENT_SECRET || '',
    grant_type: 'refresh_token',
  });

  const res = await fetch(ZOHO_ACCOUNTS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Zoho OAuth failed: ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

async function zohoRequest(path, token, orgId, options = {}) {
  const res = await fetch(`${ZOHO_BILLING_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      'X-com-zoho-subscriptions-organizationid': orgId,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok || (data.code && data.code !== 0)) {
    throw new Error(`Zoho Billing API error (${path}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function findOrCreateCustomer(token, orgId, { customerName, customerPhone }) {
  const search = await zohoRequest(
    `/customers?phone_contains=${encodeURIComponent(customerPhone)}`,
    token,
    orgId
  );
  if (Array.isArray(search.customers) && search.customers.length > 0) {
    return search.customers[0].customer_id;
  }

  const created = await zohoRequest('/customers', token, orgId, {
    method: 'POST',
    body: JSON.stringify({
      display_name: `${customerName} (${customerPhone})`,
      first_name: customerName,
      phone: `+91${customerPhone}`,
      mobile: `+91${customerPhone}`,
      currency_code: 'INR',
      notes: 'Synced from PartyHub - SR Events mobile app',
    }),
  });
  return created.customer.customer_id;
}

async function recordInvoicePayment(token, orgId, { customerId, invoiceId, amount, date, method, ref }) {
  return zohoRequest('/payments', token, orgId, {
    method: 'POST',
    body: JSON.stringify({
      customer_id: customerId,
      payment_mode: method || 'UPI',
      amount: Number(amount),
      date: date || new Date().toISOString().slice(0, 10),
      reference_number: ref || 'PartyHub-App',
      invoices: [
        {
          invoice_id: invoiceId,
          amount_applied: Number(amount),
        },
      ],
    }),
  });
}

export default async function handler(req, res) {
  // CORS headers for WebIntoApp / Vercel frontend
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const orgId = process.env.ZOHO_ORG_ID;
  if (!orgId || !process.env.ZOHO_REFRESH_TOKEN) {
    return res.status(500).json({ error: 'Zoho Billing environment variables not configured.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const phone = normalizeIndianPhone(body.customerPhone);

    // Block Play Store reviewer sandbox or invalid numbers from polluting Zoho Billing
    if (!phone || phone === '9999999999') {
      return res.status(200).json({ skipped: true, reason: 'Sandbox or non-production phone' });
    }

    const bookingId = String(body.bookingId || '');
    const customerName = String(body.customerName || 'PartyHub Customer').trim();
    const items = Array.isArray(body.items) ? body.items : [];
    const totalPrice = Number(body.totalPrice) || 0;
    const paidAmount = Number(body.paidAmount) || 0;
    const paymentHistory = Array.isArray(body.paymentHistory) ? body.paymentHistory : [];

    if (!bookingId || !items.length || totalPrice <= 0) {
      return res.status(400).json({ error: 'Missing bookingId, items, or valid totalPrice' });
    }

    const token = await getAccessToken();
    const customerId = await findOrCreateCustomer(token, orgId, { customerName, customerPhone: phone });

    let invoiceId = bookingInvoiceMap.get(bookingId) || body.zohoInvoiceId || '';

    // Create invoice once when booking is first synced
    if (!invoiceId) {
      const lineItems = items.map((it) => ({
        name: String(it.title || 'Event Service'),
        description: `Event Date: ${body.date || ''} | Slot: ${body.slot || ''} (${body.exactTime || ''}) | Venue: ${body.venueAddress || body.city || ''}`,
        rate: Number(it.price) || 0,
        quantity: 1,
      }));

      const invRes = await zohoRequest('/invoices', token, orgId, {
        method: 'POST',
        body: JSON.stringify({
          customer_id: customerId,
          reference_number: bookingId,
          date: new Date().toISOString().slice(0, 10),
          due_date: body.date || new Date().toISOString().slice(0, 10),
          line_items: lineItems,
          notes: `PartyHub - SR Events | ${body.city || ''}, ${body.district || ''} | Venue: ${body.venueAddress || ''}`,
        }),
      });

      invoiceId = invRes.invoice.invoice_id;
      bookingInvoiceMap.set(bookingId, invoiceId);
    }

    // Apply latest payment installment if paidAmount > 0
    if (paidAmount > 0) {
      const latestEntry = paymentHistory[paymentHistory.length - 1] || {};
      const applyAmount = Number(latestEntry.amount) || paidAmount;

      await recordInvoicePayment(token, orgId, {
        customerId,
        invoiceId,
        amount: applyAmount,
        date: latestEntry.date,
        method: latestEntry.method,
        ref: latestEntry.ref,
      });
    }

    return res.status(200).json({
      ok: true,
      customer_id: customerId,
      invoice_id: invoiceId,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Zoho sync error' });
  }
}
