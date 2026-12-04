'use strict';
// Сторінка «Імена табору»: інтерфейс і збереження у теку (File System Access API).
const $ = id => document.getElementById(id);
const HOST = 'https://collections-server.arolsen-archives.org';
const PAUSES = [2, 5, 10, 15]; // хв
let base = null, running = false, stopping = false, next = 0, errors = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Chrome сповільнює таймери прихованих вкладок, тому чекаємо до моменту часу, а не рахуємо секунди.
async function sleepUntil(t) { while (Date.now() < t && !stopping) await sleep(Math.min(1000, t - Date.now())); }
let logFile = null;
function log(m) {
  const s = new Date().toLocaleString('uk-UA') + '  ' + m;
  $('log').textContent += s + '\n'; $('log').scrollTop = $('log').scrollHeight;
  if (logFile) append(logFile, s + '\n').catch(() => {});
}
const status = s => { $('status').textContent = s; };

class Halt extends Error {}
// --- Запити через вкладку сайту ---
// Сервер віддає сторінки результатів лише в сесії сайту (cookie). Запити прямо з розширення
// він не пов'язує з сесією: рахує записи, але сторінки повертає порожніми. Тому кожен запит
// виконується всередині відкритої вкладки collections.arolsen-archives.org — так само, як сам сайт.
const SITE = 'https://collections.arolsen-archives.org/';
let siteTab = null, loggedTab = null;
const waitLoaded = id => new Promise((resolve, reject) => {
  const done = () => { chrome.tabs.onUpdated.removeListener(on); clearTimeout(t); };
  const on = (tid, info) => { if (tid === id && info.status === 'complete') { done(); resolve(); } };
  const t = setTimeout(() => { done(); reject(Error('Вкладка сайту не завантажилась за 2 хв')); }, 120000);
  chrome.tabs.onUpdated.addListener(on);
  chrome.tabs.get(id).then(tab => { if (tab.status === 'complete') { done(); resolve(); } }, e => { done(); reject(e); });
});
async function ensureSiteTab() {
  if (siteTab != null) { try { const t = await chrome.tabs.get(siteTab); if (t.url?.startsWith(SITE) && !t.discarded) return siteTab; } catch {} siteTab = null; }
  const [found] = (await chrome.tabs.query({ url: SITE + '*' })).filter(t => !t.discarded);
  if (found) { siteTab = found.id; await waitLoaded(siteTab); return siteTab; }
  log('Відкриваю вкладку сайту Arolsen — не закривайте її, через неї йдуть запити');
  siteTab = (await chrome.tabs.create({ url: SITE + 'en/search', active: false })).id;
  await waitLoaded(siteTab);
  return siteTab;
}
// Функція виконується в самій вкладці сайту (MAIN world) — з її cookie.
function inPage(url, body, ms) {
  const t0 = performance.now();
  return fetch(url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*' }, body, signal: AbortSignal.timeout(ms) })
    .then(async r => ({ status: r.status, text: r.ok ? await r.text() : await r.text().catch(() => ''), ms: performance.now() - t0 }), e => ({ status: 0, error: e.name === 'TimeoutError' ? 'тайм-аут 5 хв' : (e.message || String(e)) }));
}
let stopWake = null;
const stopSignal = () => new Promise(r => { stopWake = r; });
async function request(method, body) {
  const url = HOST + '/ITS-WS.asmx/' + method, json = JSON.stringify(body), ms = 300000;
  if (!globalThis.chrome?.scripting) return inPage(url, json, ms); // поза розширенням (перевірка сторінки)
  const tabId = await ensureSiteTab();
  if (tabId !== loggedTab) { loggedTab = tabId; chrome.tabs.get(tabId).then(t => log(`  Запити через вкладку: ${t.url}`)).catch(() => {}); }
  const run = chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: inPage, args: [url, json, ms] })
    .then(([res]) => res?.result ?? { status: 0, error: 'вкладка сайту не відповіла' },
          e => {
            // Вкладку закрили, вона показує сторінку помилки або Chrome її вивантажив — перезавантажимо/відкриємо знову.
            if (/error page/i.test(e.message)) chrome.tabs.reload(tabId).catch(() => {}); else siteTab = null;
            return { status: 0, error: 'вкладка сайту: ' + e.message };
          });
  return Promise.race([run, stopSignal().then(() => ({ status: 0, stopped: true }))]);
}
async function api(method, body) {
  for (let fail = 0; ; fail++) {
    if (stopping) throw new Halt('Зупинено');
    await sleepUntil(next);
    if (stopping) throw new Halt('Зупинено');
    try {
      const r = await request(method, body);
      if (r.stopped || stopping) throw new Halt('Зупинено');
      api.lastMs = r.ms; // тривалість на сервері: повільна порожня відповідь = сервер не встиг (≈30 с)
      if ([401, 403, 429].includes(r.status)) throw new Halt('Сервер обмежив доступ: HTTP ' + r.status + '. Зупинено, щоб не отримати блокування. Спробуйте пізніше.');
      if (r.status !== 200) throw Error((r.error || 'HTTP ' + r.status) + (r.text ? ': ' + r.text.slice(0, 200) : ''));
      let d = JSON.parse(r.text).d; if (typeof d === 'string' && /^[\[{]/.test(d.trim())) d = JSON.parse(d);
      // Діагностика: що саме відповів сервер, коли сторінка або лічильник порожні.
      // Повільні (≈30 с) порожні відповіді — це тайм-аут сервера; їх обробляє ядро (повтор / поділ на розділи).
      if (!(r.ms >= 20000) && ((method === 'GetPersonList' && !(Array.isArray(d) && d.length)) || (method === 'GetCount' && !Number(d))))
        log(`  [діагностика] ${method} ${JSON.stringify(body)} → HTTP ${r.status}, ${r.text.length} байт: ${r.text.slice(0, 300)}${r.ms != null ? `; ${Math.round(r.ms / 1000)} с` : ''}`);
      return d;
    } catch (e) {
      if (e instanceof Halt) throw e;
      if (stopping) throw new Halt('Зупинено');
      errors++; $('errors').textContent = errors;
      if (fail >= PAUSES.length) throw Error(method + ': ' + e.message + ' — сервер не відновився після всіх пауз');
      log(`${method}: ${e.message}. Пауза ${PAUSES[fail]} хв`);
      status(`Сервер не відповідає — пауза ${PAUSES[fail]} хв, потім продовження`);
      await sleepUntil(Date.now() + PAUSES[fail] * 60000);
    } finally { next = Date.now() + Number($('gap').value) * 1000; }
  }
}

// --- файли ---
async function readText(dir, name) { try { return await (await (await dir.getFileHandle(name)).getFile()).text(); } catch (e) { if (e.name === 'NotFoundError') return null; throw e; } }
async function writeText(dir, name, text) { const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close(); }
async function append(handle, text) { const size = (await handle.getFile()).size; const w = await handle.createWritable({ keepExistingData: true }); await w.seek(size); await w.write(text); await w.close(); }

// «all» (або порожньо) — увесь архів; інакше номер розділу (1-1-5), адреса розділу або DescID.
function parseTarget(s) {
  s = String(s || '').trim();
  if (!s || /^(all|усі|все|увесь архів|весь архив)$/i.test(s)) return '';
  const m = s.match(/\/archive\/([0-9][0-9_-]*)/); if (m) s = m[1];
  if (!/^[0-9][0-9_-]*$/.test(s)) throw Error('Розділ вказано неправильно. Впишіть all (увесь архів), номер розділу як 1-1-5 або вставте адресу розділу з сайту.');
  return s;
}

$('pick').onclick = async () => {
  try { base = await window.showDirectoryPicker({ mode: 'readwrite', id: 'arolsen-names' }); $('folderLabel').textContent = 'Обрано теку: ' + base.name; }
  catch (e) { if (e.name !== 'AbortError') $('folderLabel').textContent = 'Не вдалося обрати теку: ' + e.message; }
};
$('stop').onclick = () => { stopping = true; stopWake?.(); status('Зупинка…'); log('Зупинка за запитом користувача'); };
window.addEventListener('beforeunload', e => { if (running) { e.preventDefault(); e.returnValue = ''; } });
const kind = () => document.querySelector('input[name=kind]:checked').value;
// Окреме значення розділу для кожного режиму: «Мої імена» — all, «Усі імена розділу» — 1-1-5.
const DEFAULT_TARGET = { list: 'all', names: '1-1-5' };
const savedTarget = k => { let v = null; try { v = localStorage.getItem('names-target-' + k); } catch {} if (k === 'names' && (!v || /^all$/i.test(v))) v = null; return v ?? DEFAULT_TARGET[k]; };
const CAMPS = '<b>1-1-5</b> Бухенвальд, <b>1-1-2</b> Аушвіц, <b>1-1-6</b> Дахау, <b>1-1-26</b> Маутгаузен, <b>1-1-35</b> Равенсбрюк, <b>1-1-38</b> Заксенгаузен, <b>1-1-30</b> Нойенгамме, <b>1-1-8</b> Флоссенбюрг, <b>1-1-41</b> Штуттгоф, <b>1-1-27</b> Міттельбау-Дора, <b>1-1-23</b> Майданек, <b>1-1-42</b> Терезієнштадт';
const HOW = 'Номер будь-якого розділу — кінець адреси на сайті: відкрийте розділ у «Browse archive» і скопіюйте те, що після /archive/ (collections.arolsen-archives.org/en/archive/<b>1-1-5</b>). Можна вставити й усю адресу.';
let shownKind = null;
function kindUI() {
  const k = kind(), list = k === 'list';
  if (shownKind) try { localStorage.setItem('names-target-' + shownKind, $('target').value.trim()); } catch {}
  try { localStorage.setItem('names-kind', k); } catch {}
  $('target').value = savedTarget(k); shownKind = k;
  $('listWrap').hidden = !list; $('surnamesWrap').hidden = list;
  $('target').placeholder = list ? 'all' : '1-1-5';
  $('targetHint').innerHTML = list
    ? '<b>all</b> — шукати по всьому архіву (усі табори й колекції). Щоб шукати лише в одному таборі, впишіть його номер замість all: ' + CAMPS + '. ' + HOW
    : 'Впишіть номер табору: ' + CAMPS + '. ' + HOW + ' Увесь архів (all) у цьому режимі не підходить — це мільйони записів і тижні роботи; для всього архіву використовуйте «Мої імена».';
}
for (const r of document.querySelectorAll('input[name=kind]')) r.onchange = kindUI;
$('target').oninput = () => { try { localStorage.setItem('names-target-' + kind(), $('target').value.trim()); } catch {} };
try { const k = localStorage.getItem('names-kind'); if (k) document.querySelector(`input[name=kind][value=${k === 'names' ? 'names' : 'list'}]`).checked = true; } catch {}
try { const l = localStorage.getItem('names-list'); if (l) $('list').value = l; } catch {}
kindUI();

$('run').onclick = async () => {
  if (running) return;
  if (!base) { status('Спершу оберіть теку (крок 2).'); return; }
  running = true; stopping = false; errors = 0; $('errors').textContent = 0;
  $('run').disabled = true; $('stop').disabled = false; $('pick').disabled = true; $('target').disabled = true; $('surnames').disabled = true; $('list').disabled = true; $('synonyms').disabled = true; for (const r of document.querySelectorAll('input[name=kind]')) r.disabled = true;
  try {
    if ((await base.requestPermission({ mode: 'readwrite' })) !== 'granted') throw Error('Немає дозволу на запис у теку');
    const list = kind() === 'list', terms = list ? NamesCore.parseList($('list').value) : null;
    if (list && !terms.length) throw Error('Список порожній — впишіть прізвища або імена, по одному на рядок.');
    const t = parseTarget($('target').value);
    if (!list && !t) throw Error('Для «Усі імена табору» вкажіть конкретний табір (наприклад, 1-1-5). Пошук по всьому архіву — у режимі «Мої імена».');
    try { localStorage.setItem('names-target-' + kind(), $('target').value.trim()); if (list) localStorage.setItem('names-list', $('list').value); } catch {}
    status('Визначаю розділ…');
    let root = t;
    if (t && !/^\d+$/.test(t)) { const x = await api('GetIdbyUrlId', { id: t }); if (!x?.id) throw Error('Розділ не знайдено: ' + t); root = String(x.id); }
    const info = root ? await api('GetArchiveInfo', { descId: Number(root), level: 1, lang: 'en' }).catch(() => null) : null;
    // Якщо обрано саму теку Arolsen_Names_<DescID>, продовжуємо в ній.
    const folder = (list ? 'Arolsen_Search_' + (root || 'all') : 'Arolsen_Names_' + root);
    const dir = base.name === folder ? base : await base.getDirectoryHandle(folder, { create: true });
    logFile = await dir.getFileHandle('log.txt', { create: true });
    log(`Версія розширення ${globalThis.chrome?.runtime?.getManifest?.().version ?? '?'}; запити йдуть через вкладку сайту Arolsen; варіанти написання: ${list ? ($('synonyms').checked ? 'так' : 'ні') : 'так'}`);
    log((root ? `Розділ ${t} → DescID ${root}${info?.Title ? ' — ' + info.Title : ''}` : 'Пошук по всьому архіву') + (list ? `; мій список: ${terms.length}` : '') + `; тека ${dir.name}`);
    if (info) await writeText(dir, 'section_info.json', JSON.stringify(info, null, 1));
    const csv = await dir.getFileHandle('Persons.csv', { create: true });
    if ((await csv.getFile()).size === 0) await writeText(dir, 'Persons.csv', NamesCore.csvHeader());
    const jsonl = await dir.getFileHandle('persons.jsonl', { create: true }), seenFile = await dir.getFileHandle('seen.txt', { create: true });
    const store = {
      loadState: async () => { const s = await readText(dir, 'state.json'); try { return s ? JSON.parse(s) : null; } catch { return null; } },
      saveState: st => writeText(dir, 'state.json', JSON.stringify(st)),
      loadSeen: async () => ((await readText(dir, 'seen.txt')) || '').split('\n').filter(Boolean).map(Number),
      append: async (rows, hashes) => {
        await append(jsonl, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
        await append(csv, NamesCore.csvRows(rows));
        await append(seenFile, hashes.join('\n') + '\n');
      },
    };
    const progress = p => { $('records').textContent = p.records.toLocaleString('uk-UA'); $('done').textContent = p.done; $('left').textContent = p.left; if (p.term) status('Шукаю: ' + p.term); };
    const r = await NamesCore.run({ root, api, store, log, stopped: () => stopping, surnames: $('surnames').checked, terms, synonyms: list ? $('synonyms').checked : true, progress });
    const msg = r.finished ? `Готово: ${list ? 'усі рядки списку перевірено' : 'нових імен не залишилось'}. Записів: ${r.records}. Файл Persons.csv у теці ${dir.name}.` + (r.failed ? ` Не вдалося перевірити імен: ${r.failed} — натисніть «Почати / продовжити» ще раз пізніше.` : '') + (r.partial ? ` Частково отримано імен: ${r.partial} — натисніть «Почати / продовжити» ще раз, щоб дозібрати.` : '') : `Зупинено. Зібрано записів: ${r.records}. Натисніть «Почати / продовжити», щоб продовжити.`;
    log(msg); status(msg);
  } catch (e) {
    const msg = stopping ? 'Зупинено. Натисніть «Почати / продовжити», щоб продовжити.' : 'Помилка: ' + e.message;
    log(msg); status(msg);
  } finally {
    running = false; $('run').disabled = false; $('stop').disabled = true; $('pick').disabled = false; $('target').disabled = false; $('surnames').disabled = false; $('list').disabled = false; $('synonyms').disabled = false; for (const r of document.querySelectorAll('input[name=kind]')) r.disabled = false;
  }
};
