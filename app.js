'use strict';

/* ===================== Constants ===================== */

const KINDS = [
  { id: 'breakfast', icon: '🥞', name: 'Завтрак' },
  { id: 'soup',      icon: '🍲', name: 'Суп' },
  { id: 'pasta',     icon: '🍝', name: 'Паста' },
  { id: 'pizza',     icon: '🍕', name: 'Пицца' },
  { id: 'salad',     icon: '🥗', name: 'Салат' },
  { id: 'wrap',      icon: '🌯', name: 'Шаурма, тортильи' },
  { id: 'meat',      icon: '🍖', name: 'Мясо' },
  { id: 'fish',      icon: '🐟', name: 'Рыба' },
  { id: 'sandwich',  icon: '🥪', name: 'Бутерброды, тосты' },
  { id: 'dessert',   icon: '🍰', name: 'Десерт' },
  { id: 'other',     icon: '🍽️', name: 'Другое' },
];
const KIND = Object.fromEntries(KINDS.map(k => [k.id, k]));

const MEALS = [
  { id: 'breakfast', name: 'Завтрак' },
  { id: 'lunch',     name: 'Обед' },
  { id: 'dinner',    name: 'Ужин' },
];
const MEAL_IDS = MEALS.map(m => m.id);

// List filter: meal tags plus "Десерт", which filters by dish type.
const FILTERS = [
  { id: 'all', name: 'Все' },
  ...MEALS,
  { id: 'dessert', name: 'Десерт' },
];

const MENU_DAYS = 3;          // Сегодня, Завтра, Послезавтра
const REMIND_EVERY = 3;       // backup reminder after this many new recipes
const PHOTO_MAX = 1280;       // longest side of a stored photo, px
const PHOTO_QUALITY = 0.8;

const LS_MENU = 'rb.menu.v1';
const LS_BACKUP = 'rb.backup.v1';

/* ===================== Small helpers ===================== */

const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

function dayKey(d = new Date()) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}
function addDays(n) { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n); return d; }
function parseDay(key) { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d, 12); }
const fmtDay = key => parseDay(key).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
const fmtWeekday = key => parseDay(key).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}
const timesWord = n => plural(n, 'раз', 'раза', 'раз');
const recipesWord = n => plural(n, 'рецепт', 'рецепта', 'рецептов');

function loadLS(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; }
}
const saveLS = (key, v) => localStorage.setItem(key, JSON.stringify(v));

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

/* ===================== Storage (IndexedDB) ===================== */

