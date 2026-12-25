/* Manifest V3. Only reads the active tab after a user action. */
const DEFAULTS = Object.freeze({
  rate: 1, pitch: 1, volume: 1, lang: 'auto', voiceId: 'auto', theme: 'system'
});
const MAX_TEXT_LENGTH = 60000;
let runToken = 0;       // Grows on every start/stop; an older run stops when it sees a newer token.
let activeId = null;    // Reading whose Chrome TTS events this worker receives; lost when the worker stops.
let startedId = null;   // Reading that has already produced a speech event in this worker.
let launchingId = null; // Reading whose queue is still being filled.
let startingToken = 0;  // Run that is being prepared and is not in the session state yet.
let spoken = {};        // Last word reported by the voice: reading id, fragment index, position in the fragment.
let stateQueue = Promise.resolve();
let waitedForVoices = false;
let oldQueueDrained = false;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'read-selection', title: '🔊 Прочитать выделение', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'read-article', title: '📖 Прочитать текст страницы', contexts: ['page'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  (async () => {
    if (info.menuItemId === 'read-selection') await speakText(info.selectionText);
    if (info.menuItemId === 'read-article') await speakText(await pageText(tab?.id || await activeTabId()));
  })().catch(showProblem);
});

chrome.commands.onCommand.addListener((name, tab) => {
  (async () => {
    if (name === 'stop-reading') await toggleStop();
    if (name === 'read-selection') {
      const { status } = await currentReading();
      if (status === 'playing') await controlReading('PAUSE');
      else if (status === 'paused') await controlReading('RESUME');
      else {
        const text = await selectedText(tab?.id || await activeTabId());
        if (!text) throw new Error('Выделение пустое. Выделите текст на странице и повторите.');
        await speakText(text);
      }
    }
  })().catch(showProblem);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;
  (async () => {
    switch (message.type) {
      case 'GET_SELECTION': {
        const text = await selectedText(await activeTabId());
        if (text) await clearProblem();
        return { text };
      }
      case 'GET_PAGE_TEXT': {
        const text = await pageText(await activeTabId());
        await clearProblem();
        return { text };
      }
      case 'GET_INFO': return getInfo();
      case 'GET_STATUS': return { reading: await currentReading() };
      case 'SPEAK': return speakText(message.text);
      case 'PAUSE': case 'RESUME': return controlReading(message.type);
      case 'STOP': return stopReading();
      case 'SEEK': return seekReading(message.direction);
      case 'SAVE_SETTINGS': return saveSettings(message.settings);
      default: throw new Error('Неизвестная команда.');
    }
  })().then(data => sendResponse({ ok: true, ...data }), error => {
    sendResponse({ ok: false, error: error?.message || String(error) });
  });
  return true;
});

async function activeTabId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tabs[0]?.id) throw new Error('Активная вкладка не найдена.');
  return tabs[0].id;
}

async function executeOnTab(tabId, func, { allFrames = false, injectImmediately = false, timeout = 10000 } = {}) {
  if (!tabId) throw new Error('Вкладка не найдена.');
  let timer;
  // A frame that never finishes loading would otherwise keep executeScript waiting forever.
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error('Страница или её фрейм не отвечает. Дождитесь загрузки и повторите.'), { timedOut: true })), timeout);
  });
  const run = chrome.scripting.executeScript({ target: { tabId, allFrames }, injectImmediately, func }).catch(() => {
    throw new Error('На этой странице доступ к тексту ограничен. Попробуйте обычный сайт или вставьте текст вручную.');
  });
  try { return await Promise.race([run, expired]); } finally { clearTimeout(timer); }
}

