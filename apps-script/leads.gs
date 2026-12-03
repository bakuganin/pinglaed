/**
 * EuroLagi — приём заявок с сайта eurolagi.eu.
 *
 * Скрипт привязан к Google Таблице «EuroLagi — заявки с сайта» и опубликован
 * как веб-приложение. Сайт (js/leads.js) отправляет сюда все формы, а скрипт:
 *   1. записывает заявку на лист «Заявки» (подозрительные — на лист «Спам»);
 *   2. отправляет письмо получателю с адреса info@tarkva.ee
 *      (это алиас «Отправлять письма как» в Gmail владельца таблицы);
 *   3. отвечает сайту {"ok": true} или {"ok": false}.
 *
 * Настройки: «Настройки проекта» → «Свойства скрипта»:
 *   LEAD_RECIPIENT — кому отправлять заявки (несколько адресов — через запятую);
 *   TEST_RECIPIENT — куда отправлять тестовые заявки;
 *   TEST_TOKEN     — секрет: заявка с полем _test=<TEST_TOKEN> уходит на TEST_RECIPIENT.
 * Свойства применяются сразу. После правки кода выпустите новую версию в том же
 * развертывании («Начать развертывание» → «Управление развертываниями» → изменить),
 * тогда адрес веб-приложения не изменится.
 *
 * @OnlyCurrentDoc
 */

const CONFIG = Object.freeze({
  leadsSheet: 'Заявки',
  spamSheet: 'Спам',
  summarySheet: 'Сводка',
  senderAddress: 'info@tarkva.ee',
  senderName: 'Заявки с сайта EuroLagi',
  site: 'eurolagi.eu',
  siteUrl: 'https://eurolagi.eu/',
  sitePhone: '+372 57 011 110',
  sitePhoneHref: 'tel:+37257011110',
  // Страницы, адрес которых можно показать в письме.
  allowedHosts: /^(?:(?:www\.)?eurolagi\.eu|[\w-]+\.vercel\.app|localhost|127\.0\.0\.1)(?::\d+)?$/i,
  timeZone: 'Europe/Tallinn',
  maxEmailsPerHour: 30,
  repeatWindowSeconds: 600,
  maxFields: 40,
  maxValueLength: 2000,
});

const HEADERS = ['Дата', 'Форма', 'Имя', 'Телефон', 'Детали', 'Страница', 'Письмо'];
const COLUMN_WIDTHS = [135, 165, 170, 150, 380, 190, 260];
const STATUS_COLUMN = HEADERS.length;
const DATE_FORMAT = 'dd.mm.yyyy hh:mm';
// Подсветка столбца «Письмо» по началу текста.
const STATUS_STYLES = Object.freeze([
  { prefix: 'ошибка', background: '#fde2e1' },
  { prefix: 'не отправлено', background: '#fde2e1' },
  { prefix: 'тест', fontColor: '#8a8a8a' },
]);

const FORM_TITLES = Object.freeze({
  callback: 'Обратный звонок',
  zamer: 'Вызов замерщика',
  calculator: 'Калькулятор',
  message: 'Написать нам',
});

const NAME_FIELD = /имя|name/i;
const PHONE_FIELD = /телефон|phone/i;
const CONSENT_FIELD = /согласен|policy/i;

// ---------------------------------------------------------------------------
// Веб-приложение
// ---------------------------------------------------------------------------

/** Проверка, что веб-приложение работает: откройте его адрес в браузере. */
function doGet() {
  return json_({ ok: true, service: 'eurolagi-leads' });
}

function doPost(e) {
  const input = readInput_(e);
  let ok = false;
  try {
    ok = handleLead_(input);
  } catch (err) {
    console.error('Заявка не обработана', err && err.stack ? err.stack : err);
  }
  return input.service._ajax === '1' ? json_({ ok: ok }) : thankYouPage_(ok);
}