let dbp;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('recipes-db', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('recipes', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('recipes', mode);
    const store = t.objectStore('recipes');
    let result;
    const r = fn(store);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const dbAll = () => tx('readonly', s => s.getAll());
const dbPut = rec => tx('readwrite', s => s.put(rec));
const dbDel = id => tx('readwrite', s => s.delete(id));

let persistAsked = false;
function askPersist() {
  if (persistAsked) return;
  persistAsked = true;
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

/* ===================== State ===================== */

const state = {
  recipes: new Map(),
  menu: loadLS(LS_MENU, { days: {} }),
  backup: Object.assign({ newSince: 0, remindAt: REMIND_EVERY, lastExport: null }, loadLS(LS_BACKUP, {})),
  search: '',
  filter: 'all',
  pickSearch: '',
  internalNav: false,
  pendingReminder: false,
};
const saveMenu = () => saveLS(LS_MENU, state.menu);
const saveBackup = () => saveLS(LS_BACKUP, state.backup);

// Cooking time: the form takes plain minutes ("65") and stores "1ч 5 мин".
// Anything that isn't just a number is kept as typed.
function fmtTime(v) {
  const s = String(v || '').trim();
  if (!/^\d+$/.test(s)) return s;
  const m = Number(s);
  if (!m) return '';
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60), rest = m % 60;
  return rest ? `${h}ч ${rest} мин` : `${h}ч`;
}
// Turns a stored time back into minutes for the form ("1 ч 30 мин" → 90); '' if it can't.
function timeToMinutes(v) {
  const s = String(v || '').trim().toLowerCase();
  const m = s.match(/^(?:(\d+)\s*ч\w*\.?)?\s*(?:(\d+)\s*мин\w*\.?)?$/);
  if (!s || !m || (!m[1] && !m[2])) return /^\d+$/.test(s) ? s : '';
  return String(Number(m[1] || 0) * 60 + Number(m[2] || 0));
}

// Brings any stored or imported recipe into the current shape.
function normalize(r) {
  const str = v => (typeof v === 'string' ? v : v == null ? '' : String(v));
  return {
    id: str(r.id) || uid(),
    title: str(r.title).trim(),
    kind: KIND[r.kind] ? r.kind : 'other',
    meals: Array.isArray(r.meals) ? r.meals.filter(m => MEAL_IDS.includes(m)) : [],
    time: str(r.time).trim(),
    portions: str(r.portions).trim(),
    ingredients: Array.isArray(r.ingredients)
      ? r.ingredients.map(i => ({ qty: str(i && i.qty).trim(), name: str(i && i.name).trim() })).filter(i => i.qty || i.name)
      : [],
    steps: Array.isArray(r.steps) ? r.steps.map(s => str(s).trim()).filter(Boolean) : [],
    notes: str(r.notes).trim(),
    link: str(r.link).trim(),
    photo: typeof r.photo === 'string' && r.photo.startsWith('data:image/') ? r.photo : '',
    cookedDates: Array.isArray(r.cookedDates) ? r.cookedDates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) : [],
    createdAt: Number(r.createdAt) || Date.now(),
    updatedAt: Number(r.updatedAt) || Date.now(),
  };
}

async function saveRecipe(rec) {
  rec.updatedAt = Date.now();
  state.recipes.set(rec.id, rec);
  await dbPut(rec);
  askPersist();
}

async function deleteRecipe(id) {
  state.recipes.delete(id);
  await dbDel(id);
  for (const k of Object.keys(state.menu.days)) {
    state.menu.days[k] = state.menu.days[k].filter(e => e.rid !== id);
  }
  saveMenu();
}

/* ===================== Menu logic ===================== */

function menuDayKeys() { return Array.from({ length: MENU_DAYS }, (_, i) => dayKey(addDays(i))); }

// Past days just disappear; cooked ticks were already recorded on the recipe.
function rolloverMenu() {
  const today = dayKey();
  let changed = false;
  for (const k of Object.keys(state.menu.days)) {
    if (k < today || !state.menu.days[k].length) { delete state.menu.days[k]; changed = true; }
  }
  if (changed) saveMenu();
}

function addToMenu(day, rid) {
  (state.menu.days[day] ||= []).push({ eid: uid(), rid, done: false });
  saveMenu();
}

async function toggleCooked(day, eid) {
  const entry = (state.menu.days[day] || []).find(e => e.eid === eid);
  if (!entry) return;
  const rec = state.recipes.get(entry.rid);
  entry.done = !entry.done;
  saveMenu();
  if (rec) {
    if (entry.done) rec.cookedDates.push(day);
    else {
      const i = rec.cookedDates.lastIndexOf(day);
      if (i >= 0) rec.cookedDates.splice(i, 1);
    }
    await saveRecipe(rec);
  }
}

async function removeFromMenu(day, eid) {
  const list = state.menu.days[day] || [];
  const entry = list.find(e => e.eid === eid);
  if (!entry) return;
  // Taking a ticked dish off the menu also takes back its "cooked" mark.
  if (entry.done) await toggleCooked(day, eid);
  state.menu.days[day] = list.filter(e => e.eid !== eid);
  saveMenu();
}

const dayLabel = (key, i) => ['Сегодня', 'Завтра', 'Послезавтра'][i] || fmtWeekday(key);

/* ===================== Rendering helpers ===================== */

function picHTML(rec, cls = '') {
  const kind = KIND[rec.kind] || KIND.other;
  if (rec.photo) return `<div class="pic ${cls}"><img src="${rec.photo}" alt=""></div>`;
  return `<div class="pic k-${kind.id} ${cls}">${kind.icon}</div>`;
}

function mealChips(rec) {
  const names = rec.meals.map(m => MEALS.find(x => x.id === m).name);
  if (rec.kind === 'dessert') names.push('Десерт');
  return names.map(n => `<span class="chip small">${esc(n)}</span>`).join('');
}

function metaLine(rec) {
  const parts = [];
  if (rec.time) parts.push(esc(rec.time));
  if (rec.portions) parts.push(esc(rec.portions) + ' порц.');
  return parts.join(' · ');
}

function setTab(name) {
  document.body.classList.toggle('no-tabs', !name);
  document.querySelectorAll('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === name));
}

function goBack(fallback = '#/') {
  if (state.internalNav && history.length > 1) history.back();
  else location.replace(fallback);
}

/* ===================== Screens ===================== */

function renderList() {
  setTab('list');
  $('#app').innerHTML = `
    <h1>Мои рецепты</h1>
    <input class="input search" id="search" type="search" placeholder="🔍 Найти рецепт или продукт…" value="${esc(state.search)}">
    <div class="chips list-chips">
      ${FILTERS.map(f => `<button class="chip ${state.filter === f.id ? 'on' : ''}" data-filter="${f.id}">${f.name}</button>`).join('')}
    </div>
    <div id="list"></div>
    <button class="fab" id="fab" aria-label="Новый рецепт"></button>`;

  $('#search').addEventListener('input', e => { state.search = e.target.value; updateList(); });
  document.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => {
    state.filter = b.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach(x => x.classList.toggle('on', x === b));
    updateList();
  }));
  $('#fab').addEventListener('click', () => { location.hash = '#/new'; });
  updateList();
}

