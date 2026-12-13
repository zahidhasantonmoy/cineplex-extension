import { centralizedFetch } from '../network/fetch-client.js';
import QRCode from 'qrcode';

export interface TelegramSendResult {
  ok: boolean;
  error?: string;
}

export interface TelegramInlineButton {
  label: string;
  url: string;
}

function isTelegramButtonUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function buildInlineKeyboard(
  buttons?: TelegramInlineButton | TelegramInlineButton[]
): { inline_keyboard: Array<Array<{ text: string; url: string }>> } | undefined {
  if (!buttons) return undefined;
  const list = Array.isArray(buttons) ? buttons : [buttons];
  const valid = list.filter((b) => b?.url && isTelegramButtonUrl(b.url));
  if (valid.length === 0) return undefined;
  return {
    inline_keyboard: valid.map((b) => [{ text: b.label, url: b.url }]),
  };
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  inlineButtons?: TelegramInlineButton | TelegramInlineButton[]
): Promise<TelegramSendResult> {
  if (!botToken.trim() || !chatId.trim()) {
    return { ok: false, error: 'Telegram bot token or chat ID is not configured.' };
  }

  const body: Record<string, unknown> = {
    chat_id: chatId.trim(),
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: false,
  };

  const markup = buildInlineKeyboard(inlineButtons);
  if (markup) {
    body.reply_markup = markup;
  }

  try {
    const res = await centralizedFetch(`https://api.telegram.org/bot${botToken.trim()}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.description ?? `Telegram HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Telegram request failed' };
  }
}

export async function sendTelegramQrPhoto(
  botToken: string,
  chatId: string,
  qrPayload: string,
  caption: string,
  inlineButtons?: string | TelegramInlineButton[]
): Promise<TelegramSendResult> {
  if (!botToken.trim() || !chatId.trim()) {
    return { ok: false, error: 'Telegram bot token or chat ID is not configured.' };
  }

  try {
    const pngBuffer = await QRCode.toBuffer(qrPayload, {
      width: 420,
      margin: 2,
      color: { dark: '#09090b', light: '#ffffff' },
    });

    const form = new FormData();
    form.append('chat_id', chatId.trim());
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');
    form.append('photo', new Blob([new Uint8Array(pngBuffer)], { type: 'image/png' }), 'bangla-qr.png');
    const normalizedButtons =
      typeof inlineButtons === 'string'
        ? [{ label: 'Open Payment Page', url: inlineButtons }]
        : inlineButtons;
    const markup = buildInlineKeyboard(normalizedButtons);
    if (markup) {
      form.append('reply_markup', JSON.stringify(markup));
    }

    const res = await centralizedFetch(`https://api.telegram.org/bot${botToken.trim()}/sendPhoto`, {
      method: 'POST',
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.description ?? `Telegram HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Telegram sendPhoto failed' };
  }
}