async function selectedText(tabId) {
  const getText = () => {
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && /^(text|search|url|email|tel)$/i.test(el.type)))) {
      if (typeof el.selectionStart === 'number' && el.selectionEnd > el.selectionStart) {
        return { text: el.value.slice(el.selectionStart, el.selectionEnd).trim() };
      }
    }
    return {
      text: window.getSelection()?.toString().trim() || '',
      // The user is working inside a frame of another site, which we cannot read.
      blockedFrame: Boolean(el && /^I?FRAME$/.test(el.tagName) && !el.contentDocument)
    };
  };
  // The main frame goes first: it answers even when some nested frame is stuck.
  let results = await executeOnTab(tabId, getText, { injectImmediately: true, timeout: 3000 });
  if (results[0]?.result?.text) return results[0].result.text;
  let stuck;
  try { results = await executeOnTab(tabId, getText, { allFrames: true, injectImmediately: true, timeout: 1500 }); }
  catch (error) { if (error.timedOut) stuck = error; }
  const text = results.find(item => item.result?.text)?.result.text || '';
  if (!text && results.some(item => item.result?.blockedFrame)) {
    throw new Error('Текст во встроенном фрейме другого сайта недоступен. Выделите его и выберите в меню правой кнопки «Прочитать выделение».');
  }
  if (!text && stuck) throw stuck;
  return text;
}

async function pageText(tabId) {
  const results = await executeOnTab(tabId, () => {
    const ignored = 'nav, aside, footer, header, form, script, style, noscript, [aria-hidden="true"], [role="navigation"], [role="complementary"]';
    const containers = [...document.querySelectorAll('article, main, [role="main"]')];
    const root = containers.sort((a, b) => (b.innerText?.length || 0) - (a.innerText?.length || 0))[0] || document.body;
    if (!root) return '';
    const sections = [...root.querySelectorAll('h1,h2,h3,h4,p,li,blockquote,pre')];
    const output = [];
    let total = 0;
    for (const el of sections) {
      if (el.closest(ignored) || !el.getClientRects().length) continue;
      // Skip containers containing nested paragraphs/list items, avoiding repeated lines.
      if (el.matches('li,blockquote') && el.querySelector('p,li')) continue;
      const value = (el.innerText || '').trim().replace(/\s+/g, ' ');
      if (value.length < 16 || value.length > 4000) continue;
      output.push(value);
      total += value.length + 2;
      if (total >= 59000) break;
    }
    return output.join('\n\n').slice(0, 60000);
  });
  const text = results[0]?.result || '';
  if (!text.trim()) throw new Error('Не удалось найти основной текст. Выделите нужный фрагмент вручную.');
  return text;
}

function detectLanguage(text) {
  const hy = (text.match(/[\u0531-\u058F]/g) || []).length;
  const ru = (text.match(/[\u0400-\u052F]/g) || []).length;
  return hy > ru && hy > 0 ? 'hy-AM' : ru > 0 ? 'ru-RU' : 'en-US';
}

function chunksOf(input, limit = 240) {
  const parts = [];
  for (const paragraph of input.replace(/\r/g, '').split(/\n+/)) {
    let remaining = paragraph.replace(/\s+/g, ' ').trim();
    while (remaining) {
      if (remaining.length <= limit) { parts.push(remaining); break; }
      const fragment = remaining.slice(0, limit + 1);
      const marks = [...fragment.matchAll(/[.!?։。！？]\s/g)];
      const sentence = marks.length ? marks[marks.length - 1].index + 1 : -1;
      const word = fragment.lastIndexOf(' ');
      const split = sentence > limit * 0.38 ? sentence : word > limit * 0.38 ? word : limit;
      parts.push(remaining.slice(0, split).trim());
      remaining = remaining.slice(split).trim();
    }
  }
  return parts.filter(Boolean);
}

async function getSettings() {
  const settings = await chrome.storage.local.get(DEFAULTS);
  // Voices saved by versions with Web Speech have the same names in Chrome TTS.
  settings.voiceId = settings.voiceId.replace(/^web:/, 'chrome:');
  return settings;
}