/** Сохраняет заявку и отправляет письмо. Возвращает true, если всё в порядке. */
function handleLead_(input) {
  const props = PropertiesService.getScriptProperties();
  const testToken = props.getProperty('TEST_TOKEN');
  const lead = buildLead_(input);
  lead.test = Boolean(testToken) && input.service._test === testToken;

  const spam = spamReason_(lead, input.service);
  if (spam) {
    withLock_(() => appendLead_(CONFIG.spamSheet, lead, 'отсеяно: ' + spam));
    return true; // боту — «успешно», письмо не отправляем
  }

  // Повтор той же заявки (двойной клик, обновление страницы) второй раз не записываем.
  // Ключ запоминаем только после записи в таблицу.
  const cache = CacheService.getScriptCache();
  const key = repeatKey_(lead);
  const row = withLock_(() => {
    if (cache.get(key)) return 0;
    const added = appendLead_(CONFIG.leadsSheet, lead, 'отправляется…');
    cache.put(key, '1', CONFIG.repeatWindowSeconds);
    return added;
  });
  if (!row) return true; // та же заявка уже пришла несколько минут назад

  let result;
  try {
    result = deliverLead_(lead, props);
  } catch (err) {
    console.error('Письмо не отправлено', err && err.stack ? err.stack : err);
    result = { ok: false, status: 'ошибка отправки: ' + String(err && err.message ? err.message : err).slice(0, 300) };
  }
  // Сайт попросит посетителя отправить заявку ещё раз — эта попытка не должна считаться повтором.
  if (!result.ok) forgetRepeat_(cache, key);
  try {
    sheet_(CONFIG.leadsSheet).getRange(row, STATUS_COLUMN).setValue(text_(result.status));
  } catch (err) {
    // Заявка уже в таблице, письмо обработано: из-за статуса не просим посетителя отправлять её снова.
    console.error('Статус не записан', err && err.stack ? err.stack : err);
  }
  return result.ok;
}

/** Письмо о заявке. Возвращает ok для сайта и текст для столбца «Письмо». */
function deliverLead_(lead, props) {
  const recipient = String(props.getProperty(lead.test ? 'TEST_RECIPIENT' : 'LEAD_RECIPIENT') || '').trim();
  if (!isEmailList_(recipient)) return { ok: false, status: 'не отправлено: не задан получатель' };
  if (!takeEmailSlot_()) return { ok: true, status: 'не отправлено: больше ' + CONFIG.maxEmailsPerHour + ' писем за час' };
  sendLeadEmail_(lead, recipient);
  return { ok: true, status: (lead.test ? 'тест → ' : 'отправлено → ') + recipient };
}

// ---------------------------------------------------------------------------
// Разбор заявки
// ---------------------------------------------------------------------------

/** Поля формы в исходном порядке; служебные поля (с «_» в начале) — отдельно. */
function readInput_(e) {
  const pairs = [];
  const post = e && e.postData;
  if (post && /^application\/x-www-form-urlencoded/i.test(post.type || '')) {
    String(post.contents || '').split('&').forEach((part) => {
      if (!part) return;
      const eq = part.indexOf('=');
      pairs.push([decodeFormPart_(eq < 0 ? part : part.slice(0, eq)), decodeFormPart_(eq < 0 ? '' : part.slice(eq + 1))]);
    });
  } else if (e && e.parameters) {
    Object.keys(e.parameters).forEach((key) => {
      [].concat(e.parameters[key]).forEach((value) => pairs.push([key, value]));
    });
  }

  const service = Object.create(null);
  const position = Object.create(null);
  const fields = [];
  pairs.forEach((pair) => {
    const key = clean_(pair[0], 100);
    const value = clean_(pair[1], CONFIG.maxValueLength);
    if (!key) return;
    if (key.charAt(0) === '_') {
      service[key] = value;
      return;
    }
    if (!value || CONSENT_FIELD.test(key)) return;
    if (key in position) {
      fields[position[key]].value += ', ' + value;
      return;
    }
    if (fields.length >= CONFIG.maxFields) return;
    position[key] = fields.length;
    fields.push({ key: key, value: value });
  });
  return { service: service, fields: fields };
}

function decodeFormPart_(text) {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch (err) {
    return text;
  }
}

function clean_(value, maxLength) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

function buildLead_(input) {
  const formKey = input.service._form;
  const lead = {
    date: new Date(),
    formTitle: Object.prototype.hasOwnProperty.call(FORM_TITLES, formKey) ? FORM_TITLES[formKey] : 'Заявка с сайта',
    name: '',
    phone: '',
    details: [],
    page: pageOf_(input.service._page),
    test: false,
  };
  input.fields.forEach((field) => {
    if (!lead.name && NAME_FIELD.test(field.key)) {
      lead.name = field.value.slice(0, 200);
    } else if (!lead.phone && PHONE_FIELD.test(field.key)) {
      lead.phone = field.value.slice(0, 100);
    } else {
      lead.details.push({
        label: field.key.replace(/[\s:]+$/, ''),
        value: field.value === 'on' ? 'да' : field.value,
      });
    }
  });
  return lead;
}

