'use strict';
{
  const config = window.WRBL;
  const $ = (id) => document.getElementById(id);
  const TYPES = [
    { key: 'deposit', label: 'ฝากเงิน', member: true },
    { key: 'withdraw', label: 'ถอนเงิน', member: true },
    { key: 'buyShare', label: 'ซื้อหุ้น', member: true },
    { key: 'refundShare', label: 'ขอคืนหุ้น', member: true },
    { key: 'income', label: 'รายรับอื่น' },
    { key: 'expense', label: 'รายจ่าย' },
    { key: 'opening', label: 'เงินสดตั้งต้น (ร้านค้า)', admin: true },
    { key: 'openingShares', label: 'เงินสดตั้งต้น (เงินหุ้น)', admin: true }
  ];
  // เงินสองกล่อง: ซื้อหุ้นและคืนหุ้นอยู่กล่องเงินหุ้น ที่เหลืออยู่กล่องร้านค้า (ตรงกับ TYPES.box ของ Worker)
  const BOXES = { shop: 'เงินร้านค้า', shares: 'เงินหุ้น' };
  const boxOf = (key) => ({ buyShare: 'shares', refundShare: 'shares', openingShares: 'shares' }[key] || 'shop');
  const TABS = [['record', 'บันทึก'], ['shop', 'ร้านค้า'], ['members', 'สมาชิก'], ['close', 'ปิดยอด'], ['report', 'รายงาน'], ['admin', 'ผู้ดูแล']];
  // ไอคอนที่คนทั่วไปคุ้นเคย เป็นข้อความคงที่ในโค้ด ไม่ได้มาจากข้อมูลผู้ใช้
  const svg = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
  const ICONS = {
    record: svg('<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>'),
    members: svg('<circle cx="9" cy="8" r="3"/><path d="M3 19c0-3 3-5 6-5s6 2 6 5"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14c3 0 5 1.5 5 4"/>'),
    close: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
    report: svg('<path d="M5 20V10M12 20V4M19 20v-7"/>'),
    admin: svg('<path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/>'),
    shop: svg('<path d="M4 4h2l2 11h10l2-8H7"/><circle cx="9" cy="19" r="1.5"/><circle cx="17" cy="19" r="1.5"/>'),
    user: svg('<circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 4-6 8-6s8 2 8 6"/>')
  };
  const icon = (key) => h('span', { className: 'ico', innerHTML: ICONS[key] });

  let token = readToken();
  let state = null;
  let tab = 'record';
  let draft = emptyDraft();
  let pending = null;
  let nagged = false;

  function emptyDraft() { return { type: 'deposit', memberId: '', amount: '', note: '' }; }
  function readToken() { try { return sessionStorage.getItem('wrbl-token') || ''; } catch { return ''; } }
  function saveToken(value) {
    token = value;
    try { value ? sessionStorage.setItem('wrbl-token', value) : sessionStorage.removeItem('wrbl-token'); } catch { /* ใช้ต่อได้จนกว่าจะปิดหน้า */ }
  }

  /* ---------- ตัวช่วย ---------- */

  // สร้างองค์ประกอบโดยใส่ข้อมูลเป็นข้อความเสมอ ชื่อหรือหมายเหตุจึงแทรกโค้ดไม่ได้
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (key in el && key !== 'list') el[key] = value;
      else el.setAttribute(key, value);
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }
  const money = (satang) => (satang / 100).toLocaleString('th-TH', { minimumFractionDigits: satang % 100 ? 2 : 0, maximumFractionDigits: 2 });
  const baht = (satang) => money(satang) + ' บาท';

  // สีหน้าจอ (ตั้งได้เองที่เมนูบัญชี เก็บเฉพาะในเครื่องนี้ ไม่กระทบคนอื่นหรือข้อมูล)
  const PALETTES = [['teal', 'เขียวน้ำทะเล (ปกติ)'], ['ocean', 'ฟ้าครามทะเล'], ['plum', 'ม่วงบ๊วย'], ['amber', 'เหลืองอำพัน'], ['graphite', 'เทาถ่าน']];
  const readPalette = () => { try { return localStorage.getItem('wrbl-palette') || 'teal'; } catch { return 'teal'; } };
  function applyPalette(name) {
    const ok = PALETTES.some(([key]) => key === name) && name !== 'teal';
    if (ok) document.documentElement.setAttribute('data-palette', name); else document.documentElement.removeAttribute('data-palette');
    try { localStorage.setItem('wrbl-palette', name); } catch { /* ใช้ได้จนกว่าจะปิดหน้า */ }
  }
  applyPalette(readPalette());
  const signed = (satang) => (satang > 0 ? '+' : '') + money(satang);
  const thaiDate = (iso, options = { day: 'numeric', month: 'short', year: '2-digit' }) =>
    new Date(iso + 'T12:00:00').toLocaleDateString('th-TH', options);
  const can = (perm) => state.user.perms.includes(perm);
  // ฟีเจอร์ที่ผู้ดูแลระบบเปิดปิดได้ (ไม่มีข้อมูลก็ถือว่าเปิด) ฝั่งเซิร์ฟเวอร์ตรวจซ้ำทุกคำสั่ง ตรงนี้แค่ซ่อนปุ่มที่ใช้ไม่ได้
  const on = (key) => !state || !state.features || state.features[key] !== false;
  const FEATURE_OF = { deposit: 'savings', withdraw: 'savings', buyShare: 'shares', refundShare: 'shares', openingShares: 'shares' };
  const boxesOn = () => Object.keys(BOXES).filter((b) => b === 'shop' || on('shares'));
  // มีสิทธิ์ทำงานนอกเหนือจากการดูบัญชีของตัวเอง
  const isStaff = () => state.user.perms.some((p) => !p.startsWith('self.'));
  // เงินสดตั้งต้นตั้งได้เฉพาะตอนที่กล่องนั้นยังไม่มีเงิน
  const allowedTypes = () => TYPES.filter((t) => can('txn.' + t.key) && on(FEATURE_OF[t.key] || 'shop') && (!t.admin || (state.cash && state.cash[boxOf(t.key)] === 0)));
  const field = (label, input, ...extra) => h('label', {}, label, input, ...extra);
  const cleanAmount = (value) => value.replace(/,/g, '').trim();
  const validAmount = (value) => /^\d+(\.\d{1,2})?$/.test(cleanAmount(value));
  const toSatang = (value) => Math.round(Number(cleanAmount(value)) * 100);

  function toast(message) {
    $('toast').textContent = message;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { $('toast').textContent = ''; }, 3500);
  }

  async function fetchSend(body) {
    // ใช้ text/plain เพราะ Apps Script ไม่ตอบคำขอ preflight ของเบราว์เซอร์
    const res = await fetch(config.apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) });
    return res.json();
  }

  async function call(action, data = {}) {
    // ส่งข้อมูลชุดเดิมซ้ำหลังเน็ตหลุด จะใช้รหัสคำขอเดิม เพื่อไม่ให้บันทึกซ้ำ
    const signature = JSON.stringify([action, data]);
    if (!pending || pending.signature !== signature) pending = { signature, id: crypto.randomUUID() };
    let res;
    try {
      res = await (config.send || fetchSend)({ action, data, token, requestId: pending.id });
    } catch {
      throw new Error('เชื่อมต่อไม่ได้ ตรวจอินเทอร์เน็ตแล้วกดอีกครั้ง ระบบจะไม่บันทึกซ้ำ');
    }
    pending = null;
    if (res.ok) return res.data;
    if (res.code === 'LOGIN') { saveToken(''); state = null; $('dialog').close(); showLogin(res.error); }
    throw new Error(res.error);
  }

  // ปิดปุ่มระหว่างรอ และแสดงข้อผิดพลาดไว้ข้างปุ่ม
  async function busy(button, errorEl, work) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'กำลังทำรายการ';
    errorEl.textContent = '';
    try { await work(); } catch (err) { errorEl.textContent = err.message; } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  function form(children, submitLabel, onSubmit, style = 'primary') {
    const error = h('p', { className: 'error', role: 'alert' });
    const button = h('button', { className: style }, submitLabel);
    return h('form', { noValidate: true, onsubmit: (e) => { e.preventDefault(); if (!button.disabled) busy(button, error, onSubmit); } }, children, error, button);
  }

  function openDialogWith(options, title, ...children) {
    const dialog = $('dialog');
    dialog.replaceChildren(h('section', {}, h('h2', {}, title), ...children,
      h('button', { type: 'button', onclick: () => (options.onBack ? options.onBack() : dialog.close()) }, options.back || 'ปิด')));
    if (!dialog.open) dialog.showModal();
  }

  function openDialog(title, ...children) { openDialogWith({}, title, ...children); }

  // กรอบโครงที่หน้าตาเหมือนเนื้อหาจริง ใช้แทนข้อความ "กำลังโหลด"
  function skeleton(rows = 4) {
    return h('div', { className: 'skeleton', 'aria-busy': 'true', 'aria-label': 'กำลังโหลด' },
      Array.from({ length: rows }, (_, i) => h('span', { className: 'sk sk-line' + (i === rows - 1 ? ' short' : '') })));
  }

  function emptyState(text, actionLabel, onAction) {
    return h('div', { className: 'empty' }, h('p', {}, text), actionLabel && h('button', { className: 'primary', onclick: onAction }, actionLabel));
  }

  function retryBox(message, onRetry) {
    return h('div', { className: 'retry', role: 'alert' }, h('p', { className: 'error' }, message), h('button', { onclick: onRetry }, 'ลองอีกครั้ง'));
  }

  // ใช้หลังเซิร์ฟเวอร์ยืนยันว่าบันทึกแล้วเท่านั้น หน้าจอจึงเปลี่ยนทันที แล้วโหลดยอดจริงมาทับอีกครั้งเพื่อความถูกต้อง
  function applySaved(t) {
    if (state.cash !== null && t.box) state.cash[t.box] += t.cash;
    if (t.voids) { const old = state.todayTxns.find((x) => x.no === t.voids); if (old) old.voidedBy = t.no; }
    if (t.date === state.today) state.todayTxns.unshift({ ...t });
    const m = state.members.find((x) => x.id === t.memberId);
    if (m && t.savingsAfter !== undefined) { m.savings = t.savingsAfter; m.shares = t.sharesAfter; }
    render();
  }

  async function refresh() {
    state = await call('load');
    render();
    if (state.user.mustChange && !nagged) { nagged = true; showChangePin(true); }
  }

  /* ---------- เข้าสู่ระบบ ---------- */

  function showSignedOut(...children) {
    $('tabs').hidden = true;
    $('top').replaceChildren(h('div', { className: 'bar' }, h('h1', {}, config.schoolName)));
    $('main').replaceChildren(...children);
  }

  function pinInput(id, autocomplete) {
    return h('input', { id, type: 'password', inputMode: 'numeric', autocomplete, maxLength: 12 });
  }

  function showLogin(message) {
    const name = h('input', { id: 'login-name', autocomplete: 'username', maxLength: 30 });
    const pin = pinInput('login-pin', 'current-password');
    showSignedOut(h('section', {}, h('h2', {}, 'เข้าสู่ระบบ'), message && h('p', { className: 'error' }, message),
      form([field('ชื่อผู้ใช้', name, h('small', { className: 'hint' }, 'สมาชิกใช้รหัสสมาชิก เช่น M001')), field('PIN', pin)], 'เข้าสู่ระบบ', async () => {
        saveToken((await call('login', { name: name.value, pin: pin.value })).token);
        await refresh();
      }),
      h('button', { className: 'link', onclick: showFirstAdmin }, 'ใช้ครั้งแรก หรือมีรหัสติดตั้ง')));
  }

  function showFirstAdmin() {
    const code = h('input', { id: 'setup-code', autocomplete: 'off', autocapitalize: 'characters' });
    const name = h('input', { id: 'admin-name', autocomplete: 'username', maxLength: 30 });
    const pin = pinInput('admin-pin', 'new-password');
    showSignedOut(h('section', {}, h('h2', {}, 'ตั้งครูผู้ดูแลคนแรก'),
      form([field('รหัสติดตั้งจาก Apps Script', code), field('ชื่อผู้ใช้', name), field('ตั้ง PIN ตัวเลข 6 หลักขึ้นไป', pin)], 'เริ่มใช้งาน', async () => {
        saveToken((await call('createFirstAdmin', { code: code.value, name: name.value, pin: pin.value })).token);
        await refresh();
      }),
      h('button', { className: 'link', onclick: () => showLogin() }, 'กลับไปหน้าเข้าสู่ระบบ')));
  }

  /* ---------- โครงหน้า ---------- */

  function renderMember() {
    const m = state.member;
    const hasBalance = m && m.savings !== undefined;
    $('top').replaceChildren(
      h('div', { className: 'bar' }, h('h1', {}, config.schoolName), h('button', { onclick: showAccount, 'aria-label': 'บัญชีของฉัน' }, icon('user'), state.user.name)),
      m && h('div', { className: 'cash' }, `${m.name} · ${m.room} · ${m.id}`,
        hasBalance && h('strong', {}, 'เงินฝาก ' + baht(m.savings)), hasBalance && 'หุ้น ' + baht(m.shares), hasBalance && ` · ซื้อร้านค้า ${baht(m.purchases || 0)}`));
    $('tabs').hidden = true;
    $('main').replaceChildren(!m ? emptyState('บัญชีนี้ยังไม่ได้เชื่อมกับสมาชิก และยังไม่มีสิทธิ์ใช้งาน กรุณาแจ้งผู้ดูแลระบบ')
      : can('self.history') ? h('section', {}, h('h2', {}, 'รายการของฉัน'), txnList(state.txns, 'ยังไม่มีรายการ'),
        h('p', { className: 'hint' }, 'ดูได้อย่างเดียว ถ้ายอดไม่ตรงให้แจ้งฝ่ายการเงิน'))
        : emptyState(hasBalance ? 'บัญชีนี้ไม่ได้รับสิทธิ์ดูรายการ ถ้าต้องการ ให้แจ้งผู้ดูแลระบบ' : 'บัญชีนี้ยังไม่ได้รับสิทธิ์ดูข้อมูล กรุณาแจ้งผู้ดูแลระบบ'));
  }

  function visibleTabs() {
    const show = {
      record: () => TYPES.some((t) => can('txn.' + t.key)) || can('txn.viewToday') || can('refund.approve') || can('requisition.request') || can('requisition.approve'),
      shop: () => on('shop') && ['shop.view', 'shop.sell', 'shop.stock', 'shop.products'].some(can),
      members: () => can('users.manage'),
      close: () => can('day.close') || can('day.reopen') || can('closings.view'),
      report: () => can('report.view'),
      admin: () => isAdmin() || can('log.view')
    };
    return TABS.filter(([key]) => show[key]());
  }

  function render() {
    if (!(tab === 'shop' && shopMode === 'pos')) stopScan();
    if (!isStaff()) return renderMember();
    const tabs = visibleTabs();
    if (!tabs.some(([key]) => key === tab) && tabs.length) tab = tabs[0][0];
    $('top').replaceChildren(
      h('div', { className: 'bar' }, h('h1', {}, config.schoolName),
        h('button', { onclick: showAccount, 'aria-label': 'บัญชีของฉัน' }, icon('user'), state.user.name)),
      h('div', { className: 'cash' }, state.cash === null ? 'วันนี้' : 'เงินสดที่ควรมีตอนนี้',
        state.cash !== null && h('div', { className: 'boxes' }, boxesOn().map((b) => h('span', {}, BOXES[b], h('strong', {}, baht(state.cash[b]))))),
        thaiDate(state.today, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })));
    $('tabs').hidden = !tabs.length;
    $('tabs').replaceChildren(...tabs.map(([key, label]) => h('button', {
      onclick: () => { tab = key; render(); scrollTo(0, 0); }, ...(tab === key ? { 'aria-current': 'page' } : {})
    }, icon(key), label, key === 'record' && pendingForMe() > 0 && h('span', { className: 'badge', 'aria-label': `รออนุมัติ ${pendingForMe()} รายการ` }, String(pendingForMe())))));
    $('main').replaceChildren(...(tabs.length ? { record: recordView, shop: shopView, members: membersView, close: closeView, report: reportView, admin: adminView }[tab]()
      : [emptyState('เมนูจัดการผู้ใช้และสิทธิ์อยู่ที่ปุ่มชื่อบัญชีด้านบน')]));
  }

  function txnItem(t) {
    return h('li', {}, h('button', { className: 'row', onclick: () => showTxn(t) },
      h('span', { className: t.voidedBy ? 'void' : '' }, h('b', {}, t.label), t.name ? ' ' + t.name : '',
        h('small', {}, [t.no, t.time + ' น.', t.note].filter(Boolean).join(' · '))),
      h('b', { className: t.voidedBy ? 'void' : '' }, signed(t.cash))));
  }

  function txnList(list, empty) {
    return list.length ? h('ul', { className: 'list' }, list.map(txnItem)) : h('p', { className: 'hint' }, empty);
  }

  /* ---------- บันทึกรายการ ---------- */

  function memberPicker() {
    const box = h('div');
    const chosen = state.members.find((m) => m.id === draft.memberId);
    if (chosen) {
      box.append(h('div', { className: 'picked' },
        h('span', {}, h('b', {}, chosen.name), h('small', { className: 'hint' }, ` ${chosen.room} ฝาก ${money(chosen.savings)} หุ้น ${money(chosen.shares)}`)),
        h('button', { type: 'button', className: 'link', onclick: () => { draft.memberId = ''; box.replaceWith(memberPicker()); } }, 'เปลี่ยน')));
      return box;
    }
    const results = h('ul', { className: 'list' });
    const search = h('input', { id: 'member-search', type: 'search', placeholder: 'พิมพ์ชื่อ ชั้น หรือรหัส', autocomplete: 'off', oninput: update });
    function update() {
      const found = findMembers(search.value).filter((m) => m.active);
      results.replaceChildren(...found.slice(0, 6).map((m) => h('li', {}, h('button', {
        type: 'button', className: 'row', onclick: () => { draft.memberId = m.id; box.replaceWith(memberPicker()); }
      }, h('b', {}, m.name), h('span', { className: 'hint' }, m.room + ' ' + m.id)))));
      if (!found.length) results.append(h('li', { className: 'hint' }, state.members.length ? 'ไม่พบชื่อนี้' : 'ยังไม่มีสมาชิก เพิ่มได้ที่เมนูสมาชิก'));
    }
    update();
    box.append(field('สมาชิก', search), results);
    return box;
  }

  function findMembers(query) {
    const q = query.trim().toLowerCase();
    return state.members.filter((m) => `${m.name} ${m.room} ${m.id}`.toLowerCase().includes(q));
  }

  function recordView() {
    if (boxesOn().every((b) => state.closed[b])) return [...boxesOn().map(closedNotice), refundSection(), requisitionSection(), can('txn.viewToday') && todaySection()];
    if (!allowedTypes().length) return [refundSection(), requisitionSection(), can('txn.viewToday') ? todaySection() : (can('refund.approve') || can('requisition.request') || can('requisition.approve') ? null : emptyState('ไม่มีรายการให้บันทึก'))];
    const allowed = allowedTypes();
    if (!allowed.some((t) => t.key === draft.type)) draft.type = allowed.length ? allowed[0].key : draft.type;
    const type = TYPES.find((t) => t.key === draft.type);
    const typeButtons = h('div', { className: 'types', role: 'group', 'aria-label': 'ประเภทรายการ' },
      allowedTypes().map((t) => h('button', {
        type: 'button', 'aria-pressed': String(t.key === draft.type), onclick: () => { draft.type = t.key; render(); }
      }, t.label)));
    // กล่องเงินของรายการนี้ปิดยอดแล้ว บันทึกไม่ได้ ส่วนอีกกล่องยังบันทึกได้ตามปกติ
    if (state.closed[boxOf(type.key)]) return [h('section', {}, typeButtons, closedNotice(boxOf(type.key))), refundSection(), requisitionSection(), can('txn.viewToday') && todaySection()];
    const amount = h('input', { id: 'amount', className: 'money', inputMode: 'decimal', autocomplete: 'off', placeholder: '0', value: draft.amount, oninput: () => { draft.amount = amount.value; checkAmount(); }, onblur: () => checkAmount() });
    const amountMsg = h('small', { className: 'field-msg', 'aria-live': 'polite' });
    // ตรวจทันทีระหว่างพิมพ์ ส่วนเซิร์ฟเวอร์ยังตรวจซ้ำทุกครั้งตอนบันทึก
    function checkAmount() {
      const v = amount.value.trim();
      let msg = '';
      if (v && !validAmount(v)) msg = 'ใส่เป็นตัวเลข เช่น 50 หรือ 50.25';
      else if (v && !toSatang(v)) msg = 'จำนวนเงินต้องมากกว่า 0';
      else if (v) {
        const m = state.members.find((x) => x.id === draft.memberId);
        if (m && draft.type === 'withdraw' && toSatang(v) > m.savings) msg = `เกินเงินฝากที่มี (${baht(m.savings)})`;
        if (m && draft.type === 'refundShare' && toSatang(v) > m.shares) msg = `เกินหุ้นที่มี (${baht(m.shares)})`;
      }
      amountMsg.textContent = msg;
      amount.setAttribute('aria-invalid', String(Boolean(msg)));
    }
    const note = h('input', { id: 'note', maxLength: 100, value: draft.note, autocomplete: 'off', placeholder: type.member || type.admin ? '' : 'เช่น ค่าถุงพลาสติก', oninput: () => { draft.note = note.value; } });
    return [form([
      typeButtons,
      type.member && memberPicker(),
      field('จำนวนเงิน (บาท)', amount, amountMsg),
      h('div', { className: 'quick' }, [10, 20, 50, 100].map((n) => h('button', {
        type: 'button', onclick: () => { amount.value = draft.amount = String(n); checkAmount(); }
      }, String(n)))),
      type.member || type.admin
        ? h('details', { open: Boolean(draft.note) }, h('summary', {}, 'เพิ่มหมายเหตุ (ไม่ใส่ก็ได้)'), field('หมายเหตุ', note))
        : field('เป็นค่าอะไร', note)
    ], 'ดูสรุปก่อนบันทึก', async () => confirmTxn(type)), refundSection(), requisitionSection(), can('txn.viewToday') && todaySection()];
  }

  function confirmTxn(type) {
    const member = type.member && state.members.find((m) => m.id === draft.memberId);
    if (type.member && !member) throw new Error('กรุณาเลือกสมาชิก');
    if (!validAmount(draft.amount) || !toSatang(draft.amount)) throw new Error('กรุณาใส่จำนวนเงินให้ถูกต้อง');
    if (!type.member && !type.admin && !draft.note.trim()) throw new Error('กรุณาเขียนว่าเป็นค่าอะไร');
    const data = { type: type.key, memberId: member ? member.id : '', amount: cleanAmount(draft.amount), note: draft.note.trim() };
    // คืนหุ้นจ่ายเงินทันทีไม่ได้ ต้องส่งคำขอให้อีกคนอนุมัติก่อน
    if (type.key === 'refundShare') {
      return openDialogWith({ back: 'กลับไปแก้ไข' }, 'ส่งคำขอคืนหุ้น', h('p', { className: 'big' }, baht(toSatang(data.amount))),
        h('p', {}, `${member.name} ${member.room}`), data.note && h('p', {}, data.note),
        h('p', { className: 'hint' }, 'ยังไม่จ่ายเงิน ต้องให้คนอื่นที่มีสิทธิ์อนุมัติก่อน'),
        form([], 'ส่งคำขอ', async () => {
          await call('requestRefund', { memberId: member.id, amount: data.amount, note: data.note });
          draft = { ...emptyDraft(), type: type.key };
          $('dialog').close();
          toast('ส่งคำขอแล้ว รอคนอื่นอนุมัติ');
          await reload();
        }));
    }
    openDialogWith({ back: 'กลับไปแก้ไข' }, type.label, h('p', { className: 'big' }, baht(toSatang(data.amount))),
      member && h('p', {}, `${member.name} ${member.room}`), data.note && h('p', {}, data.note),
      form([], 'บันทึก', async () => {
        const saved = await call('addTxn', data);
        draft = { ...emptyDraft(), type: type.key };
        applySaved(saved);
        showReceipt(saved);
        await reload();
      }));
  }

  // บันทึกสำเร็จแล้ว ถ้าโหลดยอดใหม่ไม่ได้ต้องไม่บอกว่าบันทึกล้มเหลว
  async function reload() {
    try { await refresh(); } catch { toast('บันทึกแล้ว แต่ยังโหลดยอดใหม่ไม่ได้'); }
  }

  function receiptLines(t) {
    return [
      t.name && `สมาชิก: ${t.name} (${t.memberId})`, t.payment && t.payment !== 'เงินสด' && `ชำระ: ${t.payment}`, t.note && `หมายเหตุ: ${t.note}`,
      t.voids && `ยกเลิกรายการเลขที่ ${t.voids}`, t.voidedBy && `ถูกยกเลิกด้วยเลขที่ ${t.voidedBy}`,
      t.memberId && t.savingsAfter !== undefined && `คงเหลือ: เงินฝาก ${baht(t.savingsAfter)} หุ้น ${baht(t.sharesAfter)}`,
      `${thaiDate(t.date)} เวลา ${t.time} น.`, t.by && `ผู้บันทึก: ${t.by}`, t.uid && `รหัสอ้างอิง: ${t.uid}`
    ].filter(Boolean);
  }

  function showReceipt(t) {
    const lines = receiptLines(t);
    openDialog('บันทึกแล้ว เลขที่ ' + t.no, h('p', {}, t.label), h('p', { className: 'big' }, baht(t.amount)),
      lines.map((line) => h('p', {}, line)), copyButton([config.schoolName, `เลขที่ ${t.no}`, `${t.label} ${baht(t.amount)}`, ...lines].join('\n')));
  }

  function copyButton(text) {
    const button = h('button', { type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(text); button.textContent = 'คัดลอกแล้ว'; } catch { button.textContent = 'คัดลอกไม่ได้ในเครื่องนี้'; }
    } }, 'คัดลอกใบรับเงิน');
    return button;
  }

  function showTxn(t) {
    const canVoid = can('txn.void') && !t.voids && !t.voidedBy && !state.closed[t.box || 'shop'];
    const reason = h('input', { id: 'void-reason', maxLength: 100, autocomplete: 'off', placeholder: 'เช่น ใส่จำนวนเงินผิด' });
    openDialog(`${t.label} เลขที่ ${t.no}`, h('p', { className: 'big' }, baht(t.amount)),
      receiptLines(t).map((line) => h('p', {}, line)),
      canVoid && h('details', {}, h('summary', { className: 'danger' }, 'ยกเลิกรายการนี้'),
        h('p', { className: 'hint' }, 'ระบบไม่ลบรายการเดิม แต่จะบันทึกรายการกลับยอดให้ พร้อมเหตุผล'),
        form([field('เหตุผล', reason)], 'ยืนยันยกเลิก', async () => {
          const saved = await call('voidTxn', { no: t.no, reason: reason.value });
          applySaved(saved);
          showReceipt(saved);
          await reload();
        }, 'destructive')));
  }

  /* ---------- คำขอคืนหุ้น ---------- */

  const waitingForMe = (list, perm) => (can(perm) ? (list || []).filter((r) => r.status === 'รออนุมัติ' && r.requestedBy !== state.user.name).length : 0);
  const pendingForMe = () => (state && state.user ? waitingForMe(state.refunds, 'refund.approve') + (on('requisition') ? waitingForMe(state.requisitions, 'requisition.approve') : 0) : 0);

  /* ---------- เบิกเงิน ---------- */

  function requisitionSection() {
    const list = state.requisitions || [];
    const canAsk = on('requisition') && can('requisition.request');
    if (!on('requisition') || (!canAsk && !list.length)) return null;
    return h('section', {}, h('h2', {}, 'เบิกเงิน'),
      canAsk && h('button', { className: 'primary', onclick: showRequisitionRequest }, 'ขอเบิกเงิน'),
      list.length > 0 && h('ul', { className: 'list' }, list.map((r) => h('li', {}, h('button', { className: 'row', onclick: () => showRequisition(r) },
        h('span', {}, h('b', {}, r.purpose), h('small', {}, [`ขอโดย ${r.requestedBy}`, r.status === 'รออนุมัติ' ? '' : `${r.status}โดย ${r.decidedBy}`, on('requisitionClearing') && r.status === 'อนุมัติแล้ว' ? (r.cleared ? `เคลียร์แล้ว ใช้จริง ${money(r.spent)}` : 'ยังไม่เคลียร์') : ''].filter(Boolean).join(' · '))),
        h('span', {}, h('b', {}, money(r.amount)), h('small', { className: r.status === 'รออนุมัติ' ? '' : r.status === 'อนุมัติแล้ว' ? 'hint' : 'error' }, r.status)))))));
  }

  function showRequisitionRequest() {
    const amount = h('input', { id: 'req-amount', className: 'money', inputMode: 'decimal', autocomplete: 'off', placeholder: '0' });
    const purpose = h('input', { id: 'req-purpose', maxLength: 100, autocomplete: 'off', placeholder: 'เช่น ซื้อวัตถุดิบทำขนม' });
    openDialogWith({ back: 'ยกเลิก' }, 'ขอเบิกเงิน',
      h('p', { className: 'hint' }, 'ยังไม่ได้รับเงิน ต้องให้คนอื่นที่มีสิทธิ์อนุมัติก่อน เงินจะออกจากกล่องเงินร้านค้า'),
      form([field('จำนวนเงิน (บาท)', amount), field('เบิกไปทำอะไร', purpose)], 'ส่งคำขอ', async () => {
        if (!validAmount(amount.value) || !toSatang(amount.value)) throw new Error('กรุณาใส่จำนวนเงินให้ถูกต้อง');
        if (!purpose.value.trim()) throw new Error('กรุณาเขียนว่าเบิกไปทำอะไร');
        await call('requestRequisition', { amount: cleanAmount(amount.value), purpose: purpose.value });
        $('dialog').close();
        toast('ส่งคำขอแล้ว รอคนอื่นอนุมัติ');
        await reload();
      }));
  }

  // เคลียร์เงินเบิก: บันทึกยอดที่ใช้จริงและรายการที่ซื้อ ส่วนที่เหลือคืนเข้ากล่องเงินร้านค้า
  function clearForm(r) {
    const spent = h('input', { id: 'clear-spent', className: 'money', inputMode: 'decimal', autocomplete: 'off', placeholder: '0' });
    const note = h('input', { id: 'clear-note', maxLength: 100, autocomplete: 'off', placeholder: 'เช่น ซื้อแป้ง ใบเสร็จเลขที่ 123' });
    const back = h('p', { className: 'change', role: 'status' });
    spent.addEventListener('input', () => { const v = validAmount(spent.value) ? toSatang(spent.value) : null; back.textContent = v === null ? '' : v > r.amount ? 'ใช้จริงมากกว่าที่เบิก' : `รับเงินทอนคืน ${baht(r.amount - v)}`; });
    return h('details', { open: true }, h('summary', {}, 'เคลียร์เงินเบิก'),
      form([field(`ใช้จริง (บาท) เบิกไป ${baht(r.amount)}`, spent), back, field('ซื้ออะไร / เลขที่ใบเสร็จ', note)], 'บันทึกการเคลียร์', async () => {
        if (!validAmount(spent.value) && spent.value.trim() !== '0') throw new Error('กรุณาใส่ยอดที่ใช้จริง เป็นตัวเลข');
        const saved = await call('clearRequisition', { id: r.id, spent: cleanAmount(spent.value), note: note.value });
        if (saved.no) { applySaved(saved); showReceipt(saved); } else { $('dialog').close(); toast('เคลียร์แล้ว ใช้จริงเท่าที่เบิก'); }
        await reload();
      }));
  }

  function showRequisition(r) {
    const error = h('p', { className: 'error', role: 'alert' });
    const mine = r.requestedBy === state.user.name;
    const waiting = r.status === 'รออนุมัติ';
    const reason = h('input', { id: 'req-reason', maxLength: 100, placeholder: 'เช่น ยังไม่จำเป็น', autocomplete: 'off' });
    openDialog('ขอเบิกเงิน', h('p', { className: 'big' }, baht(r.amount)),
      h('p', {}, h('b', {}, r.purpose)),
      h('p', {}, `ขอโดย ${r.requestedBy} เมื่อ ${thaiDate(r.date)} ${r.time} น.`),
      h('p', {}, 'สถานะ: ' + r.status + (r.decidedBy ? ` โดย ${r.decidedBy}` : '')), r.decisionNote && h('p', {}, 'เหตุผล: ' + r.decisionNote),
      waiting && !mine && can('requisition.approve') && h('button', { className: 'primary', onclick: (e) => busy(e.currentTarget, error, async () => {
        const saved = await call('decideRequisition', { id: r.id, decision: 'approve' });
        applySaved(saved);
        showReceipt(saved);
        await reload();
      }) }, `อนุมัติ จ่ายเงิน ${baht(r.amount)}`),
      waiting && !mine && can('requisition.approve') && h('details', {}, h('summary', { className: 'danger' }, 'ไม่อนุมัติ'),
        form([field('เหตุผล', reason)], 'ยืนยันไม่อนุมัติ', async () => {
          await call('decideRequisition', { id: r.id, decision: 'reject', note: reason.value });
          $('dialog').close();
          toast('ไม่อนุมัติแล้ว');
          await reload();
        }, 'destructive')),
      waiting && mine && h('p', { className: 'hint' }, 'ต้องให้คนอื่นอนุมัติ ผู้ขอเองอนุมัติไม่ได้'),
      waiting && mine && confirmButton('ยกเลิกคำขอนี้', async () => { await call('cancelRequisition', { id: r.id }); $('dialog').close(); toast('ยกเลิกคำขอแล้ว'); await reload(); }, error),
      on('requisitionClearing') && r.status === 'อนุมัติแล้ว' && r.cleared && h('p', {}, `เคลียร์แล้วโดย ${r.clearedBy}: ใช้จริง ${baht(r.spent)} คืนเงินทอน ${baht(r.returned)}${r.clearNote ? ' · ' + r.clearNote : ''}`),
      on('requisitionClearing') && r.status === 'อนุมัติแล้ว' && !r.cleared && (can('requisition.approve') && !mine ? clearForm(r) : h('p', { className: 'hint' }, 'ยังไม่เคลียร์ ให้คนที่มีสิทธิ์อนุมัติ (ไม่ใช่ผู้ขอ) รับใบเสร็จและเงินทอนแล้วบันทึกที่นี่')),
      error);
  }

  function refundSection() {
    const list = state.refunds || [];
    if (!list.length || !on('shares')) return null;
    return h('section', {}, h('h2', {}, 'คำขอคืนหุ้น'),
      h('ul', { className: 'list' }, list.map((r) => h('li', {}, h('button', { className: 'row', onclick: () => showRefund(r) },
        h('span', {}, h('b', {}, r.name), h('small', {}, [`ขอโดย ${r.requestedBy}`, r.status === 'รออนุมัติ' ? '' : `${r.status}โดย ${r.decidedBy}`, r.note].filter(Boolean).join(' · '))),
        h('span', {}, h('b', {}, money(r.amount)), h('small', { className: r.status === 'รออนุมัติ' ? '' : r.status === 'อนุมัติแล้ว' ? 'hint' : 'error' }, r.status)))))));
  }

  function showRefund(r) {
    const error = h('p', { className: 'error', role: 'alert' });
    const mine = r.requestedBy === state.user.name;
    const reason = h('input', { id: 'refund-reason', maxLength: 100, placeholder: 'เช่น ยังไม่ครบกำหนด', autocomplete: 'off' });
    openDialog(`ขอคืนหุ้น ${r.name}`, h('p', { className: 'big' }, baht(r.amount)),
      h('p', {}, `ขอโดย ${r.requestedBy} เมื่อ ${thaiDate(r.date)} ${r.time} น.`), r.note && h('p', {}, 'หมายเหตุ: ' + r.note),
      h('p', {}, 'สถานะ: ' + r.status + (r.decidedBy ? ` โดย ${r.decidedBy}` : '')), r.decisionNote && h('p', {}, 'เหตุผล: ' + r.decisionNote),
      r.status === 'รออนุมัติ' && !mine && can('refund.approve') && h('button', { className: 'primary', onclick: (e) => busy(e.currentTarget, error, async () => {
        const saved = await call('decideRefund', { id: r.id, decision: 'approve' });
        applySaved(saved);
        showReceipt(saved);
        await reload();
      }) }, `อนุมัติ จ่ายเงินหุ้น ${baht(r.amount)}`),
      r.status === 'รออนุมัติ' && !mine && can('refund.approve') && h('details', {}, h('summary', { className: 'danger' }, 'ไม่อนุมัติ'),
        form([field('เหตุผล', reason)], 'ยืนยันไม่อนุมัติ', async () => {
          await call('decideRefund', { id: r.id, decision: 'reject', note: reason.value });
          $('dialog').close();
          toast('ไม่อนุมัติแล้ว');
          await reload();
        }, 'destructive')),
      r.status === 'รออนุมัติ' && mine && h('p', { className: 'hint' }, 'ต้องให้คนอื่นอนุมัติ ผู้ขอเองอนุมัติไม่ได้'),
      r.status === 'รออนุมัติ' && mine && confirmButton('ยกเลิกคำขอนี้', async () => { await call('cancelRefund', { id: r.id }); $('dialog').close(); toast('ยกเลิกคำขอแล้ว'); await reload(); }, error),
      error);
  }

  function todaySection() {
    return h('section', {}, h('h2', {}, 'รายการวันนี้'),
      state.todayTxns.length ? txnList(state.todayTxns) : emptyState('ยังไม่มีรายการวันนี้ เลือกประเภทด้านบน ใส่จำนวนเงิน แล้วกดดูสรุปก่อนบันทึก'));
  }

  /* ---------- สมาชิก ---------- */

  /* ---------- สมาชิกและสิทธิ์การใช้งาน (เฉพาะผู้ดูแลระบบ) ---------- */

  let access = null; // { users, groups, catalog } ใช้ซ้ำจนกว่าจะมีการแก้ไข

  async function loadAccess() {
    const [users, { groups, catalog }] = await Promise.all([call('listUsers'), call('listGroups')]);
    access = { users, groups, catalog };
  }

  // หลังแก้สิทธิ์หรือบัญชี ปิดกล่องข้อความแล้ววาดหน้าสมาชิกใหม่ด้วยข้อมูลล่าสุด
  function accessChanged() { access = null; $('dialog').close(); render(); }

  const workPerms = (u) => u.perms.filter((p) => !p.startsWith('self.'));
  const selfPerms = (u) => u.perms.filter((p) => p.startsWith('self.'));

  function accountType(u) {
    if (!u) return 'ยังไม่มีบัญชี';
    if (u.role === 'admin') return 'ผู้ดูแลระบบ';
    if (u.memberId) return u.groupId || workPerms(u).length ? 'สมาชิก + ใช้งานระบบ' : 'สมาชิก ดูยอดตัวเอง';
    return 'ผู้ใช้งาน';
  }

  function accessSummary(u, groups) {
    if (!u) return '';
    if (u.role === 'admin') return 'ทำได้ทุกอย่าง';
    const group = (groups.find((g) => g.id === u.groupId) || {}).name;
    const parts = [group && 'กลุ่ม ' + group, workPerms(u).length && `สิทธิ์เพิ่ม ${workPerms(u).length}`,
      u.memberId && `ดูข้อมูลตัวเอง ${selfPerms(u).length}/3`].filter(Boolean);
    return parts.join(' · ') || 'ยังไม่ได้รับสิทธิ์ใช้งาน';
  }

  function membersView() {
    const body = h('div', {}, skeleton(6));
    const draw = () => body.replaceChildren(...membersPage());
    if (access) draw();
    else loadAccess().then(draw).catch((err) => body.replaceChildren(retryBox(err.message, () => { access = null; render(); })));
    return [body];
  }

  function membersPage() {
    const { users, groups, catalog } = access;
    const accountOf = (m) => users.find((u) => u.name === m.id);
    const active = state.members.filter((m) => m.active);
    const missing = active.filter((m) => !accountOf(m));
    const others = users.filter((u) => !u.memberId);
    const error = h('p', { className: 'error', role: 'alert' });
    const list = h('ul', { className: 'list' });
    const search = h('input', { id: 'members-search', type: 'search', placeholder: 'พิมพ์ชื่อ ชั้น หรือรหัส', autocomplete: 'off', oninput: update });
    function update() {
      list.replaceChildren(...findMembers(search.value).map((m) => {
        const u = accountOf(m);
        return h('li', {}, h('button', { className: 'row', onclick: () => showMember(m) },
          h('span', {}, h('b', {}, m.name), h('small', {}, [m.id, m.room, m.active ? '' : 'ปิดบัญชี'].filter(Boolean).join(' · ')),
            h('small', { className: u ? '' : 'error' }, [accountType(u), accessSummary(u, groups)].filter(Boolean).join(' · '))),
          h('span', {}, on('savings') && h('b', {}, money(m.savings)), on('shares') && h('small', {}, 'หุ้น ' + money(m.shares)), on('shop') && h('small', {}, 'ซื้อร้าน ' + money(m.purchases || 0)))));
      }));
    }
    update();
    const name = h('input', { id: 'user-name', autocomplete: 'off', maxLength: 30 });
    const pin = pinInput('user-pin', 'new-password');
    const roleSel = h('select', { id: 'user-role' }, h('option', { value: 'user' }, 'ผู้ใช้งาน (ทำได้ตามสิทธิ์)'), h('option', { value: 'admin' }, 'ผู้ดูแลระบบ (ทำได้ทุกอย่าง)'));
    const group = h('select', { id: 'user-group' }, h('option', { value: '' }, 'ไม่อยู่ในกลุ่ม'), groups.map((g) => h('option', { value: g.id }, g.name)));
    return [
      h('section', {}, h('h2', {}, `สมาชิก ${active.length} คน`),
        h('p', { className: 'hint' }, `มีบัญชีแล้ว ${active.length - missing.length} คน · ยังไม่มีบัญชี ${missing.length} คน`),
        missing.length
          ? h('button', { className: 'primary', onclick: (e) => busy(e.currentTarget, error, async () => {
            const made = await call('createMemberAccounts');
            access = null;
            made.repeated ? (toast(`สร้างบัญชีไปแล้ว ${made.count} คน PIN แสดงได้ครั้งเดียว ถ้าไม่ได้จดให้ตั้ง PIN ใหม่รายคน`), render()) : showNewAccounts(made.accounts);
          }) }, `สร้างบัญชีให้สมาชิกที่ยังไม่มี (${missing.length} คน)`)
          : null,
        h('div', { className: 'pair' },
          can('members.add') && h('button', { onclick: showAddMembers }, '+ เพิ่มสมาชิก'),
          on('yearEnd') && (can('members.add') || can('members.edit')) && h('button', { onclick: showYearEnd }, 'เครื่องมือปลายปี'),
          h('button', { onclick: showGroups }, `กลุ่มสิทธิ์ (${groups.length})`)),
        error,
        state.members.length ? field('ค้นหา', search) : emptyState('ยังไม่มีสมาชิก', can('members.add') && 'เพิ่มสมาชิกคนแรก', showAddMembers), list),
      h('section', {}, h('h2', {}, 'ผู้ใช้อื่น (ไม่ใช่สมาชิก)'),
        others.length ? h('ul', { className: 'list' }, others.map((u) => h('li', {}, h('button', { className: 'row', onclick: () => showUserEdit(u, groups, catalog) },
          h('span', {}, h('b', {}, u.name), h('small', {}, [accountType(u), accessSummary(u, groups)].join(' · '))),
          h('span', { className: 'hint' }, u.name === state.user.name ? 'คุณ' : 'แก้ไข')))))
          : h('p', { className: 'hint' }, 'ยังไม่มี'),
        h('details', {}, h('summary', {}, 'เพิ่มผู้ใช้ใหม่'),
          form([field('ชื่อผู้ใช้', name), field('PIN ตัวเลข 6 หลักขึ้นไป', pin), ...(isAdmin() ? [field('บทบาท', roleSel)] : []), field('กลุ่มสิทธิ์ (ใช้กับผู้ใช้งานทั่วไป)', group)], 'เพิ่มผู้ใช้', async () => {
            await call('saveUser', { name: name.value, pin: pin.value, role: isAdmin() && roleSel.value === 'admin' ? 'admin' : 'user', groupId: group.value });
            toast('เพิ่มผู้ใช้แล้ว');
            accessChanged();
          })))
    ];
  }

  function showAddMembers() {
    const text = h('textarea', { id: 'new-members', placeholder: 'สมชาย ใจดี, ป.5/1\nสมหญิง เรียนเก่ง, ป.6/2' });
    openDialog('เพิ่มสมาชิก', h('p', { className: 'hint' }, 'หนึ่งคนต่อหนึ่งบรรทัด คั่นชื่อกับชั้นด้วยเครื่องหมายจุลภาค'),
      form([field('รายชื่อ', text)], 'เพิ่ม', async () => {
        const members = text.value.split('\n').map((line) => { const [name, room = ''] = line.split(/[,\t]/); return { name: name.trim(), room: room.trim() }; }).filter((m) => m.name);
        const count = await call('addMembers', { members });
        $('dialog').close();
        toast(`เพิ่มแล้ว ${count} คน`);
        await reload();
      }));
  }

  async function showMember(m) {
    const acct = access && access.users.find((u) => u.name === m.id);
    const accountPin = pinInput('account-pin', 'new-password');
    const history = h('div', {}, skeleton(3));
    const name = h('input', { id: 'edit-name', value: m.name, maxLength: 60 });
    const room = h('input', { id: 'edit-room', value: m.room, maxLength: 20 });
    const status = h('select', { id: 'edit-status' }, h('option', { value: 'on' }, 'ใช้งาน'), h('option', { value: 'off' }, 'ปิดบัญชี'));
    status.value = m.active ? 'on' : 'off';
    openDialog(`${m.name} ${m.room}`,
      h('div', { className: 'pair' }, on('savings') && h('p', {}, 'เงินฝาก', h('br'), h('b', {}, baht(m.savings))), on('shares') && h('p', {}, 'หุ้น', h('br'), h('b', {}, baht(m.shares)))),
      on('shop') && h('p', {}, 'ยอดซื้อสินค้าจากร้านทั้งหมด ', h('b', {}, baht(m.purchases || 0))),
      on('statement') && can('members.history') && h('button', { onclick: () => showStatement(m) }, 'ใบสรุปบัญชี (พิมพ์ได้)'),
      can('members.edit') && h('details', {}, h('summary', {}, 'แก้ไขข้อมูล'),
        form([field('ชื่อ', name), field('ชั้น', room), field('สถานะ', status)], 'บันทึก', async () => {
          await call('updateMember', { id: m.id, name: name.value, room: room.value, active: status.value === 'on' });
          $('dialog').close();
          toast('แก้ไขแล้ว');
          await reload();
        })),
      access && h('section', {}, h('h3', {}, 'บัญชีและสิทธิ์'),
        h('p', {}, accountType(acct), acct && h('small', { className: 'hint' }, ' · ' + accessSummary(acct, access.groups))),
        acct ? h('button', { onclick: () => showUserEdit(acct, access.groups, access.catalog) }, 'จัดการบัญชีและสิทธิ์')
          : h('details', {}, h('summary', {}, 'สร้างบัญชีให้คนนี้'),
            form([field('PIN ตัวเลข 6 หลักขึ้นไป', accountPin)], 'สร้างบัญชี', async () => {
              await call('saveMemberLogin', { id: m.id, pin: accountPin.value });
              toast('สร้างบัญชีแล้ว สมาชิกต้องตั้ง PIN ใหม่ตอนเข้าครั้งแรก');
              accessChanged();
            }))),
      history);
    try {
      const list = await call('memberHistory', { id: m.id });
      history.replaceChildren(list.length ? h('ul', { className: 'list' }, list.map((t) => h('li', {}, h('button', { className: 'row', onclick: () => showTxn(t) },
        h('span', { className: t.voidedBy ? 'void' : '' }, t.label, h('small', {}, `${thaiDate(t.date)} · ${t.no}`)), h('b', {}, signed(t.cash)))))) : h('p', { className: 'hint' }, 'ยังไม่มีรายการ'));
    } catch (err) { history.replaceChildren(h('p', { className: 'error' }, err.message)); }
  }

  /* ---------- ใบสรุปบัญชีสมาชิก ---------- */

  async function showStatement(m) {
    const from = h('input', { id: 'st-from', type: 'date', max: state.today });
    const to = h('input', { id: 'st-to', type: 'date', max: state.today });
    const out = h('div', {}, skeleton(4));
    const load = async () => {
      out.replaceChildren(skeleton(4));
      try {
        const s = await call('memberStatement', { id: m.id, from: from.value, to: to.value });
        const row = (r) => h('li', { className: 'row' }, h('span', { className: r.cancelled ? 'void' : '' }, h('b', {}, r.label), h('small', {}, `${thaiDate(r.date)} · ${r.no}`)),
          h('span', {}, on('savings') && h('small', {}, `ฝาก ${signed(r.savings)} คงเหลือ ${money(r.balanceSavings)}`), on('shares') && h('small', {}, `หุ้น ${signed(r.shares)} คงเหลือ ${money(r.balanceShares)}`)));
        out.replaceChildren(
          h('div', { className: 'statement' }, h('p', {}, config.schoolName), h('p', {}, h('b', {}, `${s.member.name} ${s.member.room} (${s.member.id})`)),
            h('p', { className: 'hint' }, `ออกเมื่อ ${thaiDate(s.issued)}${s.from ? ' · ตั้งแต่ ' + thaiDate(s.from) : ''}${s.to ? ' · ถึง ' + thaiDate(s.to) : ''}`),
            Boolean(s.from || s.opening.savings || s.opening.shares) && h('p', {}, `ยอดยกมา: เงินฝาก ${baht(s.opening.savings)} · หุ้น ${baht(s.opening.shares)}`),
            s.rows.length ? h('ul', { className: 'list' }, s.rows.map(row)) : h('p', { className: 'hint' }, 'ไม่มีรายการในช่วงนี้'),
            h('p', {}, h('b', {}, `ยอดคงเหลือ: เงินฝาก ${baht(s.closing.savings)} · หุ้น ${baht(s.closing.shares)}`)),
            on('shop') && h('p', {}, `ซื้อสินค้าจากร้านในช่วงนี้ ${baht(s.purchases)}`)),
          !config.send && h('button', { className: 'noprint', onclick: () => print() }, 'พิมพ์ใบสรุป'));
      } catch (err) { out.replaceChildren(retryBox(err.message, load)); }
    };
    openDialogWith({ back: 'ปิด' }, `ใบสรุปบัญชี ${m.name}`,
      h('div', { className: 'pair noprint' }, field('ตั้งแต่', from), field('ถึง', to)), h('button', { className: 'noprint', onclick: load }, 'แสดง'), out);
    await load();
  }

  /* ---------- ส่งออกข้อมูล (CSV) ---------- */

  function downloadText(filename, textValue) {
    const url = URL.createObjectURL(new Blob([textValue], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function showExport() {
    const error = h('p', { className: 'error', role: 'alert' });
    const items = [['members', 'สมาชิก (รหัส ชื่อ ชั้น ยอดคงเหลือ)'], ['txns', 'รายการเงินทั้งหมด'], ['closings', 'การปิดยอดรายวัน']];
    openDialog('ส่งออกข้อมูล (CSV)',
      h('p', { className: 'hint' }, 'ไฟล์มีชื่อสมาชิก เก็บไว้ในที่ปลอดภัย และอย่าส่งต่อให้คนที่ไม่เกี่ยวข้อง เปิดได้ด้วยโปรแกรมตารางทั่วไป'),
      h('ul', { className: 'list' }, items.map(([table, label]) => h('li', {}, h('button', { className: 'row', onclick: (e) => busy(e.currentTarget, error, async () => {
        const r = await call('exportData', { table });
        downloadText(r.filename, r.csv);
        toast(`ดาวน์โหลดแล้ว ${r.rows} แถว`);
      }) }, h('span', {}, label), h('span', { 'aria-hidden': 'true' }, '↓'))))), error);
  }

  /* ---------- เครื่องมือปลายปี ---------- */

  function showYearEnd() {
    const error = h('p', { className: 'error', role: 'alert' });
    const rooms = [...new Set(state.members.filter((m) => m.active).map((m) => m.room).filter(Boolean))].sort();
    const list = h('textarea', { id: 'import-list', placeholder: 'ชื่อ, ชั้น\nสมชาย ใจดี, ป.5/1' });
    const file = h('input', { id: 'import-file', type: 'file', accept: '.csv,.txt,text/csv,text/plain', onchange: async () => { if (file.files[0]) list.value = await file.files[0].text(); } });
    const targets = rooms.map((room) => [room, h('input', { 'aria-label': `ชั้นใหม่ของ ${room}`, maxLength: 20, autocomplete: 'off', placeholder: 'ไม่เลื่อน' })]);
    const gradRoom = h('select', { id: 'grad-room' }, rooms.map((r) => h('option', { value: r }, `${r} (${state.members.filter((m) => m.active && m.room === r).length} คน)`)));
    openDialog('เครื่องมือปลายปี',
      can('members.add') && h('details', {}, h('summary', {}, 'นำเข้ารายชื่อสมาชิก'),
        h('p', { className: 'hint' }, 'วางรายชื่อ หรือเลือกไฟล์ .csv หนึ่งคนต่อบรรทัด เป็น ชื่อ, ชั้น'),
        form([field('รายชื่อ', list), field('หรือเลือกไฟล์', file)], 'นำเข้า', async () => {
          const count = await call('importMembers', { csv: list.value });
          $('dialog').close(); toast(`นำเข้าแล้ว ${count} คน`); await reload();
        })),
      can('members.edit') && h('details', {}, h('summary', {}, 'เลื่อนชั้นทั้งห้อง'),
        h('p', { className: 'hint' }, 'ใส่ชั้นใหม่ของแต่ละชั้น เว้นว่างถ้าไม่เลื่อน ระบบเลื่อนทุกห้องพร้อมกัน จึงเลื่อนต่อกันได้ เช่น ป.5 เป็น ป.6 และ ป.6 เป็น ม.1'),
        rooms.length ? form(targets.map(([room, el]) => field(room, el)), 'เลื่อนชั้น', async () => {
          const moves = targets.map(([from, el]) => ({ from, to: el.value.trim() })).filter((x) => x.to);
          if (!moves.length) throw new Error('ใส่ชั้นใหม่อย่างน้อยหนึ่งชั้น');
          const r = await call('promoteRooms', { moves });
          $('dialog').close(); toast(`เลื่อนชั้นแล้ว ${r.moved} คน`); await reload();
        }) : h('p', { className: 'hint' }, 'ยังไม่มีสมาชิกที่ระบุชั้น')),
      can('members.edit') && h('details', {}, h('summary', {}, 'ปิดบัญชีสมาชิกที่จบ'),
        h('p', { className: 'hint' }, 'ปิดเฉพาะคนที่เงินฝากและหุ้นเป็นศูนย์ คนที่ยังมียอดจะถูกข้ามและแสดงรายชื่อให้ถอนหรือคืนหุ้นก่อน'),
        rooms.length ? form([field('ชั้นที่จบ', gradRoom)], 'ปิดบัญชีทั้งห้อง', async () => {
          const r = await call('closeGraduates', { room: gradRoom.value });
          $('dialog').close();
          await reload();
          openDialog('ผลการปิดบัญชี', h('p', {}, `ปิดแล้ว ${r.closed} คน`),
            r.skipped.length > 0 && h('div', {}, h('p', { className: 'error' }, `ข้าม ${r.skipped.length} คน เพราะยังมียอดอยู่`),
              h('ul', { className: 'list' }, r.skipped.map((x) => h('li', { className: 'row' }, h('span', {}, `${x.name} (${x.id})`), h('span', {}, `ฝาก ${money(x.savings)} · หุ้น ${money(x.shares)}`))))));
        }, 'destructive') : h('p', { className: 'hint' }, 'ยังไม่มีสมาชิกที่ระบุชั้น')),
      error);
  }

  /* ---------- ปิดยอด ---------- */

  function closedNotice(box) {
    const error = h('p', { className: 'error' });
    const c = state.closed[box];
    return h('section', {}, h('h2', {}, `วันนี้ปิดยอด${BOXES[box]}แล้ว`),
      c.counted !== undefined && h('p', {}, `นับเงินได้ ${baht(c.counted)} ${c.diff ? 'ผลต่าง ' + signed(c.diff) + ' บาท' : 'ตรงกับระบบ'}`),
      can('day.reopen') ? h('button', { onclick: (e) => busy(e.currentTarget, error, async () => { await call('reopenDay', { box }); await refresh(); }) }, `เปิดวัน${BOXES[box]}อีกครั้ง`)
        : h('p', { className: 'hint' }, 'ถ้าต้องแก้ไข ให้แจ้งผู้ดูแลระบบเปิดวันอีกครั้ง'), error);
  }

  // นับและปิดยอดทีละกล่อง กล่องหนึ่งไม่ตรง ไม่กระทบอีกกล่อง
  const DENOMS = ['1000', '500', '100', '50', '20', '10', '5', '2', '1', '0.5', '0.25'];

  function closeBox(box) {
    if (state.closed[box]) return closedNotice(box);
    if (!can('day.close')) return null;
    const counted = h('input', { id: 'counted-' + box, className: 'money', inputMode: 'decimal', autocomplete: 'off', placeholder: '0', oninput: compare });
    const note = h('input', { id: 'close-note-' + box, maxLength: 100, autocomplete: 'off' });
    const result = h('p', { 'aria-live': 'polite' });
    const noteField = field('สาเหตุที่เงินไม่ตรง', note);
    noteField.hidden = true;
    const expected = () => state.cash[box];
    function compare() {
      const valid = validAmount(counted.value);
      const diff = valid ? toSatang(counted.value) - expected() : 0;
      noteField.hidden = !diff;
      result.className = diff ? 'error' : 'total';
      result.textContent = !valid ? '' : diff ? `เงิน${diff > 0 ? 'เกิน' : 'ขาด'} ${baht(Math.abs(diff))}` : 'เงินตรงพอดี';
    }
    // นับตามชนิดแบงก์และเหรียญ: ใส่จำนวนแต่ละชนิด ระบบรวมเป็นยอดนับได้ให้ และส่งรายละเอียดไปเก็บ
    const denomInputs = DENOMS.map((d) => [d, h('input', { id: `denom-${box}-${d}`, inputMode: 'numeric', autocomplete: 'off', placeholder: '0', 'aria-label': `จำนวน ${d} บาท` })]);
    let usingDenoms = false;
    const sumDenoms = () => denomInputs.reduce((n, [d, el]) => n + Math.round(Number(d) * 100) * (Number(el.value) || 0), 0);
    const onDenom = () => { counted.value = String(sumDenoms() / 100); usingDenoms = denomInputs.some(([, el]) => el.value.trim()); compare(); };
    for (const [, el] of denomInputs) el.addEventListener('input', onDenom);
    const denomBox = on('denominations') && h('details', {}, h('summary', {}, 'นับตามชนิดแบงก์และเหรียญ (ระบบรวมยอดให้)'),
      h('div', { className: 'denoms' }, denomInputs.map(([d, el]) => h('label', {}, `${d} บาท`, el))));
    return h('section', {}, h('h2', {}, `นับ${BOXES[box]}ก่อนเลิกงาน`),
      form([field(`${BOXES[box]}ที่นับได้จริง (บาท)`, counted), denomBox, result, noteField], `ปิดยอด${BOXES[box]}`, async () => {
        if (!validAmount(counted.value)) throw new Error('กรุณาใส่จำนวนเงินที่นับได้ เป็นตัวเลข');
        const diff = toSatang(counted.value) - expected();
        if (diff && !note.value.trim()) throw new Error('เงินไม่ตรง กรุณาเขียนสาเหตุก่อนปิดยอด');
        openDialogWith({ back: 'กลับไปนับใหม่' }, `ปิดยอด${BOXES[box]}?`, h('p', { className: 'big' }, baht(toSatang(counted.value))),
          h('p', {}, diff ? `เงิน${diff > 0 ? 'เกิน' : 'ขาด'} ${baht(Math.abs(diff))}` : 'เงินตรงกับระบบ'),
          h('p', { className: 'hint' }, `หลังปิดยอดจะบันทึกรายการของ${BOXES[box]}เพิ่มไม่ได้ จนกว่าจะเปิดวันอีกครั้ง`),
          form([], 'ยืนยันปิดยอด', async () => {
            await call('closeDay', { box, counted: counted.value, note: note.value, ...(usingDenoms ? { denoms: Object.fromEntries(denomInputs.filter(([, el]) => el.value.trim()).map(([d, el]) => [d, Number(el.value)])) } : {}) });
            $('dialog').close();
            toast('ปิดยอดแล้ว');
            await reload();
          }));
      }));
  }

  function closeView() {
    return [
      ...boxesOn().map(closeBox),
      can('closings.view') && h('section', {}, h('h2', {}, 'ปิดยอดที่ผ่านมา'), closingList(state.closings))
    ];
  }

  function closingList(list) {
    if (!list.length) return h('p', { className: 'hint' }, 'ยังไม่มีการปิดยอด');
    return h('ul', { className: 'list' }, list.map((c) => h('li', { className: 'row' },
      h('span', {}, h('b', {}, thaiDate(c.date) + ' ' + (BOXES[c.box] || 'ทุกกล่อง')), h('small', {}, [c.by, c.closed ? '' : 'เปิดใหม่ภายหลัง', c.note, c.detail && 'นับ ' + c.detail].filter(Boolean).join(' · '))),
      h('span', {}, money(c.counted), h('small', { className: c.diff ? 'error' : '' }, c.diff ? signed(c.diff) : 'ตรง')))));
  }

  /* ---------- รายงาน ---------- */

  let reportMode = 'month';
  let chartRange = '30';

  function reportView() {
    const seg = h('div', { className: 'seg noprint', role: 'group', 'aria-label': 'มุมมองรายงาน' }, [['month', 'สรุปเดือน'], ['chart', 'กราฟ'], on('dayReport') && ['day', 'รายวัน']].filter(Boolean).map(([key, label]) => h('button', {
      type: 'button', 'aria-pressed': String(key === reportMode), onclick: () => { reportMode = key; render(); }
    }, label)));
    return [seg, ...(reportMode === 'chart' ? chartView() : reportMode === 'day' && on('dayReport') ? dayView() : monthView())];
  }

  /* ---------- กราฟรายรับรายจ่าย (วาดเอง ไม่ใช้ไลบรารี) ---------- */

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs = {}, ...kids) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    el.append(...kids);
    return el;
  }
  const RANGES = [['today', 'วันนี้'], ['week', 'สัปดาห์นี้'], ['7', '7 วันล่าสุด'], ['30', '30 วันล่าสุด'], ['month', 'เดือนนี้'], ['year', 'ปีนี้'], ['all', 'ทั้งหมด']];
  const pointLabel = (label) => (label.length === 7 ? thaiDate(label + '-01', { month: 'short', year: '2-digit' }) : thaiDate(label, { day: 'numeric', month: 'short' }));

  function lineChart(points) {
    const W = 320, H = 150, pad = 8, top = 14, bottom = 22;
    const max = Math.max(1, ...points.flatMap((p) => [p.income, p.expense]));
    const x = (i) => (points.length > 1 ? pad + (i * (W - 2 * pad)) / (points.length - 1) : W / 2);
    const y = (v) => H - bottom - (v / max) * (H - top - bottom);
    const line = (key, cls) => (points.length > 1
      ? svgEl('polyline', { class: cls, points: points.map((p, i) => `${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(' ') })
      : svgEl('circle', { class: cls + '-dot', cx: x(0), cy: y(points[0][key]), r: 4 }));
    const summary = `กราฟเส้นรายรับและรายจ่าย ${points.length} จุด สูงสุด ${baht(max)}`;
    return svgEl('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': summary },
      svgEl('line', { class: 'axis', x1: pad, y1: H - bottom, x2: W - pad, y2: H - bottom }),
      svgEl('line', { class: 'axis', x1: pad, y1: top, x2: W - pad, y2: top }),
      svgEl('text', { x: pad, y: top - 3 }, money(max)),
      line('income', 'inc'), line('expense', 'exp'),
      svgEl('text', { x: pad, y: H - 6 }, pointLabel(points[0].label)),
      points.length > 1 && svgEl('text', { x: W - pad, y: H - 6, 'text-anchor': 'end' }, pointLabel(points[points.length - 1].label)));
  }

  function chartView() {
    const pick = h('select', { id: 'chart-range', onchange: load }, RANGES.map(([key, label]) => h('option', { value: key }, label)));
    pick.value = chartRange;
    const out = h('div');
    let latest = 0;
    async function load() {
      chartRange = pick.value;
      const turn = ++latest;
      out.replaceChildren(skeleton(6));
      let content;
      try { content = chartSection(await call('chartData', { range: chartRange })); } catch (err) { content = retryBox(err.message, load); }
      if (turn === latest) out.replaceChildren(content);
    }
    load();
    return [h('div', { className: 'noprint' }, field('ช่วงเวลา', pick)), out];
  }

  function chartSection(d) {
    const kpi = (label, value, cls) => h('div', {}, h('small', {}, label), h('b', { className: cls || '' }, value));
    const maxCat = Math.max(1, ...d.categories.flatMap((c) => [c.income, c.expense]));
    const catRow = (c) => {
      const fill = h('span', { className: c.income ? 'inc-fill' : 'exp-fill' });
      fill.style.width = Math.max(2, Math.round(((c.income || c.expense) / maxCat) * 100)) + '%'; // ตั้งผ่าน CSSOM เพราะนโยบายความปลอดภัยไม่ให้ใช้ style ในแอตทริบิวต์
      return h('li', { className: 'cat' }, h('span', { className: 'row' }, h('b', {}, c.label), h('span', {}, c.income ? '+' + money(c.income) : '-' + money(c.expense))),
        h('span', { className: 'track', 'aria-hidden': 'true' }, fill));
    };
    const splitCats = d.categories.flatMap((c) => [c.income !== 0 && { label: c.label, income: c.income, expense: 0 }, c.expense !== 0 && { label: c.label, income: 0, expense: c.expense }]).filter(Boolean);
    return h('section', {},
      h('div', { className: 'kpi' }, kpi('รายรับ', baht(d.totals.income), 'good'), kpi('รายจ่าย', baht(d.totals.expense), 'error'),
        kpi('คงเหลือสุทธิ', baht(d.totals.net)), kpi('อัตรากำไร', d.totals.margin === null ? '-' : d.totals.margin + '%')),
      h('p', { className: 'hint' }, 'รายรับ = ขายสินค้า (รวมที่โอน) + รายรับอื่น รายจ่าย = รายจ่ายทั้งหมด ไม่นับฝาก ถอน และหุ้น'),
      d.points.length ? h('div', {}, h('h2', {}, 'แนวโน้มรายรับ-รายจ่าย'),
        h('p', { className: 'legend' }, h('span', {}, h('i', { className: 'inc-fill' }), 'รายรับ'), h('span', {}, h('i', { className: 'exp-fill' }), 'รายจ่าย')),
        lineChart(d.points)) : emptyState('ยังไม่มีรายการในช่วงนี้'),
      splitCats.length > 0 && h('div', {}, h('h2', {}, 'แยกตามหมวด'), h('ul', { className: 'list cats' }, splitCats.map(catRow))),
      d.recent.length > 0 && h('div', {}, h('h2', {}, 'รายการล่าสุด'),
        h('ul', { className: 'list' }, d.recent.map((t) => h('li', { className: 'row' }, h('span', {}, h('b', {}, t.label), h('small', {}, `${thaiDate(t.date)} ${t.time}${t.note ? ' · ' + t.note : ''}`)), h('span', {}, money(t.amount)))))));
  }

  /* ---------- สรุปประจำวัน (พิมพ์ได้) ---------- */

  let dayDate = '';

  function dayView() {
    const date = h('input', { id: 'day-date', type: 'date', max: state.today, value: dayDate || state.today, onchange: () => load() });
    const out = h('div');
    let latest = 0;
    async function load() {
      dayDate = date.value;
      const turn = ++latest;
      out.replaceChildren(skeleton(6));
      let content;
      try { content = daySection(await call('dayReport', { date: date.value })); } catch (err) { content = retryBox(err.message, load); }
      if (turn === latest) out.replaceChildren(content);
    }
    load();
    return [h('div', { className: 'noprint' }, field('วันที่', date)), out];
  }

  function daySection(d) {
    const line = (label, value, total) => h('li', { className: 'row' + (total ? ' total' : '') }, h('span', {}, label), h('span', {}, value));
    const list = (...rows) => h('ul', { className: 'list' }, rows.filter(Boolean));
    return h('section', { className: 'statement' }, h('p', {}, config.schoolName),
      h('h2', {}, 'สรุปประจำวัน ' + thaiDate(d.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })),
      h('p', { className: 'hint' }, `ออกเมื่อ ${thaiDate(d.issued)} · ${d.entries} รายการ`),
      on('shop') && h('div', {}, h('h3', {}, 'ยอดขายร้านค้า'),
        list(line('จำนวนบิล', `${d.sales.bills} บิล${d.sales.cancelled ? ` (ยกเลิก ${d.sales.cancelled})` : ''}`), line('ยอดขายรวม', baht(d.sales.total), true), line('เงินสด', baht(d.sales.cash)), line('โอน/พร้อมเพย์', baht(d.sales.transfer))),
        d.sellers.length > 0 && list(...d.sellers.map((s) => line(`${s.name} (${s.bills} บิล)`, baht(s.total))))),
      h('h3', {}, 'รายรับรายจ่ายอื่น'),
      list(line('รายรับอื่น', baht(d.income)), line('รายจ่าย', baht(d.expense)), line('เบิกเงิน', baht(d.requisition)), d.requisitionReturned > 0 && line('คืนเงินเบิก', baht(d.requisitionReturned))),
      d.savings && h('div', {}, h('h3', {}, 'เงินฝากสมาชิก'), list(line('ฝากเข้า', baht(d.savings.deposit)), line('ถอนออก', baht(d.savings.withdraw)))),
      d.shares && h('div', {}, h('h3', {}, 'หุ้น'), list(line('ซื้อหุ้น', baht(d.shares.bought)), line('คืนหุ้น', baht(d.shares.refunded)))),
      h('h3', {}, 'เงินสดที่ควรมีสิ้นวัน'),
      list(...Object.entries(d.boxes).filter(([k]) => k === 'shop' || on('shares')).map(([, b]) => line(b.label, baht(b.endOfDay), true))),
      h('h3', {}, 'การปิดยอด'),
      d.closings.length ? list(...d.closings.map((c) => line(`${c.label || 'ทุกกล่อง'} ${c.time} โดย ${c.by}`, `นับ ${money(c.counted)} ${c.diff ? 'ผลต่าง ' + signed(c.diff) : 'ตรง'}`))) : h('p', { className: 'hint' }, 'ยังไม่ได้ปิดยอดในวันนี้'),
      !config.send && h('button', { className: 'noprint', onclick: () => print() }, 'พิมพ์สรุป'));
  }

  /* ---------- รายการสินค้าที่ต้องสั่งซื้อ (พิมพ์ได้) ---------- */

  async function showReorder() {
    const body = h('div', {}, skeleton(4));
    openDialogWith({ back: 'ปิด' }, 'รายการที่ต้องสั่งซื้อ', body);
    try {
      const r = await call('reorderList');
      body.replaceChildren(r.items.length ? h('div', { className: 'statement' }, h('p', {}, config.schoolName), h('p', { className: 'hint' }, `ออกเมื่อ ${thaiDate(r.issued)} · จำนวนที่แนะนำ = ซื้อให้มีสองเท่าของจุดสั่งซื้อ`),
        h('ul', { className: 'list' }, r.items.map((i) => h('li', { className: 'row' }, h('span', {}, h('b', {}, i.name), h('small', {}, `เหลือ ${i.stock} · จุดสั่งซื้อ ${i.reorder} · ${i.sku}`)),
          h('span', {}, h('b', {}, `ซื้อ ${i.suggest} ${i.unit}`), i.total && h('small', {}, `ประมาณ ${baht(i.total)}`))))),
        r.estimate !== null && h('p', {}, h('b', {}, r.estimate ? `งบโดยประมาณ ${baht(r.estimate)}` : 'ยังไม่ได้ตั้งต้นทุน จึงยังประมาณงบไม่ได้'), r.withoutCost && r.estimate ? h('small', { className: 'hint' }, ` (ยังไม่นับ ${r.withoutCost} รายการที่ไม่มีต้นทุน)`) : null),
        !config.send && h('button', { className: 'noprint', onclick: () => print() }, 'พิมพ์รายการ')) : emptyState('ยังไม่มีสินค้าถึงจุดสั่งซื้อ ตั้ง "เตือนเมื่อเหลือ" ที่หน้าสินค้า'));
    } catch (err) { body.replaceChildren(retryBox(err.message, showReorder)); }
  }

  /* ---------- การเข้าใช้งาน: เวลาเข้าล่าสุด และบังคับออกจากระบบ (เฉพาะผู้ดูแลระบบ) ---------- */

  async function showSessions() {
    const body = h('div', {}, skeleton(5));
    openDialogWith({ back: 'ปิด' }, 'การเข้าใช้งาน', body);
    try {
      const users = await call('listUsers');
      const error = h('p', { className: 'error', role: 'alert' });
      const when = (ms) => (ms ? new Date(ms).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' }) : 'ยังไม่เคยเข้า');
      const seen = [...users].sort((a, b) => b.lastLogin - a.lastLogin).slice(0, 40);
      body.replaceChildren(
        h('p', { className: 'hint' }, 'เวลาเข้าใช้ล่าสุดบันทึกตั้งแต่เปิดฟีเจอร์นี้ บังคับออกจากระบบแล้ว เครื่องนั้นต้องใส่ PIN ใหม่ (PIN เดิมใช้ได้)'),
        h('ul', { className: 'list' }, seen.map((u) => h('li', { className: 'row' }, h('span', {}, h('b', {}, u.name), h('small', {}, `${u.role === 'admin' ? 'ผู้ดูแลระบบ' : u.memberId ? 'สมาชิก' : 'ผู้ใช้งาน'} · ${when(u.lastLogin)}`)),
          confirmButton('บังคับออก', async () => { await call('signOutUser', { name: u.name }); toast(`${u.name} ออกจากระบบแล้ว`); showSessions(); }, error)))),
        confirmButton('ให้ทุกคนออกจากระบบ (รวมตัวคุณเอง)', async () => {
          await call('signOutEveryone');
          saveToken(''); state = null; $('dialog').close(); showLogin('ทุกคนถูกบังคับออกจากระบบแล้ว กรุณาเข้าสู่ระบบใหม่');
        }, error), error);
    } catch (err) { body.replaceChildren(retryBox(err.message, showSessions)); }
  }

  function monthView() {
    const month = h('input', { id: 'report-month', type: 'month', value: state.today.slice(0, 7), max: state.today.slice(0, 7), onchange: loadReport });
    const out = h('div');
    let latest = 0;
    async function loadReport() {
      const turn = ++latest;
      out.replaceChildren(skeleton(6));
      let content;
      try { content = reportSection(await call('report', { month: month.value })); } catch (err) { content = retryBox(err.message, loadReport); }
      if (turn === latest) out.replaceChildren(content);
    }
    loadReport();
    return [h('div', { className: 'noprint' }, field('เดือน', month)), out];
  }

  function reportSection(r) {
    const line = (label, value, total) => h('li', { className: 'row' + (total ? ' total' : '') }, h('span', {}, label), h('span', {}, value));
    return h('section', {},
      h('h2', {}, 'สรุปเดือน' + thaiDate(r.month + '-01', { month: 'long', year: 'numeric' })),
      h('ul', { className: 'list' }, line('เงินสดยกมา', money(r.cashBefore)),
        r.totals.filter((t) => t.cash || !t.key.startsWith('opening')).map((t) => line(t.label, signed(t.cash))),
        line('เงินสดสิ้นเดือน', baht(r.cashAfter), true),
        r.boxes && Object.entries(r.boxes).filter(([k]) => k === 'shop' || on('shares')).map(([, b]) => line(`${b.label} สิ้นเดือน`, baht(b.after)))),
      h('ul', { className: 'list' }, line('รายรับหักรายจ่าย', baht(r.net), true),
        on('savings') && line('เงินฝากของสมาชิกทั้งหมด', baht(r.savings)), on('shares') && line('หุ้นทั้งหมด', baht(r.shares)), line('จำนวนรายการ', String(r.count))),
      r.shop && h('h2', {}, 'ร้านค้า'),
      r.shop && h('ul', { className: 'list' }, line('จำนวนใบขาย', String(r.shop.sales.count)), line('ยอดขาย', baht(r.shop.sales.total), true), line('ซื้อสินค้าเข้า', baht(r.shop.purchases)), r.shop.profit && line('กำไรโดยประมาณ', baht(r.shop.profit.estimated))),
      r.shop && r.shop.profit && h('p', { className: 'hint' }, `ประมาณจาก (ราคาขายปัจจุบัน − ต้นทุนปัจจุบัน) × จำนวนที่ขาย ไม่หักส่วนลด นับ ${r.shop.profit.withCost} สินค้าที่ตั้งต้นทุนแล้ว${r.shop.profit.withoutCost ? ` อีก ${r.shop.profit.withoutCost} สินค้าที่ขายแล้วแต่ยังไม่ตั้งต้นทุน ไม่ถูกนับ` : ''} ไม่ใช่กำไรตามบัญชี`),
      r.shop && r.shop.topProducts.length > 0 && h('div', {}, h('h3', {}, 'ขายดี'), h('ul', { className: 'list' }, r.shop.topProducts.map((p) => line(p.name, p.sold + ' ชิ้น')))),
      r.shop && r.shop.lowStock.length > 0 && h('div', {}, h('h3', { className: 'error' }, 'สินค้าใกล้หมด'), h('ul', { className: 'list' }, r.shop.lowStock.map((p) => line(p.name, `เหลือ ${p.stock} (เตือนที่ ${p.reorder})`)))),
      r.holders && r.holders.members.length > 0 && h('div', {}, h('h2', {}, 'สัดส่วนการถือหุ้น'), h('p', { className: 'hint' }, `หุ้นรวม ${baht(r.holders.total)}`),
        h('ul', { className: 'list cats' }, r.holders.members.map((m) => { const fill = h('span', { className: 'inc-fill' }); fill.style.width = Math.max(2, Math.round(m.percent)) + '%'; return h('li', { className: 'cat' }, h('span', { className: 'row' }, h('b', {}, `${m.name} ${m.room}`), h('span', {}, `${m.percent}% · ${money(m.shares)}`)), h('span', { className: 'track', 'aria-hidden': 'true' }, fill)); }))),
      h('h2', {}, 'การปิดยอด'), closingList(r.closings),
      !config.send && h('button', { className: 'noprint', onclick: () => print() }, 'พิมพ์รายงาน'));
  }

  /* ---------- บัญชีผู้ใช้ ---------- */

  /* ---------- แท็บผู้ดูแล: เครื่องมือของผู้ดูแลระบบอยู่ที่นี่ที่เดียว ---------- */

  const isAdmin = () => state.user.role === 'admin';

  function adminView() {
    const items = [
      can('log.view') && ['บันทึกการใช้งาน', 'ดูว่าใครทำอะไร และตรวจว่าบันทึกถูกแก้หรือไม่', showLog],
      can('export.data') && on('export') && ['ส่งออกข้อมูล (CSV)', 'ดาวน์โหลดสมาชิก รายการเงิน และการปิดยอดไว้สำรอง', () => showExport()],
      isAdmin() && on('api') && ['กุญแจ API', 'ให้โปรแกรมหรืออุปกรณ์ส่งข้อมูลเข้าระบบ', () => showApiKeys()],
      isAdmin() && on('webhooks') && ['เชื่อมต่อแอปอื่น', 'ส่งการเปลี่ยนแปลงสินค้า สต็อก และการขายไปแอปอื่น', () => showHooks()],
      isAdmin() && on('autoUpdate') && ['อัปเดต Apps Script', 'ตรวจและอัปเดตสคริปต์ให้อัตโนมัติ', () => showScriptUpdate()],
      isAdmin() && on('sessions') && ['การเข้าใช้งาน', 'ดูเวลาเข้าใช้ล่าสุด และบังคับออกจากระบบ', () => showSessions()],
      isAdmin() && ['ฐานข้อมูลหลัก (SQLite)', 'ใช้ SQLite เป็นฐานข้อมูลหลัก มี Google Sheets เป็นสำเนาที่ซิงค์ตาม', () => showSqlite()],
      isAdmin() && ['เปิด-ปิดฟีเจอร์', 'เปิดหรือปิดส่วนต่าง ๆ ของระบบ', () => showFeatures()]
    ].filter(Boolean);
    return [h('h2', {}, 'ผู้ดูแลระบบ'),
      h('ul', { className: 'list' }, items.map(([title, note, open]) => h('li', {}, h('button', { className: 'row', onclick: open }, h('span', {}, h('b', {}, title), h('small', {}, note)), h('span', { 'aria-hidden': 'true' }, '›'))))),
      h('p', { className: 'hint' }, 'การจัดการผู้ใช้ กลุ่ม และสิทธิ์อยู่ที่แท็บ "สมาชิก"')];
  }

  function showAccount() {
    const role = state.user.role === 'admin' ? 'ผู้ดูแลระบบ' : isStaff() ? 'ผู้ใช้งาน' : 'สมาชิก';
    const palette = h('select', { id: 'palette', onchange: () => applyPalette(palette.value) }, PALETTES.map(([key, label]) => h('option', { value: key }, label)));
    palette.value = readPalette();
    openDialog(state.user.name, h('p', {}, role), field('สีหน้าจอ', palette),
      (can('self.pin') || state.user.mustChange) && h('button', { onclick: () => showChangePin(false) }, 'เปลี่ยน PIN'),
      h('button', { onclick: async () => {
        call('logout').catch(() => {});
        stopScan(); saveHeld([]); saveToken(''); state = null; draft = emptyDraft(); tab = 'record'; nagged = false; cart = []; shop = null; cartMember = '';
        $('dialog').close();
        showLogin();
      } }, 'ออกจากระบบ'));
  }

  /* ---------- เชื่อมต่อแอปอื่น: ส่งข้อมูลออกในรูปแบบเดียวกับ API ขาเข้า (เฉพาะผู้ดูแลระบบ) ---------- */

  async function showHooks() {
    const body = h('div', {}, skeleton(4));
    openDialogWith({ back: 'ปิด' }, 'เชื่อมต่อแอปอื่น', body);
    try {
      const [{ hooks, events }, { keys }] = await Promise.all([call('listHooks'), call('listApiKeys')]);
      const name = h('input', { id: 'hook-name', maxLength: 40, placeholder: 'เช่น ระบบสต็อกกลาง' });
      const url = h('input', { id: 'hook-url', inputMode: 'url', autocomplete: 'off', placeholder: 'https://แอปของคุณ.example.com/รับข้อมูล' });
      const boxes = permBoxes(events.map((e) => ({ key: e.key, label: `${e.label} (เหมือน POST ${e.path})`, area: 'ข้อมูลที่ส่งออก' })), events.map((e) => e.key));
      const ignore = h('select', { id: 'hook-ignore' }, h('option', { value: '' }, 'ไม่เลือก'), keys.map((k) => h('option', { value: k.id }, k.name)));
      const label = (key) => (events.find((e) => e.key === key) || {}).label || key;
      body.replaceChildren(
        h('p', { className: 'hint' }, 'เมื่อสินค้า สต็อก หรือการขายเปลี่ยน ระบบส่งไปยังแอปปลายทางโดยอัตโนมัติ ในรูปแบบเดียวกับที่ API ขาเข้ารับ ส่งไม่สำเร็จจะลองใหม่เอง ส่วนการส่งเข้ามาใช้กุญแจ API ตามเดิม'),
        hooks.length ? h('ul', { className: 'list' }, hooks.map((k) => h('li', {}, h('button', { className: 'row', onclick: () => showHookEdit(k, events, keys) },
          h('span', {}, h('b', {}, k.name), h('small', {}, new URL(k.url).hostname), h('small', {}, k.events.map(label).join(', '))),
          h('span', { className: k.enabled ? 'hint' : 'error' }, k.enabled ? 'เปิด' : 'ปิดอยู่')))))
          : emptyState('ยังไม่มีการเชื่อมต่อ'),
        h('details', {}, h('summary', {}, 'เพิ่มการเชื่อมต่อใหม่'),
          form([field('ชื่อ', name), field('ที่อยู่ปลายทาง (https)', url), h('h3', {}, 'ส่งอะไรไปบ้าง'), boxes.el,
            field('ไม่ส่งกลับให้กุญแจ API ดอกนี้ (กันส่งวนกลับไปหาแอปที่ส่งเข้ามา)', ignore)], 'สร้างการเชื่อมต่อ', async () => {
            const made = await call('createHook', { name: name.value, url: url.value, events: boxes.get(), ignoreKeyId: ignore.value });
            if (made.repeated) { toast('สร้างไปแล้ว ถ้าไม่ได้คัดลอกความลับไว้ ให้เปลี่ยนความลับใหม่'); showHooks(); } else showHookSecret(made.name, made.secret);
          })));
    } catch (err) { body.replaceChildren(retryBox(err.message, showHooks)); }
  }

  function showHookSecret(name, secret) {
    openDialogWith({ back: 'เสร็จแล้ว', onBack: showHooks }, `ความลับของ "${name}"`,
      h('p', { className: 'error' }, 'คัดลอกความลับนี้ตอนนี้ จะไม่แสดงอีก (ถ้าทำหาย เปลี่ยนความลับใหม่ได้)'),
      h('p', { className: 'pinline' }, secret), copyButton(secret),
      h('p', { className: 'hint' }, 'ปลายทางตรวจว่าข้อมูลมาจากระบบนี้จริง โดยคำนวณ HMAC-SHA256 ของข้อความ "<เวลา>.<เนื้อหา>" ด้วยความลับนี้ แล้วเทียบกับหัว X-WRBL-Signature (ขึ้นต้น sha256=) เวลาอยู่ในหัว X-WRBL-Timestamp'));
  }

  function showHookEdit(k, events, keys) {
    const error = h('p', { className: 'error', role: 'alert' });
    const name = h('input', { id: 'hook-edit-name', maxLength: 40, value: k.name });
    const url = h('input', { id: 'hook-edit-url', inputMode: 'url', autocomplete: 'off', value: k.url });
    const boxes = permBoxes(events.map((e) => ({ key: e.key, label: `${e.label} (เหมือน POST ${e.path})`, area: 'ข้อมูลที่ส่งออก' })), k.events);
    const ignore = h('select', { id: 'hook-edit-ignore' }, h('option', { value: '' }, 'ไม่เลือก'), keys.map((x) => h('option', { value: x.id }, x.name)));
    ignore.value = k.ignoreKeyId || '';
    const result = h('p', { 'aria-live': 'polite' });
    const history = h('div', {}, skeleton(2));
    const act = (button, work) => busy(button, error, work);
    const loadHistory = async () => {
      try {
        const { rows } = await call('listDeliveries', { hookId: k.id, limit: 15 });
        history.replaceChildren(rows.length ? h('ul', { className: 'list' }, rows.map((r) => h('li', { className: 'row' },
          h('span', {}, h('b', {}, r.type), h('small', {}, `${thaiDate(r.date)} ${r.time} · ส่ง ${r.attempts} ครั้ง · ${r.result || '-'}`)),
          r.status === 'ส่งแล้ว' ? h('span', { className: 'hint' }, 'ส่งแล้ว')
            : h('button', { className: 'link', onclick: (e) => act(e.currentTarget, async () => { const out = await call('retryDelivery', { id: r.id }); toast(out.ok ? 'ส่งสำเร็จ' : 'ยังส่งไม่สำเร็จ'); await loadHistory(); }) }, r.status === 'ล้มเหลว' ? 'ล้มเหลว ส่งซ้ำ' : 'รอส่ง ส่งเลย')))) : h('p', { className: 'hint' }, 'ยังไม่เคยส่ง'));
      } catch (err) { history.replaceChildren(retryBox(err.message, loadHistory)); }
    };
    openDialogWith({ back: 'กลับ', onBack: showHooks }, k.name,
      form([field('ชื่อ', name), field('ที่อยู่ปลายทาง (https)', url), h('h3', {}, 'ส่งอะไรไปบ้าง'), boxes.el, field('ไม่ส่งกลับให้กุญแจ API ดอกนี้', ignore)], 'บันทึก', async () => {
        await call('updateHook', { id: k.id, name: name.value, url: url.value, events: boxes.get(), ignoreKeyId: ignore.value });
        toast('บันทึกแล้ว');
        showHooks();
      }),
      h('button', { onclick: (e) => act(e.currentTarget, async () => {
        const r = await call('testHook', { id: k.id });
        result.className = r.ok ? 'total' : 'error';
        result.textContent = r.ok ? `ส่งทดสอบสำเร็จ (${r.status}) ใช้เวลา ${r.ms} มิลลิวินาที` : `ส่งทดสอบไม่สำเร็จ: ${r.message}`;
      }) }, 'ส่งข้อความทดสอบ'), result,
      h('button', { onclick: (e) => act(e.currentTarget, async () => { await call('updateHook', { id: k.id, enabled: !k.enabled }); toast(k.enabled ? 'ปิดแล้ว' : 'เปิดแล้ว'); showHooks(); }) }, k.enabled ? 'ปิดการเชื่อมต่อนี้ชั่วคราว' : 'เปิดการเชื่อมต่อนี้อีกครั้ง'),
      confirmButton('เปลี่ยนความลับ', async () => { const r = await call('updateHook', { id: k.id, rotateSecret: true }); showHookSecret(r.name, r.secret); }, error),
      confirmButton('ลบการเชื่อมต่อนี้', async () => { await call('deleteHook', { id: k.id }); toast('ลบแล้ว'); showHooks(); }, error), error,
      h('h3', {}, 'ประวัติการส่งล่าสุด'), history);
    loadHistory();
  }

  /* ---------- เปิด-ปิดฟีเจอร์ (เฉพาะผู้ดูแลระบบ) ---------- */

  async function showFeatures() {
    const body = h('div', {}, skeleton(5));
    openDialogWith({ back: 'ปิด' }, 'เปิด-ปิดฟีเจอร์', body);
    try {
      const { features } = await call('listFeatures');
      const error = h('p', { className: 'error', role: 'alert' });
      body.replaceChildren(
        h('p', { className: 'hint' }, 'ปิดแล้วเมนู ปุ่ม และ API ของส่วนนั้นใช้ไม่ได้ทันที ข้อมูลเดิมยังอยู่ครบ เปิดกลับมาใช้ต่อได้เสมอ'),
        h('ul', { className: 'list' }, features.map((f) => h('li', { className: 'row' },
          h('span', {}, h('b', {}, f.label), h('small', {}, f.description)),
          h('button', { type: 'button', 'aria-pressed': String(f.enabled), className: f.enabled ? 'switch on' : 'switch', onclick: (e) => busy(e.currentTarget, error, async () => {
            await call('setFeature', { key: f.key, enabled: !f.enabled });
            toast(f.enabled ? `ปิด "${f.label}" แล้ว` : `เปิด "${f.label}" แล้ว`);
            await refresh();
            showFeatures();
          }) }, f.enabled ? 'เปิดอยู่' : 'ปิดอยู่')))),
        error);
    } catch (err) { body.replaceChildren(retryBox(err.message, showFeatures)); }
  }

  /* ---------- ฐานข้อมูลหลัก SQLite และสำเนา Google Sheets (เฉพาะผู้ดูแลระบบ) ---------- */

  async function showSqlite() {
    const body = h('div', {}, skeleton(4));
    openDialogWith({ back: 'ปิด' }, 'ฐานข้อมูลหลัก (SQLite)', body);
    try {
      const st = await call('sqliteStatus');
      const error = h('p', { className: 'error', role: 'alert' });
      const result = h('div', { role: 'status' });
      const when = (ms) => (ms ? new Date(ms).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' }) : '-');
      const run = (action, label) => (e) => busy(e.currentTarget, error, async () => { await call(action); toast(label); showSqlite(); });
      if (!st.available) {
        body.replaceChildren(h('p', {}, 'ยังไม่ได้ผูกฐานข้อมูล (Durable Object) กับระบบนี้ ระบบจึงใช้ Google Sheets เป็นฐานข้อมูลหลักตามเดิม'),
          h('p', { className: 'hint' }, 'ตามขั้นตอนใน README หัวข้อ "ฐานข้อมูลหลัก SQLite" แล้วเปิดหน้านี้ใหม่'));
        return;
      }
      if (!st.primary) {
        body.replaceChildren(h('p', {}, h('b', {}, 'ตอนนี้ใช้ Google Sheets เป็นฐานข้อมูลหลัก')),
          h('p', {}, 'เมื่อย้ายมาใช้ SQLite ระบบจะคัดลอกข้อมูลทั้งหมดจาก Google Sheets เข้ามา แล้วอ่านเขียนที่ SQLite (เร็วกว่าและใช้ได้แม้ Google ขัดข้อง) ทุกการเปลี่ยนแปลงจะถูกส่งไปเขียนใน Google Sheets ตามลำดับให้เป็นสำเนาที่ตรงกันเสมอ'),
          h('ul', {}, ['ซิงค์ทางเดียว: SQLite ไป Google Sheets การแก้ชีตด้วยมือจะไม่ถูกอ่านกลับเข้ามา และอาจถูกทับ', 'ระหว่างย้าย (ไม่กี่วินาที) บันทึกรายการไม่ได้ ควรทำตอนไม่มีคนใช้งาน', 'กลับมาใช้ Google Sheets เป็นหลักได้ เมื่อสำเนาในชีตครบแล้ว'].map((t) => h('li', {}, t))),
          confirmButton('ย้ายมาใช้ SQLite เป็นฐานข้อมูลหลัก', async () => { await call('sqliteImport'); toast('ย้ายแล้ว'); showSqlite(); }, error), error);
        return;
      }
      const stuck = st.stuck && h('div', {}, h('p', { className: 'error' }, `ส่งไปชีตไม่สำเร็จ ${st.stuck.tries} ครั้ง: ${st.stuck.error}`),
        confirmButton('ข้ามรายการที่ติดค้าง (ข้อมูลในชีตจะขาดรายการนั้น)', async () => { await call('sqliteSkip'); toast('ข้ามแล้ว'); showSqlite(); }, error));
      body.replaceChildren(h('p', {}, h('b', {}, 'ใช้ SQLite เป็นฐานข้อมูลหลัก · Google Sheets เป็นสำเนา')),
        h('ul', { className: 'list' }, [['รายการรอส่งไปชีต', String(st.pending)], ['ซิงค์ล่าสุด', when(st.lastSyncAt)], ['ย้ายมาเมื่อ', when(st.importedAt)]].map(([a, b]) => h('li', { className: 'row' }, h('span', {}, a), h('span', {}, b)))),
        stuck,
        h('button', { className: 'primary', onclick: run('sqliteSync', 'ซิงค์แล้ว') }, 'ซิงค์ตอนนี้'),
        h('button', { onclick: (e) => busy(e.currentTarget, error, async () => {
          const r = await call('sqliteVerify');
          result.replaceChildren(h('p', { className: r.same ? 'good' : 'error' }, r.same ? 'จำนวนแถวใน SQLite และ Google Sheets ตรงกันทุกแผ่น' : `ยังไม่ตรงกัน${r.pending ? ` (มี ${r.pending} รายการรอส่ง ลองซิงค์ก่อน)` : ''}`),
            h('ul', { className: 'list' }, r.rows.map((x) => h('li', { className: 'row' }, h('span', {}, x.name), h('span', { className: x.sqlite === x.sheet_rows ? '' : 'error' }, `${x.sqlite} / ${x.sheet_rows === null ? '-' : x.sheet_rows}`)))));
        }) }, 'ตรวจความตรงกันกับ Google Sheets'), result,
        confirmButton('กลับไปใช้ Google Sheets เป็นฐานข้อมูลหลัก', async () => { await call('sqliteRevert'); toast('กลับไปใช้ Google Sheets แล้ว'); showSqlite(); }, error),
        error);
    } catch (err) { body.replaceChildren(retryBox(err.message, showSqlite)); }
  }

  /* ---------- อัปเดต Apps Script อัตโนมัติ (เฉพาะผู้ดูแลระบบ) ---------- */

  async function showScriptUpdate() {
    const body = h('div', {}, skeleton(4));
    openDialogWith({ back: 'ปิด' }, 'อัปเดต Apps Script', body);
    try {
      const st = await call('scriptStatus');
      const error = h('p', { className: 'error', role: 'alert' });
      const redirect = location.origin + '/oauth/google/callback';
      if (st.needsClient) {
        body.replaceChildren(
          h('p', {}, 'ยังไม่ได้ตั้งค่าอัปเดตอัตโนมัติ ระบบจึงไม่แตะ Apps Script เลย (ยังวางโค้ดด้วยมือได้เหมือนเดิม)'),
          h('p', { className: 'hint' }, 'ขั้นแรก ทำในเบราว์เซอร์ ไม่ต้องใช้คอมพิวเตอร์พิเศษ ตามขั้นตอนใน README: สร้าง OAuth client ชนิด Web application ที่ Google Cloud ใส่ที่อยู่ด้านล่างเป็น Authorized redirect URI แล้วเพิ่มสองค่าใน Cloudflare (Settings > Variables and Secrets):'),
          h('ul', {}, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].map((k) => h('li', {}, h('code', {}, k)))),
          h('p', {}, h('code', {}, redirect)));
        return;
      }
      if (!st.connected) {
        const script = h('input', { type: 'text', placeholder: 'Script ID (Apps Script > Project Settings > IDs)', autocomplete: 'off', 'aria-label': 'Script ID' });
        const deployment = h('input', { type: 'text', placeholder: 'ไม่บังคับ', autocomplete: 'off', 'aria-label': 'Deployment ID' });
        body.replaceChildren(
          h('p', {}, 'ขั้นต่อไป: เชื่อมบัญชี Google ที่เป็นเจ้าของ Apps Script กดปุ่ม แล้วกดอนุญาตที่หน้า Google เสร็จแล้วระบบพากลับมาเอง'),
          h('label', {}, 'Script ID', script),
          h('label', {}, 'Deployment ID (ไม่ต้องใส่ ถ้าระบบอ่านเองได้)', deployment),
          h('p', { className: 'hint' }, 'ที่อยู่ที่ต้องใส่เป็น Authorized redirect URI: ' + redirect),
          h('button', { className: 'primary', onclick: (e) => busy(e.currentTarget, error, async () => {
            const r = await call('googleConnect', { scriptId: script.value, deploymentId: deployment.value, origin: location.origin });
            location.href = r.url;
          }) }, 'เชื่อมบัญชี Google'),
          error);
        return;
      }
      const d = st.deployed;
      const state2 = st.error ? st.error : d && d.upToDate ? 'เป็นรุ่นล่าสุดแล้ว' : 'มีรุ่นใหม่ที่ยังไม่ได้อัปเดต';
      const result = h('p', { role: 'status' });
      const depInput = h('input', { type: 'text', placeholder: 'Deployment ID (Deploy > Manage deployments)', autocomplete: 'off', 'aria-label': 'Deployment ID' });
      const fixDeployment = st.missing.includes('APPS_SCRIPT_DEPLOYMENT_ID') && h('div', {},
        h('p', { className: 'error' }, 'ระบบอ่าน Deployment ID จากที่อยู่เว็บแอปไม่ได้ กรุณาใส่เอง'),
        field('Deployment ID', depInput),
        h('button', { type: 'button', className: 'primary', onclick: (e) => busy(e.currentTarget, error, async () => {
          await call('googleSaveSettings', { deploymentId: depInput.value });
          toast('บันทึกแล้ว');
          showScriptUpdate();
        }) }, 'บันทึก Deployment ID'));
      body.replaceChildren(
        h('p', {}, h('b', {}, state2)),
        fixDeployment,
        h('p', { className: 'hint' }, `รุ่นสคริปต์ที่ใช้อยู่: ${st.running || '-'} · รุ่นล่าสุดของระบบ: ${st.latest.adapter}${d && d.version ? ' · เวอร์ชัน deployment: ' + d.version : ''}${st.connectedBy ? ' · เชื่อมโดย ' + st.connectedBy : ''}`),
        h('p', { className: 'hint' }, 'ระบบตรวจและอัปเดตให้เองทุกประมาณ 30 นาที ปุ่มนี้ใช้เมื่ออยากให้ทำทันที ถ้าสคริปต์ใหม่ใช้ไม่ได้ ระบบย้อนกลับเวอร์ชันเดิมให้เอง'),
        h('button', { className: 'primary', onclick: (e) => busy(e.currentTarget, error, async () => {
          const r = await call('syncScript');
          result.textContent = r.status === 'updated' ? `อัปเดตแล้ว (เวอร์ชัน ${r.from} เป็น ${r.to})`
            : r.status === 'current' ? 'เป็นรุ่นล่าสุดอยู่แล้ว ไม่ต้องทำอะไร'
            : r.status === 'rolled-back' ? 'สคริปต์ใหม่ใช้ไม่ได้ จึงย้อนกลับเป็นเวอร์ชันเดิมแล้ว: ' + (r.message || '')
            : r.message || 'ทำไม่สำเร็จ (' + r.status + ')';
        }) }, 'อัปเดตตอนนี้'),
        h('button', { type: 'button', onclick: (e) => busy(e.currentTarget, error, async () => {
          if (!confirm('ยกเลิกการเชื่อมบัญชี Google? ระบบจะหยุดอัปเดตอัตโนมัติจนกว่าจะเชื่อมใหม่')) return;
          await call('googleDisconnect');
          toast('ยกเลิกการเชื่อมแล้ว');
          showScriptUpdate();
        }) }, 'ยกเลิกการเชื่อมบัญชี Google'),
        result, error);
    } catch (err) { body.replaceChildren(retryBox(err.message, showScriptUpdate)); }
  }

  /* ---------- กุญแจ API สำหรับโปรแกรมหรืออุปกรณ์ภายนอก (เฉพาะผู้ดูแลระบบ) ---------- */

  async function showApiKeys() {
    const body = h('div', {}, skeleton(4));
    openDialogWith({ back: 'ปิด' }, 'กุญแจ API', body);
    try {
      const { keys, scopes } = await call('listApiKeys');
      const label = (key) => (scopes.find((s) => s.key === key) || {}).label || key;
      const name = h('input', { id: 'key-name', maxLength: 40, placeholder: 'เช่น เครื่องสแกนหน้าร้าน' });
      const boxes = permBoxes(scopes, []);
      body.replaceChildren(
        h('p', { className: 'hint' }, 'กุญแจใช้ให้โปรแกรมหรืออุปกรณ์ส่งข้อมูลเข้าระบบ เลือกได้ว่ากุญแจแต่ละดอกทำอะไรได้ ถ้ากุญแจรั่วให้ปิดหรือลบได้ทันที'),
        keys.length ? h('ul', { className: 'list' }, keys.map((k) => h('li', {}, h('button', { className: 'row', onclick: () => showKeyEdit(k, scopes) },
          h('span', {}, h('b', {}, k.name), h('small', {}, k.scopes.map(label).join(', ')), h('small', {}, `สร้างโดย ${k.createdBy} เมื่อ ${k.created}`)),
          h('span', { className: k.disabled ? 'error' : 'hint' }, k.disabled ? 'ปิดอยู่' : 'ใช้งาน')))))
          : emptyState('ยังไม่มีกุญแจ'),
        h('details', {}, h('summary', {}, 'สร้างกุญแจใหม่'),
          form([field('ชื่อกุญแจ', name), h('h3', {}, 'กุญแจนี้ทำอะไรได้'), boxes.el], 'สร้างกุญแจ', async () => {
            const made = await call('createApiKey', { name: name.value, scopes: boxes.get() });
            if (made.repeated) { toast('สร้างกุญแจไปแล้ว ถ้าไม่ได้คัดลอกไว้ ให้ลบแล้วสร้างใหม่'); showApiKeys(); } else showNewKey(made);
          })));
    } catch (err) { body.replaceChildren(retryBox(err.message, showApiKeys)); }
  }

  function showNewKey(made) {
    openDialogWith({ back: 'เสร็จแล้ว', onBack: showApiKeys }, `สร้างกุญแจ "${made.name}" แล้ว`,
      h('p', { className: 'error' }, 'คัดลอกกุญแจนี้ตอนนี้ จะไม่แสดงอีก ใส่ในหัว Authorization: Bearer <กุญแจ> ห้ามส่งให้คนที่ไม่เกี่ยวข้อง'),
      h('p', { className: 'pinline', id: 'new-key' }, made.key),
      copyButton(made.key));
  }

  function showKeyEdit(k, scopes) {
    const error = h('p', { className: 'error', role: 'alert' });
    const name = h('input', { id: 'key-edit-name', maxLength: 40, value: k.name });
    const boxes = permBoxes(scopes, k.scopes);
    openDialogWith({ back: 'กลับ', onBack: showApiKeys }, k.name,
      form([field('ชื่อกุญแจ', name), h('h3', {}, 'กุญแจนี้ทำอะไรได้'), boxes.el], 'บันทึก', async () => {
        await call('updateApiKey', { id: k.id, name: name.value, scopes: boxes.get() });
        toast('บันทึกแล้ว');
        showApiKeys();
      }),
      h('button', { onclick: (e) => busy(e.currentTarget, error, async () => { await call('updateApiKey', { id: k.id, disabled: !k.disabled }); toast(k.disabled ? 'เปิดใช้งานแล้ว' : 'ปิดกุญแจแล้ว'); showApiKeys(); }) },
        k.disabled ? 'เปิดใช้งานกุญแจนี้อีกครั้ง' : 'ปิดกุญแจนี้ชั่วคราว'),
      confirmButton('ลบกุญแจนี้', async () => { await call('deleteApiKey', { id: k.id }); toast('ลบแล้ว'); showApiKeys(); }, error), error);
  }

  // บันทึกทุกคำขอ ใครทำอะไรเมื่อไร ผลเป็นอย่างไร พร้อมผลตรวจว่ามีการแก้หรือลบแถวในชีตหรือไม่
  async function showLog() {
    const body = h('div', {}, skeleton(6));
    openDialogWith({}, 'บันทึกการใช้งาน', body);
    try {
      const [log, check] = await Promise.all([call('activityLog', { limit: 100 }), call('verifyLog')]);
      body.replaceChildren(
        h('p', { className: check.ok ? 'total' : 'error' }, check.ok
          ? `ตรวจแล้ว ไม่พบการแก้ไขบันทึก (${check.total} รายการ)`
          : `พบการแก้ไขหรือลบบันทึก เริ่มที่แถว ${check.badRow} ของแผ่นงาน "บันทึกทุกคำขอ"`),
        h('p', { className: 'hint' }, `แสดง ${log.rows.length} รายการล่าสุด จากทั้งหมด ${log.total}`),
        h('ul', { className: 'list' }, log.rows.map((r) => h('li', { className: 'row' },
          h('span', {}, h('b', {}, r.action), ' ' + (r.user || 'ไม่ระบุ'),
            h('small', {}, [`${thaiDate(r.date)} ${r.time}`, r.ip].join(' · ')), (r.human || r.detail) && h('small', {}, r.human || r.detail)),
          h('span', { className: r.outcome === 'สำเร็จ' ? 'hint' : 'error' }, r.outcome)))));
    } catch (err) { body.replaceChildren(retryBox(err.message, showLog)); }
  }

  function showChangePin(first) {
    const current = pinInput('pin-current', 'current-password');
    const next = pinInput('pin-new', 'new-password');
    const again = pinInput('pin-again', 'new-password');
    openDialogWith({ back: first ? 'ไว้ทีหลัง' : 'ปิด' }, 'เปลี่ยน PIN',
      first && h('p', {}, 'กรุณาตั้ง PIN ของคุณเองก่อนใช้งานต่อ PIN เดิมที่ได้รับคนอื่นอาจเห็น'),
      form([field('PIN ปัจจุบัน', current), field('PIN ใหม่ ตัวเลข 6 ถึง 12 หลัก', next), field('พิมพ์ PIN ใหม่อีกครั้ง', again)], 'เปลี่ยน PIN', async () => {
        if (next.value !== again.value) throw new Error('PIN ใหม่ทั้งสองช่องไม่ตรงกัน');
        await call('changePin', { current: current.value, pin: next.value });
        saveToken(''); state = null; nagged = false;
        $('dialog').close();
        showLogin('เปลี่ยน PIN แล้ว กรุณาเข้าสู่ระบบด้วย PIN ใหม่');
      }));
  }

  /* ---------- ผู้ใช้ กลุ่มสิทธิ์ และบัญชีสมาชิก ---------- */

  // ช่องเลือกสิทธิ์ แบ่งเป็นหมวด รายการสิทธิ์มาจากเซิร์ฟเวอร์ จึงตรงกับที่ตรวจจริงเสมอ
  function permBoxes(catalog, selected) {
    const chosen = new Set(selected);
    const areas = [...new Set(catalog.map((p) => p.area))];
    const el = h('div', { className: 'perms' }, areas.map((area) => h('fieldset', {}, h('legend', {}, area),
      catalog.filter((p) => p.area === area).map((p) => h('label', { className: 'check' },
        h('input', { type: 'checkbox', checked: chosen.has(p.key), onchange: (e) => { if (e.target.checked) chosen.add(p.key); else chosen.delete(p.key); } }), p.label)))));
    return { el, get: () => [...chosen] };
  }

  function confirmButton(label, work, error) {
    return h('button', { type: 'button', className: 'link danger', onclick: (e) => {
      const button = e.currentTarget;
      if (button.textContent !== 'ยืนยัน' + label) { button.textContent = 'ยืนยัน' + label; return; }
      busy(button, error, work);
    } }, label);
  }

  function showNewAccounts(accounts) {
    const lines = accounts.map((a) => `${a.name} ${a.room} | ชื่อผู้ใช้ ${a.id} | PIN ${a.pin}`);
    openDialogWith({ back: 'เสร็จแล้ว', onBack: accessChanged }, `สร้างบัญชีแล้ว ${accounts.length} คน`,
      h('p', { className: 'error' }, 'จดหรือพิมพ์ตอนนี้ PIN จะไม่แสดงอีก สมาชิกต้องตั้ง PIN ใหม่เองตอนเข้าครั้งแรก'),
      h('ul', { className: 'list' }, accounts.map((a) => h('li', { className: 'row' },
        h('span', {}, h('b', {}, a.name), h('small', {}, a.room)), h('span', { className: 'pinline' }, a.id + '  ' + a.pin)))),
      !config.send && h('button', { className: 'noprint', onclick: () => print() }, 'พิมพ์รายชื่อและ PIN'),
      copyButton(lines.join('\n')));
  }

  function showUserEdit(u, groups, catalog) {
    const error = h('p', { className: 'error', role: 'alert' });
    const self = u.name === state.user.name;
    const group = h('select', { id: 'edit-group' }, h('option', { value: '' }, 'ไม่อยู่ในกลุ่ม'), groups.map((g) => h('option', { value: g.id }, g.name)));
    group.value = u.groupId;
    const boxes = permBoxes(catalog, u.perms);
    const fromGroup = h('p', { className: 'hint' });
    const labelOf = (key) => (catalog.find((p) => p.key === key) || {}).label || key;
    const showGroup = () => {
      const g = groups.find((x) => x.id === group.value);
      fromGroup.textContent = g ? 'กลุ่มนี้ให้สิทธิ์: ' + g.perms.map(labelOf).join(', ') : '';
    };
    group.addEventListener('change', showGroup);
    showGroup();
    const pin = pinInput('edit-pin', 'new-password');
    openDialogWith({ back: 'กลับ', onBack: accessChanged }, u.name,
      u.memberId && h('p', {}, 'บัญชีสมาชิก ' + u.memberId),
      u.role === 'admin' ? h('p', { className: 'hint' }, 'ผู้ดูแลระบบมีสิทธิ์ทุกอย่างอยู่แล้ว')
        : form([field('กลุ่มสิทธิ์', group), fromGroup, h('h3', {}, 'สิทธิ์เพิ่มเติมรายคน'), boxes.el], 'บันทึกสิทธิ์', async () => {
          await call('setPermissions', { name: u.name, groupId: group.value, perms: boxes.get() });
          toast('บันทึกสิทธิ์แล้ว มีผลทันที');
          accessChanged();
        }),
      h('details', {}, h('summary', {}, 'ตั้ง PIN ใหม่'),
        form([field('PIN ใหม่ ตัวเลข 6 หลักขึ้นไป', pin)], 'ตั้ง PIN', async () => {
          await (u.memberId ? call('saveMemberLogin', { id: u.memberId, pin: pin.value }) : call('saveUser', { name: u.name, pin: pin.value }));
          toast(self ? 'เปลี่ยน PIN แล้ว กรุณาเข้าสู่ระบบใหม่' : 'ตั้ง PIN ใหม่แล้ว');
          accessChanged();
        })),
      !self && confirmButton('ลบผู้ใช้นี้', async () => { await call('deleteUser', { name: u.name }); toast('ลบแล้ว'); accessChanged(); }, error), error);
  }

  async function showGroups() {
    const body = h('div', {}, skeleton(3));
    openDialogWith({ back: 'กลับ', onBack: accessChanged }, 'กลุ่มสิทธิ์', body);
    try {
      const { groups, catalog } = await call('listGroups');
      body.replaceChildren(
        groups.length ? h('ul', { className: 'list' }, groups.map((g) => h('li', {}, h('button', { className: 'row', onclick: () => showGroupEdit(g, catalog) },
          h('span', {}, h('b', {}, g.name), h('small', {}, g.perms.length + ' สิทธิ์')), h('span', { className: 'hint' }, 'แก้ไข')))))
          : emptyState('ยังไม่มีกลุ่ม ตัวอย่าง: "ผู้ขาย" ให้บันทึกการขายได้อย่างเดียว "ฝ่ายการเงิน" ให้นับเงินและปิดยอด'),
        h('button', { className: 'primary', onclick: () => showGroupEdit(null, catalog) }, '+ สร้างกลุ่มใหม่'));
    } catch (err) { body.replaceChildren(retryBox(err.message, showGroups)); }
  }

  function showGroupEdit(g, catalog) {
    const error = h('p', { className: 'error', role: 'alert' });
    const name = h('input', { id: 'group-name', maxLength: 30, value: g ? g.name : '', placeholder: 'เช่น ผู้ขาย' });
    const boxes = permBoxes(catalog, g ? g.perms : []);
    openDialogWith({ back: 'กลับ', onBack: showGroups }, g ? 'แก้ไขกลุ่ม' : 'สร้างกลุ่มใหม่',
      form([field('ชื่อกลุ่ม', name), h('h3', {}, 'สิทธิ์ของกลุ่ม'), boxes.el], 'บันทึกกลุ่ม', async () => {
        await call('saveGroup', { id: g ? g.id : '', name: name.value, perms: boxes.get() });
        toast('บันทึกกลุ่มแล้ว มีผลกับทุกคนในกลุ่มทันที');
        showGroups();
      }),
      g && confirmButton('ลบกลุ่มนี้', async () => { await call('deleteGroup', { id: g.id }); toast('ลบกลุ่มแล้ว'); showGroups(); }, error), error);
  }

  /* ---------- ร้านค้า: ขาย สต็อก สินค้า ---------- */

  let shop = null;     // { products: [{ sku, name, price, unit, active, stock }] }
  let cart = [];       // [{ sku, qty }]
  let shopMode = '';
  let cartMember = '';

  const priceOf = (p) => Math.round(p.price * 100);
  const loadShop = async () => { shop = await call('inventory'); };
  const shopChanged = () => { shop = null; render(); };

  function shopView() {
    const modes = [['pos', 'ขาย (POS)', can('shop.sell')], ['stock', 'สต็อก', true], ['products', 'สินค้า', true]].filter((m) => m[2]);
    if (!modes.some((m) => m[0] === shopMode)) shopMode = modes[0][0];
    const body = h('div', {}, skeleton(5));
    const draw = () => body.replaceChildren(...(shop.today && shopMode === 'pos' ? [shiftCard(shop.today)] : []), ...{ pos: posPanel, stock: stockPanel, products: productsPanel }[shopMode]());
    if (shop) draw();
    else loadShop().then(draw).catch((err) => body.replaceChildren(retryBox(err.message, shopChanged)));
    return [h('div', { className: 'seg', role: 'group', 'aria-label': 'เมนูร้านค้า' }, modes.map(([key, label]) => h('button', {
      type: 'button', 'aria-pressed': String(key === shopMode), onclick: () => { shopMode = key; render(); }
    }, label))), body];
  }

  // สรุปยอดขายวันนี้ (ปิดกะ): บิล ยอดรวม แยกเงินสดกับโอน เงินในลิ้นชักตามระบบเห็นเฉพาะผู้มีสิทธิ์ดูเงินสด
  function shiftCard(t) {
    const cell = (label, value) => h('div', {}, h('small', {}, label), h('b', {}, value));
    return h('section', { className: 'shift' }, h('h2', {}, 'ยอดขายวันนี้' + (t.closed ? ' (ปิดยอดแล้ว)' : '')),
      h('div', { className: 'kpi' }, cell('จำนวนบิล', t.bills + ' บิล'), cell('ยอดขายรวม', baht(t.total)), cell('เงินสด', baht(t.cash)), cell('โอน/พร้อมเพย์', baht(t.transfer))),
      t.drawer !== null && h('p', { className: 'hint' }, `เงินในลิ้นชักตามระบบ (ร้านค้า) ${baht(t.drawer)} รวมเงินตั้งต้นและรายการอื่นของกล่องนี้ ยอดโอนไม่อยู่ในลิ้นชัก`));
  }

  function addToCart(sku, by) {
    const line = cart.find((l) => l.sku === sku);
    if (line) line.qty += by; else cart.push({ sku, qty: by });
    cart = cart.filter((l) => l.qty > 0);
  }

  const inCart = (sku) => (cart.find((l) => l.sku === sku) || { qty: 0 }).qty;

  /* ---------- POS: หน้าขายหน้าร้าน ---------- */

  let posQuery = '';
  let payMethod = 'cash';
  let posReceived = '';
  let posDiscount = '';
  const HELD_KEY = 'wrbl-held-bills';
  // บิลที่พักไว้เก็บเฉพาะในเครื่องนี้ (รหัสสินค้ากับจำนวน) ไม่ส่งไปที่เซิร์ฟเวอร์ และล้างตอนออกจากระบบ
  const readHeld = () => { try { const v = JSON.parse(localStorage.getItem(HELD_KEY) || '[]'); return Array.isArray(v) ? v.filter((b) => b && Array.isArray(b.lines)).slice(0, 20) : []; } catch { return []; } };
  const saveHeld = (list) => { try { localStorage.setItem(HELD_KEY, JSON.stringify(list)); } catch { /* ใช้ได้จนกว่าจะปิดหน้า */ } };
  const QUICK_CASH = [20, 50, 100, 500, 1000];

  function posPanel() {
    scanUI = scanUI || buildScanUI();
    const products = shop.products;
    const bySku = new Map(products.map((p) => [p.sku, p]));
    const byCode = new Map(products.map((p) => [p.sku, p]));
    for (const p of products) if (p.barcode) byCode.set(p.barcode, p);
    const gridBox = h('div'), cartBox = h('div'), heldBox = h('div');
    const left = (p) => p.stock - inCart(p.sku);
    const drawGrid = () => {
      const q = posQuery.trim().toLowerCase();
      const list = products.filter((p) => p.active && (!q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q) || (p.barcode || '').includes(q)));
      gridBox.replaceChildren(list.length ? h('div', { className: 'tiles' }, list.map((p) => h('button', {
        type: 'button', className: 'tile', disabled: left(p) <= 0, onclick: () => { addToCart(p.sku, 1); redrawAll(); }
      }, h('b', {}, p.name), h('span', {}, baht(priceOf(p))), h('small', {}, left(p) <= 0 ? 'หมด' : `เหลือ ${left(p)}`))))
        : emptyState(products.some((p) => p.active) ? 'ไม่พบสินค้าที่ค้นหา' : 'ยังไม่มีสินค้าที่ขายได้ เพิ่มสินค้าที่เมนู "สินค้า"'));
    };
    const redrawAll = () => { drawGrid(); cartBox.replaceChildren(...posCart(bySku, redrawAll)); heldBox.replaceChildren(...heldView(bySku, redrawAll)); };
    scanUI.ctx = { byCode, draw: redrawAll };
    const search = h('input', { id: 'pos-search', type: 'search', inputMode: 'search', autocomplete: 'off', enterKeyHint: 'done', placeholder: 'ยิงบาร์โค้ด หรือพิมพ์ชื่อ/รหัสสินค้า', value: posQuery,
      oninput: () => { posQuery = search.value; drawGrid(); },
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const code = search.value.trim();
        if (!code) return;
        const q = code.toLowerCase();
        const matches = products.filter((p) => p.active && (p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q)));
        const p = byCode.get(code) || (matches.length === 1 ? matches[0] : null);
        if (!p) { toast('ไม่พบสินค้า หรือมีหลายรายการ แตะเลือกจากรายการด้านล่าง'); WRBLScan.beep(false); return; }
        if (!p.active || left(p) <= 0) { toast(`${p.name} ${p.active ? 'หมดสต็อกแล้ว' : 'ปิดการขายแล้ว'}`); WRBLScan.beep(false); return; }
        addToCart(p.sku, 1);
        posQuery = ''; search.value = '';
        WRBLScan.beep(true);
        redrawAll();
      } });
    redrawAll();
    return [field('ค้นหาสินค้า หรือสแกนบาร์โค้ด', search),
      h('details', { className: 'cam' }, h('summary', {}, 'เปิดกล้องสแกนบาร์โค้ด'), scanUI.box),
      gridBox, cartBox, heldBox, todaySales()];
  }

  function posCart(bySku, redraw) {
    const lines = cart.filter((l) => bySku.has(l.sku));
    const subtotal = lines.reduce((n, l) => n + priceOf(bySku.get(l.sku)) * l.qty, 0);
    // ส่วนลดเป็นจำนวนเงิน (ผู้มีสิทธิ์เท่านั้น) ค่าที่ไม่ถูกต้องหรือมากกว่ายอดรวมถือว่าไม่มีส่วนลด เซิร์ฟเวอร์ตรวจซ้ำ
    const canDiscount = on('discounts') && can('shop.discount');
    const rawDiscount = canDiscount && validAmount(posDiscount) ? toSatang(posDiscount) : 0;
    const discount = rawDiscount > 0 && rawDiscount < subtotal ? rawDiscount : 0;
    const total = subtotal - discount;
    if (!lines.length) return [h('p', { className: 'hint' }, 'ยังไม่มีสินค้าในตะกร้า แตะสินค้าด้านบน หรือสแกนบาร์โค้ด')];
    const members = shop.members || [];
    const who = h('select', { id: 'cart-member', onchange: () => { cartMember = who.value; } }, h('option', { value: '' }, 'ไม่ระบุสมาชิก'),
      members.map((m) => h('option', { value: m.id }, `${m.name} ${m.room}`)));
    who.value = cartMember;
    const discountInput = h('input', { id: 'discount', inputMode: 'decimal', autocomplete: 'off', placeholder: '0', value: posDiscount, onchange: () => { posDiscount = discountInput.value.trim(); redraw(); } });
    const received = h('input', { id: 'received', inputMode: 'decimal', autocomplete: 'off', placeholder: 'รับเงินมา (ไม่ใส่ = พอดี)', value: posReceived });
    const change = h('p', { className: 'change', role: 'status' });
    const cashBox = h('div', { className: 'cashbox' });
    const refreshChange = () => {
      cashBox.hidden = payMethod !== 'cash';
      const v = validAmount(received.value) ? toSatang(received.value) : null;
      change.textContent = !received.value.trim() ? '' : v === null ? 'ใส่เป็นตัวเลข' : v >= total ? 'เงินทอน ' + baht(v - total) : 'ยังขาด ' + baht(total - v);
      change.className = 'change' + (v !== null && v < total ? ' error' : '');
    };
    const setReceived = (value) => { received.value = value; posReceived = value; refreshChange(); };
    received.addEventListener('input', () => { posReceived = received.value; refreshChange(); });
    const quick = h('div', { className: 'quick' }, h('button', { type: 'button', onclick: () => setReceived((total / 100).toString()) }, 'พอดี'),
      QUICK_CASH.map((n) => h('button', { type: 'button', onclick: () => setReceived(String(n)) }, String(n))));
    cashBox.append(quick, received, change);
    const choices = [['cash', 'เงินสด'], ['transfer', 'โอน/พร้อมเพย์']].map(([key, label]) => h('button', {
      type: 'button', 'aria-pressed': String(key === payMethod), onclick: () => { payMethod = key; choices.forEach((b, i) => b.setAttribute('aria-pressed', String(['cash', 'transfer'][i] === payMethod))); refreshChange(); }
    }, label));
    refreshChange();
    const error = h('p', { className: 'error', role: 'alert' });
    return [h('section', { className: 'pos-cart' }, h('h2', {}, 'ตะกร้า'),
      h('ul', { className: 'list' }, lines.map((l) => {
        const p = bySku.get(l.sku);
        return h('li', { className: 'row' }, h('span', {}, h('b', {}, p.name), h('small', {}, `${baht(priceOf(p))} × ${l.qty} = ${baht(priceOf(p) * l.qty)}`)),
          h('span', { className: 'qty' }, h('button', { type: 'button', 'aria-label': 'ลด', onclick: () => { addToCart(l.sku, -1); redraw(); } }, '−'), h('b', {}, String(l.qty)),
            h('button', { type: 'button', 'aria-label': 'เพิ่ม', disabled: p.stock - l.qty <= 0, onclick: () => { addToCart(l.sku, 1); redraw(); } }, '+')));
      })),
      h('p', { className: 'big' }, baht(total)),
      canDiscount && field('ส่วนลด (บาท)', discountInput),
      discount > 0 && h('p', { className: 'hint' }, `ราคาเต็ม ${baht(subtotal)} ส่วนลด ${baht(discount)}`),
      canDiscount && posDiscount.trim() && !discount && h('p', { className: 'error' }, 'ส่วนลดต้องเป็นตัวเลข และน้อยกว่ายอดรวม จึงยังไม่นำมาคิด'),
      members.length > 0 && field('สมาชิก (ไม่ใส่ก็ได้)', who),
      h('div', { className: 'seg', role: 'group', 'aria-label': 'ช่องทางชำระเงิน' }, choices), cashBox, error,
      h('button', { className: 'primary', onclick: (e) => busy(e.currentTarget, error, () => posCheckout(lines, bySku, total, payMethod === 'cash' && validAmount(received.value) ? toSatang(received.value) : null, discount)) }, 'รับเงินและบันทึกการขาย'),
      h('div', { className: 'pair' }, h('button', { type: 'button', onclick: () => holdBill(redraw) }, 'พักบิล'), h('button', { type: 'button', className: 'danger', onclick: () => { cart = []; cartMember = ''; posReceived = ''; posDiscount = ''; redraw(); } }, 'ล้างตะกร้า')))];
  }

  async function posCheckout(lines, bySku, total, given, discount = 0) {
    if (given !== null && given < total) throw new Error('รับเงินมาไม่พอ ขาดอีก ' + baht(total - given));
    const bought = [...lines.map((l) => `${bySku.get(l.sku).name} × ${l.qty}`), ...(discount ? [`ส่วนลด −${baht(discount)}`] : [])];
    const buyer = (shop.members || []).find((m) => m.id === cartMember);
    const method = payMethod;
    const made = (await call('sellItems', { lines: lines.map((l) => ({ sku: l.sku, qty: l.qty })), memberId: cartMember || undefined, payment: method, ...(discount ? { discount: (discount / 100).toFixed(2) } : {}) })).sales[0];
    const how = method === 'transfer' ? 'ชำระ: โอน/พร้อมเพย์' : given !== null ? `ชำระ: เงินสด รับมา ${baht(given)} ทอน ${baht(given - total)}` : 'ชำระ: เงินสด';
    cart = []; cartMember = ''; posReceived = ''; posDiscount = ''; shop = null;
    showSold(made, bought, buyer, how);
    await reload();
  }

  // ใบเสร็จหลังขาย: คัดลอกหรือพิมพ์ได้ (ปุ่มพิมพ์ใช้เครื่องพิมพ์ของเบราว์เซอร์ เหมาะกับเครื่องพิมพ์ใบเสร็จที่ต่อกับโทรศัพท์หรือคอมพิวเตอร์)
  function showSold(made, bought, buyer, how) {
    const amount = baht(Math.round(made.amount * 100));
    const receipt = [config.schoolName, `เลขที่ ${made.no}`, ...bought, `รวม ${amount}`, how, buyer && `สมาชิก: ${buyer.name} (${buyer.id})`].filter(Boolean);
    openDialog(`ขายแล้ว เลขที่ ${made.no}`, h('p', { className: 'big' }, amount),
      h('ul', { className: 'list' }, bought.map((line) => h('li', { className: 'row' }, h('span', {}, line)))),
      h('p', {}, how), buyer && h('p', {}, `สมาชิก: ${buyer.name}`), h('p', { className: 'hint' }, 'รหัสอ้างอิง: ' + made.uid), copyButton(receipt.join('\n')),
      !config.send && h('button', { type: 'button', className: 'noprint', onclick: () => print() }, 'พิมพ์ใบเสร็จ'));
  }

  function holdBill(redraw) {
    if (!cart.length) return;
    const list = readHeld();
    if (list.length >= 20) { toast('พักบิลได้ไม่เกิน 20 บิล'); return; }
    const at = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
    list.push({ id: crypto.randomUUID(), at, lines: cart.map((l) => ({ sku: l.sku, qty: l.qty })), member: cartMember });
    saveHeld(list);
    cart = []; cartMember = ''; posReceived = '';
    toast('พักบิลแล้ว');
    redraw();
  }

  function heldView(bySku, redraw) {
    const list = readHeld();
    if (!list.length) return [];
    return [h('section', {}, h('h2', {}, `บิลที่พักไว้ (${list.length})`),
      h('ul', { className: 'list' }, list.map((b) => {
        const lines = b.lines.filter((l) => bySku.has(l.sku));
        const total = lines.reduce((n, l) => n + priceOf(bySku.get(l.sku)) * l.qty, 0);
        return h('li', { className: 'row' }, h('span', {}, h('b', {}, baht(total)), h('small', {}, `พักเมื่อ ${b.at} · ${lines.reduce((n, l) => n + l.qty, 0)} ชิ้น`)),
          h('span', { className: 'qty' },
            h('button', { type: 'button', onclick: () => {
              if (cart.length) { toast('พักหรือล้างตะกร้าปัจจุบันก่อน'); return; }
              cart = lines.map((l) => ({ ...l })); cartMember = b.member || '';
              saveHeld(readHeld().filter((x) => x.id !== b.id));
              redraw();
            } }, 'ดึงกลับ'),
            h('button', { type: 'button', className: 'danger', 'aria-label': 'ลบบิลที่พัก', onclick: () => { saveHeld(readHeld().filter((x) => x.id !== b.id)); redraw(); } }, 'ลบ')));
      })))];
  }

  // รายการขายของวันนี้ แตะดูรายละเอียดหรือยกเลิก (ถ้ามีสิทธิ์) ใช้ข้อมูลชุดเดียวกับหน้าบันทึก
  function todaySales() {
    const sales = (state.todayTxns || []).filter((t) => t.label === 'ขายสินค้า' || (t.voids && t.base === 'ขายสินค้า'));
    if (!sales.length) return null;
    return h('section', {}, h('h2', {}, 'การขายวันนี้'),
      h('ul', { className: 'list' }, sales.slice(0, 15).map((t) => h('li', {}, h('button', { className: 'row', onclick: () => showTxn(t) },
        h('span', { className: t.voidedBy ? 'void' : '' }, h('b', {}, t.voids ? `ยกเลิก ${t.voids}` : t.no), h('small', {}, `${t.time}${t.payment === 'โอน/พร้อมเพย์' ? ' · โอน' : ''}`)),
        h('span', {}, h('b', {}, t.voids ? '−' + money(t.amount) : money(t.amount))))))));
  }

  /* ---------- สแกนบาร์โค้ดด้วยกล้อง ---------- */

  // กล่องกล้องสร้างครั้งเดียวแล้วใช้ต่อ เพราะวาดหน้าใหม่ทุกครั้งที่ขายเสร็จ ถ้าสร้างใหม่กล้องจะดับต้องกดเปิดซ้ำ
  let scanUI = null; // { box, video, view, status, button, torch, input, handle, ctx }

  function setScanStatus(text, kind = '') {
    if (!scanUI) return;
    scanUI.status.textContent = text;
    scanUI.status.className = 'scan-status ' + kind;
  }

  function stopScan() {
    if (!scanUI || !scanUI.handle) return;
    try { scanUI.handle.stop(); } catch { /* ปิดอยู่แล้ว */ }
    scanUI.handle = null;
    scanUI.view.hidden = true;
    scanUI.torch.hidden = true;
    scanUI.button.textContent = 'เปิดกล้อง';
  }

  // รับรหัสจากกล้อง หรือจากเครื่องสแกนแบบต่อ USB/บลูทูธ (ทำงานเหมือนคีย์บอร์ด) หรือที่พิมพ์เอง
  function scanned(raw) {
    const code = String(raw || '').trim();
    const ctx = scanUI && scanUI.ctx;
    if (!code || !ctx) return;
    const p = ctx.byCode.get(code);
    const fail = (text) => { setScanStatus(text, 'error'); WRBLScan.beep(false); };
    if (!p) return fail(`ไม่พบสินค้าที่มีบาร์โค้ด ${code}`);
    if (!p.active) return fail(`${p.name} ปิดการขายแล้ว`);
    if (p.stock - inCart(p.sku) <= 0) return fail(`${p.name} หมดสต็อกแล้ว`);
    addToCart(p.sku, 1);
    setScanStatus(`เพิ่ม ${p.name} แล้ว (ในตะกร้า ${inCart(p.sku)})`, 'ok');
    WRBLScan.beep(true);
    ctx.draw();
  }

  async function toggleCamera() {
    if (scanUI.handle) { stopScan(); setScanStatus('ปิดกล้องแล้ว'); return; }
    scanUI.button.disabled = true;
    setScanStatus('กำลังเปิดกล้อง...');
    try {
      scanUI.view.hidden = false;
      scanUI.handle = await WRBLScan.start(scanUI.video, scanned, { onError: () => {} });
      scanUI.button.textContent = 'ปิดกล้อง';
      scanUI.torch.hidden = !scanUI.handle.hasTorch;
      setScanStatus('ถือโทรศัพท์ให้บาร์โค้ดอยู่ในกรอบ');
      WRBLScan.beep(true);
    } catch (err) {
      scanUI.view.hidden = true;
      setScanStatus(err.message, 'error');
    } finally { scanUI.button.disabled = false; }
  }

  function buildScanUI() {
    const video = h('video', { className: 'scan-video', playsInline: true, muted: true, 'aria-label': 'ภาพจากกล้อง' });
    const view = h('div', { className: 'scan-view', hidden: true }, video, h('div', { className: 'scan-frame', 'aria-hidden': 'true' }));
    const status = h('p', { className: 'scan-status', 'aria-live': 'polite' }, 'กดเปิดกล้อง แล้วถือโทรศัพท์ให้บาร์โค้ดอยู่ในกรอบ');
    const button = h('button', { type: 'button', className: 'primary', onclick: () => toggleCamera() }, 'เปิดกล้อง');
    let lit = false;
    const torch = h('button', { type: 'button', hidden: true, onclick: async () => { lit = !lit; try { await scanUI.handle.setTorch(lit); torch.textContent = lit ? 'ปิดไฟฉาย' : 'เปิดไฟฉาย'; } catch { lit = !lit; } } }, 'เปิดไฟฉาย');
    const input = h('input', { id: 'scan-manual', inputMode: 'numeric', autocomplete: 'off', placeholder: 'พิมพ์หรือยิงบาร์โค้ดที่นี่', enterKeyHint: 'done',
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); scanned(input.value); input.value = ''; } } });
    const manual = h('div', { className: 'scan-manual' }, field('บาร์โค้ด (เครื่องสแกนต่อ USB ใช้ช่องนี้ได้เลย)', input),
      h('button', { type: 'button', onclick: () => { scanned(input.value); input.value = ''; input.focus(); } }, 'เพิ่มสินค้า'));
    const box = h('section', { className: 'scan-box' }, h('h2', {}, 'สแกนบาร์โค้ด'), view, status, h('div', { className: 'pair' }, button, torch), manual);
    return { box, video, view, status, button, torch, input, handle: null, ctx: null };
  }

  // สแกนครั้งเดียวในกล่องข้อความ ใช้กรอกบาร์โค้ดตอนตั้งสินค้า
  function showScanDialog(onCode, onCancel) {
    const video = h('video', { className: 'scan-video', playsInline: true, muted: true });
    const status = h('p', { className: 'scan-status', 'aria-live': 'polite' }, 'กำลังเปิดกล้อง...');
    let handle = null, closed = false;
    const stop = () => { closed = true; if (handle) { try { handle.stop(); } catch { /* ปิดอยู่แล้ว */ } handle = null; } };
    openDialogWith({ back: 'ยกเลิก', onBack: () => { stop(); if (onCancel) onCancel(); else $('dialog').close(); } }, 'สแกนบาร์โค้ด', h('div', { className: 'scan-view' }, video, h('div', { className: 'scan-frame', 'aria-hidden': 'true' })), status);
    $('dialog').addEventListener('close', stop, { once: true });
    WRBLScan.start(video, (code) => { WRBLScan.beep(true); stop(); $('dialog').close(); onCode(code); }).then((started) => {
      if (closed) started.stop(); else { handle = started; status.textContent = 'ถือโทรศัพท์ให้บาร์โค้ดอยู่ในกรอบ'; }
    }).catch((err) => { status.textContent = err.message; status.className = 'scan-status error'; });
  }

  function stockPanel() {
    const canEdit = can('shop.stock');
    return [h('section', {}, h('h2', {}, 'สต็อกคงเหลือ'),
      shop.products.length ? h('ul', { className: 'list' }, shop.products.map((p) => h('li', {}, h(canEdit ? 'button' : 'div', canEdit ? { className: 'row', onclick: () => showStock(p) } : { className: 'row' },
        h('span', { className: p.active ? '' : 'void' }, h('b', {}, p.name), h('small', {}, p.sku + (p.active ? '' : ' · ปิดการขาย'))),
        h('span', {}, h('b', { className: p.stock <= 0 || p.low ? 'error' : '' }, String(p.stock)), h('small', { className: p.low ? 'error' : '' }, p.low ? 'ใกล้หมด' : p.unit))))))
        : emptyState('ยังไม่มีสินค้า'),
      on('reorderList') && h('button', { onclick: showReorder }, 'รายการที่ต้องสั่งซื้อ (พิมพ์ได้)'),
      canEdit && h('p', { className: 'hint' }, 'แตะสินค้าเพื่อรับเข้า นับสต็อก หรือปรับยอด'))];
  }

  function showStock(p) {
    const kind = h('select', { id: 'stock-kind' }, h('option', { value: 'receive' }, 'รับสินค้าเข้า'), h('option', { value: 'count' }, 'นับสต็อกจริง'), h('option', { value: 'adjust' }, 'ปรับยอด (ชำรุด หาย)'));
    const qty = h('input', { id: 'stock-qty', inputMode: 'numeric', autocomplete: 'off', placeholder: '0' });
    const note = h('input', { id: 'stock-note', maxLength: 100, autocomplete: 'off', placeholder: 'เหตุผล (ต้องใส่เมื่อปรับยอด)' });
    const hint = h('p', { className: 'hint' });
    const cost = h('input', { id: 'stock-cost', inputMode: 'decimal', autocomplete: 'off', placeholder: 'เช่น 120 ไม่ใส่ก็ได้' });
    const costField = field('จ่ายเงินซื้อรอบนี้ (บาท) หักจากเงินร้านค้า', cost);
    const sync = () => { hint.textContent = { receive: 'ใส่จำนวนที่รับเข้ามา', count: `ใส่จำนวนที่นับได้จริง ระบบคำนวณส่วนต่างจาก ${p.stock} เอง`, adjust: 'ใส่ + เพื่อเพิ่ม หรือ − เพื่อลด เช่น -2' }[kind.value]; };
    const syncAll = () => { sync(); costField.hidden = !(can('txn.expense') && kind.value === 'receive'); };
    kind.addEventListener('change', syncAll);
    syncAll();
    openDialogWith({ back: 'กลับ' }, `${p.name} (มี ${p.stock} ${p.unit})`,
      form([field('ทำอะไร', kind), hint, field('จำนวน', qty), costField, field('เหตุผล', note)], 'บันทึก', async () => {
        if (!/^-?\d+$/.test(qty.value.trim())) throw new Error('กรุณาใส่จำนวนเป็นตัวเลขจำนวนเต็ม');
        const paying = kind.value === 'receive' && cost.value.trim();
        if (paying && !validAmount(cost.value)) throw new Error('กรุณาใส่ค่าซื้อเป็นตัวเลข');
        await call('saveStock', { items: [{ sku: p.sku, kind: kind.value, qty: Number(qty.value.trim()), note: note.value, ...(paying ? { cost: cleanAmount(cost.value) } : {}) }] });
        $('dialog').close();
        toast('บันทึกสต็อกแล้ว');
        shop = null;
        await reload(); // รับสินค้าพร้อมจ่ายเงินทำให้เงินร้านค้าเปลี่ยน ต้องโหลดยอดใหม่ด้วย
      }));
  }

  function productsPanel() {
    const canEdit = can('shop.products');
    return [h('section', {}, h('h2', {}, `สินค้า ${shop.products.length} รายการ`),
      canEdit && h('button', { onclick: () => showProduct(null) }, '+ เพิ่มสินค้า'),
      shop.products.length ? h('ul', { className: 'list' }, shop.products.map((p) => h('li', {}, h(canEdit ? 'button' : 'div', canEdit ? { className: 'row', onclick: () => showProduct(p) } : { className: 'row' },
        h('span', { className: p.active ? '' : 'void' }, h('b', {}, p.name), h('small', {}, p.sku + (p.barcode ? ` · บาร์โค้ด ${p.barcode}` : '') + (p.active ? '' : ' · ปิดการขาย'))),
        h('span', {}, h('b', {}, baht(priceOf(p))), h('small', {}, p.unit + (p.cost ? ` · ต้นทุน ${money(Math.round(p.cost * 100))}` : '')))))))
        : emptyState('ยังไม่มีสินค้า', canEdit && 'เพิ่มสินค้าชิ้นแรก', () => showProduct(null)))];
  }

  // draftProduct คือค่าที่พิมพ์ไว้ก่อนไปสแกน (กล่องสแกนใช้กล่องข้อความเดียวกัน จึงต้องวาดฟอร์มใหม่หลังสแกนเสร็จ)
  function showProduct(p, draftProduct = null) {
    const pick = (key, fallback) => (draftProduct ? draftProduct[key] : fallback);
    const sku = h('input', { id: 'product-sku', maxLength: 32, autocomplete: 'off', value: pick('sku', p ? p.sku : ''), disabled: Boolean(p), placeholder: 'เช่น PEN01' });
    const name = h('input', { id: 'product-name', maxLength: 60, autocomplete: 'off', value: pick('name', p ? p.name : ''), placeholder: 'เช่น ปากกาลูกลื่น' });
    const price = h('input', { id: 'product-price', inputMode: 'decimal', autocomplete: 'off', value: pick('price', p ? String(p.price) : ''), placeholder: '0' });
    const unit = h('input', { id: 'product-unit', maxLength: 10, autocomplete: 'off', value: pick('unit', p ? p.unit : 'ชิ้น') });
    const barcode = h('input', { id: 'product-barcode', inputMode: 'numeric', autocomplete: 'off', maxLength: 40, value: (draftProduct ? draftProduct.barcode : p ? p.barcode : '') || '', placeholder: 'ไม่ใส่ก็ได้' });
    const reorder = h('input', { id: 'product-reorder', inputMode: 'numeric', autocomplete: 'off', value: pick('reorder', p ? String(p.reorder || 0) : '0'), placeholder: '0' });
    const showCost = on('profit') && can('shop.products');
    const cost = h('input', { id: 'product-cost', inputMode: 'decimal', autocomplete: 'off', value: pick('cost', p && p.cost ? String(p.cost) : ''), placeholder: 'ไม่ระบุ' });
    const typed = (code) => ({ sku: sku.value, name: name.value, price: price.value, unit: unit.value, reorder: reorder.value, barcode: code, cost: cost.value });
    const scanFill = h('button', { type: 'button', onclick: () => showScanDialog((code) => showProduct(p, typed(code)), () => showProduct(p, typed(barcode.value))) }, 'สแกนเพื่อกรอกบาร์โค้ด');
    const active = h('select', { id: 'product-active' }, h('option', { value: 'on' }, 'ขายอยู่'), h('option', { value: 'off' }, 'ปิดการขาย'));
    active.value = !p || p.active ? 'on' : 'off';
    openDialogWith({ back: 'กลับ' }, p ? p.name : 'เพิ่มสินค้า',
      form([field('รหัสสินค้า', sku), field('ชื่อสินค้า', name), field('ราคา (บาท)', price), field('หน่วย', unit), ...(showCost ? [field('ต้นทุนต่อหน่วย (บาท) ใช้คำนวณกำไรโดยประมาณ', cost)] : []), field('บาร์โค้ด (สำหรับสแกนตอนขาย)', barcode), scanFill, field('เตือนเมื่อเหลือไม่เกิน (0 = ไม่เตือน)', reorder), p && field('สถานะ', active)], 'บันทึก', async () => {
        if (barcode.value.trim() && !/^[A-Za-z0-9._-]{3,40}$/.test(barcode.value.trim())) throw new Error('บาร์โค้ดต้องเป็นตัวอักษรอังกฤษหรือตัวเลข 3-40 ตัว');
        if (!validAmount(price.value)) throw new Error('กรุณาใส่ราคาเป็นตัวเลข');
        if (!/^\d+$/.test(reorder.value.trim() || '0')) throw new Error('จำนวนที่เตือนต้องเป็นตัวเลขจำนวนเต็ม');
        if (showCost && cost.value.trim() && !validAmount(cost.value)) throw new Error('ต้นทุนต้องเป็นตัวเลข');
        await call('saveProducts', { products: [{ sku: sku.value.trim(), name: name.value, price: cleanAmount(price.value), unit: unit.value, active: active.value === 'on', reorder: Number(reorder.value.trim() || '0'),
          // ส่งบาร์โค้ดเมื่อมีการเปลี่ยนเท่านั้น ไม่เช่นนั้นการแก้ราคาธรรมดาจะติดเงื่อนไขรุ่นของ Apps Script
          ...(barcode.value.trim() !== (p ? p.barcode || '' : '') ? { barcode: barcode.value.trim() } : {}) }] });
        if (showCost && cost.value.trim() !== (p && p.cost ? String(p.cost) : '')) await call('setCost', { sku: sku.value.trim(), cost: cleanAmount(cost.value) });
        $('dialog').close();
        toast('บันทึกสินค้าแล้ว');
        shopChanged();
      }));
  }

  /* ---------- เริ่ม ---------- */

  function showLoadFailed(message, retry) {
    showSignedOut(retryBox(message, retry), h('button', { className: 'link', onclick: () => { saveToken(''); showLogin(); } }, 'เข้าสู่ระบบใหม่'));
  }

  // แตะนอกกล่องเพื่อปิด
  $('dialog').addEventListener('click', (e) => { if (e.target === $('dialog')) $('dialog').close(); });

  if (!config.apiUrl && !config.send) {
    showSignedOut(h('section', {}, h('h2', {}, 'ยังไม่ได้เชื่อม Google Sheets'),
      h('p', {}, 'ทำตามขั้นตอนในไฟล์ README.md แล้ววางลิงก์ Apps Script ในไฟล์ config.js')));
  } else if (token) {
    const start = () => {
      showSignedOut(skeleton(5));
      refresh().catch((err) => { if (token) showLoadFailed(err.message, start); });
    };
    start();
  } else {
    showLogin();
  }
}
