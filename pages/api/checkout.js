// The old Stripe checkout is no longer used by the website (payments run through
// NMI in /api/nmi-checkout). It is switched off so nobody can misuse it.
export default function handler(req, res) {
  return res.status(410).json({ error: 'This checkout is no longer available.' });
}
