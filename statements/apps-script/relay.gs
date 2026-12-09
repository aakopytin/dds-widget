/**
 * Почтовый шлюз для робота выписок.
 *
 * Зачем: контейнер на Timeweb App Platform не может ходить наружу по SMTP
 * (порты 25/465/587/2525 закрыты площадкой). Этот скрипт живёт в аккаунте
 * Google и отправляет письмо через GmailApp — то есть из того же ящика
 * aa.kopytin@gmail.com, с нормальными SPF/DKIM.
 *
 * Как установить (5 минут):
 *   1. Открыть https://script.google.com → «Новый проект».
 *   2. Вставить этот файл целиком, заменить TOKEN на длинную случайную строку.
 *   3. Развернуть: «Развернуть» → «Новое развёртывание» → тип «Веб-приложение».
 *      Запуск от имени: «Я». Доступ: «Все» (защита — секретный TOKEN в теле запроса).
 *   4. Скопировать URL вида https://script.google.com/macros/s/AKfy.../exec
 *   5. Эти URL и TOKEN положить в конфиг робота (S3, файл statements/config.json):
 *        "send": { "url": "<URL>", "token": "<TOKEN>" }
 *      После этого робот отправляет через шлюз, SMTP не используется.
 *
 * Проверка: curl -s -X POST <URL> -H 'Content-Type: application/json' \
 *   -d '{"token":"<TOKEN>","to":"...","subject":"тест","text":"тест","attachments":[]}'
 */

var TOKEN = 'ЗАМЕНИТЕ-НА-СЛУЧАЙНУЮ-СТРОКУ';

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    if (body.token !== TOKEN) {
      return json({ ok: false, error: 'forbidden' });
    }
    if (!body.to) {
      return json({ ok: false, error: 'no recipient' });
    }

    var files = (body.attachments || []).map(function (a) {
      return Utilities.newBlob(Utilities.base64Decode(a.content), 'text/plain', a.name);
    });

    GmailApp.sendEmail(body.to, body.subject || 'Выписка', body.text || '', {
      attachments: files,
      name: 'DDS statements'
    });

    return json({ ok: true });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