function updateList() {
  const q = state.search.trim().toLowerCase();
  const all = [...state.recipes.values()].sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  const items = all.filter(r => {
    if (state.filter === 'dessert' && r.kind !== 'dessert') return false;
    if (MEAL_IDS.includes(state.filter) && !r.meals.includes(state.filter)) return false;
    if (!q) return true;
    return r.title.toLowerCase().includes(q) || r.ingredients.some(i => i.name.toLowerCase().includes(q));
  });

  let listHTML;
  if (!all.length) {
    listHTML = `<div class="empty"><span class="big">📖</span>Здесь пока нет рецептов.<br>Нажми «+», чтобы добавить первый.</div>`;
  } else if (!items.length) {
    listHTML = `<div class="empty">Ничего не найдено.</div>`;
  } else {
    listHTML = items.map(r => `
      <a class="rcard" href="#/r/${encodeURIComponent(r.id)}">
        ${picHTML(r)}
        <div class="body">
          <div class="title">${esc(r.title)}</div>
          ${metaLine(r) ? `<div class="meta">${metaLine(r)}</div>` : ''}
          <div class="chips">${mealChips(r)}</div>
        </div>
      </a>`).join('');
  }
  $('#list').innerHTML = listHTML;
}

function renderView(id) {
  const r = state.recipes.get(id);
  if (!r) { location.replace('#/'); return; }
  setTab(null);
  const kind = KIND[r.kind] || KIND.other;
  const cookedN = r.cookedDates.length;
  const lastCooked = cookedN ? r.cookedDates.slice().sort().pop() : null;

  $('#app').innerHTML = `
    <div class="view">
      <div class="hero pic ${r.photo ? '' : 'k-' + kind.id}">
        ${r.photo ? `<img src="${r.photo}" alt="">` : kind.icon}
        <button class="pill back" id="back">‹ Назад</button>
        <button class="pill edit" id="edit">✏️ Изменить</button>
      </div>
      <h1>${esc(r.title)}</h1>
      ${(r.time || r.portions) ? `<div class="info">${r.time ? `<span>⏱ ${esc(r.time)}</span>` : ''}${r.portions ? `<span>🍽 ${esc(r.portions)} порц.</span>` : ''}</div>` : ''}
      ${cookedN ? `<div class="cooked">✓ Готовила ${cookedN} ${timesWord(cookedN)} · последний раз ${fmtDay(lastCooked)}</div>` : ''}
      ${mealChips(r) ? `<div class="chips">${mealChips(r)}</div>` : ''}
      <button class="link-btn to-menu" id="to-menu">🗓️ Добавить в меню</button>

      ${r.ingredients.length ? `
        <div class="section-title">Ингредиенты</div>
        <div class="ingr">${r.ingredients.map(i => `<div>${esc(i.name)}<span>${esc(i.qty)}</span></div>`).join('')}</div>` : ''}

      ${r.steps.length ? `
        <div class="section-title">Приготовление</div>
        ${r.steps.map((s, i) => `<div class="step"><span class="num">${i + 1}</span><div>${esc(s)}</div></div>`).join('')}` : ''}

      ${r.notes ? `<div class="section-title">Заметки</div><div class="notes">${esc(r.notes)}</div>` : ''}

      ${r.link ? `<a class="src-link" href="${esc(safeUrl(r.link))}" target="_blank" rel="noopener">🔗 Открыть ссылку на рецепт</a>` : ''}
    </div>`;

  $('#back').addEventListener('click', () => goBack('#/'));
  $('#edit').addEventListener('click', () => { location.hash = '#/edit/' + encodeURIComponent(id); });
  $('#to-menu').addEventListener('click', () => openMenuDaySheet(id));
  keepAwake(true);

  if (state.pendingReminder) {
    state.pendingReminder = false;
    setTimeout(openBackupReminder, 400);
  }
}

