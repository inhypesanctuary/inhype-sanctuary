// NMI (Cashnet Solutions gateway) recurring subscription checkout.
// Docs: https://support.nmi.com/hc/en-gb/articles/14525725002385-API-Recurring-Payments-and-Subscriptions
//       https://docs.nmi.com/docs/quick-start-tutorial

import { POLICY_VERSION, policyPlainText } from '../../lib/policyText';
import { put } from '@vercel/blob';
import { checkBotId } from 'botid/server';

// ---------------------------------------------------------------------------
// Fraud protection (added Dec 2026 after fraudulent checkout attempts)
// 1. Vercel BotID: invisible check that the request comes from a real browser
//    on our website, not from a script. Bots are refused before we ever talk
//    to the payment gateway.
// 2. Honeypot: a hidden form field real customers never see or fill in.
// 3. Attempt limit: max 3 payment attempts per visitor (IP) and per email in
//    30 minutes. Card testers try many cards in a row; real customers don't.
//    (Kept in server memory, so it is a first line only. The Vercel Firewall
//    rate limit rule on /api/nmi-checkout is the reliable second line.)
// 4. Billing address and ZIP are required so the bank can run its address
//    check (AVS) on every card.
// ---------------------------------------------------------------------------
const ATTEMPT_WINDOW_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const attempts = new Map();

function tooManyAttempts(key) {
  const now = Date.now();
  const recent = (attempts.get(key) || []).filter(t => now - t < ATTEMPT_WINDOW_MS);
  recent.push(now);
  attempts.set(key, recent);
  if (attempts.size > 5000) attempts.clear();
  return recent.length > MAX_ATTEMPTS;
}

const BLOCKED_MESSAGE = 'We could not process this payment online. Please call us at (209) 330-0033 and we will help you.';

// Writes a durable, private, per-purchase proof-of-agreement record to Vercel
// Blob storage. This is a second, independent copy of the same record that's
// emailed to staff (Section: sendPurchaseNotification) — so proof of a given
// member's agreement survives even if a notification email is lost, deleted,
// or never arrives. Wrapped so a storage failure can never block or fail the
// underlying payment; if it errors, checkout still succeeds and the email
// record remains the fallback.
async function storeAgreementRecord(record) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    console.warn('BLOB_READ_WRITE_TOKEN not set, skipping durable agreement record.');
    return;
  }
  try {
    const safeEmail = (record.email || 'unknown').replace(/[^a-zA-Z0-9@._-]/g, '_');
    const key = `agreements/${record.agreedAt}_${record.subscriptionId || 'no-sub'}_${safeEmail}.json`;
    await put(key, JSON.stringify(record, null, 2), {
      access: 'private',
      contentType: 'application/json',
      addRandomSuffix: false,
    });
  } catch (err) {
    console.error('Failed to store durable agreement record in Blob storage:', err);
  }
}

const PLAN_PRICES = {
  core: '399.00',
  plus: '599.00',
  elite: '899.00',
};

const PLAN_NAMES = {
  core: 'Sanctuary Core',
  plus: 'Sanctuary Plus',
  elite: 'Sanctuary Elite',
};

const NOTIFY_EMAIL = 'inhype.sanctuary@icloud.com';

