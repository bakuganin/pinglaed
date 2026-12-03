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
  // Страницы, адрес которых можно показать в письме: сайт, его копии на Vercel и локальная проверка.
  allowedHosts: /^(?:(?:www\.)?eurolagi\.eu|eurolagi(?:-[\w-]+)?\.vercel\.app|localhost|127\.0\.0\.1)(?::\d+)?$/i,
  timeZone: 'Europe/Tallinn',
  maxEmailsPerHour: 30,
  repeatWindowSeconds: 600,
  maxFields: 40,
  maxPairs: 200,
  maxValueLength: 2000,
  // Имя показываем целиком: у полей имени на сайте maxlength=256, а в имя иногда пишут саму просьбу.
  maxNameLength: 256,
  // До удаления тегов поле может быть длиннее: в заявку всё равно попадает не больше maxValueLength символов.
  maxRawValueLength: 4000,
  maxRawKeyLength: 300,
  // В ячейке Таблицы не больше 50 000 символов; в письме детали заявки всегда целиком.
  maxCellLength: 49000,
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
// HTML-разметка в том, что вписали в форму (plainText_)
// ---------------------------------------------------------------------------

// Убираем только то, что точно похоже на разметку; спорный текст остаётся как есть.
// «<имя …>» — тег, если имя и атрибуты как в настоящей разметке (латиница; без значения — только checked,
// nowrap, data-… и т. п.) и при этом:
//   • у атрибута значение в кавычках сразу после «=»: <span class="x">;
//   • или дальше есть пара «</имя>»: <o:p>…</o:p>, <B>…</B>, <font color=red>…</font>;
//   • или это известный тег без атрибутов: <b>, <br/>. Но <B> и <Mark> без пары и «<<frame>>» — это слова.
// Тег и без этого, если у атрибута разметки (src, href, on…) значение сразу после «=» и до него в «<…>» нет слов
// текста: <img src=x onerror=alert(1)>. style=, background= и action= так не считаем: «<a month. Background=white».
// Незакрытый тег в конце текста («… <img src=x onerror=alert(1)//») убираем только по значению атрибута.
// «</имя>» убираем целиком, а «</имя» без «>» («<b>Срочно</b Перезвоните…») — только «</имя» известного тега.
// Ещё убираем комментарии, <!DOCTYPE>, <?xml …?>, CDATA (текст из него остаётся) и script/style с содержимым
// (если есть пара «</script>», то при любых атрибутах).
// Остаются текстом: «< 5 м», «<3», «<<Track>>», «<s.ivanov@mail.ee>», «<tg:ivan>», «если a<b … a>b», «a<b ja h=2.7 m»,
// «in <a week, color = "white"», «a<b, laius = "3,2 m"», «=IF(A1<B1, C1="x", 0)».
const HTML_TAG_NAMES = new Set(
  (
    'a abbr acronym address area article aside audio b base basefont bdi bdo bgsound big blink blockquote body br ' +
    'button canvas caption center cite code col colgroup data datalist dd del details dfn dialog dir div dl dt em ' +
    'embed fieldset figcaption figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html i ' +
    'iframe image img input ins isindex kbd keygen label layer legend li link main map mark marquee math menu meta ' +
    'meter nav nobr noembed noframes noindex noscript object ol optgroup option output p param picture plaintext pre ' +
    'progress q rp rt ruby s samp script search section select slot small source span strike strong style sub ' +
    'summary sup svg table tbody td template textarea tfoot th thead time title tr track tt u ul var video wbr xmp'
  ).split(' ')
);
// Что остаётся на месте тега: пустая строка (абзац), перенос строки или пробел (закрывающие td/th).
const PARAGRAPH_TAG_NAMES = new Set(
  (
    'address article aside blockquote dl fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr main nav ol p ' +
    'pre section table ul'
  ).split(' ')
);
const LINE_TAG_NAMES = new Set('caption dd div dt figcaption legend li tbody tfoot thead tr'.split(' '));
const CELL_TAG_NAMES = new Set(['td', 'th']);
const BLOCK_TAG_NAMES = new Set(['script', 'style']); // убираются вместе с содержимым
// Атрибуты, которые бывают только в разметке: если у такого есть значение, это тег.
const MARKUP_ATTR_RE = /^(?:on[a-z]{3,}|src|srcset|href|xlink:href|style|action|formaction|background|dynsrc|lowsrc|poster|codebase)$/i;
// Из них бывают и словами в тексте: «Room style=loft», «Background=dark blue», «action=-20%».
const PROSE_ATTR_RE = /^(?:style|background|action)$/i;
// Имя тега кончается буквой или цифрой, без «,;!?»: «a<b, c="x"», «<B1;», «<a.» — это текст.
const ELEMENT_NAME_RE = /^[^,;!?]*[\p{L}\p{N}]$/u;
// Имена атрибутов в разметке латинские: class, data-id, xmlns:o, @click. «week.», «Перезвоните» — это текст.
const ATTR_NAME_RE = /^[a-z_:@](?:[-\w:.@]*\w)?$/i;
// Атрибуты, которые пишут без значения: <td nowrap>, <input checked>. Слова в «<a week if possible …>» — не они.
const BOOLEAN_ATTR_NAMES = new Set(
  (
    'allowfullscreen async autofocus autoplay border checked compact contenteditable controls crossorigin declare ' +
    'default defer disabled download draggable formnovalidate hidden inert ismap itemscope loop multiple muted nohref ' +
    'nomodule noresize noshade novalidate nowrap open playsinline readonly required reversed scoped seamless selected ' +
    'spellcheck truespeed'
  ).split(' ')
);
const TITLE_CASE_RE = /^[A-Z](?:[a-z][a-z0-9]*)?$/; // <B>, <Mark>, <Track> — так пишут слова
const UPPER_CASE_RE = /^[A-Z][A-Z0-9]+$/; // <BR>, <IMG>, <BODY> — старый HTML и наборы для проверки XSS
// Временные метки на месте убранного (clean_ убирает такие символы из присланного текста).
const MARK_LINE = '\u0001'; // перенос строки: </div>, <li>
const MARK_BR = '\u0002'; // <br>
const MARK_PARAGRAPH = '\u0003'; // пустая строка: <p>, <ul>, <table>
const MARK_SPACE = '\u0004'; // пробел между ячейками таблицы: </td>
const MARK_GAP = '\u0005'; // просто тег: на его месте ничего, пробелы вокруг не удваиваются
// Сколько раз повторять разбор: из «<<b>b>» после первого прохода остаётся «<b>».
const MAX_ROUNDS = 10;

