#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
PULSE — офлайн-валидатор .md-файла курса перед импортом (ТЗ-159/ТЗ-219).

Проверяет файл по регламенту «Регламент-оформления-курса-в-MD» v1.4 БЕЗ
обращения к серверу. Не заменяет серверную валидацию (parseCourseMd) —
ловит типовые ошибки до загрузки.

Использование:
    python3 validate_course_md.py <файл.md>

Коды: ERROR — импорт будет отклонён (400); WARNING — импорт пройдёт,
но с последствиями (вырезание и т.п.); INFO — справочно.
Выход: 0 — нет ERROR; 1 — есть ERROR.

ТЗ-219 (v1.4 регламента): data:image jpeg/png/webp — валидны (конвертируются
в /media/…); прочие data: (svg/gif/…) — WARNING «на импорте будет предложено
вырезать»; внешние URL картинок — WARNING «вырежется»; лимит файла 50 МБ.
"""
import base64
import re
import sys

MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_LESSONS = 100
TITLE_MAX = 255
VIDEO_HOSTS = ('youtube.com', 'www.youtube.com', 'youtu.be', 'vkvideo.ru',
               'www.vkvideo.ru', 'vimeo.com', 'www.vimeo.com', 'rutube.ru', 'www.rutube.ru')
OK_DATA_MIME = ('image/jpeg', 'image/png', 'image/webp')

errors, warnings, infos = [], [], []


def err(msg): errors.append(msg)
def warn(msg): warnings.append(msg)
def info(msg): infos.append(msg)


def split_h1(lines):
    """H1 вне ```-fence → границы уроков (как splitByH1 парсера)."""
    sections, in_fence, cur = [], False, None
    for line in lines:
        if line.startswith('```'):
            in_fence = not in_fence
        if not in_fence and line.startswith('# '):
            cur = {'title': line[2:].strip(), 'body': []}
            sections.append(cur)
        elif cur is not None:
            cur['body'].append(line)
    return sections


def check_image_ref(ref, where):
    """ref — содержимое (...) картинки или src="..."."""
    if ref.startswith('data:'):
        m = re.match(r'^data:([^;,]+);base64,(.*)$', ref, re.S)
        if not m:
            warn(f'{where}: data-URI без base64 — на импорте будет предложено вырезать')
            return
        mime, b64 = m.group(1).lower(), re.sub(r'\s', '', m.group(2))
        if mime not in OK_DATA_MIME:
            warn(f'{where}: data:{mime} — неподдерживаемый формат, на импорте будет предложено вырезать')
            return
        if not re.match(r'^[A-Za-z0-9+/]*={0,2}$', b64):
            warn(f'{where}: base64 повреждён — на импорте будет предложено вырезать')
            return
        try:
            base64.b64decode(b64 + '=' * (-len(b64) % 4))
        except Exception:
            warn(f'{where}: base64 не декодируется — на импорте будет предложено вырезать')
            return
        info(f'{where}: {mime} {len(b64) * 3 // 4 // 1024} КБ — сконвертируется в /media/…')
    elif ref.startswith('/media/'):
        pass  # уже в хранилище платформы
    else:
        warn(f'{where}: внешний URL картинки вырежется при импорте ({ref[:60]})')