async function sendPurchaseNotification({ planName, amount, firstName, lastName, email, phone, address1, city, state, zip, subscriptionId, nextBillingDate, agreementRecord,  agreedAt, customerIp }) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not set, skipping purchase notification email.');
    return;
  }
  const when = new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' });
  const renewsOn = nextBillingDate.toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'long' });
  const html = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;">
      <h2 style="color:#0f1a17;">New Membership Purchase</h2>
      <p><strong>${planName}</strong> — $${amount}/mo</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <tr><td style="padding:4px 0;color:#666;">Name</td><td>${firstName} ${lastName}</td></tr>
        <tr><td style="padding:4px 0;color:#666;">Email</td><td>${email}</td></tr>
        <tr><td style="padding:4px 0;color:#666;">Phone</td><td>${phone || '—'}</td></tr>
        <tr><td style="padding:4px 0;color:#666;">Address</td><td>${[address1, city, state, zip].filter(Boolean).join(', ') || '—'}</td></tr>
        <tr><td style="padding:4px 0;color:#666;">Subscription ID</td><td>${subscriptionId || '—'}</td></tr>
        <tr><td style="padding:4px 0;color:#666;">Purchased</td><td>${when} (PT)</td></tr>
        <tr><td style="padding:4px 0;color:#666;">Subscription renews on</td><td><strong>${renewsOn}</strong>, then monthly on the same day</td></tr>
      </table>
      <div style="margin-top:1.25rem;background:#f5f0e0;border:1px solid #e0d3a0;border-radius:6px;padding:0.85rem 1rem;font-size:12.5px;color:#555;">
        <strong style="color:#8a6d1a;">Signed policy agreement on record:</strong><br/>
        ${agreementRecord}
    <p style="margin:0.6rem 0 0;">
              <a href="https://www.inhypesanctuary.com/" style="color:#8a6d1a;text-decoration:underline;">View Membership Policy &amp; Informed Consent &rarr;</a>
                      </p></div>
      <p style="margin-top:1.5rem;font-size:12px;color:#999;">Full transaction and billing history is available in your Cashnet/NMI gateway dashboard. Keep this email — it is your record of proof that this member reviewed and agreed to the policy above at checkout.</p>
    </div>
  `;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: 'InHype Sanctuary <noreply@inhypesanctuary.email>',
        to: NOTIFY_EMAIL,
        subject: `New purchase: ${planName} — ${firstName} ${lastName}`,
        html,
      }),
    });
  } catch (err) {
    console.error('Failed to send purchase notification email:', err);
  }
}

async function sendCustomerConfirmation({ planName, amount, firstName, email, nextBillingDate }) {
  if (!process.env.RESEND_API_KEY) return;
  const renewsOn = nextBillingDate.toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'long' });
  const html = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;background:#0f1a17;color:#f7f5f0;padding:2.5rem 2rem;border-radius:12px;">
      <p style="text-align:center;color:#c9a84c;font-size:1.5rem;margin-bottom:0.5rem;">&#10022;</p>
      <h1 style="text-align:center;font-family:Georgia,serif;font-style:italic;font-weight:400;color:#f7f5f0;font-size:1.7rem;margin-bottom:1rem;">Welcome to Your Sanctuary</h1>
      <p style="text-align:center;color:rgba(247,245,240,0.6);font-size:0.9rem;line-height:1.7;">
        Hi ${firstName}, your <strong style="color:#c9a84c;">${planName}</strong> membership ($${amount}/mo) has been confirmed.
        The next step is scheduling your appointment.
      </p>
      <div style="background:rgba(201,168,76,0.08);border:1px solid rgba(201,168,76,0.2);border-radius:10px;padding:1.25rem 1.5rem;margin:1.75rem 0;font-size:0.85rem;">
        <p style="color:#c9a84c;margin-bottom:0.5rem;">Next steps</p>
        <p style="color:rgba(247,245,240,0.7);line-height:1.8;margin:0;">
          1. Book your appointment, or call us and we'll schedule it for you<br/>
          2. Your provider will see you and begin your treatment<br/>
          3. Your membership renews monthly, next charge on <strong>${renewsOn}</strong>
        </p>
      </div>
      <p style="text-align:center;margin:1.5rem 0;">
        <a href="https://www.vagaro.com/httpswwwvagarocomlpglosangeles/book-now" style="display:inline-block;background:#c9a84c;color:#0f1a17;padding:0.8rem 2rem;border-radius:5px;text-decoration:none;font-size:0.7rem;letter-spacing:0.1em;text-transform:uppercase;font-weight:600;">Book Your Appointment</a>
      </p>
      <p style="text-align:center;color:rgba(247,245,240,0.4);font-size:0.8rem;">
        Questions? Call us at <a href="tel:2093300033" style="color:#c9a84c;text-decoration:none;">(209) 330-0033</a>
      </p>
    </div>
  `;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: 'InHype Sanctuary <noreply@inhypesanctuary.email>',
        to: email,
        subject: `Welcome to InHype Sanctuary — ${planName} confirmed`,
        html,
      }),
    });
  } catch (err) {
    console.error('Failed to send customer confirmation email:', err);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  // 1. Bot check (BotID). Must run before anything else.
  try {
    const verification = await checkBotId({ advancedOptions: { headers: req.headers } });
    if (verification.isBot) {
      console.warn('Checkout blocked: BotID flagged the request as a bot.');
      return res.status(403).json({ success: false, message: BLOCKED_MESSAGE });
    }
  } catch (err) {
    // If the bot check itself fails, refuse rather than let an unchecked payment through.
    console.error('BotID check failed:', err);
    return res.status(403).json({ success: false, message: BLOCKED_MESSAGE });
  }

  const {
    plan, token, agreed, policyVersion,
    firstName, lastName, email, phone,
    address1, city, state, zip,
    website, // honeypot, must stay empty
  } = req.body || {};

  // 2. Honeypot: only bots fill this hidden field.
  if (website) {
    console.warn('Checkout blocked: honeypot field was filled.');
    return res.status(403).json({ success: false, message: BLOCKED_MESSAGE });
  }

  // 3. Attempt limit per IP and per email.
  const fwd = req.headers['x-forwarded-for'];
  const ipKey = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  const emailKey = String(email || '').trim().toLowerCase();
  const ipLimited = tooManyAttempts('ip:' + ipKey);
  const emailLimited = emailKey ? tooManyAttempts('email:' + emailKey) : false;
  if (ipLimited || emailLimited) {
    console.warn(`Checkout blocked: too many attempts (ip ${ipKey}).`);
    return res.status(429).json({ success: false, message: 'Too many payment attempts. Please wait 30 minutes or call us at (209) 330-0033.' });
  }

  const amount = PLAN_PRICES[plan];
  if (!amount) {
    return res.status(400).json({ success: false, message: 'Invalid plan selected.' });
  }
  if (!token) {
    return res.status(400).json({ success: false, message: 'Missing payment token.' });
  }
  if (!firstName || !lastName || !email) {
    return res.status(400).json({ success: false, message: 'Please fill in your name and email.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
    return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
  }
  // 4. Billing address and ZIP are required for the bank's address check (AVS).
  if (!address1 || !zip || !/^\d{5}(-\d{4})?$/.test(String(zip).trim())) {
    return res.status(400).json({ success: false, message: 'Please enter your billing address and a valid 5 digit ZIP code.' });
  }
  if (agreed !== true) {
    return res.status(400).json({ success: false, message: 'You must agree to the Commitment & Cancellation Policy and Medical Disclaimer to continue.' });
  }
  if (!process.env.NMI_SECURITY_KEY) {
    console.error('NMI_SECURITY_KEY is not set');
    return res.status(500).json({ success: false, message: 'Payments are not configured yet. Please call us at (209) 330-0033.' });
  }

  // Bill on the same day each month; clamp to 28 so it's valid in every month.
  const today = new Date();
  const dayOfMonth = Math.min(today.getDate(), 28);
  // First payment happens now (this request); the recurring schedule kicks in
  // one calendar month from today, on that same day.
  const nextBillingDate = new Date(today.getFullYear(), today.getMonth() + 1, dayOfMonth);

  // Record proof of policy agreement — captured server-side (not just trusted from
  // the client) with timestamp + IP, so there's a durable record if a member disputes
  // the 6-month commitment or an early cancellation later. The policy text itself
  // always comes from lib/policyText.js (the server's own copy, never the client's),
  // so the "signed" text can never be tampered with in the browser.
  const agreedAt = today.toISOString();
  const forwardedFor = req.headers['x-forwarded-for'];
  const customerIp = (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor)?.split(',')[0]?.trim()
    || req.socket?.remoteAddress
    || 'unknown';
  if (policyVersion && policyVersion !== POLICY_VERSION) {
    console.warn(`Policy version mismatch: client sent ${policyVersion}, server is on ${POLICY_VERSION}`);
  }
  const agreementRecord = `Agreed to Commitment &amp; Cancellation Policy and Medical Disclaimer (version ${POLICY_VERSION}) at checkout on ${agreedAt} (UTC) from IP ${customerIp}.`;
  const orderDescription = `Policy v${POLICY_VERSION} agreed ${agreedAt} UTC IP ${customerIp}`;
  const policySnapshot = policyPlainText();

  const params = new URLSearchParams({
    security_key: process.env.NMI_SECURITY_KEY,
    payment_token: token,
    type:'sale',
    amount,
    recurring: 'add_subscription',
    plan_payments: '0', // 0 = bills monthly until cancelled (6-month minimum term is enforced by policy, not the gateway)
    plan_amount: amount,
    month_frequency: '1',
    day_of_month: String(dayOfMonth),
    first_name: firstName,
    last_name: lastName,
    email,
    phone: phone || '',
    address1: address1 || '',
    city: city || '',
    state: state || '',
    zip: zip || '',
    orderdescription: orderDescription,
  });

  try {
    const nmiRes = await fetch('https://secure.nmi.com/api/transact.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const text = await nmiRes.text();
    const result = Object.fromEntries(new URLSearchParams(text));

    if (result.response === '1') {
      const subscriptionId = result.subscription_id || result.transactionid || null;

      // Awaited (not fire-and-forget) — on serverless the function can be frozen
      // right after the response is sent, which would kill an un-awaited fetch.
      await Promise.all([
        sendPurchaseNotification({
          planName: PLAN_NAMES[plan],
          amount,
          firstName, lastName, email, phone, address1, city, state, zip,
          subscriptionId,
          nextBillingDate,
          agreementRecord,
          agreedAt,
          customerIp,
        }),
        sendCustomerConfirmation({
          planName: PLAN_NAMES[plan],
          amount,
          firstName,
          email,
          nextBillingDate,
        }),
        storeAgreementRecord({
          firstName, lastName, email, phone, address1, city, state, zip,
          plan,
          planName: PLAN_NAMES[plan],
          amount,
          subscriptionId,
          policyVersion: POLICY_VERSION,
          agreedAt,
          customerIp,
          policyFullText: policySnapshot,
        }),
      ]);

      return res.status(200).json({
        success: true,
        subscriptionId,
      });
    }

    return res.status(200).json({
      success: false,
      message: result.responsetext || 'Your card could not be processed. Please check your details and try again.',
    });
  } catch (err) {
    console.error('NMI checkout error:', err);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please call us at (209) 330-0033.',
    });
  }
}
