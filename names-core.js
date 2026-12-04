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
  async function run({ root, api, store, log = () => {}, stopped = () => false, surnames = false, terms = null, progress = () => {} }) {
    root = String(root ?? '');
    const snowball = !terms;
    const kind = snowball ? 'names' : 'list';
    const st = (await store.loadState()) || { version: 2, root, kind, terms: {}, mode: null };
    if (String(st.root) !== root) throw Error(`Тека належить іншому розділу (DescID ${st.root})`);
    if ((st.kind || 'names') !== kind) throw Error('Ця тека створена в іншому режимі збору — оберіть іншу теку.');
    for (const s of terms || SEEDS) if (!(norm(s) in st.terms)) st.terms[norm(s)] = { term: s, status: 'todo' };
    const seen = new Set(await store.loadSeen());
    const addTerms = p => { if (!snowball) return; for (const w of [...words(p.FirstName), ...(surnames ? [...words(p.LastName), ...words(p.MaidenName)] : [])]) if (!(norm(w) in st.terms)) st.terms[norm(w)] = { term: w, status: 'todo' }; };
    const stats = () => { const all = Object.values(st.terms); const done = all.filter(t => t.status === 'done').length; return { records: seen.size, done, left: all.length - done }; };
    log(`Уже зібрано записів: ${seen.size}; імен у черзі: ${stats().left}`); progress({ ...stats(), term: '' });

    // Пошук зберігається в сесії сервера: спершу легкий запит, щоб отримати cookie сесії до першого пошуку.
    await api('GetIdbyUrlId', { id: '1' }).catch(e => { if (e?.name === 'Halt' || /обмежив|Зупинено/.test(e?.message)) throw e; });
    const page = (id, n) => api('GetPersonList', { uniqueId: id, lang: 'en', rowNum: st.mode === 'page' ? n : n * 1000, orderBy: 'LastName', orderType: 'asc' }).then(x => Array.isArray(x) ? x : []);
    while (!stopped()) {
      const t = Object.values(st.terms).find(x => x.status === 'todo');
      if (!t) break;
      progress({ ...stats(), term: t.term });
      const id = uid();
      await api('BuildQueryGlobalForAngular', { uniqueId: id, lang: 'en', archiveIds: root ? [root] : [], strSearch: t.term, synSearch: true });
      const count = Number(await api('GetCount', { uniqueId: id, lang: 'en', searchType: 'person', useFilter: false })) || 0;
      let got = 0, fresh = 0, n = 0;
      while (got < count && !stopped()) {
        let rows = await page(id, n);
        if (n === 1 && !st.mode) { // rowNum — зсув (0, 1000…) чи номер сторінки (0, 1…)? Перевіряємо за Counter.
          if (rows.length && Number(rows[0].Counter) === 1000) st.mode = 'offset';
          else { st.mode = 'page'; rows = await page(id, 1); if (!rows.length || Number(rows[0].Counter) !== 1000) { st.mode = null; throw Error('Не вдалося визначити, як гортати сторінки (Counter=' + rows[0]?.Counter + ')'); } }
          log('Гортання сторінок: ' + st.mode);
        }
        if (!rows.length) break;
        const add = [], hashes = [];
        for (const p of rows) { addTerms(p); const h = hash(key(p)); if (seen.has(h)) continue; seen.add(h); hashes.push(h); add.push(clean(p, t.term)); }
        if (add.length) await store.append(add, hashes);
        got += rows.length; fresh += add.length; n++;
        if (count > 1000) progress({ ...stats(), term: `${t.term} (${Math.min(got, count)}/${count})` });
      }
      if (stopped() && got < count) break; // ім'я залишиться в черзі й буде повторене
      t.status = 'done'; t.count = count; t.fresh = fresh;
      await store.saveState(st);
      const s = stats();
      log(`«${t.term}»: знайдено ${count}, нових записів ${fresh}; усього ${s.records}; у черзі ${s.left}`);
      progress({ ...s, term: '' });
      if (snowball && s.done >= 8 && s.records === 0) throw Error('Перші 8 поширених імен не дали жодного запису. Схоже, сервер не прийняв сесію або змінився формат фільтра. Перевірте пошук на сайті.');
    }
    await store.saveState(st);
    return { ...stats(), finished: !stopped() };
  }
  // Список із текстового поля: розділювачі — новий рядок, кома або «;» (можна «Kowalski» або «Jan Kowalski»).
  const parseList = text => [...new Map(String(text || '').split(/[\r\n;,]+/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean).map(x => [norm(x), x])).values()];
  return { SEEDS, COLS, parseList, key, hash, words, csvHeader, csvRows, run };
})();
if (typeof module !== 'undefined') module.exports = NamesCore;
