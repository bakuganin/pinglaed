/*
 * EuroLagi — отправка заявок с сайта.
 *
 * Все формы сайта (обратный звонок, вызов замерщика, калькулятор и окно
 * «Написать нам») уходят в Google Apps Script: заявка сохраняется в Google
 * Таблицу и приходит письмом. Код Apps Script — apps-script/leads.gs.
 *
 * Подключение на каждой странице: <script src="js/leads.js" defer></script>
 * Кнопка, открывающая окно «Написать нам»: <a href="…" data-lead-modal="message">
 * Адрес вида https://eurolagi.eu/#napisat тоже открывает это окно.
 */
(() => {
  'use strict';

  const ENDPOINT = 'https://script.google.com/macros/s/AKfycbxU7V8vEBNv8gJqPGdVFZuzuDjL9hY-UNGmQBp59_e9NCwvLA1eIl9d4hJITdSCGlJ7/exec';
  const PHONE_TEXT = '+372 57 011 110';
  const PHONE_HREF = 'tel:+37257011110';
  const GA_ID = 'G-REEXJDEMJS';
  const TIMEOUT_MS = 25000;
  const MODAL_HASH = '#napisat';
  // Тестовый режим: sessionStorage[TEST_KEY] = TEST_TOKEN из свойств скрипта —
  // заявка уйдёт на TEST_RECIPIENT, а не клиенту, и не попадёт в аналитику.
  const TEST_KEY = 'eurolagiLeadTest';

  const scriptSrc = (document.currentScript && document.currentScript.src) || location.href;
  const siteUrl = (path) => new URL('../' + path, scriptSrc).href;

  const FAIL_HTML =
    'Не получилось отправить заявку.<br>Попробуйте ещё раз или позвоните:<br>' +
    '<a href="' + PHONE_HREF + '" style="color:inherit;text-decoration:underline;white-space:nowrap;">' +
    PHONE_TEXT + '</a>';

  // -------------------------------------------------------------------------
  // Отправка форм
  // -------------------------------------------------------------------------

  function formType(form) {
    if (form.dataset.leadForm) return form.dataset.leadForm;
    if (form.classList.contains('calc-form')) return 'calculator';
    if (form.classList.contains('zamerbackformcontainer')) return 'zamer';
    if (form.classList.contains('callbackformcontainer')) return 'callback';
    return '';
  }

  function testToken() {
    try {
      return sessionStorage.getItem(TEST_KEY) || '';
    } catch (err) {
      return '';
    }
  }

  function bindForm(form) {
    const type = formType(form);
    if (!type || form.dataset.leadBound) return;
    form.dataset.leadBound = '1';
    form.setAttribute('action', ENDPOINT);
    form.setAttribute('method', 'post');

    // Ловушка для ботов: человек это поле не видит и не заполняет.
    const honey = document.createElement('input');
    honey.type = 'text';
    honey.name = '_honey';
    honey.tabIndex = -1;
    honey.autocomplete = 'off';
    honey.setAttribute('aria-hidden', 'true');
    honey.style.cssText = 'position:absolute;left:-10000px;width:1px;height:1px;opacity:0;pointer-events:none;';
    form.appendChild(honey);

    const phone = form.querySelector('input[type="tel"]');
    if (phone) phone.addEventListener('input', () => phone.setCustomValidity(''));

    // Русские подписи для экранного диктора; Webflow ставит свои английские, только если подписи нет.
    const box = form.closest('.w-form') || form.parentNode;
    labelMessage(box.querySelector('.w-form-done'), 'Заявка отправлена');
    labelMessage(box.querySelector('.w-form-fail'), 'Ошибка отправки');

    form.addEventListener('submit', (event) => onSubmit(event, form, type));
  }

  function labelMessage(el, text) {
    if (el && !el.hasAttribute('aria-label')) el.setAttribute('aria-label', text);
  }

  // Фокус на сообщение о результате: так его прочитает экранный диктор,
  // а фокус не теряется, когда форма с кнопкой скрывается.
  function focusMessage(el, preventScroll) {
    el.tabIndex = -1;
    el.focus({ preventScroll: Boolean(preventScroll) });
  }

  function onSubmit(event, form, type) {
    event.preventDefault();
    // Форму окна «Написать нам» создаёт этот скрипт, обработчику Webflow она не нужна.
    if (form.dataset.leadForm) event.stopPropagation();
    if (form.getAttribute('aria-busy') === 'true') return;

    const phone = form.querySelector('input[type="tel"]');
    if (phone && phone.value.replace(/\D/g, '').length < 5) {
      phone.setCustomValidity('Проверьте номер телефона');
      phone.reportValidity();
      return;
    }

    const body = new URLSearchParams();
    new FormData(form).forEach((value, key) => {
      if (typeof value === 'string') body.append(key, value);
    });
    body.append('_form', type);
    body.append('_page', location.origin + location.pathname);
    body.append('_ajax', '1');
    const test = testToken();
    if (test) body.append('_test', test);

    const box = form.closest('.w-form') || form.parentNode;
    const done = box.querySelector('.w-form-done');
    const fail = box.querySelector('.w-form-fail');
    if (fail) fail.style.display = 'none';
    setBusy(form, true);

    send(body)
      .then((ok) => {
        if (!ok) throw new Error('Заявка не принята');
        // Окно замерщика без формы сжимается, и фото закрывает заголовок и крестик — держим высоту.
        const win = form.closest('.modal_window');
        if (win) win.style.minHeight = win.offsetHeight + 'px';
        form.style.display = 'none';
        if (done) {
          done.style.display = 'block';
          if (type === 'calculator') done.scrollIntoView({ behavior: 'smooth', block: 'center' });
          focusMessage(done, type === 'calculator');
        }
        if (!test && typeof window.gtag === 'function') {
          window.gtag('event', 'generate_lead', { form_name: type, send_to: GA_ID });
        }
      })
      .catch(() => {
        if (fail) {
          // Текст кладём во внутренний блок, если он есть: у него стиль страницы (например, в калькуляторе).
          (fail.firstElementChild || fail).innerHTML = FAIL_HTML;
          fail.style.display = 'block';
          focusMessage(fail, false);
        } else {
          window.alert('Не получилось отправить заявку. Позвоните нам: ' + PHONE_TEXT);
        }
      })
      .then(() => setBusy(form, false));
  }

  function send(body) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), TIMEOUT_MS) : 0;
    return fetch(ENDPOINT, {
      method: 'POST',
      body: body,
      credentials: 'omit',
      signal: controller ? controller.signal : undefined,
    })
      .then((response) => (response.ok ? response.json() : { ok: false }))
      .then((data) => Boolean(data && data.ok))
      .finally(() => clearTimeout(timer));
  }

  function setBusy(form, busy) {
    form.setAttribute('aria-busy', busy ? 'true' : 'false');
    form.querySelectorAll('[type="submit"]').forEach((button) => {
      button.disabled = busy;
      button.style.opacity = busy ? '0.6' : '';
      if (busy && button.value) {
        button.dataset.leadLabel = button.value;
        button.value = 'Отправляем…';
      } else if (!busy && button.dataset.leadLabel) {
        button.value = button.dataset.leadLabel;
        delete button.dataset.leadLabel;
      }
    });
  }

  // -------------------------------------------------------------------------
  // Окно «Написать нам» — в стиле окна «Обратный звонок»
  // -------------------------------------------------------------------------

  // Свои классы обёртки и окна: на .modal_wrappercallback/.modal_window_callback
  // завязаны анимации Webflow, и они открыли бы это окно вместе с «Обратным звонком».
  // Первые два правила — для всех форм сайта: плашка ошибки встаёт под кнопку, а не
  // поверх поля телефона, и не уходит под фотографию справа; у сообщения о результате,
  // которое получает фокус, нет рамки.
  // Размеры и отступы окна повторяют .modal_window_callback из css/pinglaed.webflow.css;
  // margin:auto + прокрутка обёртки — чтобы на низком экране окно не обрезалось сверху.
  const MODAL_CSS = `
.error-message-2{position:static;margin-top:16px;max-width:350px;box-sizing:border-box}
.w-form-done:focus,.w-form-fail:focus{outline:none}
.lead-modal{position:fixed;top:0;right:0;bottom:0;left:0;z-index:9999;display:none;box-sizing:border-box;padding:16px;overflow-x:hidden;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;background-color:rgba(0,0,0,.35);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);opacity:0;transition:opacity .3s ease}
.lead-modal.is-visible{display:flex}
.lead-modal.is-open{opacity:1}
.lead-modal__window{position:relative;box-sizing:border-box;width:800px;max-width:100%;min-height:460px;margin:auto;overflow:hidden;padding:48px 60px;background-color:#fff;border:1px solid rgba(255,168,75,.5);border-radius:8px;font-family:Montserrat,sans-serif;transform:translateY(48px);transition:transform .45s cubic-bezier(.2,.8,.2,1)}
.lead-modal.is-open .lead-modal__window{transform:none}
.lead-modal__window:focus{outline:none}
.lead-modal__text{min-height:96px;resize:vertical}
.lead-modal__hint{font-size:14px;font-weight:400;color:#8c8c8c}
html.lead-modal-open,html.lead-modal-open body{overflow:hidden}
@media screen and (max-width:767px){.lead-modal{padding:24px}.lead-modal__window{padding-top:64px;padding-bottom:64px}}
@media screen and (max-width:479px){.lead-modal{padding:0}.lead-modal__window{width:100%;border-radius:0;padding:64px 48px 80px}}
@media (prefers-reduced-motion:reduce){.lead-modal,.lead-modal__window{transition:none}}
`;

  let modal = null;
  let lastFocus = null;
  let hideTimer = 0;
  let pressedOnBackdrop = false;

  function buildModal() {
    const style = document.createElement('style');
    style.textContent = MODAL_CSS;
    document.head.appendChild(style);

    const image = (name) => siteUrl('images/' + name);
    const wrap = document.createElement('div');
    wrap.className = 'lead-modal';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'lead-modal-title');
    wrap.innerHTML = `
<div class="lead-modal__window" tabindex="-1">
  <div class="hbackcall" id="lead-modal-title">Написать нам</div>
  <div class="callback_form w-form">
    <form class="callbackformcontainer" data-lead-form="message" method="post" action="${ENDPOINT}" aria-label="Написать нам">
      <div class="backcall_input-wrap">
        <label for="lead-modal-name" class="field-label-4 white email">Как вас зовут?</label>
        <input class="backcall_name-field-v2 margin-top-16 w-input" maxlength="256" name="Имя" type="text" id="lead-modal-name" autocomplete="name" required>
        <label for="lead-modal-phone" class="field-label-4 white email">Номер телефона</label>
        <input class="backcall_phone-field-v2 margin-top-16 w-input" maxlength="64" name="Телефон" type="tel" id="lead-modal-phone" autocomplete="tel" required>
        <label for="lead-modal-text" class="field-label-4 white email">Ваш вопрос <span class="lead-modal__hint">— необязательно</span></label>
        <textarea class="backcall_name-field-v2 margin-top-16 w-input lead-modal__text" maxlength="1500" name="Сообщение" id="lead-modal-text" rows="3"></textarea>
      </div>
      <label class="w-checkbox callback_checkbox-field">
        <div class="w-checkbox-input w-checkbox-input--inputType-custom round-checkbox-call texture"></div>
        <input type="checkbox" name="Согласен с условиями" id="lead-modal-policy" required style="opacity:0;position:absolute;z-index:-1">
        <span class="field-label-callback bottom-margin-form w-form-label">Соглашаюсь с условиями обработки
          <a href="${siteUrl('private-policy.html')}" class="link-3" target="_blank" rel="noopener">персональных данных &gt;</a></span>
      </label>
      <input type="submit" class="submit-callback-button-v2 w-button" value="Отправить">
    </form>
    <div class="success-message-2 w-form-done" aria-label="Сообщение отправлено"><div>Спасибо! Ваша заявка получена!</div></div>
    <div class="error-message-2 w-form-fail" aria-label="Ошибка отправки"></div>
  </div>
  <a href="#" class="modalclosebtn v2 w-button" data-lead-close aria-label="Закрыть"></a>
  <div class="manbaner" aria-hidden="true"><div class="bgcirckle"><img
    data-src="${image('backcallV2.png')}"
    data-srcset="${image('backcallV2-p-500.png')} 500w, ${image('backcallV2-p-800.png')} 800w, ${image('backcallV2.png')} 1024w"
    sizes="395px" alt="" class="image-16"></div></div>
</div>`;
    document.body.appendChild(wrap);

    wrap.addEventListener('mousedown', (event) => {
      pressedOnBackdrop = event.target === wrap;
    });
    return wrap;
  }

  function resetMessageForm(form) {
    form.reset();
    form.style.display = '';
    const box = form.closest('.w-form');
    box.querySelectorAll('.w-form-done, .w-form-fail').forEach((el) => {
      el.style.display = 'none';
    });
    box.querySelectorAll('.w--redirected-checked').forEach((el) => el.classList.remove('w--redirected-checked'));
  }

  function openModal(trigger) {
    if (!modal) return;
    clearTimeout(hideTimer);
    lastFocus = trigger || document.activeElement;

    const form = modal.querySelector('form');
    if (form.style.display === 'none') resetMessageForm(form);
    const picture = modal.querySelector('img[data-src]');
    if (picture) {
      picture.srcset = picture.dataset.srcset;
      picture.src = picture.dataset.src;
      picture.removeAttribute('data-src');
    }

    modal.classList.add('is-visible');
    document.documentElement.classList.add('lead-modal-open');
    requestAnimationFrame(() => requestAnimationFrame(() => modal.classList.add('is-open')));

    // На компьютере сразу ставим курсор в поле имени, на телефоне не открываем клавиатуру.
    const finePointer = window.matchMedia && window.matchMedia('(pointer: fine)').matches;
    const target = finePointer ? modal.querySelector('#lead-modal-name') : modal.querySelector('.lead-modal__window');
    setTimeout(() => target.focus({ preventScroll: true }), 60);
  }

  function closeModal() {
    if (!modal || !modal.classList.contains('is-visible')) return;
    modal.classList.remove('is-open');
    document.documentElement.classList.remove('lead-modal-open');
    hideTimer = setTimeout(() => modal.classList.remove('is-visible'), 350);
    if (location.hash === MODAL_HASH) history.replaceState(history.state, '', location.pathname + location.search);
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
  }

  function isOpen() {
    return Boolean(modal && modal.classList.contains('is-open'));
  }

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const trigger = target.closest('[data-lead-modal]');
    if (trigger) {
      event.preventDefault();
      openModal(trigger);
      return;
    }
    if (!isOpen()) return;
    if (target.closest('[data-lead-close]') || (target === modal && pressedOnBackdrop)) {
      event.preventDefault();
      closeModal();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (!isOpen()) return;
    if (event.key === 'Escape') {
      closeModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      modal.querySelectorAll('a[href], input:not([type="hidden"]):not([tabindex="-1"]), textarea, button')
    ).filter((el) => !el.disabled && el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  function openFromHash() {
    if (location.hash === MODAL_HASH) openModal(null);
  }

  // -------------------------------------------------------------------------
  // Запуск. Скрипт подключён с defer и выполняется до инициализации форм Webflow,
  // поэтому Webflow видит у форм уже правильный адрес отправки.
  // -------------------------------------------------------------------------

  function init() {
    modal = buildModal();
    document.querySelectorAll('form').forEach(bindForm);
    window.addEventListener('hashchange', openFromHash);
    openFromHash();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
