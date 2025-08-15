import crypto from 'crypto';

const BOT_TOKEN = process.env.BOT_TOKEN!;

export function verifyInitData(initData: string): boolean {
  try {
    const url = new URLSearchParams(initData);
    const hash = url.get('hash');
    if (!hash) return false;
    url.delete('hash');
    const dataCheckString = Array.from(url.entries())
      .sort(([a],[b]) => a.localeCompare(b))
      .map(([k,v]) => `${k}=${v}`)
      .join('\n');

    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
    return calc === hash.toLowerCase();
  } catch {
    return false;
  }
}

export function parseTgUser(initData: string) {
  const obj = Object.fromEntries(new URLSearchParams(initData).entries()) as any;
  return JSON.parse(obj.user);
}
