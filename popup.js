const $ = id => document.getElementById(id);
const textarea = $('text');
let voices = [];
let currentStatus = { status: 'idle', index: 0, total: 0 };
let library = [];
let statusTimer;
let savedVoice = 'auto';
const inputIds = ['rate', 'pitch', 'volume', 'lang', 'voice', 'theme'];

async function call(type, data = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...data });
  if (!response?.ok) throw new Error(response?.error || 'Нет ответа от расширения.');
  return response;
}

function feedback(text = '', error = false) {
  $('feedback').textContent = text;
  $('feedback').classList.toggle('error', error);
}

function wordCount(text) {
  return (text.trim().match(/[^\s]+/g) || []).length;
}

function updateTextStats() {
  const length = textarea.value.length;
  const words = wordCount(textarea.value);
  const minutes = words ? Math.max(1, Math.ceil(words / (175 * Number($('rate').value)))) : 0;
  $('wordCount').textContent = `${words.toLocaleString('ru-RU')} слов`;
  $('timeEstimate').textContent = `~${minutes} мин`;
  $('charCount').textContent = `${length.toLocaleString('ru-RU')} / 60 000`;
  const lang = $('lang').value;
  const hy = (textarea.value.match(/[\u0531-\u058F]/g) || []).length;
  const ru = (textarea.value.match(/[\u0400-\u052F]/g) || []).length;
  const detected = hy > ru && hy > 0 ? 'Հայերեն' : ru > 0 ? 'Русский' : 'English';
  $('languageTag').textContent = lang === 'auto' ? (length ? detected + ' · авто' : 'Автоязык') :
    ({ 'ru-RU': 'Русский', 'en-US': 'English', 'hy-AM': 'Հայերեն' }[lang]);
}

function renderReading(reading = {}) {
  currentStatus = reading;
  const status = reading.status || 'idle';
  const total = reading.total || 0;
  const index = Math.min(total, reading.index || 0);
  const percentage = total ? Math.round(index / total * 100) : 0;
  $('statusText').textContent = ({ idle: 'Готов', playing: 'Читает', paused: 'Пауза', error: 'Ошибка' })[status] || 'Готов';
  $('status').className = 'status ' + status;
  $('progressFill').style.width = percentage + '%';
  $('progressTrack').setAttribute('aria-valuenow', percentage);
  $('progressPercent').textContent = percentage + '%';
  $('progressLabel').textContent = total ? `Фрагмент ${Math.min(index + 1, total)} из ${total}` : 'Готов к чтению';
  if (total && index === total) $('progressLabel').textContent = 'Чтение завершено';
  const active = status === 'playing' || status === 'paused';
  $('prev').disabled = !active || index < 1;
  $('next').disabled = !active || index >= total - 1;
  $('pause').disabled = !active;
  $('stop').disabled = !active;
  $('pause').setAttribute('aria-label', status === 'paused' ? 'Продолжить' : 'Пауза');
  $('pause').title = status === 'paused' ? 'Продолжить' : 'Пауза';
  $('pauseIcon').innerHTML = status === 'paused' ? '<path d="m8 5 11 7-11 7Z" />' : '<path d="M8 5v14M16 5v14" />';
  if (reading.error) feedback(reading.error, true);
}

function updateControls() {
  const rate = Number($('rate').value);
  $('rateValue').textContent = rate.toFixed(1) + '×';
  $('rateChip').textContent = rate.toFixed(1) + '×';
  $('pitchValue').textContent = Number($('pitch').value).toFixed(1);
  $('volumeValue').textContent = Math.round(Number($('volume').value) * 100) + '%';
  document.querySelectorAll('.rate-presets button').forEach(button => {
    button.classList.toggle('active', Math.abs(Number(button.dataset.rate) - rate) < .01);
  });
  updateTextStats();
}

