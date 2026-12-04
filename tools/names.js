#!/usr/bin/env node
'use strict';
// Збір ІМЕН розділу архіву з командного рядка (те саме, що сторінка «Імена табору» в розширенні).
// Запуск:  node tools/names.js <UrlId або DescID> [тека] [--surnames] [--list=файл.txt] [--interval=1500]
//   node tools/names.js 1-1-5                     → усі імена Бухенвальду (DescID 17648)
//   node tools/names.js 1-1-5 --list=names.txt    → лише прізвища/імена з файлу (по одному на рядок)
//   node tools/names.js all --list=names.txt      → те саме по всьому архіву
// Повторний запуск з тією ж текою продовжує з місця зупинки. Ctrl+C — акуратна зупинка.
const fs = require('fs'), path = require('path');
const N = require('../names-core.js');
const HOST = 'https://collections-server.arolsen-archives.org';

const args = process.argv.slice(2), flags = Object.fromEntries(args.filter(a => a.startsWith('--')).map(a => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));
const [target, outArg] = args.filter(a => !a.startsWith('--'));
if (!target) { console.log('Використання: node tools/names.js <UrlId|DescID|all> [тека] [--surnames] [--list=файл.txt] [--interval=1500]'); process.exit(1); }
const terms = flags.list ? N.parseList(fs.readFileSync(String(flags.list), 'utf8')) : null;
if (flags.list && !terms.length) { console.log('Файл списку порожній'); process.exit(1); }
if (target === 'all' && !terms) { console.log('Увесь архів — лише з --list'); process.exit(1); }
const GAP = Math.max(1000, Number(flags.interval) || 1500);
const PAUSES = [2, 5, 10, 15]; // хв

const sleep = ms => new Promise(r => setTimeout(r, ms));
let out = null, next = 0, stopping = false;
const log = m => { const s = new Date().toISOString().slice(0, 19).replace('T', ' ') + ' ' + m; console.log(s); if (out) fs.appendFileSync(path.join(out, 'log.txt'), s + '\n'); };
process.on('SIGINT', () => { if (stopping) process.exit(130); stopping = true; log('Зупинка після поточного запиту… (Ctrl+C ще раз — негайно)'); });

// Сервер зберігає результат пошуку в сесії (cookie), тому cookie треба повертати.
const jar = new Map();
function keepCookies(r) { for (const c of r.headers.getSetCookie?.() ?? []) { const [kv] = c.split(';'); const i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); } }
class Halt extends Error {}
async function api(method, body) {
  for (let fail = 0; ; fail++) {
    if (stopping) throw new Halt('Зупинено');
    const wait = next - Date.now(); if (wait > 0) await sleep(wait);
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*', Origin: 'https://collections.arolsen-archives.org', Referer: 'https://collections.arolsen-archives.org/' };
      if (jar.size) headers.Cookie = [...jar].map(([k, v]) => k + '=' + v).join('; ');
      const t0 = Date.now();
      const r = await fetch(HOST + '/ITS-WS.asmx/' + method, { method: 'POST', redirect: 'error', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(300000) });
      next = Date.now() + GAP; keepCookies(r);
      if ([401, 403, 429].includes(r.status)) throw new Halt('Сервер обмежив доступ: HTTP ' + r.status + '. Зупинено, щоб не отримати блокування.');
      if (!r.ok) throw Error('HTTP ' + r.status);
      let d = (await r.json()).d; api.lastMs = Date.now() - t0; if (typeof d === 'string' && /^[\[{]/.test(d.trim())) d = JSON.parse(d); return d;
    } catch (e) {
      next = Date.now() + GAP;
      if (e instanceof Halt) throw e;
      if (fail >= PAUSES.length) throw Error(method + ': ' + e.message + ' — сервер не відновився після всіх пауз');
      log(`${method}: ${e.message}. Пауза ${PAUSES[fail]} хв`);
      const end = Date.now() + PAUSES[fail] * 60000; while (Date.now() < end && !stopping) await sleep(1000);
    }
  }
}

(async () => {
  let root = target === 'all' ? '' : String(target);
  if (root && !/^\d+$/.test(root)) { const x = await api('GetIdbyUrlId', { id: root }); if (!x?.id) throw Error('UrlId не знайдено: ' + root); root = String(x.id); }
  out = path.resolve(outArg || (terms ? `Arolsen_Search_${root || 'all'}` : `Arolsen_Names_${root}`)); fs.mkdirSync(out, { recursive: true });
  const f = n => path.join(out, n);
  log((root ? `Розділ ${target} → DescID ${root}` : 'Пошук по всьому архіву') + (terms ? `; мій список: ${terms.length}` : '') + `; тека ${out}`);
  const store = {
    loadState: () => { try { return JSON.parse(fs.readFileSync(f('state.json'), 'utf8')); } catch { return null; } },
    saveState: st => { fs.writeFileSync(f('state.json.tmp'), JSON.stringify(st)); fs.renameSync(f('state.json.tmp'), f('state.json')); },
    loadSeen: () => fs.existsSync(f('seen.txt')) ? fs.readFileSync(f('seen.txt'), 'utf8').split('\n').filter(Boolean).map(Number) : [],
    append: (rows, hashes) => {
      if (!fs.existsSync(f('Persons.csv'))) fs.writeFileSync(f('Persons.csv'), N.csvHeader());
      fs.appendFileSync(f('persons.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      fs.appendFileSync(f('Persons.csv'), N.csvRows(rows));
      fs.appendFileSync(f('seen.txt'), hashes.join('\n') + '\n');
    },
  };
  const r = await N.run({ root, api, store, log, stopped: () => stopping, surnames: !!flags.surnames, terms });
  log(r.finished ? `Готово: ${terms ? 'усі рядки списку перевірено' : 'нових імен не залишилось'}. Записів: ${r.records}. Файл: Persons.csv` + (r.failed ? ` Не вдалося перевірити імен: ${r.failed} — запустіть ще раз пізніше.` : '') + (r.partial ? ` Частково: ${r.partial}.` : '') : 'Зупинено. Запустіть ту саму команду ще раз — продовжить.');
})().catch(e => { log(e instanceof Halt && stopping ? 'Зупинено. Запустіть ту саму команду ще раз — продовжить.' : 'ПОМИЛКА: ' + e.message); process.exitCode = 1; });
