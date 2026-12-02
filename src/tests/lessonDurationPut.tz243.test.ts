/**
 * =============================================================================
 * PULSE — ТЗ-243: регрессионный тест PUT /api/admin/education/lessons/:id
 * =============================================================================
 *
 * Прогон против живого API (PG-прод). Тестовый урок удаляется в finally.
 *
 * Проверяет:
 *   1. Создание урока без duration_min → авто-режим (duration_manual === 0).
 *   2. PUT с duration_min + duration_manual=1 → ручное значение в ответе.
 *   3. PUT с duration_min=null + duration_manual=0 → сервер пересчитывает
 *      длительность из текста (auto), duration_manual === 0.
 *   4. duration_min=0 + duration_manual=1 → сохраняется как ручной 0.
 *
 * Запуск:
 *   API_URL=https://pulse.inside-trade.ru/api \
 *   ADMIN_EMAIL=<email> ADMIN_PASSWORD=<password> \
 *   npx ts-node src/tests/lessonDurationPut.tz243.test.ts
 */

const API_URL = process.env.API_URL || 'https://pulse.inside-trade.ru/api';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };

async function req(method: string, path: string, token: string, body?: any): Promise<{ status: number; data: any }> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.error('Нужны ADMIN_EMAIL и ADMIN_PASSWORD в env');
    process.exit(1);
  }

  const login = await fetch(`${API_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  if (!login.ok) {
    console.error('Логин админа не удался:', login.status);
    process.exit(1);
  }
  const loginData: any = await login.json();
  const token = loginData.token as string;

  const courses = await req('GET', '/admin/education/courses', token);
  const first = Array.isArray(courses.data) ? courses.data[0] : courses.data?.courses?.[0];
  if (!first?.id) {
    bad('нет доступных курсов', courses.data);
    finish();
    return;
  }
  const courseId: string = first.id;
  ok(`курс: ${first.title || courseId}`);

  const lessonsPath = `/admin/education/courses/${courseId}/lessons`;
  const title = `TZ-243-test ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const text180 = Array.from({ length: 180 }, (_, i) => `слово${i}`).join(' ');
  const text360 = Array.from({ length: 360 }, (_, i) => `слово${i}`).join(' ');

  let lessonId: string | null = null;

  try {
    // ─── 1. Создание без duration_min ────────────────────────────────────────
    const created = await req('POST', lessonsPath, token, {
      title,
      kind: 'text',
      text_content: `<p>${text360}</p>`,
      duration_min: null,
      duration_manual: 0,
    });
    if (created.status !== 201 || !created.data?.id) {
      bad('POST урока', { status: created.status, data: created.data });
      finish();
      return;
    }
    lessonId = created.data.id;
    ok(`POST урока: ${created.data.id.slice(0, 8)}`);

    const get1 = await req('GET', `/admin/education/courses/${courseId}/lessons`, token);
    const row1 = (Array.isArray(get1.data) ? get1.data : []).find((l: any) => l.id === lessonId);
    if (row1?.duration_manual === 0 && row1?.duration_min === 2) {
      ok('создание: авто-длительность 2 мин, duration_manual=0');
    } else {
      bad('создание: авто-длительность', row1);
    }

    // ─── 2. Ручная длительность ──────────────────────────────────────────────
    const put2 = await req('PUT', `/admin/education/lessons/${lessonId}`, token, {
      duration_min: 42,
      duration_manual: 1,
    });
    if (put2.status === 200 && put2.data?.duration_min === 42 && put2.data?.duration_manual === 1) {
      ok('PUT ручная: duration_min=42, duration_manual=1');
    } else {
      bad('PUT ручная', put2);
    }

    // ─── 3. Возврат в авто-режим ─────────────────────────────────────────────
    const put3 = await req('PUT', `/admin/education/lessons/${lessonId}`, token, {
      text_content: `<p>${text180}</p>`,
      duration_min: null,
      duration_manual: 0,
    });
    if (put3.status === 200 && put3.data?.duration_min === 1 && put3.data?.duration_manual === 0) {
      ok('PUT авто: пересчёт → 1 мин, duration_manual=0');
    } else {
      bad('PUT авто', put3);
    }

    // ─── 4. Ручной 0 ─────────────────────────────────────────────────────────
    const put4 = await req('PUT', `/admin/education/lessons/${lessonId}`, token, {
      duration_min: 0,
      duration_manual: 1,
    });
    if (put4.status === 200 && put4.data?.duration_min === 0 && put4.data?.duration_manual === 1) {
      ok('PUT ручной 0: duration_min=0, duration_manual=1');
    } else {
      bad('PUT ручной 0', put4);
    }
  } finally {
    if (lessonId) {
      const del = await req('DELETE', `/admin/education/lessons/${lessonId}`, token);
      del.status === 200 ? ok(`урок ${lessonId.slice(0, 8)} удалён`) : bad('удаление урока', del);
    }
  }

  finish();
}

function finish() {
  console.log(`\nИТОГ: PASS=${passed} FAIL=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Тест упал с исключением:', err);
  process.exit(1);
});

export {};