// Внутри «<!…>» и «<?…>» — только одна строка: «<?>» или «<!важно>» в тексте не трогаем.
const CONDITIONAL_RE = /<!\[(?:end)?if\b[^\]<>\n]*\]>/iy; // <![if …]> и <![endif]> из Word
const DOCTYPE_RE = /<!doctype\b[^<>\n]*>/iy;
const INSTRUCTION_RE = /<\?[a-z][^<>\n]*>/iy; // <?xml …?>
const BLOCK_END_RE = /<\/(script|style)(?=[\t\n\f\r \/>])[^<>]*>/gi;
// Для поиска пар «<имя>…</имя>»: имя тега — всё от латинской буквы до пробела, «/», «>» (как в HTML).
const OPENER_NAME_RE = /<([a-z][^\t\n\f\r \/<>"'=\u0001-\u0005]*)/gi;
// После имени — сразу «>» или разделитель: так длинное «</aaaa…» без «>» проверяется за один проход, без перебора.
const CLOSER_NAME_RE = /<\/[\t\n\f\r ]*([a-z][^\t\n\f\r \/<>"'=\u0001-\u0005]*)(?:[\t\n\f\r \/"'=\u0001-\u0005][^<>]*)?>/gi;
// Запасной вариант для вложенности глубже MAX_ROUNDS уровней (так пишут только боты): всё, что похоже на тег.
const LOOSE_TAG_RE = /^<[\u0001-\u0005]*(\/?)[\t\n\f\r \u0001-\u0005]*([a-z][^\t\n\f\r \/<>\u0001-\u0005]*)[^<>]*>$/i;
const LOOSE_OTHER_RE = /^<[\u0001-\u0005]*[!?][^<>]*>$/;

// Ссылка в разметке: <a … href=…> или BBCode [url=…]…[/url]. Без флага g: .test() не помнит позицию между вызовами.
const LINK_MARKUP_RE = /<a[\s/](?:"[^"]*"|'[^']*'|[^<>"'])*?href\s*=/i;
// То же без учёта кавычек: «<a title=don't href=…>», «<a title=a<b href=…>».
const LINK_MARKUP_LOOSE_RE = /<a[\s/][^>]{0,300}?\bhref\s*=/i;
const BBCODE_LINK_RE = /\[url=[^\]\s]{1,500}\]|\[url\][^[\]]{1,500}\[\/url\]/i;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'[\]()]+/gi;
// maxlength полей форм сайта (256 — поля Webflow, 64 и 1500 — телефон и сообщение в js/leads.js).
// Ссылку в конце поля ровно такой длины браузер мог обрезать.
const PAGE_MAX_LENGTHS = [64, 256, 1500];
// CR и LF бывают только в textarea «Сообщение» (js/leads.js): из input браузер их убирает.
const TEXTAREA_MAX_LENGTH = 1500;
// Знаки в конце найденной ссылки, которые к ней не относятся: «www.x.ee», www.x.ee… — это www.x.ee.
const URL_TAIL_CHARS = '/.,;:!?»«“”„‘’›‹…–—';
// Невидимые символы, которыми прячут теги: «<\u200bb>», «<\u2060a href=…>».
const INVISIBLE_RE =
  /[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufff8]|\ud82f[\udca0-\udca3]|\ud834[\udd73-\udd7a]|[\udb40-\udb43][\udc00-\udfff]/g;
// Соединители и селекторы вариантов нужны эмодзи (👨\u200d👩\u200d👧, ❤\ufe0f), поэтому внутри тега убираем их только после латиницы, «<» и «/».
const JOINER_RE = /[\u034f\u200c\u200d\ufe00-\ufe0f]/g;
const TAG_JOINER_RE = /(?<=[<\/a-z0-9])[\u034f\u200c\u200d\ufe00-\ufe0f]+/gi;
const HIDDEN_ANY_RE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufff8\ud82f\ud834\udb40-\udb43]/;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', ndash: '–', mdash: '—', hellip: '…',
  laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', bull: '•', middot: '·',
  euro: '€', copy: '©', reg: '®', trade: '™', times: '×', deg: '°', sup2: '²', sup3: '³', plusmn: '±', minus: '−',
});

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

  const spam = spamReason_(lead, input);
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
    result = { ok: false, status: 'ошибка отправки: ' + cut_(String(err && err.message ? err.message : err), 300) };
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
    String(post.contents || '').split('&', CONFIG.maxPairs).forEach((part) => {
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
  pairs.slice(0, CONFIG.maxPairs).forEach((pair) => {
    const key = clean_(pair[0], CONFIG.maxRawKeyLength);
    const value = clean_(pair[1], CONFIG.maxRawValueLength);
    if (!key) return;
    if (key.charAt(0) === '_') {
      service[key] = value;
      return;
    }
    if (!value || CONSENT_FIELD.test(key)) return;
    // CR и LF бывают только в textarea: из input браузер их убирает, а \v и U+2028 оставляет (clean_ делает из них \n).
    const lines = value.indexOf('\n') >= 0 && /[\r\n]/.test(String(pair[1]));
    // Поле с тем же именем (несколько галочек) — ещё одно значение того же поля.
    if (key in position) {
      const field = fields[position[key]];
      const room = CONFIG.maxRawValueLength - field.size;
      if (room > 0) {
        field.values.push(cut_(value, room));
        field.size += Math.min(value.length, room);
        field.lines = lines;
      }
      return;
    }
    if (fields.length >= CONFIG.maxFields) return;
    position[key] = fields.length;
    fields.push({ key: key, values: [value], size: value.length, lines: lines });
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
  const text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    // \v и \f — так Word копирует перенос строки (Shift+Enter) и разрыв страницы; NEL и U+2028 — тоже переносы строки
    .replace(/[\u000b\u000c\u0085\u2028]/g, '\n')
    .replace(/\u2029/g, '\n\n') // разделитель абзацев
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, '')
    .trim();
  return cut_(text, maxLength);
}

/** Первые max символов текста; эмодзи (суррогатную пару) пополам не режем. */
function cut_(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head;
}

/**
 * Текст без HTML-разметки: даже если в форму вписали теги, в письме и таблице их не видно.
 * Текст, в котором нет разметки, возвращается как есть. Если среди убранных тегов была ссылка
 * <a href=…>, ставит seen.link = true (seen — необязательный объект).
 */
function plainText_(value, seen) {
  const text = String(value == null ? '' : value);
  if (text.indexOf('<') < 0) return text;
  const ctx = { removed: 0, link: false, closers: new Set(), upperCaseHtml: false };
  let out = stripMarkup_(text.replace(/[\u0001-\u0005]/g, ''), ctx);
  if (ctx.removed) {
    // Сущности раскрываем после тегов, чтобы не сломать атрибуты. Если из «&lt;b&gt;» получился тег, убираем и его.
    out = decodeEntities_(textFromMarks_(out));
    for (let pass = 0; pass < 2 && out.indexOf('<') >= 0; pass++) {
      const before = ctx.removed;
      const next = stripMarkup_(out, ctx);
      if (ctx.removed === before) break;
      out = textFromMarks_(next);
    }
  }
  if (seen && ctx.link) seen.link = true;
  return ctx.removed ? out.trim() : text;
}

/** Убирает разметку, на её месте оставляет метки MARK_*. Сколько убрано — в ctx.removed. */
function stripMarkup_(text, ctx) {
  let out = text;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const next = stripRound_(out, ctx);
    if (next === out) return out;
    out = next;
  }
  out = looseStrip_(out, ctx);
  for (let round = 0; round < 2; round++) {
    const next = stripRound_(out, ctx);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Один проход по тексту слева направо: убирает разметку, которая видна в нём сейчас. */
function stripRound_(text, ctx) {
  const s = dropLoneOpeners_(unhideTags_(text));
  const pairs = pairTags_(s);
  const memo = Object.create(null); // найденные концы комментариев и блоков, чтобы не искать их заново
  const pieces = [];
  let copied = 0;
  let p = s.indexOf('<');
  while (p >= 0) {
    const found = markupAt_(s, p, ctx, pairs.paired, memo);
    if (found) {
      pieces.push(s.slice(copied, p), found.mark);
      copied = found.end;
      ctx.removed++;
      p = s.indexOf('<', copied);
    } else {
      p = s.indexOf('<', p + 1);
    }
  }
  pieces.push(s.slice(copied));
  // Закрывающий тег без пары может подойти тегу, который откроется на следующих проходах: «<<i></i>x-tag>…</x-tag>».
  pairs.lone.forEach((key) => ctx.closers.add(key));
  // Метки сразу после «<» или «</» убираем: «<\u0005b>» на следующем проходе — это «<b>».
  return stripTrailing_(pieces.join(''), ctx).replace(/(<\/?)[\u0001-\u0005]+/g, '$1');
}

/** Разметка, которая начинается в позиции p: { end, mark } или null, если это текст. */
function markupAt_(s, p, ctx, paired, memo) {
  const next = s.charAt(p + 1);
  if (next === '!') {
    if (s.startsWith('<!--', p)) {
      const end = commentEnd_(s, p, memo);
      return end < 0 ? { end: p + 4, mark: '' } : { end: end, mark: MARK_GAP };
    }
    if (s.startsWith('<![CDATA[', p)) {
      const close = nextIndex_(s, ']]>', p + 9, memo);
      return close < 0 ? { end: p + 9, mark: '' } : { end: close + 3, mark: s.slice(p + 9, close) };
    }
    return stickyMarkup_(s, p, CONDITIONAL_RE) || stickyMarkup_(s, p, DOCTYPE_RE);
  }
  if (next === '?') return stickyMarkup_(s, p, INSTRUCTION_RE);
  if (next === '/') return closerAt_(s, p, ctx);
  const tag = parseTag_(s, p, s.length);
  if (!tag || tag.open) return null; // незакрытый тег в конце текста разбирает stripTrailing_
  noteLink_(tag, ctx);
  if (!isTag_(tag, s, p, ctx, paired)) return null;
  const name = tag.name.toLowerCase();
  if (BLOCK_TAG_NAMES.has(name) && !TITLE_CASE_RE.test(tag.name)) {
    const end = blockEnd_(s, tag.end, name, memo);
    if (end >= 0) return { end: end, mark: MARK_GAP };
  }
  noteUpperCase_(tag.name, ctx);
  return { end: tag.end, mark: tagMark_(name, false) };
}

/**
 * Закрывающий тег с позиции p. «</имя>» убираем целиком. Если «>» после имени нет, а дальше текст
 * («<b>Срочно</b Перезвоните…» — опечатка), убираем только «</имя» известного тега: текст после него остаётся.
 */
function closerAt_(s, p, ctx) {
  // Разбираем только до ближайшего «<» или «>»: кавычки не уводят разбор дальше («</x 'y='</x 'y='…» — быстро).
  let stop = p + 2;
  while (stop < s.length && s.charCodeAt(stop) !== 60 && s.charCodeAt(stop) !== 62) stop++;
  const tag = s.charCodeAt(stop) === 62 ? parseTag_(s, p, stop + 1) : null;
  if (tag && !tag.open && wellFormedAttrs_(tag.attrs)) {
    noteUpperCase_(tag.name, ctx);
    return { end: tag.end, mark: tagMark_(tag.name.toLowerCase(), true) };
  }
  let i = p + 2;
  while (i < s.length && isTagSpace_(s.charCodeAt(i))) i++;
  if (!isLetter_(s.charCodeAt(i))) return null;
  const from = i;
  while (i < s.length && isNameChar_(s.charCodeAt(i))) i++;
  const name = s.slice(from, i);
  // После имени нужен пробел и текст; если до конца только пробелы, решает stripTrailing_.
  if (!HTML_TAG_NAMES.has(name.toLowerCase()) || !isTagSpace_(s.charCodeAt(i)) || bareTail_(s, i - 1, s.length)) return null;
  noteUpperCase_(name, ctx);
  return { end: i, mark: tagMark_(name.toLowerCase(), true) };
}

/** <BR>, <IMG>: в тексте старый HTML большими буквами — тогда <B> и <P> без пары тоже теги. */
function noteUpperCase_(name, ctx) {
  if (UPPER_CASE_RE.test(name) && HTML_TAG_NAMES.has(name.toLowerCase())) ctx.upperCaseHtml = true;
}

/**
 * Разбирает «<имя атрибуты>» или «</имя атрибуты>» с позиции p по правилам HTML. Возвращает null, если это не тег,
 * или { name, closing, attrs: [{ name, value, quoted, spaced }], attrText, end, open }.
 * open — тег не закрыт до конца текста (до length): «… <img src=x onerror=alert(1)//».
 */
function parseTag_(s, p, length) {
  let i = p + 1;
  const closing = s.charCodeAt(i) === 47; // «/»
  if (closing) {
    i++;
    while (i < length && isTagSpace_(s.charCodeAt(i))) i++;
  }
  if (!isLetter_(s.charCodeAt(i)) || i >= length) return null;
  const nameStart = i;
  while (i < length && isNameChar_(s.charCodeAt(i))) i++;
  const tag = { name: s.slice(nameStart, i), closing: closing, attrs: [], attrText: '', end: 0, open: false };
  const finish = (at) => {
    if (at >= length || s.charCodeAt(at) === 60) {
      tag.open = true;
      tag.end = length;
    } else {
      tag.end = at + 1;
    }
    tag.attrText = s.slice(nameStart + tag.name.length, at);
    return tag;
  };

  let afterQuote = false;
  let tagsInValues = 0;
  for (;;) {
    const from = i;
    while (i < length && (isTagSpace_(s.charCodeAt(i)) || s.charCodeAt(i) === 47)) i++;
    if (i >= length) return finish(i);
    const c = s.charCodeAt(i);
    if (c === 62) return finish(i); // «>»
    if (c === 60) return bareTail_(s, i, length) ? finish(i) : null; // «<» в конце текста — недописанный тег
    if (i === from && !afterQuote) return null; // «<b"…», «<b=…» — не тег
    // Имя атрибута: до пробела, «/», «>», «=» (кавычки внутри имени по правилам HTML допустимы).
    const nameFrom = i;
    i++;
    while (i < length && isAttrNameChar_(s.charCodeAt(i))) i++;
    const attr = { name: s.slice(nameFrom, i), value: null, quoted: false, spaced: false };
    tag.attrs.push(attr);
    afterQuote = false;
    let j = i;
    while (j < length && isTagSpace_(s.charCodeAt(j))) j++;
    if (j >= length || s.charCodeAt(j) !== 61) continue; // атрибут без значения
    attr.spaced = j > i;
    j++;
    const afterEquals = j;
    while (j < length && isTagSpace_(s.charCodeAt(j))) j++;
    if (j > afterEquals) attr.spaced = true;
    const q = s.charCodeAt(j);
    if (j >= length || q === 62) {
      attr.value = ''; // «<span class=>»
      i = j;
    } else if (q === 34 || q === 39) {
      // Значение в кавычках; незакрытая кавычка заканчивается на ближайшем «>». Начало другого тега внутри
      // значения допускаем один раз на тег, иначе «<b 'x='<b 'x='…» разбирался бы от каждого «<b» до конца текста.
      const close = s.indexOf(s.charAt(j), j + 1);
      attr.quoted = true;
      if (close >= 0 && close < length && !(/<[a-z\/]/i.test(s.slice(j + 1, close)) && tagsInValues++ > 0)) {
        attr.value = s.slice(j + 1, close);
        i = close + 1;
        afterQuote = true; // следующий атрибут может идти без пробела: src="x"onerror="…"
      } else {
        const gt = s.indexOf('>', j + 1);
        i = gt >= 0 && gt < length ? gt : length;
        attr.value = s.slice(j + 1, i);
      }
    } else {
      // Без кавычек — до пробела или «>»; «<» внутри можно, если с него не начинается тег: src=x.js?<
      const valueFrom = j;
      while (j < length) {
        const v = s.charCodeAt(j);
        if (isTagSpace_(v) || v === 62 || (v === 60 && startsMarkup_(s.charCodeAt(j + 1)))) break;
        j++;
      }
      attr.value = s.slice(valueFrom, j);
      i = j;
    }
  }
}

/** Тег это или текст: правила — в начале раздела. */
function isTag_(tag, s, p, ctx, paired) {
  const attrs = tag.attrs;
  const named = ELEMENT_NAME_RE.test(tag.name) && wellFormedAttrs_(attrs);
  // «Color = "white"» в тексте — с пробелами вокруг «=», в разметке их не ставят.
  if (named && attrs.some((a) => a.quoted && !a.spaced)) return true;
  // <img src=x onerror=alert(1)//: атрибут разметки со значением (с пробелами вокруг «=» — только в кавычках).
  // Если остальное не похоже на разметку, нужно «=» без пробелов, атрибут до первого слова текста и не style= и т. п.:
  // «in <a week. Room style=loft», «Timeline <a month. Background=dark blue» — это текст.
  // Одни кавычки — не слово текста: «<button ' onclick=alert(1)//>» из наборов для проверки XSS убираем.
  const prose = attrs.findIndex((a) => !ATTR_NAME_RE.test(a.name) && !/^[\\"'\u0060\u2018\u2019\u201c\u201d]+$/.test(a.name));
  const markupAttr = (a, k) =>
    a.value &&
    MARKUP_ATTR_RE.test(a.name) &&
    (named ? a.quoted || !a.spaced : !a.spaced && !PROSE_ATTR_RE.test(a.name) && (prose < 0 || k < prose));
  if (attrs.some(markupAttr)) return true;
  if (tag.open) return false;
  const pairedTag = (paired && paired.has(p)) || ctx.closers.has(pairKey_(tag.name));
  // <script x>…</script> из наборов для проверки XSS убираем с содержимым и при странных атрибутах.
  if (pairedTag && (named || BLOCK_TAG_NAMES.has(tag.name.toLowerCase()))) return true;
  const known = HTML_TAG_NAMES.has(tag.name.toLowerCase());
  // <IMG """>, <BODY onload!#$%…=alert(1)>: известный тег большими буквами, внутри только латиница и «=» или кавычки.
  // Без «<» внутри: тег, растянутый через другие («<BR '…<BR '…>»), не проверяем — от каждого «<BR» это долго.
  if (known && UPPER_CASE_RE.test(tag.name) && /[="']/.test(tag.attrText) && tag.attrText.indexOf('<') < 0 && /^[\t\n\f\r\x20-\x7e\u0001-\u0005]*$/.test(tag.attrText)) {
    return true;
  }
  if (!known || attrs.length) return false;
  if (s.charAt(p - 1) === '<' && s.charAt(tag.end) === '>') return false; // «<<frame>>», «<<TRACK>>»
  // <B> и <Mark> без пары — слова, но в HTML большими буквами («<BR>… <P>») это теги.
  return !TITLE_CASE_RE.test(tag.name) || ctx.upperCaseHtml;
}

/** Атрибуты как в настоящей разметке: латинские имена; без значения — только checked, nowrap, data-… и т. п. */
function wellFormedAttrs_(attrs) {
  return attrs.every(
    (a) => ATTR_NAME_RE.test(a.name) && (a.value !== null || /[-:]/.test(a.name) || BOOLEAN_ATTR_NAMES.has(a.name.toLowerCase()))
  );
}

/** Ссылка <a href=…> — признак спама, даже если сам тег остался текстом. */
function noteLink_(tag, ctx) {
  if (/^a$/i.test(tag.name) && tag.attrs.some((a) => a.value !== null && a.name.toLowerCase() === 'href')) ctx.link = true;
}

/** Пары «<имя>…</имя>»: закрывающий тег достаётся ближайшему открывающему перед ним. */
function pairTags_(s) {
  const paired = new Set();
  const lone = new Set();
  if (s.indexOf('</') < 0) return { paired: paired, lone: lone };
  const events = [];
  for (const m of s.matchAll(OPENER_NAME_RE)) events.push({ at: m.index, key: pairKey_(m[1]), open: true });
  for (const m of s.matchAll(CLOSER_NAME_RE)) events.push({ at: m.index, key: pairKey_(m[1]), open: false });
  events.sort((a, b) => a.at - b.at);
  const stacks = new Map();
  events.forEach((e) => {
    if (!stacks.has(e.key)) stacks.set(e.key, []);
    const stack = stacks.get(e.key);
    if (e.open) stack.push(e.at);
    else if (stack.length) paired.add(stack.pop());
    else lone.add(e.key);
  });
  return { paired: paired, lone: lone };
}

/** <B> пара только для </B>, а <b>, <IMG> и <Img> — без учёта регистра. */
function pairKey_(name) {
  return TITLE_CASE_RE.test(name) ? name : name.toLowerCase();
}

/** Незакрытые теги в конце текста: «… <img src=x onerror=alert(1)//», «…</sp» (обрезано на лимите длины). */
function stripTrailing_(s, ctx) {
  let length = s.length;
  for (;;) {
    let cut = -1;
    let from = length;
    // Ищем с конца; «<b» внутри значения в кавычках («<img alt="a<b" …») пропускаем.
    for (let attempt = 0; attempt < 3 && cut < 0; attempt++) {
      const p = lastTagStart_(s, from - 1);
      if (p < 0) break;
      const tag = parseTag_(s, p, length);
      if (tag && tag.open) {
        if (tag.closing) {
          // Только если в тексте уже нашлась другая разметка и имя латинское: «…</b Перезвоните» и «…</bвечером» — текст.
          if (ctx.removed > 0 && wellFormedAttrs_(tag.attrs) && /^[a-z][a-z0-9:-]*$/i.test(tag.name)) cut = p;
        } else {
          noteLink_(tag, ctx);
          if (isTag_(tag, s, p, ctx, null)) cut = p;
        }
        break;
      }
      from = p;
    }
    if (cut < 0) break;
    length = cut;
    ctx.removed++;
  }
  return length === s.length ? s : s.slice(0, length) + MARK_GAP;
}

function lastTagStart_(s, from) {
  if (from < 0) return -1;
  for (let p = s.lastIndexOf('<', from); p >= 0; p = p > 0 ? s.lastIndexOf('<', p - 1) : -1) {
    const c = s.charCodeAt(p + 1);
    if (isLetter_(c) || c === 47) return p;
  }
  return -1;
}

/** Для вложенности глубже MAX_ROUNDS: стек позиций «<», каждый символ смотрим один раз. */
function looseStrip_(text, ctx) {
  const out = [];
  const opens = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '<') {
      opens.push(out.length);
    } else if (ch === '>' && opens.length) {
      const at = opens.pop();
      const candidate = out.slice(at).join('') + '>';
      const tag = LOOSE_TAG_RE.exec(candidate);
      if (tag || LOOSE_OTHER_RE.test(candidate)) {
        out.length = at;
        if (tag) {
          if (!tag[1] && /^a$/i.test(tag[2]) && /[\t\n\f\r \/\u0001-\u0005]href[\t\n\f\r ]*=/i.test(candidate)) ctx.link = true;
          out.push(tagMark_(tag[2].toLowerCase(), Boolean(tag[1])));
        } else {
          const cdata = /^<[\u0001-\u0005]*!\[CDATA\[([\s\S]*)\]\]>$/.exec(candidate);
          out.push(cdata ? cdata[1] : MARK_GAP);
        }
        ctx.removed++;
        continue;
      }
      opens.length = 0; // внутри внешних «<» теперь есть «>»: тегами они уже не станут
    }
    out.push(ch);
  }
  return out.join('');
}

/** Убирает «<!--» и «<![CDATA[», у которых нет конца: склеенный текст проверят на этом же проходе. */
function dropLoneOpeners_(s) {
  if (s.indexOf('<!') < 0) return s;
  const lastComment = Math.max(s.lastIndexOf('-->'), s.lastIndexOf('--!>'));
  const lastCdata = s.lastIndexOf(']]>');
  return s.replace(/<!--|<!\[CDATA\[/g, (m, at) => {
    if (m === '<!--') return at + 2 <= lastComment ? m : '';
    return at + 9 <= lastCdata ? m : '';
  });
}

/** Конец комментария «<!-- … -->» (или «--!>»); «<!-->» и «<!--->» — пустые комментарии. */
function commentEnd_(s, p, memo) {
  const a = nextIndex_(s, '-->', p + 2, memo);
  const b = nextIndex_(s, '--!>', p + 2, memo);
  if (a < 0 && b < 0) return -1;
  return b < 0 || (a >= 0 && a < b) ? a + 3 : b + 4;
}

/** s.indexOf(needle, from) с памятью: проход идёт слева направо, поэтому найденное можно использовать снова. */
function nextIndex_(s, needle, from, memo) {
  const known = memo[needle];
  if (known === -1 || (known !== undefined && known >= from)) return known;
  const found = s.indexOf(needle, from);
  memo[needle] = found;
  return found;
}

/** Конец блока script/style (после «</script>»), или -1, если закрывающего тега нет. */
function blockEnd_(s, from, name, memo) {
  const key = '</' + name;
  let hit = memo[key];
  if (hit === null) return -1;
  if (!hit || hit.at < from) {
    hit = null;
    BLOCK_END_RE.lastIndex = from;
    for (let m = BLOCK_END_RE.exec(s); m; m = BLOCK_END_RE.exec(s)) {
      if (m[1].toLowerCase() === name) {
        hit = { at: m.index, end: m.index + m[0].length };
        break;
      }
    }
    memo[key] = hit;
  }
  return hit ? hit.end : -1;
}

function stickyMarkup_(s, p, re) {
  re.lastIndex = p;
  const m = re.exec(s);
  return m ? { end: p + m[0].length, mark: MARK_GAP } : null;
}

/** Что оставить на месте убранного тега. */
function tagMark_(name, closing) {
  if (name === 'br') return MARK_BR;
  if (PARAGRAPH_TAG_NAMES.has(name)) return MARK_PARAGRAPH;
  if (LINE_TAG_NAMES.has(name)) return MARK_LINE;
  return closing && CELL_TAG_NAMES.has(name) ? MARK_SPACE : MARK_GAP;
}

/**
 * Метки — обратно в текст. Пробелы, отступы и пустые строки посетителя остаются как были:
 * на месте тега абзаца — пустая строка, <br> или </div> — перенос строки, </td> — пробел между словами.
 */
function textFromMarks_(text) {
  return text.replace(/[ \t\n\u0001-\u0005]+/g, (run, offset, all) => {
    let lineMarks = 0;
    let breaks = 0;
    let newlines = 0;
    let lastLineMark = -1;
    let inline = false;
    for (let k = 0; k < run.length; k++) {
      const c = run.charCodeAt(k);
      if (c === 10) newlines++;
      else if (c >= 1 && c <= 3) {
        lineMarks++;
        lastLineMark = k;
        if (c === 2) breaks++;
        if (c === 3) breaks += 2;
      } else if (c === 4 || c === 5) inline = true;
    }
    if (lineMarks) {
      // Отступ, который посетитель поставил в начале следующей строки, сохраняем.
      const tail = run.slice(lastLineMark + 1);
      const nl = tail.lastIndexOf('\n');
      const indent = nl < 0 ? '' : tail.slice(nl + 1).replace(/[\u0004\u0005]/g, '');
      return (breaks > 1 || newlines > 1 ? '\n\n' : '\n') + indent;
    }
    if (!inline) return run;
    // «слово <b> слово»: пробел слева оставляем, справа убираем — чтобы не получилось двух пробелов.
    const parts = run.split(/[\u0004\u0005]+/);
    let out = parts[0];
    for (let k = 1; k < parts.length; k++) out += /[ \t]$/.test(out) ? parts[k].replace(/^[ \t]+/, '') : parts[k];
    if (!out && run.indexOf(MARK_SPACE) >= 0 && offset > 0 && offset + run.length < all.length) return ' ';
    return out;
  });
}

/** Убирает невидимые символы внутри «<…>», которыми прячут теги от проверок. */
function unhideTags_(text) {
  if (!HIDDEN_ANY_RE.test(text)) return text;
  return text.replace(/<[^<>]*>?/g, (part) => part.replace(INVISIBLE_RE, '').replace(TAG_JOINER_RE, ''));
}

/** Текст для проверок на спам: без невидимых символов вообще («ww\u200bw.site» — тоже ссылка). */
function withoutHidden_(text) {
  return text.replace(INVISIBLE_RE, '').replace(JOINER_RE, '');
}

function isTagSpace_(c) {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13 || (c >= 1 && c <= 5); // метки — как пробел
}

function isLetter_(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** Символ имени тега: всё, кроме пробела, «/», «<», «>», кавычек и «=». */
function isNameChar_(c) {
  return !isTagSpace_(c) && c !== 47 && c !== 60 && c !== 62 && c !== 34 && c !== 39 && c !== 61;
}

/** Символ имени атрибута (кроме первого): всё, кроме пробела, «/», «<», «>», «=». */
function isAttrNameChar_(c) {
  return !isTagSpace_(c) && c !== 47 && c !== 60 && c !== 62 && c !== 61;
}

/** Может ли с символа после «<» начинаться разметка: буква, «/», «!», «?». */
function startsMarkup_(c) {
  return isLetter_(c) || c === 47 || c === 33 || c === 63;
}

/** «<» и дальше только пробелы до конца текста: «<iframe src=… <». */
function bareTail_(s, i, length) {
  for (let k = i + 1; k < length; k++) if (!isTagSpace_(s.charCodeAt(k))) return false;
  return true;
}

/** &amp;, &nbsp;, &#8364; и другие частые HTML-сущности — обычными символами. */
function decodeEntities_(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi, (match, dec, hex, name) => {
    if (name) return Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : match;
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    const control = (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code < 0xa0);
    if (control || (code >= 0xd800 && code < 0xe000) || code > 0x10ffff) return match;
    return String.fromCodePoint(code);
  });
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
    linkInMarkup: false,
  };
  const seen = { link: false };
  input.fields.forEach((field) => {
    const label = cut_(plainText_(field.key, seen), 100).replace(/[\s:]+$/, '') || 'Поле';
    // Теги убираем в каждом значении отдельно, значения поля с одним именем — через запятую.
    const values = field.values.map((v) => plainText_(v, seen).trim()).filter(Boolean);
    const value = cut_(values.join(', '), CONFIG.maxValueLength).trim();
    if (!value) return; // в поле были только теги
    if (!lead.name && NAME_FIELD.test(label)) {
      lead.name = cut_(value, CONFIG.maxNameLength);
    } else if (!lead.phone && PHONE_FIELD.test(label)) {
      lead.phone = cut_(value, 100);
    } else {
      lead.details.push({ label: label, value: value === 'on' ? 'да' : value });
    }
  });
  lead.linkInMarkup = seen.link;
  return lead;
}

/** «eurolagi.eu/calc» — только для своих адресов, чужие ссылки в письмо не попадают. */
function pageOf_(url) {
  const match = /^https?:\/\/([^\/?#\s]+)(\/[^?#\s]*)?/i.exec(String(url || ''));
  if (!match || !CONFIG.allowedHosts.test(match[1])) return '';
  // Путь — только из обычных символов адреса и без чужих ссылок внутри: «/www.spam.example/…» не показываем.
  const path = match[2] || '/';
  const safe = /^\/[\w\-.\/%~]*$/.test(path) && !/\/\/|www\./i.test(path);
  return (match[1] + (safe ? path : '/')).slice(0, 200);
}

/** Простая защита от спама. Отсеянное не теряется — оно лежит на листе «Спам». */
function spamReason_(lead, input) {
  const service = input.service;
  if (service._honey) return 'заполнено скрытое поле';
  if (service._ajax !== '1') return 'отправлено в обход сайта';
  if (lead.phone.replace(/\D/g, '').length < 5) return 'нет номера телефона';
  // Ссылки ищем и в том, что прислали (там и спрятанные в атрибутах тегов), и в том, что осталось без тегов:
  // «ht<b></b>tps://…» и «[u<b></b>rl=…]» складываются в ссылку, только когда теги убраны.
  const sent = input.fields.map((field) => withoutHidden_(field.key + '\n' + field.values.join('\n')));
  const shown = [lead.name, lead.phone].concat(lead.details.map((d) => d.label + '\n' + d.value)).map(withoutHidden_);
  if (lead.linkInMarkup || sent.some(hasLinkMarkup_) || shown.some(hasLinkMarkup_)) return 'ссылка в разметке';
  const cut = input.fields.map((field) => cutByPage_(field.values[field.values.length - 1], field.lines));
  if (urlCount_(sent, shown, cut) >= 3) return 'много ссылок';
  return '';
}

/**
 * Могло ли значение быть обрезано на странице по maxlength: длина ровно как у поля сайта. lines — в присланном
 * значении были CR или LF, то есть оно из textarea; там перенос строки браузер считает за один символ, а старые
 * Safari — за два (CRLF). Остальные переносы (из Word и т. п.) бывают и в input, для них длина та же, что у строки.
 */
function cutByPage_(value, lines) {
  const breaks = lines ? value.split('\n').length - 1 : 0;
  if (!breaks) return PAGE_MAX_LENGTHS.indexOf(value.length) >= 0;
  return value.length === TEXTAREA_MAX_LENGTH || value.length + breaks === TEXTAREA_MAX_LENGTH;
}

/** <a href=…> или [url=…], в том числе записанные сущностями: «&lt;a href=…&gt;» в письме видно как разметку. */
function hasLinkMarkup_(text) {
  return linkMarkupIn_(text) || (text.indexOf('&') >= 0 && linkMarkupIn_(decodeEntities_(text)));
}

function linkMarkupIn_(text) {
  return LINK_MARKUP_RE.test(text) || BBCODE_LINK_RE.test(text) || (/href/i.test(text) && LINK_MARKUP_LOOSE_RE.test(text));
}

/**
 * Сколько разных чужих ссылок в том, что прислали (sent), и в том, что осталось без тегов (shown).
 * Одна и та же ссылка (с www и без, в тексте и в теге, в кавычках «…») — одна. Ссылка в конце поля, заполненного
 * до maxlength (cut), могла быть обрезана: если она — начало другой ссылки, это та же ссылка. Ссылки на сам сайт
 * не считаем.
 */
function urlCount_(sent, shown, cut) {
  const keys = new Set();
  const whole = [];
  const atEnd = new Set();
  sent.forEach((text, k) => {
    (text.match(URL_RE) || []).forEach((url) => {
      whole.push(url.toLowerCase());
      // Ссылка в самом конце поля, заполненного до maxlength, могла быть обрезана браузером.
      if (cut[k] && text.endsWith(url)) atEnd.add(url.toLowerCase());
      else addUrlKey_(keys, url);
    });
  });
  whole.sort();
  atEnd.forEach((url) => {
    if (!hasLonger_(whole, url)) addUrlKey_(keys, url);
  });
  shown.forEach((text) => {
    (text.match(URL_RE) || []).forEach((url) => {
      if (!hasPrefixed_(whole, url.toLowerCase())) addUrlKey_(keys, url);
    });
  });
  return keys.size;
}

/** Ключ ссылки: без http(s):// и www., без точки или кавычки в конце; ссылки на сам сайт не добавляем. */
function addUrlKey_(keys, url) {
  const key = url.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  let end = key.length;
  while (end > 0 && URL_TAIL_CHARS.indexOf(key.charAt(end - 1)) >= 0) end--;
  if (end && !isOwnSite_(key.slice(0, end))) keys.add(key.slice(0, end));
}

/** Есть ли в отсортированном списке строка, которая начинается с prefix (или равна ему). */
function hasPrefixed_(sorted, prefix) {
  const at = lowerBound_(sorted, prefix);
  return at < sorted.length && sorted[at].startsWith(prefix);
}

/** Есть ли в отсортированном списке строка длиннее prefix, которая с него начинается. */
function hasLonger_(sorted, prefix) {
  let at = lowerBound_(sorted, prefix);
  while (at < sorted.length && sorted[at] === prefix) at++;
  return at < sorted.length && sorted[at].startsWith(prefix);
}

/** Первая позиция в отсортированном списке, где строка не меньше value. */
function lowerBound_(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Ссылка на сам сайт: eurolagi.eu/…, www.eurolagi.eu:443/…, www.eurolagi.eu👍 (смайлик сразу после адреса). */
function isOwnSite_(key) {
  const cut = key.search(/[\/?#\\]/);
  const authority = cut < 0 ? key : key.slice(0, cut);
  const rest = authority.slice(authority.lastIndexOf('@') + 1);
  const host = /^[a-z0-9.-]*/.exec(rest)[0];
  if (host.replace(/\.$/, '').replace(/^www\./, '') !== CONFIG.site) return false;
  // После адреса — порт или смайлик, но не продолжение имени: eurolagi.eu。spam。example, eurolagi.eu%2espam — чужие.
  return !/[.%\u3002\uff0e\uff61]/.test(rest.slice(host.length));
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
    text_(cutCell_(lead.details.map((d) => d.label + ': ' + d.value).join('\n'))),
    text_(lead.page),
    text_(status),
  ]);
  const row = sheet.getLastRow();
  // Формат даты задаём самой строке: он не зависит от того, как оформлены пустые ячейки листа.
  sheet.getRange(row, 1).setNumberFormat(DATE_FORMAT);
  return row;
}

/** Детали заявки для ячейки Таблицы: длинные обрезаем до CONFIG.maxCellLength. */
function cutCell_(text) {
  return text.length > CONFIG.maxCellLength ? cut_(text, CONFIG.maxCellLength - 1) + '…' : text;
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
  return cut_(subject.replace(/\s+/g, ' '), 200);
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
  // На одиночной половине суррогатной пары encodeURIComponent падает; считаем её как «\ufffd» (3 байта).
  return encodeURIComponent(text.replace(LONE_SURROGATE_RE, '\ufffd')).replace(/%[0-9A-F]{2}/gi, '_').length;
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
      { key: 'Имя', values: ['Проверка ' + Utilities.formatDate(new Date(), CONFIG.timeZone, 'HH:mm:ss')] },
      { key: 'Номер телефона', values: ['+372 5000 0000'] },
    ],
  });
  console.log(ok ? 'Готово: письмо ушло на TEST_RECIPIENT' : 'Не получилось — смотрите столбец «Письмо» на листе «Заявки»');
}