function safeUrl(u) {
  const s = u.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[\w.-]+\.[a-z]{2,}/i.test(s)) return 'https://' + s;
  return '#';
}

/* ---------- Form (new + edit) ---------- */

function renderForm(id) {
  const existing = id ? state.recipes.get(id) : null;
  if (id && !existing) { location.replace('#/'); return; }
  setTab(null);
  const r = existing ? JSON.parse(JSON.stringify(existing)) : normalize({ id: uid(), kind: 'other' });
  let photo = r.photo;

  $('#app').innerHTML = `
    <div class="topbar">
      <button class="cancel" id="cancel">Отмена</button>
      <b>${existing ? 'Изменить рецепт' : 'Новый рецепт'}</b>
      <button class="done" id="done">Готово</button>
    </div>

    <div class="photo-pick pic" id="photo-box"></div>

    <label class="flabel" for="f-title">Название</label>
    <input class="input" id="f-title" placeholder="Например, сырники" value="${esc(r.title)}">

    <div class="flabel">Вид блюда</div>
    <div class="kinds" id="f-kinds">
      ${KINDS.map(k => `<button type="button" class="kind ${r.kind === k.id ? 'on' : ''}" data-kind="${k.id}" title="${k.name}" aria-label="${k.name}">${k.icon}</button>`).join('')}
    </div>

    <div class="flabel">Когда едим <small>— можно несколько</small></div>
    <div class="chips" id="f-meals">
      ${MEALS.map(m => `<button type="button" class="chip ${r.meals.includes(m.id) ? 'on' : ''}" data-meal="${m.id}">${m.name}</button>`).join('')}
    </div>

    <div class="row2">
      <div><label class="flabel" for="f-time">Время</label><input class="input" id="f-time" inputmode="numeric" placeholder="в минутах" value="${esc(timeToMinutes(r.time) || r.time)}"></div>
      <div><label class="flabel" for="f-portions">Порции</label><input class="input" id="f-portions" inputmode="numeric" placeholder="2" value="${esc(r.portions)}"></div>
    </div>

    <div class="flabel">Ингредиенты</div>
    <div id="f-ings"></div>
    <button type="button" class="link-btn" id="add-ing">+ Добавить ингредиент</button>

    <div class="flabel">Приготовление</div>
    <div id="f-steps"></div>
    <button type="button" class="link-btn" id="add-step">+ Добавить шаг</button>

    <label class="flabel" for="f-notes">Заметки</label>
    <textarea class="input" id="f-notes" rows="2" placeholder="Советы, что поменять в следующий раз…">${esc(r.notes)}</textarea>

    <button type="button" class="collapse-row" id="link-toggle">Ссылка <span id="link-arrow">${r.link ? '▴' : '▾'}</span></button>
    <input class="input" id="f-link" type="url" inputmode="url" placeholder="Вставь ссылку на рецепт" value="${esc(r.link)}" ${r.link ? '' : 'hidden'}>

    <div class="form-actions">
      <button class="btn main" id="save">Сохранить рецепт</button>
      ${existing ? `<button class="danger-btn" id="delete">🗑 Удалить рецепт</button>` : ''}
    </div>`;

  // Photo
  const kindNow = () => $('#f-kinds .kind.on')?.dataset.kind || 'other';
  function drawPhoto() {
    const box = $('#photo-box');
    const k = KIND[kindNow()];
    box.className = 'photo-pick pic' + (photo ? '' : ' k-' + k.id);
    box.innerHTML = (photo ? `<img src="${photo}" alt="">` : k.icon) +
      (photo ? `<button type="button" class="pill remove" id="photo-remove">Убрать</button>` : '') +
      `<button type="button" class="pill" id="photo-add">📷 ${photo ? 'Заменить' : 'Фото'}</button>`;
    $('#photo-add').addEventListener('click', pickPhoto);
    if (photo) $('#photo-remove').addEventListener('click', () => { photo = ''; drawPhoto(); });
  }
  function pickPhoto() {
    const input = $('#photo-input');
    input.value = '';
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        photo = await compressImage(file);
        drawPhoto();
      } catch {
        alert('Не получилось открыть это фото. Попробуй другое.');
      }
    };
    input.click();
  }
  drawPhoto();

  // Dish type (one) and meals (several)
  document.querySelectorAll('#f-kinds .kind').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('#f-kinds .kind').forEach(x => x.classList.toggle('on', x === b));
    drawPhoto();
  }));
  document.querySelectorAll('#f-meals .chip').forEach(b => b.addEventListener('click', () => b.classList.toggle('on')));

  // Ingredients
  function addIng(i = { qty: '', name: '' }, focus = false) {
    const row = document.createElement('div');
    row.className = 'ing-row';
    row.innerHTML = `
      <input class="input qty" placeholder="Сколько" autocomplete="off">
      <input class="input prod" placeholder="Продукт" autocomplete="off">
      <button type="button" class="x-btn" aria-label="Убрать">×</button>`;
    row.querySelector('.x-btn').addEventListener('click', () => row.remove());
    $('#f-ings').appendChild(row);
    // Values are set after the row is on the page so the phone browser can't
    // copy the previous row's text into a new empty row.
    row.querySelector('.qty').value = i.qty || '';
    row.querySelector('.prod').value = i.name || '';
    if (focus) row.querySelector('.qty').focus();
  }
  (r.ingredients.length ? r.ingredients : [{}, {}]).forEach(i => addIng(i));
  $('#add-ing').addEventListener('click', () => addIng(undefined, true));

  // Steps
  function renumber() {
    document.querySelectorAll('#f-steps .num').forEach((n, i) => { n.textContent = i + 1; });
  }
  function addStep(text = '', focus = false) {
    const row = document.createElement('div');
    row.className = 'step-row';
    row.innerHTML = `
      <span class="num"></span>
      <textarea class="input" rows="2" placeholder="Опиши шаг…" autocomplete="off"></textarea>
      <button type="button" class="x-btn" aria-label="Убрать">×</button>`;
    row.querySelector('.x-btn').addEventListener('click', () => { row.remove(); renumber(); });
    $('#f-steps').appendChild(row);
    row.querySelector('textarea').value = text || '';
    renumber();
    if (focus) row.querySelector('textarea').focus();
  }
  (r.steps.length ? r.steps : ['']).forEach(s => addStep(s));
  $('#add-step').addEventListener('click', () => addStep('', true));

  // Link (collapsed by default)
  $('#link-toggle').addEventListener('click', () => {
    const inp = $('#f-link');
    inp.hidden = !inp.hidden;
    $('#link-arrow').textContent = inp.hidden ? '▾' : '▴';
    if (!inp.hidden) inp.focus();
  });

  // Save / cancel / delete
  async function save() {
    const title = $('#f-title').value.trim();
    if (!title) {
      alert('Добавь название рецепта.');
      $('#f-title').focus();
      return;
    }
    const rec = normalize({
      ...r,
      title,
      kind: kindNow(),
      meals: [...document.querySelectorAll('#f-meals .chip.on')].map(b => b.dataset.meal),
      time: fmtTime($('#f-time').value),
      portions: $('#f-portions').value,
      ingredients: [...document.querySelectorAll('#f-ings .ing-row')].map(row => ({
        qty: row.querySelector('.qty').value, name: row.querySelector('.prod').value,
      })),
      steps: [...document.querySelectorAll('#f-steps textarea')].map(t => t.value),
      notes: $('#f-notes').value,
      link: $('#f-link').value,
      photo,
      cookedDates: existing ? existing.cookedDates : [],
    });
    try {
      await saveRecipe(rec);
    } catch {
      alert('Не получилось сохранить. Возможно, на телефоне закончилось место.');
      return;
    }
    if (existing) {
      goBack('#/r/' + encodeURIComponent(rec.id));
    } else {
      state.backup.newSince += 1;
      if (state.backup.newSince >= state.backup.remindAt) state.pendingReminder = true;
      saveBackup();
      location.replace('#/r/' + encodeURIComponent(rec.id));
    }
  }
  $('#save').addEventListener('click', save);
  $('#done').addEventListener('click', save);
  $('#cancel').addEventListener('click', () => goBack(existing ? '#/r/' + encodeURIComponent(id) : '#/'));
  if (existing) {
    $('#delete').addEventListener('click', async () => {
      if (!confirm(`Удалить «${existing.title}»? Это нельзя отменить.`)) return;
      await deleteRecipe(existing.id);
      toast('Рецепт удалён');
      location.replace('#/');
    });
  }
  if (!existing) $('#f-title').focus();
}

function compressImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, PHOTO_MAX / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', PHOTO_QUALITY));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}

/* ---------- Menu ---------- */

function renderMenu() {
  setTab('menu');
  rolloverMenu();
  const keys = menuDayKeys();
  $('#app').innerHTML = `
    <h1>Меню</h1>
    <p class="hint">Нажми на кружок, когда блюдо приготовлено.</p>
    ${keys.map((k, i) => {
      const entries = (state.menu.days[k] || []).filter(e => state.recipes.has(e.rid));
      return `
        <div class="day">
          <div class="day-h"><b>${dayLabel(k, i)}</b><span>${fmtWeekday(k)}</span></div>
          ${entries.length ? entries.map(e => {
            const r = state.recipes.get(e.rid);
            return `
              <div class="dish">
                ${picHTML(r)}
                <a class="name" href="#/r/${encodeURIComponent(r.id)}">${esc(r.title)}</a>
                <button class="x-btn" data-remove="${k}|${e.eid}" aria-label="Убрать из меню">×</button>
                <button class="check ${e.done ? 'done' : ''}" data-check="${k}|${e.eid}" aria-label="Приготовлено">${e.done ? '✓' : ''}</button>
              </div>`;
          }).join('') : `<div class="empty-line">Пока ничего не запланировано</div>`}
          <button class="link-btn" data-add="${k}">+ Добавить блюдо</button>
        </div>`;
    }).join('')}`;

  document.querySelectorAll('[data-check]').forEach(b => b.addEventListener('click', async () => {
    const [day, eid] = b.dataset.check.split('|');
    await toggleCooked(day, eid);
    renderMenu();
  }));
  document.querySelectorAll('[data-remove]').forEach(b => b.addEventListener('click', async () => {
    const [day, eid] = b.dataset.remove.split('|');
    await removeFromMenu(day, eid);
    renderMenu();
  }));
  document.querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', () => {
    if (!state.recipes.size) { toast('Сначала добавь хотя бы один рецепт'); return; }
    state.pickSearch = '';
    location.hash = '#/pick/' + b.dataset.add;
  }));
}