/** «eurolagi.eu/calc» — только для своих адресов, чужие ссылки в письмо не попадают. */
function pageOf_(url) {
  const match = /^https?:\/\/([^\/?#\s]+)(\/[^?#\s]*)?/i.exec(String(url || ''));
  if (!match || !CONFIG.allowedHosts.test(match[1])) return '';
  return (match[1] + (match[2] || '/')).slice(0, 200);
}

/** Простая защита от спама. Отсеянное не теряется — оно лежит на листе «Спам». */
function spamReason_(lead, service) {
  if (service._honey) return 'заполнено скрытое поле';
  if (service._ajax !== '1') return 'отправлено в обход сайта';
  if (lead.phone.replace(/\D/g, '').length < 5) return 'нет номера телефона';
  const text = [lead.name].concat(lead.details.map((d) => d.value)).join(' ');
  if ((text.match(/https?:\/\/|www\./gi) || []).length >= 3) return 'много ссылок';
  return '';
}

/** Ключ для поиска повторов: та же форма с теми же данными. */
function repeatKey_(lead) {
  const fingerprint = [lead.formTitle, lead.test, lead.name, lead.phone]
    .concat(lead.details.map((d) => d.label + '=' + d.value))
    .join('\n');
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, fingerprint, Utilities.Charset.UTF_8);
  return 'lead:' + Utilities.base64EncodeWebSafe(digest);
}

function forgetRepeat_(cache, key) {
  try {
    cache.remove(key);
  } catch (err) {
    console.error('Не удалось сбросить ключ повтора', err && err.stack ? err.stack : err);
  }
}

/** Не больше maxEmailsPerHour писем в час — на случай атаки на форму. */
function takeEmailSlot_() {
  return withLock_(() => {
    const cache = CacheService.getScriptCache();
    const key = 'sent:' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
    const count = Number(cache.get(key)) || 0;
    if (count >= CONFIG.maxEmailsPerHour) return false;
    cache.put(key, String(count + 1), 3600);
    return true;
  });
}

function isEmailList_(value) {
  return Boolean(value) && value.split(',').every((part) => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(part.trim()));
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Таблица
// ---------------------------------------------------------------------------

function appendLead_(sheetName, lead, status) {
  const sheet = sheet_(sheetName);
  sheet.appendRow([
    lead.date,
    text_((lead.test ? 'ТЕСТ · ' : '') + lead.formTitle),
    text_(lead.name),
    text_(lead.phone),
    text_(lead.details.map((d) => d.label + ': ' + d.value).join('\n')),
    text_(lead.page),
    text_(status),
  ]);
  const row = sheet.getLastRow();
  // Формат даты задаём самой строке: он не зависит от того, как оформлены пустые ячейки листа.
  sheet.getRange(row, 1).setNumberFormat(DATE_FORMAT);
  return row;
}

/** Значение как текст: Таблица не превратит его в формулу, число или дату. */
function text_(value) {
  const text = String(value == null ? '' : value);
  return text ? "'" + text : '';
}

function sheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    prepareLeadSheet_(sheet);
  }
  return sheet;
}

/** Один раз после создания таблицы: выберите setup и нажмите «Выполнить». Повторный запуск безопасен. */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.setSpreadsheetTimeZone(CONFIG.timeZone);

  const sheets = ss.getSheets();
  let leads = ss.getSheetByName(CONFIG.leadsSheet);
  if (!leads && sheets.length === 1 && sheets[0].getLastRow() === 0) leads = sheets[0].setName(CONFIG.leadsSheet);
  if (!leads) leads = ss.insertSheet(CONFIG.leadsSheet);
  prepareLeadSheet_(leads);

  const summary = ss.getSheetByName(CONFIG.summarySheet) || ss.insertSheet(CONFIG.summarySheet);
  prepareSummary_(summary);

  const spam = ss.getSheetByName(CONFIG.spamSheet) || ss.insertSheet(CONFIG.spamSheet);
  prepareLeadSheet_(spam);

  [leads, summary, spam].forEach((sheet, i) => {
    ss.setActiveSheet(sheet);
    ss.moveActiveSheet(i + 1);
  });
  ss.setActiveSheet(leads);
}