async function saveSettings(raw = {}) {
  const safe = {};
  if (Number.isFinite(raw.rate)) safe.rate = Math.max(0.5, Math.min(2.5, raw.rate));
  if (Number.isFinite(raw.pitch)) safe.pitch = Math.max(0.5, Math.min(2, raw.pitch));
  if (Number.isFinite(raw.volume)) safe.volume = Math.max(0, Math.min(1, raw.volume));
  if (['auto', 'ru-RU', 'en-US', 'hy-AM'].includes(raw.lang)) safe.lang = raw.lang;
  if (['system', 'light', 'dark'].includes(raw.theme)) safe.theme = raw.theme;
  if (typeof raw.voiceId === 'string' && raw.voiceId.length <= 350) safe.voiceId = raw.voiceId;
  await chrome.storage.local.set(safe);
  return { settings: await getSettings() };
}

async function chromeVoices() {
  // Right after the browser starts the list can be empty for a moment: retry for up to 1 s, once per worker.
  for (let attempt = 0; ; attempt++) {
    const voices = await chrome.tts.getVoices().catch(() => []);
    if (voices.length || waitedForVoices) return voices;
    if (attempt >= 10) { waitedForVoices = true; return voices; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

// Session state is changed strictly one step at a time, so a late event cannot overwrite a newer state.
function inStateQueue(step) {
  const result = stateQueue.then(step);
  stateQueue = result.catch(() => {});
  return result;
}

function replaceReading(reading, token) {
  return inStateQueue(async () => {
    if (token !== runToken) return false;
    launchingId = reading.id;
    await chrome.storage.session.set({ reading });
    return true;
  });
}

function updateReading(id, change) {
  return inStateQueue(async () => {
    const { reading } = await chrome.storage.session.get('reading');
    if (!reading || reading.id !== id) return null;
    change(reading);
    await chrome.storage.session.set({ reading });
    return reading;
  });
}

async function currentReading() {
  const { reading } = await chrome.storage.session.get('reading');
  if (!reading) return { status: 'idle', index: 0, total: 0 };
  let { status } = reading;
  if (status === 'playing' && reading.id !== launchingId && !(await chrome.tts.isSpeaking())) {
    status = 'idle';
    // No events will come for a reading started by a previous worker, so store the result here.
    if (reading.id !== activeId && await updateReading(reading.id, r => { r.status = 'idle'; })) await setBadge('idle');
  }
  return { status, index: reading.index,
    total: reading.chunks.length, text: reading.text, error: reading.error || '' };
}

async function getInfo() {
  const [settings, available, reading] = await Promise.all([getSettings(), chromeVoices(), currentReading()]);
  const voices = available.filter(v => v.voiceName).map(v => ({
    id: 'chrome:' + v.voiceName, label: v.voiceName, lang: v.lang || '', remote: Boolean(v.remote)
  }));
  return { settings, voices, reading };
}

// Prefers voices of the text language and, among them, local ones: a network voice sends the text to its provider.
function chooseVoice(voices, voiceId, lang) {
  const selected = voices.find(v => 'chrome:' + v.voiceName === voiceId);
  if (selected) return selected;
  const matching = voices.filter(v => v.lang?.toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
  const pool = matching.length ? matching : voices;
  return pool.find(v => !v.remote) || pool[0];
}

async function setBadge(status) {
  try {
    await chrome.action.setBadgeText({ text: status === 'playing' ? '▶' : status === 'paused' ? 'Ⅱ' : '' });
    await chrome.action.setBadgeBackgroundColor({ color: '#516fe4' });
    await chrome.action.setTitle({ title: chrome.runtime.getManifest().action.default_title });
  } catch { /* Badge isn't essential to playback. */ }
}

async function showProblem(error) {
  try {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#cf2d48' });
    await chrome.action.setTitle({ title: `Голосовой читатель: ${error?.message || error}` });
  } catch { /* Badge isn't essential to playback. */ }
}

async function clearProblem() {
  if (await chrome.action.getBadgeText({}) === '!') await setBadge((await currentReading()).status);
}

async function speakText(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) throw new Error('Выделите текст или вставьте его в поле.');
  if (text.length > MAX_TEXT_LENGTH) throw new Error('Максимальная длина — 60 000 символов.');
  const token = startingToken = ++runToken;
  try {
    const remote = await startReading(text, token);
    return { reading: await currentReading(), remote };
  } catch (error) {
    if (token !== runToken) return { reading: await currentReading() };
    await stopReading(false);
    throw error;
  } finally {
    if (startingToken === token) startingToken = 0;
  }
}

async function startReading(text, token) {
  const settings = await getSettings();
  const lang = settings.lang === 'auto' ? detectLanguage(text) : settings.lang;
  const voices = await chromeVoices();
  if (!voices.length) throw new Error('Голоса не найдены. Установите голос в настройках речи вашей системы.');
  const chunks = chunksOf(text);
  if (!chunks.length) throw new Error('В тексте нет фрагментов для чтения.');
  if (token !== runToken) return false;
  haltSpeech();
  const reading = {
    id: crypto.randomUUID(), text, chunks, lang,
    rate: settings.rate, pitch: settings.pitch, volume: settings.volume,
    voiceId: settings.voiceId, status: 'playing', index: 0, offset: 0, error: ''
  };
  if (!(await replaceReading(reading, token))) return false;
  await setBadge('playing');
  if (token !== runToken) return false;
  await queueChrome(reading, 0, token, voices);
  return Boolean(chooseVoice(voices, reading.voiceId, lang)?.remote);
}

// Restarts the current text from the given fragment (and position in it) under a new id.
async function startFrom(reading, index, offset = 0) {
  const token = ++runToken;
  activeId = null;
  const next = { ...reading, id: crypto.randomUUID(), status: 'playing', error: '', offset,
    index: Math.max(0, Math.min(reading.chunks.length - 1, index)) };
  if (!(await replaceReading(next, token))) return;
  await setBadge('playing');
  if (token !== runToken) return;
  await queueChrome(next, next.index, token);
}

async function queueChrome(reading, fromIndex, token, suppliedVoices) {
  try {
    await fillQueue(reading, fromIndex, token, suppliedVoices || await chromeVoices());
  } finally {
    if (launchingId === reading.id) launchingId = null;
  }
}

async function fillQueue(reading, fromIndex, token, voices) {
  if (token !== runToken) return;
  chrome.tts.stop();
  if (!oldQueueDrained) {
    // A restarted worker numbers utterances from 1 again: let the events of the old queue pass
    // before new handlers with the same numbers are registered.
    await new Promise(resolve => setTimeout(resolve, 200));
    oldQueueDrained = true;
    if (token !== runToken) return;
  }
  activeId = reading.id;
  const voice = chooseVoice(voices, reading.voiceId, reading.lang);
  for (let i = fromIndex; i < reading.chunks.length; i++) {
    if (token !== runToken) return;
    const idx = i;
    const offset = i === fromIndex ? reading.offset || 0 : 0;
    const options = {
      lang: voice?.lang || reading.lang,
      rate: reading.rate, pitch: reading.pitch, volume: reading.volume,
      enqueue: i > fromIndex,
      onEvent: event => onChromeEvent(reading.id, idx, event, offset).catch(console.error)
    };
    if (voice?.voiceName) options.voiceName = voice.voiceName;
    await chrome.tts.speak(reading.chunks[i].slice(offset), options);
  }
}

// Not every voice reports words; without them the place is the start of the fragment.
function savePlace(reading) {
  if (spoken.id === reading.id && spoken.index === reading.index) reading.offset = spoken.offset;
}

function advance(reading, index) {
  if (index > reading.index) Object.assign(reading, { index, offset: 0 });
}

async function onChromeEvent(id, index, event, offset) {
  if (id !== activeId) return;
  if (event.type === 'interrupted' || event.type === 'cancelled') {
    // Before the first speech event this can only be a late report about the old queue.
    if (startedId !== id) return;
  } else startedId = id;
  if (event.type === 'word') {
    if (event.charIndex >= 0) spoken = { id, index, offset: offset + event.charIndex };
  } else if (['interrupted', 'cancelled', 'error'].includes(event.type)) {
    const token = ++runToken;
    activeId = null;
    const error = event.type === 'error' ? event.errorMessage || 'Ошибка речевого движка.' : '';
    if (error) chrome.tts.stop();
    const updated = await updateReading(id, r => {
      savePlace(r);
      r.status = error ? 'error' : 'idle';
      r.error = error;
    });
    if (updated && token === runToken) await (error ? showProblem(error) : setBadge('idle'));
  } else if (event.type === 'start') {
    await updateReading(id, r => advance(r, index));
  } else if (event.type === 'end') {
    const updated = await updateReading(id, r => {
      advance(r, index + 1);
      if (r.index >= r.chunks.length) r.status = 'idle';
    });
    if (updated?.status === 'idle' && id === activeId) {
      activeId = null;
      await setBadge('idle');
    }
  } else if (event.type === 'pause' || event.type === 'resume') {
    await updateReading(id, r => { r.status = event.type === 'pause' ? 'paused' : 'playing'; });
  }
}

async function controlReading(type) {
  const { reading } = await chrome.storage.session.get('reading');
  if (!reading || !['playing', 'paused'].includes((await currentReading()).status)) {
    throw new Error('Сейчас ничего не воспроизводится.');
  }
  if (type === 'RESUME' && reading.id !== activeId) {
    // The worker was restarted during the pause: the old queue no longer reports progress.
    await startFrom(reading, reading.index, reading.offset);
    return { reading: await currentReading() };
  }
  const status = type === 'PAUSE' ? 'paused' : 'playing';
  if (type === 'PAUSE') chrome.tts.pause();
  else chrome.tts.resume();
  if (await updateReading(reading.id, r => { savePlace(r); r.status = status; })) await setBadge(status);
  return { reading: await currentReading() };
}

async function seekReading(direction) {
  if (direction !== -1 && direction !== 1) throw new Error('Неверное направление перехода.');
  const { reading } = await chrome.storage.session.get('reading');
  if (!reading || !reading.chunks?.length) throw new Error('Нет текущего текста.');
  const { status, index } = await currentReading();
  if (!['playing', 'paused'].includes(status)) throw new Error('Сначала запустите чтение.');
  await startFrom(reading, index + direction);
  return { reading: await currentReading() };
}

function haltSpeech() {
  activeId = null;
  chrome.tts.stop();
}

// Unless told otherwise, keeps the text and the place so that the stop key can continue from it.
async function stopReading(keepPlace = true) {
  const token = ++runToken;
  haltSpeech();
  await inStateQueue(async () => {
    if (token !== runToken) return;
    const { reading } = await chrome.storage.session.get('reading');
    if (keepPlace && reading && reading.index < reading.chunks.length) {
      savePlace(reading);
      await chrome.storage.session.set({ reading: { ...reading, status: 'idle', error: '' } });
    } else await chrome.storage.session.remove('reading');
  });
  if (token === runToken) await setBadge('idle');
  return { reading: await currentReading() };
}

// Stop key: the first press stops, the next one continues from the same place.
async function toggleStop() {
  if (startingToken && startingToken === runToken) return stopReading(false);
  const { status } = await currentReading();
  const { reading } = await chrome.storage.session.get('reading');
  if (!reading || ['playing', 'paused'].includes(status) || reading.index >= reading.chunks.length) return stopReading();
  const { rate, pitch, volume, voiceId } = await getSettings(); // They may have been changed since the stop.
  await startFrom({ ...reading, rate, pitch, volume, voiceId }, reading.index, reading.offset);
}