function renderPicker(day) {
  if (!menuDayKeys().includes(day)) { location.replace('#/menu'); return; }
  setTab(null);
  const i = menuDayKeys().indexOf(day);

  $('#app').innerHTML = `
    <div class="topbar">
      <button class="cancel" id="cancel">Отмена</button>
      <b>${dayLabel(day, i)}</b>
      <span style="width:52px"></span>
    </div>
    <input class="input search" id="psearch" type="search" placeholder="🔍 Найти рецепт…" value="${esc(state.pickSearch)}">
    <div id="plist"></div>`;

  $('#cancel').addEventListener('click', () => goBack('#/menu'));
  $('#psearch').addEventListener('input', e => { state.pickSearch = e.target.value; update(); });

  function update() {
    const q = state.pickSearch.trim().toLowerCase();
    const items = [...state.recipes.values()]
      .filter(r => !q || r.title.toLowerCase().includes(q))
      .sort((a, b) => a.title.localeCompare(b.title, 'ru'));
    $('#plist').innerHTML = items.length ? items.map(r => `
      <button class="rcard pick-item" data-pick="${esc(r.id)}">
        ${picHTML(r)}
        <div class="body">
          <div class="title">${esc(r.title)}</div>
          <div class="chips">${mealChips(r)}</div>
        </div>
      </button>`).join('') : `<div class="empty">Ничего не найдено.</div>`;
    document.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => {
      addToMenu(day, b.dataset.pick);
      goBack('#/menu');
    }));
  }
  update();
}