/** Оформление листа заявок. Повторный запуск не трогает данные, добавленные вручную столбцы и свои правила подсветки. */
function prepareLeadSheet_(sheet) {
  sheet.getRange(1, 1, 1, HEADERS.length)
    .setValues([HEADERS])
    .setFontWeight('bold')
    .setBackground('#fde3c4')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);
  COLUMN_WIDTHS.forEach((width, i) => sheet.setColumnWidth(i + 1, width));
  // Пустые столбцы справа убираем; столбцы, в которые что-то вписали, остаются.
  const usedColumns = Math.max(HEADERS.length, sheet.getLastColumn());
  if (sheet.getMaxColumns() > usedColumns) sheet.deleteColumns(usedColumns + 1, sheet.getMaxColumns() - usedColumns);

  const rows = sheet.getMaxRows() - 1;
  sheet.getRange(2, 1, rows, HEADERS.length).setVerticalAlignment('top');
  sheet.getRange(2, 1, rows, 1).setNumberFormat(DATE_FORMAT);
  sheet.getRange(2, 5, rows, 1).setWrap(true);

  const status = sheet.getRange(2, STATUS_COLUMN, rows, 1);
  const statusRules = STATUS_STYLES.map((style) => {
    const rule = SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith(style.prefix).setRanges([status]);
    if (style.background) rule.setBackground(style.background);
    if (style.fontColor) rule.setFontColor(style.fontColor);
    return rule.build();
  });
  const otherRules = sheet.getConditionalFormatRules().filter((rule) => !isStatusRule_(rule));
  sheet.setConditionalFormatRules(otherRules.concat(statusRules));
}

/** Правило подсветки, которое ставит этот скрипт (его при повторном запуске заменяем, остальные сохраняем). */
function isStatusRule_(rule) {
  const condition = rule.getBooleanCondition();
  if (!condition || condition.getCriteriaType() !== SpreadsheetApp.BooleanCriteria.TEXT_STARTS_WITH) return false;
  const prefix = String(condition.getCriteriaValues()[0]);
  return (
    STATUS_STYLES.some((style) => style.prefix === prefix) &&
    rule.getRanges().every((range) => range.getColumn() === STATUS_COLUMN && range.getNumColumns() === 1)
  );
}

function prepareSummary_(sheet) {
  const leads = "'" + CONFIG.leadsSheet + "'!";
  const spam = "'" + CONFIG.spamSheet + "'!";
  sheet.clear();
  const sep = argumentSeparator_(sheet);

  sheet.getRange('A1').setValue('Заявки с сайта ' + CONFIG.site).setFontSize(14).setFontWeight('bold');
  sheet.getRange('A2')
    .setValue('Считается автоматически. Кому уходят письма: Расширения → Apps Script → Настройки проекта → Свойства скрипта → LEAD_RECIPIENT.')
    .setFontSize(9)
    .setFontColor('#8a8a8a');

  const labels = [['Всего заявок'], ['За последние 7 дней'], ['За последние 30 дней'], ['В этом месяце'], ['Отсеяно как спам']];
  const formulas = [
    ['=COUNTA(' + leads + 'A2:A)'],
    ['=COUNTIF(' + leads + 'A2:A' + sep + '">="&(TODAY()-6))'],
    ['=COUNTIF(' + leads + 'A2:A' + sep + '">="&(TODAY()-29))'],
    ['=COUNTIF(' + leads + 'A2:A' + sep + '">="&(EOMONTH(TODAY()' + sep + '-1)+1))'],
    ['=COUNTA(' + spam + 'A2:A)'],
  ];
  sheet.getRange(4, 1, labels.length, 1).setValues(labels);
  sheet.getRange(4, 2, formulas.length, 1).setFormulas(formulas).setFontWeight('bold').setHorizontalAlignment('left');

  const query =
    'select year(A), month(A)+1, count(A) where A is not null ' +
    'group by year(A), month(A)+1 pivot B ' +
    'order by year(A) desc, month(A)+1 desc ' +
    "label year(A) 'Год', month(A)+1 'Месяц'";
  sheet.getRange('A10').setValue('По месяцам и формам').setFontWeight('bold');
  sheet.getRange('A11').setFormula(
    '=IFERROR(QUERY(' + leads + 'A2:B' + sep + '"' + query + '"' + sep + '0)' + sep + '"Пока нет заявок")'
  );

  sheet.setColumnWidth(1, 220);
  sheet.setColumnWidths(2, 5, 150);
}

/**
 * Разделитель аргументов в формулах. Таблица разбирает формулы из скрипта по своей
 * локали: где дробная часть пишется через запятую (локаль «Россия»), аргументы
 * разделяются «;», а формула с запятыми превращается в #ERROR!. Проверяем, как
 * Таблица показывает 1/2, — саму локаль не трогаем.
 */
