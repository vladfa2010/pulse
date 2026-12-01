// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-241: уведомление пользователя при ручной выдаче доступа в Клуб.
// Доступность каналов — getDeliveryTarget. Отправка транзакционная:
// тихие часы и частотные лимиты НЕ применяем (явное действие админа).
// ═══════════════════════════════════════════════════════════════════════════

import fs from 'fs';
import path from 'path';
import { sendEmail } from './email';
import { sendTelegramMessage } from './telegram';
import type { InlineKeyboard } from './telegram';
import { sendPushNotification } from './push';
import { sendWebPushToUser } from './webPush';
import { getDeliveryTarget } from './notifications/subscriptions';
import type { Channel } from './notifications/types';
import { revokeClubInviteLink, createClubInviteLink } from './telegram';
import { upsertClubInvite } from './club';
import { query } from '../config/db';

export type ClubNotifyChannel = Extract<Channel, 'email' | 'push' | 'telegram'>;
export const CLUB_NOTIFY_CHANNELS: ClubNotifyChannel[] = ['email', 'push', 'telegram'];

export interface ClubNotifyResult {
  sent: Partial<Record<ClubNotifyChannel, boolean>>;
  skipped: Partial<Record<ClubNotifyChannel, string>>;
  failed: Partial<Record<ClubNotifyChannel, string>>;
}

const APP_URL = (process.env.APP_URL || process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru').replace(/\/+$/, '');

// ─── Email-шаблон ────────────────────────────────────────────────────────────

let emailTemplate: string | null = null;

function loadEmailTemplate(): string {
  if (emailTemplate) return emailTemplate;
  const templatePath = path.resolve(__dirname, '../../templates/club-access-granted.html');
  emailTemplate = fs.readFileSync(templatePath, 'utf-8');
  return emailTemplate;
}

function buildEmailHtml(profileUrl: string): string {
  return loadEmailTemplate().replace(/\{\{profileUrl\}\}/g, profileUrl);
}

// ─── Telegram: персональная инвайт-ссылка ────────────────────────────────────

async function getOrCreateClubInviteLink(userId: string): Promise<string | null> {
  const row = await query(
    `SELECT invite_link, status FROM telegram_club_members WHERE user_id = $1`,
    [userId]
  );
  const existing = row.rows[0];
  // Переиспользуем только активную ссылку в статусе invited.
  // После kick/left/manual_revoke ссылка отозвана — создаём новую.
  if (existing?.status === 'invited' && existing.invite_link) {
    return existing.invite_link;
  }
  // Создаём новую: отзываем старую, если была.
  if (existing?.invite_link) {
    await revokeClubInviteLink(existing.invite_link).catch(() => {});
  }
  const link = await createClubInviteLink(userId.slice(0, 8));
  if (!link) return null;
  await upsertClubInvite(userId, link);
  return link;
}

// ─── API ─────────────────────────────────────────────────────────────────────

/** Доступность каналов для юзера (флаги чекбоксов модалки админа). */
export async function getClubNotifyChannels(
  userId: string,
): Promise<Record<ClubNotifyChannel, boolean>> {
  const [email, push, telegram] = await Promise.all(
    CLUB_NOTIFY_CHANNELS.map((c) => getDeliveryTarget(userId, c)),
  );
  return { email: !!email, push: !!push, telegram: !!telegram };
}

/** Отправка «Вам предоставлен доступ в PULSE Club» по выбранным каналам. */
export async function notifyClubUser(args: {
  userId: string;
  channels: ClubNotifyChannel[];
}): Promise<ClubNotifyResult> {
  const { userId, channels } = args;
  const profileUrl = `${APP_URL}/profile?tab=club`;
  const text = '🎉 Вам предоставлен доступ в PULSE Club!\nЗакрытый чат ждёт — вступление в один тап:';

  const result: ClubNotifyResult = { sent: {}, skipped: {}, failed: {} };

  for (const channel of channels) {
    try {
      const target = await getDeliveryTarget(userId, channel);
      if (!target) {
        result.skipped[channel] = 'channel_not_connected';
        continue;
      }

      if (channel === 'email') {
        const ok = await sendEmail(
          target.target,
          'Вам предоставлен доступ в PULSE Club',
          buildEmailHtml(profileUrl),
        );
        if (ok) result.sent.email = true;
        else result.failed.email = 'send_failed';
      } else if (channel === 'telegram') {
        const link = await getOrCreateClubInviteLink(userId);
        if (!link) {
          result.failed.telegram = 'invite_link_failed';
          continue;
        }
        const keyboard: InlineKeyboard = {
          inline_keyboard: [[{ text: 'Вступить в Клуб', url: link }]],
        };
        const ok = await sendTelegramMessage(target.target, text, 'HTML', keyboard);
        if (ok) result.sent.telegram = true;
        else result.failed.telegram = 'send_failed';
      } else {
        // Push: FCM + VAPID оба транспорта.
        const data = { type: 'club_access', url: '/profile?tab=club' };
        const [fcmOk, vapidSent] = await Promise.all([
          sendPushNotification(userId, 'Доступ в Клуб', text, data, {
            skipQuietHours: true,
            skipEnabledCheck: true,
          }),
          sendWebPushToUser(userId, 'Доступ в Клуб', text, data),
        ]);
        if (fcmOk || vapidSent > 0) result.sent.push = true;
        else result.failed.push = 'send_failed';
      }
    } catch (err: any) {
      result.failed[channel] = err?.message || 'error';
    }
  }

  return result;
}