/* ---------- Settings ---------- */

function renderSettings() {
  setTab('settings');
  const n = state.recipes.size;
  const last = state.backup.lastExport ? fmtDay(dayKey(new Date(state.backup.lastExport))) : null;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  $('#app').innerHTML = `
    <h1>Настройки</h1>
    <div class="card">
      <h2>Копия рецептов</h2>
      <p>В книге ${n} ${recipesWord(n)}. ${last ? `Последняя копия: ${last}.` : 'Копию ещё не сохраняли.'}<br>
      Файл с копией можно положить в «Файлы», на Google Диск или отправить себе.</p>
      <button class="btn main" id="export">💾 Сохранить копию</button>
      <button class="btn ghost" id="import">📂 Загрузить из копии</button>
      <p class="warn">⚠️ Перед удалением приложения с экрана сохрани копию, иначе рецепты пропадут.</p>
    </div>
    <div class="card">
      <h2>Как загрузка работает</h2>
      <p>Из файла добавляются только рецепты, которых ещё нет. Загрузка ничего не стирает и не меняет на телефоне, меню тоже остаётся как было.</p>
    </div>
    ${standalone ? '' : `
    <div class="card">
      <h2>Установи на главный экран</h2>
      <p>Рецепты хранятся только на этом телефоне. Если открывать приложение во вкладке браузера, телефон может со временем удалить данные. На iPhone: «Поделиться» → «На экран Домой». На Android: меню браузера → «Установить приложение».</p>
    </div>`}`;
  $('#export').addEventListener('click', exportBackup);
  $('#import').addEventListener('click', () => {
    const inp = $('#import-input');
    inp.value = '';
    inp.onchange = () => { if (inp.files && inp.files[0]) importBackup(inp.files[0]); };
    inp.click();
  });
}

/* ===================== Backup: export / import ===================== */

