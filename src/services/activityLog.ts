/**
 * =============================================================================
 * PULSE — Activity Log Service
 * =============================================================================
 *
 * Единая точка для логирования пользовательских событий в user_events.
 * Все функции обёрнуты в try/catch — лог НЕ ломает основной flow.
 */

import { query } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: события пишутся через bg-пул
import { notifyAdmins } from './adminAlerts';
import { UserEventType } from '../types/events';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

/**
 * Записать событие пользователя в лог.
 * Не пробрасывает ошибки — silently fail.
 *
 * ТЗ-289: вся запись (INSERT + TG-алерты админам) выполняется в runInBg —
 * fire-and-forget вызовы из HTTP-роутов не наследуют web-контекст и не
 * съедают web-пул. Единая точка покрывает все типизированные log*-хелперы.
 */
export async function logUserEvent(
  userId: string,
  eventType: UserEventType,
  eventData: Record<string, any> = {}
): Promise<void> {
  return runInBg(async () => {
    try {
      const dataJson = USE_SQLITE ? JSON.stringify(eventData) : eventData;
      await query(
        `INSERT INTO user_events (user_id, event_type, event_data)
         VALUES ($1, $2, $3)`,
        [userId, eventType, dataJson]
      );

      console.log(`[ActivityLog] event logged: ${eventType} for user ${userId}`);
      // Отправляем TG-алерты админам асинхронно (не ждём)
      notifyAdmins(eventType, eventData, userId).catch((err) => {
        console.error('[ActivityLog] notifyAdmins failed for event', eventType, err);
      });
    } catch (err) {
      console.error('[ActivityLog] Failed to log event:', eventType, 'for user', userId, err);
    }
  });
}

// ─── Типизированные хелперы ───────────────────────────────────────────────

export async function logRegister(
  userId: string,
  email: string,
  username: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  return logUserEvent(userId, 'register', { email, username, ...(extra || {}) });
}

export async function logLogin(userId: string, email: string): Promise<void> {
  return logUserEvent(userId, 'login', { email });
}

export async function logForgotPassword(userId: string, email: string): Promise<void> {
  return logUserEvent(userId, 'forgot_password', { email });
}

export async function logPasswordReset(userId: string, email: string): Promise<void> {
  return logUserEvent(userId, 'password_reset', { email });
}

export async function logTagAdded(
  userId: string,
  tagId: string,
  tagName: string,
  tagType: string
): Promise<void> {
  return logUserEvent(userId, 'tag_added', { tag_id: tagId, tag_name: tagName, tag_type: tagType });
}

export async function logTagRemoved(userId: string, tagId: string, tagName: string): Promise<void> {
  return logUserEvent(userId, 'tag_removed', { tag_id: tagId, tag_name: tagName });
}

export async function logPaymentCompleted(
  userId: string,
  amount: number,
  planId: string | null,
  method: string,
  productType?: string
): Promise<void> {
  return logUserEvent(userId, 'payment_completed', {
    amount,
    plan_id: planId,
    method,
    ...(productType ? { product_type: productType } : {}),
  });
}

export async function logSubscriptionActivated(userId: string, planId: string, expiresAt: string): Promise<void> {
  return logUserEvent(userId, 'subscription_activated', { plan_id: planId, expires_at: expiresAt });
}

export async function logSubscriptionCancelled(userId: string, planId: string): Promise<void> {
  return logUserEvent(userId, 'subscription_cancelled', { plan_id: planId });
}

export async function logChannelConnected(userId: string, channel: string, target: string): Promise<void> {
  return logUserEvent(userId, 'channel_connected', { channel, target });
}

export async function logChannelDisconnected(userId: string, channel: string, target: string): Promise<void> {
  return logUserEvent(userId, 'channel_disconnected', { channel, target });
}

export async function logTelegramConnected(userId: string, chatId: string): Promise<void> {
  return logUserEvent(userId, 'telegram_connected', { chat_id: chatId });
}

export async function logTelegramDisconnected(userId: string, chatId: string): Promise<void> {
  return logUserEvent(userId, 'telegram_disconnected', { chat_id: chatId });
}

// TZ-197-club: закрытый Telegram-канал «Клуб». Вызывающий код —
// с .catch(() => {}) (best-effort, как у соседей).
export async function logClubInviteIssued(userId: string): Promise<void> {
  return logUserEvent(userId, 'club.invite_issued', {});
}

export async function logClubJoined(userId: string, tgUserId: string): Promise<void> {
  return logUserEvent(userId, 'club.joined', { tg_user_id: tgUserId });
}