function renderVoices() {
  const lang = $('lang').value;
  const sorted = [...voices].sort((a, b) => {
    const pref = v => lang === 'auto' ? 0 : (v.lang || '').startsWith(lang.slice(0, 2)) ? -1 : 0;
    return pref(a) - pref(b) || a.label.localeCompare(b.label);
  });
  const dropdown = $('voice');
  dropdown.replaceChildren(new Option('Автовыбор голоса', 'auto'));
  sorted.forEach(v => dropdown.add(new Option(`${v.label} · ${v.lang || '?'}${v.remote ? ' · сетевой' : ''}`, v.id)));
  // Keep a saved voice that is temporarily missing.
  if (savedVoice !== 'auto' && !sorted.some(v => v.id === savedVoice)) {
    dropdown.add(new Option(`${savedVoice.replace(/^chrome:/, '')} · сейчас недоступен`, savedVoice));
  }
  dropdown.value = savedVoice;
  $('voiceHint').textContent = sorted.length
    ? `Найдено голосов: ${sorted.length}. Армянский доступен только при наличии подходящего голоса.` +
      (sorted.some(v => v.remote) ? ' Сетевой голос передаёт текст своему поставщику; автовыбор берёт локальный, если он есть.' : '')
    : 'Голоса не найдены. Установите голос в настройках речи вашей системы.';
}

async function saveSetting(id) {
  const value = $(id).value;
  const settings = id === 'voice' ? { voiceId: value } :
    { [id]: ['rate', 'pitch', 'volume'].includes(id) ? Number(value) : value };
  await call('SAVE_SETTINGS', { settings });
}

async function showShortcuts() {
  const commands = await chrome.commands.getAll();
  const key = name => commands.find(c => c.name === name)?.shortcut || 'не назначено';
  $('keyRead').textContent = key('read-selection');
  $('keyStop').textContent = key('stop-reading');
}

// The page starts inert so that default values cannot be changed or saved before the real ones load.
function unlock() {
  document.querySelector('.app').inert = false;
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'system' ? '' : theme;
}

async function readFromPage(type, automatic = false) {
  const button = $(type === 'GET_SELECTION' ? 'getSelection' : 'getArticle');
  button.disabled = true;
  try {
    const { text } = await call(type);
    if (automatic && textarea.value) return; // The user has already started typing.
    if (!text) {
      feedback('Выделение пустое. Выделите нужный текст на странице.');
      return;
    }
    textarea.value = text;
    updateTextStats();
    feedback(type === 'GET_PAGE_TEXT' ? 'Текст страницы загружен.' : 'Выделенный текст загружен.');
  } catch (error) { feedback(error.message, true); }
  finally { button.disabled = false; }
}

async function playerAction(type, extra = {}) {
  const button = type === 'SPEAK' ? $('play') : null;
  if (button) button.disabled = true;
  try {
    if (type === 'SPEAK') extra.text = textarea.value;
    const answer = await call(type, extra);
    renderReading(answer.reading);
    const messages = {
      SPEAK: 'Чтение начато.', PAUSE: 'Чтение приостановлено.', RESUME: 'Чтение продолжено.',
      STOP: 'Чтение остановлено.', SEEK: 'Переключено на другой фрагмент.'
    };
    feedback(messages[type] + (answer.remote ? ' Голос сетевой: текст передаётся его поставщику.' : ''));
  } catch (error) { feedback(error.message, true); }
  finally { if (button) button.disabled = false; }
}

async function loadLibrary() {
  const values = await chrome.storage.local.get('library');
  library = Array.isArray(values.library) ? values.library.slice(0, 12) : [];
  renderLibrary();
}

async function commitLibrary() {
  await chrome.storage.local.set({ library });
  renderLibrary();
}

function renderLibrary() {
  $('libraryCount').firstChild.textContent = library.length + ' ';
  const list = $('libraryList');
  list.replaceChildren();
  if (!library.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Здесь появятся тексты, которые вы сохраните вручную.';
    list.append(p);
    return;
  }
  for (const item of library) {
    const row = document.createElement('div'); row.className = 'saved-item';
    const main = document.createElement('div'); main.className = 'saved-main';
    const title = document.createElement('div'); title.className = 'saved-title'; title.textContent = item.title;
    const date = document.createElement('div'); date.className = 'saved-date';
    date.textContent = `${new Date(item.createdAt).toLocaleDateString('ru-RU')} · ${wordCount(item.text)} слов`;
    main.append(title, date);
    const load = document.createElement('button'); load.type = 'button'; load.className = 'saved-load'; load.textContent = 'Открыть';
    load.addEventListener('click', () => {
      textarea.value = item.text;
      updateTextStats();
      feedback('Текст открыт. Нажмите «Читать».');
      $('libraryDetails').open = false;
    });
    const del = document.createElement('button'); del.type = 'button'; del.className = 'saved-delete'; del.textContent = '×'; del.title = 'Удалить';
    del.setAttribute('aria-label', 'Удалить сохранённый текст');
    del.addEventListener('click', async () => {
      library = library.filter(i => i.id !== item.id);
      await commitLibrary();
      feedback('Текст удалён из сохранённых.');
    });
    row.append(main, load, del);
    list.append(row);
  }
}