function argumentSeparator_(sheet) {
  const probe = sheet.getRange('A1').setFormula('=1/2');
  SpreadsheetApp.flush();
  const decimalComma = probe.getDisplayValue().indexOf(',') >= 0;
  probe.clearContent();
  return decimalComma ? ';' : ',';
}

// ---------------------------------------------------------------------------
// Письмо
// ---------------------------------------------------------------------------

/** Письмо через Gmail API: так можно отправить с алиаса info@tarkva.ee при узком доступе «только отправка». */
function sendLeadEmail_(lead, recipient) {
  const boundary = '=_lead_' + Utilities.getUuid().replace(/-/g, '');
  const mime = [
    'From: ' + encodeWord_(CONFIG.senderName) + ' <' + CONFIG.senderAddress + '>',
    'To: ' + recipient,
    'Subject: ' + encodeWord_(emailSubject_(lead)),
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    '',
    '--' + boundary,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines_(emailText_(lead)),
    '--' + boundary,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines_(emailHtml_(lead)),
    '--' + boundary + '--',
    '',
  ].join('\r\n');
  Gmail.Users.Messages.send({ raw: Utilities.base64EncodeWebSafe(mime) }, 'me');
}

function emailSubject_(lead) {
  const who = [lead.name, lead.phone].filter(Boolean).join(', ');
  const subject = (lead.test ? '[ТЕСТ] ' : '') + 'Заявка с сайта: ' + lead.formTitle + (who ? ' — ' + who : '');
  return subject.replace(/\s+/g, ' ').slice(0, 200);
}

function emailText_(lead) {
  const lines = [];
  if (lead.test) lines.push('ТЕСТОВАЯ ЗАЯВКА — клиенту не отправлялась.', '');
  lines.push('Новая заявка с сайта ' + CONFIG.site + ': ' + lead.formTitle, formatDate_(lead.date), '');
  lines.push('Имя: ' + (lead.name || '—'), 'Телефон: ' + (lead.phone || '—'));
  if (lead.details.length) {
    lines.push('');
    lead.details.forEach((d) => lines.push(d.label + ': ' + d.value));
  }
  if (lead.page) lines.push('', 'Страница: ' + lead.page);
  return lines.join('\r\n');
}

function emailHtml_(lead) {
  const tel = telHref_(lead.phone);
  const preheader = [lead.name, lead.phone, lead.formTitle].filter(Boolean).join(' · ');
  const details = lead.details
    .map(
      (d) =>
        '<tr>' +
        '<td style="padding:10px 14px 10px 0;border-top:1px solid #f1e6d8;color:#8a8178;font-size:14px;line-height:20px;vertical-align:top;width:42%;">' +
        esc_(d.label) +
        '</td>' +
        '<td style="padding:10px 0;border-top:1px solid #f1e6d8;color:#1f1d1a;font-size:15px;line-height:20px;vertical-align:top;">' +
        multiline_(d.value) +
        '</td>' +
        '</tr>'
    )
    .join('');

  let call = '';
  if (tel) {
    call =
      '<a href="' + esc_(tel) + '" style="display:inline-block;background:#1f1d1a;color:#ffffff;text-decoration:none;' +
      'font-size:17px;font-weight:700;line-height:22px;padding:13px 22px;border-radius:12px;">Позвонить: ' + esc_(lead.phone) + '</a>';
  } else if (lead.phone) {
    call = '<div style="font-size:17px;font-weight:700;">Телефон: ' + esc_(lead.phone) + '</div>';
  }

  return [
    '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + esc_(lead.formTitle) + '</title></head>',
    '<body style="margin:0;padding:0;background:#f6f1ea;">',
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + esc_(preheader) + '</div>',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f1ea;">',
    '<tr><td align="center" style="padding:28px 12px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;' +
      "border:1px solid #f0dcc4;border-radius:16px;font-family:Montserrat,'Segoe UI',Roboto,Arial,sans-serif;color:#1f1d1a;\">",
    '<tr><td style="height:6px;line-height:6px;font-size:0;background:#ffa84b;border-radius:16px 16px 0 0;">&nbsp;</td></tr>',
    lead.test
      ? '<tr><td style="padding:12px 28px;background:#fff6d6;color:#7a5b00;font-size:13px;font-weight:700;">Тестовая заявка — клиенту не отправлялась</td></tr>'
      : '',
    '<tr><td style="padding:24px 28px 4px;">',
    '<div style="font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#e58a2c;">EuroLagi · ' + esc_(lead.formTitle) + '</div>',
    '<div style="margin-top:10px;font-size:26px;line-height:32px;font-weight:700;">' + (lead.name ? esc_(lead.name) : 'Имя не указано') + '</div>',
    '<div style="margin-top:4px;font-size:13px;color:#8a8178;">' + esc_(formatDate_(lead.date)) + '</div>',
    '</td></tr>',
    call ? '<tr><td style="padding:18px 28px 6px;">' + call + '</td></tr>' : '',
    details
      ? '<tr><td style="padding:18px 28px 6px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' + details + '</table></td></tr>'
      : '',
    '<tr><td style="padding:22px 28px 26px;color:#a39a90;font-size:12px;line-height:18px;">',
    'Заявка с сайта ' + esc_(CONFIG.site) + (lead.page ? ' · ' + esc_(lead.page) : '') + '<br>Письмо отправлено автоматически.',
    '</td></tr>',
    '</table>',
    '</td></tr></table>',
    '</body></html>',
  ].join('');
}