export async function logClubKicked(userId: string, reason: string): Promise<void> {
  return logUserEvent(userId, 'club.kicked', { reason });
}

export async function logClubManualGrant(adminUserId: string, targetUserId: string): Promise<void> {
  return logUserEvent(adminUserId, 'club.manual_grant', { target_user_id: targetUserId });
}

export async function logClubManualNotify(
  adminUserId: string,
  targetUserId: string,
  channels: string[],
  result: Record<string, any>,
): Promise<void> {
  return logUserEvent(adminUserId, 'club.manual_notify', {
    target_user_id: targetUserId,
    channels,
    result,
  });
}

export async function logClubManualRevoke(adminUserId: string, targetUserId: string): Promise<void> {
  return logUserEvent(adminUserId, 'club.manual_revoke', { target_user_id: targetUserId });
}

export async function logEmailConnected(userId: string, email: string): Promise<void> {
  return logUserEvent(userId, 'email_connected', { email });
}

export async function logEmailDisconnected(userId: string, email: string): Promise<void> {
  return logUserEvent(userId, 'email_disconnected', { email });
}

export async function logSentimentVote(
  userId: string,
  voteValue: number,
  indexAtVote: number
): Promise<void> {
  return logUserEvent(userId, 'sentiment_vote', { vote_value: voteValue, index_at_vote: indexAtVote });
}

export async function logFactCheckOrdered(userId: string, newsId: string): Promise<void> {
  return logUserEvent(userId, 'factcheck_ordered', { news_id: newsId });
}

export async function logPageViewPlans(userId: string): Promise<void> {
  return logUserEvent(userId, 'page_view_plans', { page: 'plans' });
}

/**
 * Пользователь открыл ленту новостей (ТЗ-122).
 */
export async function logPageViewFeed(userId: string): Promise<void> {
  return logUserEvent(userId, 'page_view_feed', { page: '/feed' });
}

/**
 * Пользователь открыл страницу /portfolio.
 */
export async function logPageViewPortfolio(userId: string): Promise<void> {
  return logUserEvent(userId, 'page_view_portfolio', { page: '/portfolio' });
}

/**
 * Пользователь открыл страницу каскадов (ТЗ-123).
 */
export async function logCascadesViewed(userId: string): Promise<void> {
  return logUserEvent(userId, 'cascades_viewed', { page: '/cascades' });
}

/**
 * Пользователь открыл еженедельный репорт (ТЗ-123).
 */
export async function logWeeklyReportViewed(userId: string): Promise<void> {
  return logUserEvent(userId, 'weekly_report_viewed', { page: '/reports/weekly' });
}

/**
 * Пользователь нажал "+ Портфель" (открыл форму добавления).
 */
export async function logPortfolioAddClicked(userId: string): Promise<void> {
  return logUserEvent(userId, 'portfolio_add_clicked', {});
}

/**
 * Пользователь создал портфель (успешно сохранил форму).
 */
export async function logPortfolioCreated(
  userId: string,
  broker: string,
  name: string,
  portfolioId: string
): Promise<void> {
  return logUserEvent(userId, 'portfolio_created', {
    broker,
    name,
    portfolio_id: portfolioId,
  });
}

export async function logAdminChangedPlan(
  adminId: string,
  userId: string,
  previousPlan: string,
  newPlan: string,
  frozenTags: number
): Promise<void> {
  return logUserEvent(userId, 'admin_changed_plan', {
    admin_id: adminId,
    previous_plan: previousPlan,
    new_plan: newPlan,
    frozen_tags: frozenTags,
  });
}

export async function logAdminExtendedSubscription(
  adminId: string,
  userId: string,
  previousExpiresAt: string | null,
  newExpiresAt: string,
  monthsAdded?: number
): Promise<void> {
  return logUserEvent(userId, 'admin_extended_subscription', {
    admin_id: adminId,
    previous_expires_at: previousExpiresAt,
    new_expires_at: newExpiresAt,
    months_added: monthsAdded,
  });
}

/**
 * Админ изменил runtime-флаг радио (ТЗ-45). userId = id админа —
 * событие про действие админа, как у admin_changed_plan.
 */
export async function logAdminRadioFlagChanged(
  adminId: string,
  key: string,
  oldValue: string,
  newValue: string
): Promise<void> {
  return logUserEvent(adminId, 'admin_radio_flag_changed', {
    key,
    old_value: oldValue,
    new_value: newValue,
    changed_by: adminId,
  });
}
