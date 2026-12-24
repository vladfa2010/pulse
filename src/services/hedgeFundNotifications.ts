// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-284: уведомления по готовности отчёта ИИ хедж-фонда — push + Telegram
// (матрица подписок product='hedge_fund'; паттерн factCheckNotifications)
// ═══════════════════════════════════════════════════════════════════════════

import { sendTelegramMessage } from './telegram';
import { sendPushNotification } from './push';
import { getEnabledSubscriptions, getDeliveryTarget } from './notifications/subscriptions';

const APP_URL = process.env.APP_URL || process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';

export async function sendHedgeFundNotifications(args: {
  userId: string;
  sessionId: string;
  status: 'completed' | 'failed';
  summary: string;
}): Promise<void> {
  const { userId, status, summary } = args;

  try {
    const subs = await getEnabledSubscriptions(userId, 'hedge_fund');
    if (subs.length === 0) return;

    const statusLine = status === 'completed' ? 'сессия завершена' : 'сессия завершилась с ошибкой';
    const short = truncate(summary.replace(/\s+/g, ' ').trim(), 220) || 'без комментария';

    for (const sub of subs) {
      try {
        const target = await getDeliveryTarget(userId, sub.channel, 'hedge_fund');
        if (!target) continue;
        if (sub.channel === 'telegram') {
          const text = [
            `*🤖 PULSE — ИИ хедж-фонд*`,
            '',
            `${escapeMarkdownV2(statusLine)}`,
            '',
            escapeMarkdownV2(short),
            '',
            `[Открыть историю сессий](${escapeMarkdownV2(`${APP_URL}/hedge-fund`)})`,
            '',
            escapeMarkdownV2('⚠️ Материалы сгенерированы ИИ и не являются индивидуальной инвестиционной рекомендацией.'),
          ].join('\n');
          await sendTelegramMessage(target.target, text, 'MarkdownV2');
        } else if (sub.channel === 'push') {
          // sendPushNotification сам проверяет notification_settings.push_enabled
          // и тихие часы; здесь гейтим только матрицей product×channel выше.
          await sendPushNotification(
            userId,
            'ИИ хедж-фонд',
            truncate(`${statusLine}: ${short}`, 140),
            { url: '/hedge-fund' }
          );
        }
      } catch (err: any) {
        console.error(`[HedgeFundNotifications] ${sub.channel} failed for ${userId}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[HedgeFundNotifications] Failed to send notifications:', err);
  }
}

function escapeMarkdownV2(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/([_*\[\]()~`>#+=|{}.!-])/g, '\\$1');
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1) + '…';
}