function formatDate_(date) {
  return Utilities.formatDate(date, CONFIG.timeZone, 'dd.MM.yyyy, HH:mm');
}

function telHref_(phone) {
  const cleaned = String(phone || '').replace(/[^\d+]/g, '');
  const normalized = cleaned.charAt(0) + cleaned.slice(1).replace(/\+/g, '');
  return normalized.replace(/\D/g, '').length >= 5 ? 'tel:' + normalized : '';
}

function esc_(value) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => map[ch]);
}

function multiline_(value) {
  return esc_(value).replace(/\n/g, '<br>');
}

/** Заголовок письма в кодировке RFC 2047: кусками по 45 байт UTF-8. */
function encodeWord_(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words = [];
  let chunk = '';
  Array.from(text).forEach((ch) => {
    if (chunk && utf8Length_(chunk + ch) > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  });
  if (chunk) words.push(chunk);
  return words.map((word) => '=?UTF-8?B?' + Utilities.base64Encode(word, Utilities.Charset.UTF_8) + '?=').join('\r\n ');
}

function utf8Length_(text) {
  return encodeURIComponent(text).replace(/%[0-9A-F]{2}/gi, '_').length;
}

function base64Lines_(text) {
  return Utilities.base64Encode(text, Utilities.Charset.UTF_8).replace(/(.{76})(?=.)/g, '$1\r\n');
}

// ---------------------------------------------------------------------------
// Ответы
// ---------------------------------------------------------------------------

function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

/** Страница для отправки без JavaScript (обычно так приходят только боты). */
function thankYouPage_(ok) {
  const title = ok ? 'Спасибо! Заявка получена.' : 'Не получилось отправить заявку.';
  const html =
    '<div style="font-family:Montserrat,Arial,sans-serif;max-width:440px;margin:15vh auto;padding:0 20px;text-align:center;color:#1f1d1a;">' +
    '<h1 style="font-size:24px;margin:0 0 12px;">' + title + '</h1>' +
    '<p style="font-size:16px;line-height:1.5;margin:0 0 20px;">Если вопрос срочный, позвоните нам: ' +
    '<a href="' + CONFIG.sitePhoneHref + '" style="color:#e58a2c;">' + CONFIG.sitePhone + '</a></p>' +
    '<p><a href="' + CONFIG.siteUrl + '" target="_top" style="color:#1f1d1a;">← Вернуться на сайт</a></p>' +
    '</div>';
  return HtmlService.createHtmlOutput(html).setTitle('EuroLagi').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------------------------------------------------------------------------
// Проверка из редактора
// ---------------------------------------------------------------------------

/** Тестовая заявка: строка появится на листе «Заявки», письмо уйдёт на TEST_RECIPIENT. */
function sendTestLead() {
  const token = PropertiesService.getScriptProperties().getProperty('TEST_TOKEN');
  if (!token) throw new Error('Сначала задайте свойство скрипта TEST_TOKEN');
  const service = Object.assign(Object.create(null), {
    _form: 'callback',
    _ajax: '1',
    _test: token,
    _page: CONFIG.siteUrl,
  });
  const ok = handleLead_({
    service: service,
    fields: [
      { key: 'Имя', value: 'Проверка ' + Utilities.formatDate(new Date(), CONFIG.timeZone, 'HH:mm:ss') },
      { key: 'Номер телефона', value: '+372 5000 0000' },
    ],
  });
  console.log(ok ? 'Готово: письмо ушло на TEST_RECIPIENT' : 'Не получилось — смотрите столбец «Письмо» на листе «Заявки»');
}