async function saveText() {
  const value = textarea.value.trim();
  if (!value) { feedback('Нет текста для сохранения.', true); return; }
  if (library.some(item => item.text === value)) {
    feedback('Этот текст уже сохранён.');
    $('libraryDetails').open = true;
    return;
  }
  library.unshift({ id: crypto.randomUUID(), title: value.split('\n')[0].slice(0, 48), text: value, createdAt: Date.now() });
  library = library.slice(0, 12);
  try {
    await commitLibrary();
    $('libraryDetails').open = true;
    feedback('Текст сохранён локально. Максимум — 12 фрагментов.');
  } catch (error) { feedback('Не удалось сохранить: ' + error.message, true); }
}

textarea.addEventListener('input', updateTextStats);
$('getSelection').addEventListener('click', () => readFromPage('GET_SELECTION'));
$('getArticle').addEventListener('click', () => readFromPage('GET_PAGE_TEXT'));
$('play').addEventListener('click', () => playerAction('SPEAK'));
$('pause').addEventListener('click', () => playerAction(currentStatus.status === 'paused' ? 'RESUME' : 'PAUSE'));
$('prev').addEventListener('click', () => playerAction('SEEK', { direction: -1 }));
$('next').addEventListener('click', () => playerAction('SEEK', { direction: 1 }));
$('stop').addEventListener('click', () => playerAction('STOP'));
$('saveText').addEventListener('click', saveText);
$('clearText').addEventListener('click', () => { textarea.value = ''; updateTextStats(); feedback('Текст очищен.'); });
for (const id of inputIds) {
  $(id).addEventListener('input', () => {
    if (id === 'theme') setTheme($('theme').value);
    if (id === 'voice') savedVoice = $('voice').value;
    if (id === 'lang') renderVoices();
    updateControls();
  });
  $(id).addEventListener('change', () => saveSetting(id).catch(error => feedback(error.message, true)));
}
document.querySelectorAll('.rate-presets button').forEach(button => {
  button.addEventListener('click', async () => {
    $('rate').value = button.dataset.rate;
    updateControls();
    try { await saveSetting('rate'); } catch (error) { feedback(error.message, true); }
  });
});
$('editShortcuts').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }).catch(error => feedback(error.message, true));
});

async function init() {
  updateControls();
  showShortcuts().catch(error => feedback(error.message, true));
  let reading;
  try {
    const [info] = await Promise.all([call('GET_INFO'), loadLibrary()]);
    const { settings } = info;
    ({ reading } = info);
    voices = info.voices || [];
    for (const id of inputIds) if (id !== 'voice' && settings[id] !== undefined) $(id).value = settings[id];
    savedVoice = settings.voiceId;
    renderVoices();
    setTheme(settings.theme);
    updateControls();
    renderReading(reading);
  } catch (error) { feedback(error.message, true); return; }
  finally {
    unlock();
    // Started before the page is asked for its text: a slow page must not freeze the progress.
    statusTimer = window.setInterval(async () => {
      try { const { reading } = await call('GET_STATUS'); renderReading(reading); }
      catch { /* Worker can be briefly unavailable while Chromium restarts it. */ }
    }, 900);
  }
  const active = ['playing', 'paused'].includes(reading?.status);
  if (!active) await readFromPage('GET_SELECTION', true);
  if (!textarea.value && reading?.text) {
    textarea.value = reading.text;
    if (!active) feedback('Нового выделения нет, показан последний прочитанный текст.');
  }
  updateTextStats();
}
init();