def main(path):
    raw = open(path, 'rb').read()
    if len(raw) > MAX_FILE_BYTES:
        err(f'файл {len(raw) // 1024 // 1024} МБ > лимита 50 МБ — сервер ответит 413')
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        err('файл не в UTF-8')
        report()
        return
    text = text.lstrip('\ufeff').replace('\r\n', '\n').replace('\r', '\n')
    lines = text.split('\n')

    sections = split_h1(lines)
    if not sections:
        err('нет ни одного урока (строки "# Заголовок")')
    if len(sections) > MAX_LESSONS:
        err(f'уроков {len(sections)} > {MAX_LESSONS}')

    # Картинки в преамбуле (до первого H1) не обрабатываются импортом
    first_h1 = next((i for i, l in enumerate(lines) if l.startswith('# ')), len(lines))
    preamble = '\n'.join(lines[:first_h1])
    for m in re.finditer(r'!\[[^\]]*\]\(([^)]+)\)', preamble):
        if m.group(1).startswith('data:'):
            warn('преамбула: base64-картинка в описании курса НЕ обрабатывается — будет вырезана')

    seen_titles = {}
    for idx, s in enumerate(sections, 1):
        label = s['title'] or f'№{idx}'
        where = f'Урок «{label}»'
        if not s['title'] or len(s['title']) > TITLE_MAX:
            err(f'Урок {idx}: заголовок пустой или длиннее {TITLE_MAX}')
        seen_titles[s['title']] = seen_titles.get(s['title'], 0) + 1

        body = '\n'.join(s['body'])

        # frontmatter --- … ---
        fm_lines = s['body']
        fi = next((i for i, l in enumerate(fm_lines) if l.strip()), None)
        if fi is not None and fm_lines[fi].strip() == '---':
            end = next((i for i in range(fi + 1, len(fm_lines)) if fm_lines[i].strip() == '---'), None)
            if end is None:
                err(f'{where}: незакрытый блок настроек ---')
            else:
                for ln in fm_lines[fi + 1:end]:
                    if not ln.strip():
                        continue
                    km = re.match(r'^(\w+)\s*:\s*(.*)$', ln.strip())
                    if not km:
                        err(f'{where}: настройки --- должны быть key: value («{ln.strip()[:40]}»)')
                        continue
                    k, v = km.group(1), km.group(2).strip()
                    if k == 'video_url':
                        hm = re.match(r'^https://([^/]+)/', v)
                        if not hm or hm.group(1).lower() not in VIDEO_HOSTS:
                            err(f'{where}: video_url — домен вне белого списка (youtube, vkvideo, vimeo, rutube) или не https')
                    elif k == 'is_free':
                        if v.lower() not in ('true', 'false'):
                            err(f'{where}: is_free — только true или false')
                    elif k in ('duration_min', 'unlock_days'):
                        if not re.match(r'^\d+$', v):
                            err(f'{where}: {k} — целое число ≥ 0')
                    else:
                        warn(f'{where}: неизвестная настройка "{k}" будет проигнорирована')

        # :::test блоки
        tests = len(re.findall(r'(?m)^\s*:::test\b', body))
        if tests > 1:
            err(f'{where}: второй блок :::test')
        if tests == 1:
            if not re.search(r'(?m)^\s*:::\s*$', body):
                err(f'{where}: незакрытый блок :::test')
            if len(re.findall(r'(?m)^\s*- \(x\)', body, re.I)) < 1:
                err(f'{where}: в :::test нет правильного ответа (x)')
            pm = re.search(r'(?m)^\s*:::test\b[^\n]*\bpass=(\S+)', body)
            if pm:
                v = pm.group(1).strip('"')
                if not re.match(r'^\d+$', v) or not (1 <= int(v) <= 100):
                    err(f'{where}: pass — целое число 1..100')

        # :::todo блоки (ТЗ-251: дела урока)
        todos = len(re.findall(r'(?m)^\s*:::todo\b', body))
        if todos > 1:
            err(f'{where}: второй блок :::todo')
        if todos == 1:
            tm = re.search(r'(?ms)^\s*:::todo\b[^\n]*\n(.*?)^\s*:::\s*$', body)
            if not tm:
                err(f'{where}: незакрытый блок :::todo')
            else:
                items = [l for l in tm.group(1).split('\n') if l.strip()]
                if not items:
                    err(f'{where}: в блоке :::todo нет дел')
                if len(items) > 20:
                    err(f'{where}: в блоке :::todo дел больше 20')
                for it in items:
                    if not re.match(r'^\s*-\s*.+\|\s*\d+\s*$', it):
                        err(f'{where}: строка :::todo не вида "- текст | срок в днях": "{it.strip()[:60]}"')
                        continue
                    text, days = it.rsplit('|', 1)
                    text = text.strip().lstrip('-').strip()
                    d = days.strip()
                    if not text:
                        err(f'{where}: в блоке :::todo пустой текст дела')
                    if len(text) > 120:
                        err(f'{where}: текст дела — не длиннее 120 символов')
                    if not re.match(r'^\d+$', d) or not (1 <= int(d) <= 365):
                        err(f'{where}: срок дела "{d}" — целое число дней 1..365')

        # Пустой урок: тело без frontmatter и директив пусто, видео нет
        body_wo = body
        fm2 = re.match(r'^\s*---\n[\s\S]*?\n---\n', body_wo)
        if fm2:
            body_wo = body_wo[fm2.end():]
        body_wo = re.sub(r'(?ms)^\s*:::test\b.*?^\s*:::\s*$', '', body_wo)
        body_wo = re.sub(r'(?ms)^\s*:::todo\b.*?^\s*:::\s*$', '', body_wo)
        body_wo = re.sub(r'(?m)^\s*:::(button|chart)\b.*$', '', body_wo)
        if not body_wo.strip() and not re.search(r'(?m)^\s*video_url\s*:', body):
            err(f'{where}: пустой (нет ни текста, ни видео)')

        # Картинки markdown и html
        for m in re.finditer(r'!\[[^\]]*\]\(([^)\s]+)[^)]*\)', body):
            check_image_ref(m.group(1), where)
        for m in re.finditer(r'<img[^>]*\ssrc="([^"]+)"', body, re.I):
            check_image_ref(m.group(1), where)

    dups = [t for t, n in seen_titles.items() if t and n > 1]
    for t in dups:
        warn(f'заголовок «{t}» встречается {seen_titles[t]} раза — уроки различайте по названию')

    report()


def report():
    for m in errors:
        print(f'ERROR   {m}')
    for m in warnings:
        print(f'WARNING {m}')
    for m in infos:
        print(f'INFO    {m}')
    print(f'\nИТОГО: {len(errors)} ERROR, {len(warnings)} WARNING, {len(infos)} INFO')
    sys.exit(1 if errors else 0)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        print('Использование: python3 validate_course_md.py <файл.md>')
        sys.exit(2)
    main(sys.argv[1])
