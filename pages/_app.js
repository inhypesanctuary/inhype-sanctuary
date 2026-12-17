import { initBotId } from 'botid/client/core';

// Invisible bot protection (Vercel BotID) for the payment endpoint.
// Every checkout request from a real browser gets a hidden proof that a human
// browser sent it. Scripts and bots that call /api/nmi-checkout directly do not
// have it and are blocked on the server. Customers see nothing extra.
if (typeof window !== 'undefined') {
  initBotId({
    protect: [{ path: '/api/nmi-checkout', method: 'POST' }],
  });
}

export default function App({ Component, pageProps }) {
  return <Component {...pageProps} />;
}
