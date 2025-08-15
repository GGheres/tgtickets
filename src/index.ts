import 'dotenv/config';
import { launchServer } from './server.js';
import { launchBot } from './bot.js';

async function main() {
  launchServer();
  const len = (process.env.BOT_TOKEN || '').length;
  console.log('BOT_TOKEN length:', len);
  await launchBot();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
