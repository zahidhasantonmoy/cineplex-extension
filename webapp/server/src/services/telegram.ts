import QRCode from 'qrcode';

export interface TelegramSendResult {
  ok: boolean;
  error?: string;
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  inlineUrl?: { label: string; url: string }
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

  if (inlineUrl?.url) {
    body.reply_markup = {
      inline_keyboard: [[{ text: inlineUrl.label, url: inlineUrl.url }]],
    };
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken.trim()}/sendMessage`, {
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
  fallbackUrl?: string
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
    if (fallbackUrl) {
      form.append(
        'reply_markup',
        JSON.stringify({
          inline_keyboard: [[{ text: 'Open Payment Page', url: fallbackUrl }]],
        })
      );
    }

    const res = await fetch(`https://api.telegram.org/bot${botToken.trim()}/sendPhoto`, {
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
