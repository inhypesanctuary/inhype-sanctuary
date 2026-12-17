import { withBotId } from 'botid/next/config';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  images: {
    domains: ['images.unsplash.com'],
  },
};

// withBotId adds the routes Vercel BotID needs to run its invisible bot check.
export default withBotId(nextConfig);