async function exportBackup() {
  const recipes = [...state.recipes.values()];
  if (!recipes.length) { toast('Пока нечего сохранять'); return; }
  const data = { app: 'recipe-book', version: 1, exportedAt: new Date().toISOString(), recipes };
  const name = `рецепты-${dayKey()}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });

  let ok = false;
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      ok = true;
    } catch (e) {
      if (e && e.name === 'AbortError') return; // user closed the share sheet
    }
  }
  if (!ok) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  state.backup.newSince = 0;
  state.backup.remindAt = REMIND_EVERY;
  state.backup.lastExport = Date.now();
  saveBackup();
  toast('Копия сохранена');
  if (location.hash === '#/settings') renderSettings();
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  const list = data && Array.isArray(data.recipes) ? data.recipes : Array.isArray(data) ? data : null;
  if (!list) { alert('Это не похоже на файл с копией рецептов.'); return; }

  let added = 0, skipped = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || !raw.id || !String(raw.title || '').trim()) continue;
    if (state.recipes.has(String(raw.id))) { skipped++; continue; }
    const rec = normalize(raw);
    state.recipes.set(rec.id, rec);
    await dbPut(rec);
    added++;
  }
  askPersist();
  alert(`Добавлено ${added} ${recipesWord(added)}, ${skipped} уже ${plural(skipped, 'был', 'были', 'были')}.`);
  if (location.hash === '#/settings') renderSettings();
}

/* ===================== Sheets ===================== */

// onDismiss runs when the sheet is closed with × or by tapping outside it.
function openSheet(html, bind, onDismiss) {
  const root = $('#sheet-root');
  root.innerHTML = `<div class="dim"><div class="sheet"><button class="sheet-x" aria-label="Закрыть"></button>${html}</div></div>`;
  const close = () => { root.innerHTML = ''; };
  const dismiss = () => { close(); if (onDismiss) onDismiss(); };
  root.querySelector('.dim').addEventListener('click', e => { if (e.target.classList.contains('dim')) dismiss(); });
  root.querySelector('.sheet-x').addEventListener('click', dismiss);
  bind(root, close);
}

function openBackupReminder() {
  const n = state.backup.newSince;
  openSheet(`
    <div class="big">💾</div>
    <h3>Вы добавили ${n} ${plural(n, 'новый рецепт', 'новых рецепта', 'новых рецептов')}</h3>
    <p>Сохранить свежую копию книги рецептов? Файл можно положить в «Файлы» или на Google Диск.</p>
    <button class="btn main" data-a="save">Сохранить копию</button>
    <button class="btn ghost" data-a="later">Позже</button>`,
  (root, close) => {
    root.querySelector('[data-a="save"]').addEventListener('click', () => { close(); exportBackup(); });
    root.querySelector('[data-a="later"]').addEventListener('click', () => { close(); remindLater(); });
  }, remindLater);
}

function remindLater() {
  state.backup.remindAt = state.backup.newSince + REMIND_EVERY;
  saveBackup();
}

function openMenuDaySheet(rid) {
  const keys = menuDayKeys();
  openSheet(`
    <h3>На какой день?</h3>
    <p>${esc(state.recipes.get(rid).title)}</p>
    ${keys.map((k, i) => `<button class="btn ${i ? 'ghost' : 'main'}" data-day="${k}">${dayLabel(k, i)} · ${fmtWeekday(k)}</button>`).join('')}`,
  (root, close) => {
    root.querySelectorAll('[data-day]').forEach(b => b.addEventListener('click', () => {
      addToMenu(b.dataset.day, rid);
      close();
      const i = keys.indexOf(b.dataset.day);
      toast(`Добавлено в меню: ${dayLabel(b.dataset.day, i).toLowerCase()}`);
    }));
  });
}

/* ===================== Screen stays on while cooking ===================== */

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { wakeLock = null; }
}

/* ===================== Router ===================== */

function route() {
  $('#sheet-root').innerHTML = '';
  const h = decodeURIComponent(location.hash.replace(/^#/, '')) || '/';
  const [, a, b] = h.split('/');
  if (a !== 'r') keepAwake(false);
  window.scrollTo(0, 0);
  if (a === 'r' && b) renderView(b);
  else if (a === 'new') renderForm(null);
  else if (a === 'edit' && b) renderForm(b);
  else if (a === 'menu') renderMenu();
  else if (a === 'pick' && b) renderPicker(b);
  else if (a === 'settings') renderSettings();
  else renderList();
}

window.addEventListener('hashchange', () => { state.internalNav = true; route(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // A new day may have started while the app was in the background.
  rolloverMenu();
  if (location.hash === '#/menu') renderMenu();
  if (location.hash.startsWith('#/r/')) keepAwake(true);
});

async function start() {
  try {
    const all = await dbAll();
    for (const raw of all) {
      const rec = normalize(raw);
      state.recipes.set(rec.id, rec);
    }
  } catch {
    $('#app').innerHTML = `<div class="empty"><span class="big">⚠️</span>Не получилось открыть хранилище рецептов.<br>Попробуй закрыть и снова открыть приложение.</div>`;
    return;
  }
  rolloverMenu();
  route();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

start();
