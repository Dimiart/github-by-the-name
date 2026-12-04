'use strict';
// Збір імен (персоналій) розділу архіву через пошук сайту — «сніжна куля» за іменами.
// Пошук не приймає порожній запит, тому шукаємо за поширеними іменами з фільтром archiveIds,
// гортаємо GetPersonList по 1000, а нові імена зі знайдених записів додаємо в чергу.
// Спільний код для розширення (names.html) і Node (tools/names.js).
const NamesCore = (() => {
  const SEEDS = ('Jan Josef Jozef Johann Johannes Iwan Ivan Wasyl Wassili Nikolai Mikola Michail Michael Pjotr Piotr Peter Pierre Jean Louis Henri Marcel Andre Rene ' +
    'Stanislaw Wladyslaw Wladimir Tadeusz Kazimierz Zygmunt Marian Henryk Andrzej Stefan Franz Karl Friedrich Wilhelm Heinrich Hans Paul Georg Otto Ernst Kurt Walter ' +
    'Hermann Fritz Alfred Max Willi Erich Leon Antonio Giuseppe Giovanni Francesco Mario Jakob Jakub Abraham Moses Isaak Samuel David Aron Salomon Chaim Josif Grigori ' +
    'Alexander Aleksander Sergej Dmitri Fedor Stepan Anton Antoni Maria Anna Helena Sofia Zofia Olga Jadwiga Katharina Elisabeth Rosa Sara Ida Lea Eugen Emil Rudolf Robert ' +
    'Bernard Leopold Ludwig Adolf Albert Gustav Josip Ante Milan Karel Frantisek Vaclav Laszlo Istvan Sandor Ferenc Jozsef Imre Lajos Mehmet Ali').split(' ');
  const FIELDS = 'ObjId LastName FirstName MaidenName PlaceBirth Dob Year MoreDob PrisonerNumber Nationality Religion Father Mother Occupaton Place_of_incarceration Date_of_decease Last_residence Last_residence_country Last_residence_district Last_residence_province Last_residence_town Last_residence_part_of_town Last_residence_street Last_residence_house_number Signature DescId'.split(' ');
  const COLS = [...FIELDS, 'SourceURL', 'FoundBy'];
  const source = id => `https://collections.arolsen-archives.org/en/document/${id}`;
  const uid = () => Array.from({ length: 20 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 62 | 0]).join('');
  // Одна людина може згадуватися в кількох документах — це різні записи (різний ObjId).
  const key = p => [p.ObjId, p.LastName, p.FirstName, p.MaidenName, p.Dob, p.PrisonerNumber, p.DescId].join('|');
  function hash(s) { // cyrb53: 53-бітне число замість довгого рядка — мільйони записів поміщаються в пам'ять
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  }
  const words = s => String(s ?? '').split(/[\s,./()\-]+/).map(w => w.trim()).filter(w => w.length >= 2 && /^\p{L}+$/u.test(w));
  const norm = w => w.toLowerCase();
  const cell = v => { let s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); if (/^\s*[=+@]/.test(s) || /^[\t\r\n]/.test(s) || (/^\s*-/.test(s) && !/^-$|^-?\d+(?:[.,]\d+)?$/.test(s.trim()))) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const csvHeader = () => '﻿' + COLS.map(cell).join(';') + '\r\n';
  const csvRows = rows => rows.map(r => COLS.map(k => cell(r[k])).join(';')).join('\r\n') + '\r\n';
  const clean = (p, term) => { const r = {}; for (const k of FIELDS) r[k] = p[k]; r.SourceURL = p.ObjId ? source(p.ObjId) : ''; r.FoundBy = term; return r; };

  // api(method, body) → дані з «d»; store: loadState, saveState, loadSeen, append(rows, hashes)
  // terms — власний список імен/прізвищ (режим «Мої імена»): шукаються лише вони, без «сніжної кулі».
  // root порожній — пошук по всьому архіву.
  // Сервер обриває важкий запит приблизно за 30 с і мовчки повертає «0» або порожню сторінку.
  // Тому: така відповідь (повільна й порожня) — це не «нічого не знайдено», а «не встиг»: повторюємо,
  // а якщо не допомагає — ділимо пошук на підрозділи архіву (archiveIds), доки кожен не стане достатньо швидким.
  // api.lastMs (якщо задає застосунок) — тривалість останнього запиту на сервері, без пауз між запитами.
  const SLOW = 20000, NEAR = 24000, TRIES = 4, RETRY_PAUSE = 15000;
  class Slow extends Error {}
  async function run({ root, api, store, log = () => {}, stopped = () => false, surnames = false, terms = null, synonyms = true, progress = () => {}, retryPause = RETRY_PAUSE }) {
    root = String(root ?? '');
    const snowball = !terms;
    const kind = snowball ? 'names' : 'list';
    const st = (await store.loadState()) || { version: 3, root, kind, terms: {}, mode: null };
    if (String(st.root) !== root) throw Error(`Тека належить іншому розділу (DescID ${st.root})`);
    if ((st.kind || 'names') !== kind) throw Error('Ця тека створена в іншому режимі збору — оберіть іншу теку.');
    st.version = 3;
    for (const s of terms || SEEDS) if (!(norm(s) in st.terms)) st.terms[norm(s)] = { term: s, status: 'todo' };
    const seen = new Set(await store.loadSeen());
    const addTerms = p => { if (!snowball) return; for (const w of [...words(p.FirstName), ...(surnames ? [...words(p.LastName), ...words(p.MaidenName)] : [])]) if (!(norm(w) in st.terms)) st.terms[norm(w)] = { term: w, status: 'todo' }; };
    const stats = () => { const all = Object.values(st.terms); const done = all.filter(t => t.status === 'done' || t.status === 'partial').length, failed = all.filter(t => t.status === 'error').length, partial = all.filter(t => t.status === 'partial').length; return { records: seen.size, done, failed, partial, left: all.length - done - failed }; };
    log(`Уже зібрано записів: ${seen.size}; імен у черзі: ${stats().left}`); progress({ ...stats(), term: '' });

    const sec = ms => Math.round(ms / 1000);
    const pause = async ms => { const end = Date.now() + ms; while (Date.now() < end && !stopped()) await new Promise(r => setTimeout(r, Math.min(1000, end - Date.now()))); };
    const timed = async (m, b) => { const t0 = Date.now(); api.lastMs = undefined; const d = await api(m, b); return { d, ms: api.lastMs ?? Date.now() - t0 }; };
    // Розділ, який ще можна поділити, — лише один повтор, далі ділимо; найдрібніший розділ — більше повторів.
    const tries = p => p.leaf ? TRIES : 2;
    const where = p => p.title || (p.scope ? 'DescID ' + p.scope : 'увесь архів');
    const label = (t, p) => `«${t.term}»` + (t.parts.length > 1 ? ' · ' + where(p) : '');

    // Пошук зберігається в сесії сервера: спершу легкий запит, щоб отримати cookie сесії до першого пошуку.
    await api('GetIdbyUrlId', { id: '1' }).catch(e => { if (e?.name === 'Halt' || /обмежив|Зупинено/.test(e?.message)) throw e; });

    // Відкрити пошук (BuildQuery + GetCount) в одному розділі. Повільний «0» — повторюємо, потім Slow.
    async function open(t, p) {
      for (let i = 1; ; i++) {
        const id = uid();
        await api('BuildQueryGlobalForAngular', { uniqueId: id, lang: 'en', archiveIds: p.scope ? [p.scope] : [], strSearch: t.term, synSearch: !!synonyms });
        const { d, ms } = await timed('GetCount', { uniqueId: id, lang: 'en', searchType: 'person', useFilter: false });
        const count = Number(d) || 0;
        if (count || ms < SLOW) return { id, count };
        if (i >= tries(p)) throw new Slow(`сервер не встиг порахувати записи (${sec(ms)} с)`);
        log(`${label(t, p)}: сервер не встиг порахувати (${sec(ms)} с) — повтор ${i}/${tries(p) - 1}`);
        await pause(retryPause); if (stopped()) throw new Slow('Зупинено');
      }
    }
    // Одна сторінка (1000 записів). Повільна порожня сторінка — повторюємо, потім Slow.
    async function fetchPage(t, p, q, rowNum) {
      for (let i = 1; ; i++) {
        const { d, ms } = await timed('GetPersonList', { uniqueId: q.id, lang: 'en', rowNum, orderBy: 'LastName', orderType: 'asc' });
        const rows = Array.isArray(d) ? d : [];
        if (rows.length || ms < SLOW) return { rows, ms };
        if (i >= tries(p)) throw new Slow(`сервер не встиг віддати сторінку (${sec(ms)} с)`);
        log(`${label(t, p)}: сервер не встиг віддати сторінку ${rowNum} (${sec(ms)} с) — повтор ${i}/${tries(p) - 1}`);
        await pause(retryPause); if (stopped()) throw new Slow('Зупинено');
      }
    }
    async function getPage(t, p, q, n) {
      if (n !== 1 || st.mode) return fetchPage(t, p, q, st.mode === 'page' ? n : n * 1000);
      // rowNum — зсув (0, 1000…) чи номер сторінки (0, 1…)? Перевіряємо за Counter.
      const a = await fetchPage(t, p, q, 1000);
      if (a.rows.length && Number(a.rows[0].Counter) === 1000) { st.mode = 'offset'; log('Гортання сторінок: offset'); return a; }
      const b = await fetchPage(t, p, q, 1);
      if (b.rows.length && Number(b.rows[0].Counter) === 1000) { st.mode = 'page'; log('Гортання сторінок: page'); return b; }
      if (!a.rows.length && !b.rows.length) return b; // обидві порожні — схоже, сервер «забув» пошук; нижче відкриємо заново
      throw Error('Не вдалося визначити, як гортати сторінки (Counter=' + (b.rows[0] ?? a.rows[0])?.Counter + ')');
    }
    // Підрозділи архіву (як у дереві «Browse archive»).
    async function children(scope) {
      const parent = scope || '-1';
      let d = await api('GetValuesForAngular', { parentId: parent, lang: 'en', orderBy: 'SequenceNo', strSearch: '' });
      if (typeof d === 'string') try { d = JSON.parse(d); } catch { d = null; }
      const list = (Array.isArray(d) ? d.flat() : []).filter(x => x && x.id != null && String(x.id) !== parent && (x.ReportsTo == null || String(x.ReportsTo) === parent));
      return [...new Map(list.map(x => [String(x.id), x])).values()].map(x => ({ scope: String(x.id), title: String(x.Text || x.Title || x.UrlID || x.id).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), status: 'todo' }));
    }
    async function split(t, p, why) {
      if (p.leaf) return false;
      const ch = await children(p.scope);
      if (!ch.length) { p.leaf = true; return false; }
      p.status = 'split';
      t.parts.splice(t.parts.indexOf(p) + 1, 0, ...ch);
      log(`${label(t, p)}: ${why} — ділю пошук на підрозділи: ${ch.length} (знайдене раніше не дублюється)`);
      await store.saveState(st);
      return true;
    }
    // Один розділ одного імені: done | partial | split; якщо зупинено — лишається todo з позицією got.
    async function doPart(t, p) {
      let q;
      for (;;) {
        try { q = await open(t, p); break; }
        catch (e) {
          if (!(e instanceof Slow) || stopped()) throw e;
          const wasLeaf = p.leaf;
          if (await split(t, p, e.message)) return;
          if (wasLeaf) { p.status = 'partial'; p.note = e.message; return; } // ділити нікуди і повтори не допомогли
        }
      }
      let n = Math.floor((p.got || 0) / 1000), got = n * 1000, fresh = 0, reopened = false;
      if (n) log(`${label(t, p)}: продовжую з ${got} із ${q.count}`);
      while (got < q.count && !stopped()) {
        let r;
        try { r = await getPage(t, p, q, n); }
        catch (e) {
          if (!(e instanceof Slow) || stopped()) throw e;
          const wasLeaf = p.leaf;
          if (await split(t, p, e.message)) { t.fresh = (t.fresh || 0) + fresh; return; }
          if (!wasLeaf) continue; // ділити нікуди — ще кілька повторів цієї ж сторінки
          p.status = 'partial'; p.note = e.message; break;
        }
        if (!r.rows.length) {
          // Швидка порожня сторінка до кінця — сервер міг «забути» пошук (сесія). Відкриваємо пошук заново й продовжуємо.
          if (!reopened) { reopened = true; log(`${label(t, p)}: порожня сторінка на ${got}/${q.count} — відкриваю пошук заново`); const before = q.count; try { q = await open(t, p); } catch (e) { if (!(e instanceof Slow) || stopped()) throw e; q = { ...q, count: 0 }; } if (q.count <= got) { q.count = Math.max(before, q.count); p.status = 'partial'; break; } continue; }
          p.status = 'partial'; break;
        }
        reopened = false;
        const add = [], hashes = [];
        for (const x of r.rows) { addTerms(x); const h = hash(key(x)); if (seen.has(h)) continue; seen.add(h); hashes.push(h); add.push(clean(x, t.term)); }
        if (add.length) await store.append(add, hashes);
        got += r.rows.length; fresh += add.length; n++;
        p.got = got; p.count = q.count;
        if (q.count > 1000) { await store.saveState(st); progress({ ...stats(), term: `${t.term}${t.parts.length > 1 ? ' · ' + where(p) : ''} (${Math.min(got, q.count)}/${q.count})` }); }
        // Сторінка йде майже 30 с — далі сервер часто не встигатиме: краще одразу поділити на підрозділи.
        if (r.ms >= NEAR && q.count - got > 2000 && !stopped() && await split(t, p, `сторінка йде ${sec(r.ms)} с, це майже межа сервера`)) { t.fresh = (t.fresh || 0) + fresh; return; }
      }
      t.fresh = (t.fresh || 0) + fresh;
      if (stopped() && got < q.count && p.status === 'todo') return;
      if (p.status === 'todo') { p.status = 'done'; delete p.note; }
      p.count = q.count; p.got = got;
      const s = stats();
      if (t.parts.length > 1) log(p.status === 'partial'
        ? `${label(t, p)}: ЧАСТКОВО — отримано ${got} із ${q.count}${p.note ? ' (' + p.note + ')' : ''}; нових ${fresh}; усього ${s.records}`
        : `${label(t, p)}: знайдено ${q.count}, нових ${fresh}; усього ${s.records}`);
    }

    const fatal = e => stopped() || /обмежив|Зупинено/.test(e?.message || '');
    // Невдалі й неповні — повторюємо (неповні — з місця обриву).
    for (const t of Object.values(st.terms)) {
      if (t.status === 'error' || t.status === 'partial') t.status = 'todo';
      for (const p of t.parts || []) if (p.status === 'partial') { p.status = 'todo'; delete p.leaf; }
    }
    let failsInRow = 0;
    while (!stopped()) {
      const t = Object.values(st.terms).find(x => x.status === 'todo');
      if (!t) break;
      if (!t.parts) { t.parts = [{ scope: root, title: '', status: 'todo', got: t.got || 0 }]; delete t.got; } // стан версії 2
      progress({ ...stats(), term: t.term });
      try {
        for (let p; !stopped() && (p = t.parts.find(x => x.status === 'todo'));) { await doPart(t, p); await store.saveState(st); }
        if (t.parts.some(x => x.status === 'todo')) break; // зупинено — ім'я продовжиться з цього місця
        const parts = t.parts.filter(x => x.status !== 'split'), part = parts.filter(x => x.status === 'partial');
        t.status = part.length ? 'partial' : 'done';
        t.count = parts.reduce((a, x) => a + (x.count || 0), 0); delete t.error;
        failsInRow = 0;
        await store.saveState(st);
        const s = stats(), got = parts.reduce((a, x) => a + (x.got || 0), 0), known = parts.every(x => x.count != null);
        const inParts = parts.length > 1 ? ` (у ${parts.length} розділах)` : '';
        log(t.status === 'partial'
          ? `«${t.term}»: ЧАСТКОВО — сервер віддав ${got}${known ? ' із ' + t.count : ''}${inParts}; не вдалося: ${part.map(where).join(', ')}; нових записів ${t.fresh || 0}; усього ${s.records}; у черзі ${s.left}`
          : `«${t.term}»: знайдено ${t.count}${inParts}, нових записів ${t.fresh || 0}; усього ${s.records}; у черзі ${s.left}`);
        progress({ ...s, term: '' });
        if (snowball && s.done >= 8 && s.records === 0) throw Error('Перші 8 поширених імен не дали жодного запису. Схоже, сервер не прийняв сесію або змінився формат фільтра. Перевірте пошук на сайті.');
      } catch (e) {
        if (fatal(e) || /Перші 8|гортати сторінки/.test(e?.message || '')) throw e;
        // Одне ім'я не вдалося навіть після пауз — не зупиняємо весь список (зроблені розділи збережено).
        t.status = 'error'; t.error = e.message; failsInRow++;
        await store.saveState(st);
        log(`«${t.term}»: не вдалося (${e.message}) — пропускаю, повторю при наступному запуску`);
        progress({ ...stats(), term: '' });
        if (failsInRow >= 3) throw Error('Три імені поспіль не вдалося перевірити — сервер, схоже, недоступний. Натисніть «Почати / продовжити» пізніше: збір продовжиться з місця зупинки.');
      }
    }
    await store.saveState(st);
    return { ...stats(), finished: !stopped() };
  }
  // Список із текстового поля: розділювачі — новий рядок, кома або «;» (можна «Kowalski» або «Jan Kowalski»).
  const parseList = text => [...new Map(String(text || '').split(/[\r\n;,]+/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean).map(x => [norm(x), x])).values()];
  return { SEEDS, COLS, parseList, key, hash, words, csvHeader, csvRows, run };
})();
if (typeof module !== 'undefined') module.exports = NamesCore;
