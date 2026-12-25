'use strict';
{
  const config = window.WRBL;
  const $ = (id) => document.getElementById(id);
  const TYPES = [
    { key: 'deposit', label: 'ฝากเงิน', member: true },
    { key: 'withdraw', label: 'ถอนเงิน', member: true },
    { key: 'buyShare', label: 'ซื้อหุ้น', member: true },
    { key: 'refundShare', label: 'คืนหุ้น', member: true },
    { key: 'income', label: 'รายรับอื่น' },
    { key: 'expense', label: 'รายจ่าย' },
    { key: 'opening', label: 'เงินสดตั้งต้น', admin: true }
  ];
  const TABS = [['record', 'บันทึก'], ['members', 'สมาชิก'], ['close', 'ปิดยอด'], ['report', 'รายงาน']];

  let token = readToken();
  let state = null;
  let tab = 'record';
  let draft = emptyDraft();
  let pending = null;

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
  const signed = (satang) => (satang > 0 ? '+' : '') + money(satang);
  const thaiDate = (iso, options = { day: 'numeric', month: 'short', year: '2-digit' }) =>
    new Date(iso + 'T12:00:00').toLocaleDateString('th-TH', options);
  const isAdmin = () => state.user.role === 'admin';
  const field = (label, input) => h('label', {}, label, input);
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

  function form(children, submitLabel, onSubmit) {
    const error = h('p', { className: 'error', role: 'alert' });
    const button = h('button', { className: 'primary' }, submitLabel);
    return h('form', { noValidate: true, onsubmit: (e) => { e.preventDefault(); if (!button.disabled) busy(button, error, onSubmit); } }, children, error, button);
  }

  function openDialog(title, ...children) {
    const dialog = $('dialog');
    dialog.replaceChildren(h('section', {}, h('h2', {}, title), ...children,
      h('button', { type: 'button', onclick: () => dialog.close() }, 'ปิด')));
    if (!dialog.open) dialog.showModal();
  }

  async function refresh() {
    state = await call('load');
    render();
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
      form([field('ชื่อผู้ใช้', name), field('PIN', pin)], 'เข้าสู่ระบบ', async () => {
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
    $('top').replaceChildren(
      h('div', { className: 'bar' }, h('h1', {}, config.schoolName), h('button', { onclick: showAccount }, m.name)),
      h('div', { className: 'cash' }, `${m.room} · ${m.id}`, h('strong', {}, 'เงินฝาก ' + baht(m.savings)), 'หุ้น ' + baht(m.shares)));
    $('tabs').hidden = true;
    $('main').replaceChildren(h('section', {}, h('h2', {}, 'รายการของฉัน'),
      txnList(state.txns, 'ยังไม่มีรายการ'),
      h('p', { className: 'hint' }, 'ดูได้อย่างเดียว ถ้ายอดไม่ตรงให้แจ้งครู')));
  }

  function render() {
    if (state.user.role === 'member') return renderMember();
    $('top').replaceChildren(
      h('div', { className: 'bar' }, h('h1', {}, config.schoolName),
        h('button', { onclick: showAccount }, state.user.name)),
      h('div', { className: 'cash' }, 'เงินสดที่ควรมีตอนนี้', h('strong', {}, baht(state.cash)),
        thaiDate(state.today, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })));
    $('tabs').hidden = false;
    $('tabs').replaceChildren(...TABS.map(([key, label]) => h('button', {
      onclick: () => { tab = key; render(); scrollTo(0, 0); }, ...(tab === key ? { 'aria-current': 'page' } : {})
    }, label)));
    $('main').replaceChildren(...{ record: recordView, members: membersView, close: closeView, report: reportView }[tab]());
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
    if (state.closed) return [closedNotice(), todaySection()];
    const type = TYPES.find((t) => t.key === draft.type);
    const amount = h('input', { id: 'amount', className: 'money', inputMode: 'decimal', autocomplete: 'off', placeholder: '0', value: draft.amount, oninput: () => { draft.amount = amount.value; } });
    const note = h('input', { id: 'note', maxLength: 100, value: draft.note, autocomplete: 'off', oninput: () => { draft.note = note.value; } });
    return [form([
      h('div', { className: 'types', role: 'group', 'aria-label': 'ประเภทรายการ' },
        TYPES.filter((t) => !t.admin || (isAdmin() && state.cash === 0)).map((t) => h('button', {
          type: 'button', 'aria-pressed': String(t.key === draft.type), onclick: () => { draft.type = t.key; render(); }
        }, t.label))),
      type.member && memberPicker(),
      field('จำนวนเงิน (บาท)', amount),
      h('div', { className: 'quick' }, [10, 20, 50, 100].map((n) => h('button', {
        type: 'button', onclick: () => { amount.value = draft.amount = String(n); }
      }, String(n)))),
      field(type.member || type.admin ? 'หมายเหตุ (ไม่ใส่ก็ได้)' : 'เป็นค่าอะไร', note)
    ], 'ตรวจก่อนบันทึก', async () => confirmTxn(type)), todaySection()];
  }

  function confirmTxn(type) {
    const member = type.member && state.members.find((m) => m.id === draft.memberId);
    if (type.member && !member) throw new Error('กรุณาเลือกสมาชิก');
    if (!validAmount(draft.amount) || !toSatang(draft.amount)) throw new Error('กรุณาใส่จำนวนเงินให้ถูกต้อง');
    if (!type.member && !type.admin && !draft.note.trim()) throw new Error('กรุณาเขียนว่าเป็นค่าอะไร');
    const data = { type: type.key, memberId: member ? member.id : '', amount: cleanAmount(draft.amount), note: draft.note.trim() };
    openDialog(type.label, h('p', { className: 'big' }, baht(toSatang(data.amount))),
      member && h('p', {}, `${member.name} ${member.room}`), data.note && h('p', {}, data.note),
      form([], 'บันทึก', async () => {
        const saved = await call('addTxn', data);
        draft = { ...emptyDraft(), type: type.key };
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
      t.name && `สมาชิก: ${t.name} (${t.memberId})`, t.note && `หมายเหตุ: ${t.note}`,
      t.voids && `ยกเลิกรายการเลขที่ ${t.voids}`, t.voidedBy && `ถูกยกเลิกด้วยเลขที่ ${t.voidedBy}`,
      t.memberId && t.savingsAfter !== undefined && `คงเหลือ: เงินฝาก ${baht(t.savingsAfter)} หุ้น ${baht(t.sharesAfter)}`,
      `${thaiDate(t.date)} เวลา ${t.time} น.`, `ผู้บันทึก: ${t.by}`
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
    const canVoid = isAdmin() && !t.voids && !t.voidedBy && !state.closed;
    const reason = h('input', { id: 'void-reason', maxLength: 100, autocomplete: 'off' });
    openDialog(`${t.label} เลขที่ ${t.no}`, h('p', { className: 'big' }, baht(t.amount)),
      receiptLines(t).map((line) => h('p', {}, line)),
      canVoid && h('details', {}, h('summary', { className: 'danger' }, 'ยกเลิกรายการนี้'),
        form([field('เหตุผล', reason)], 'ยืนยันยกเลิก', async () => {
          const saved = await call('voidTxn', { no: t.no, reason: reason.value });
          showReceipt(saved);
          await reload();
        })));
  }

  function todaySection() {
    return h('section', {}, h('h2', {}, 'รายการวันนี้'), txnList(state.todayTxns, 'ยังไม่มีรายการ'));
  }

  /* ---------- สมาชิก ---------- */

  function membersView() {
    const list = h('ul', { className: 'list' });
    const search = h('input', { id: 'members-search', type: 'search', placeholder: 'พิมพ์ชื่อ ชั้น หรือรหัส', autocomplete: 'off', oninput: update });
    function update() {
      list.replaceChildren(...findMembers(search.value).map((m) => h('li', {}, h('button', { className: 'row', onclick: () => showMember(m) },
        h('span', {}, h('b', {}, m.name), h('small', {}, [m.id, m.room, m.active ? '' : 'ปิดบัญชี'].filter(Boolean).join(' · '))),
        h('span', {}, h('b', {}, money(m.savings)), h('small', {}, 'หุ้น ' + money(m.shares)))))));
    }
    update();
    return [h('section', {}, h('h2', {}, `สมาชิก ${state.members.filter((m) => m.active).length} คน`),
      isAdmin() && h('button', { onclick: showAddMembers }, 'เพิ่มสมาชิก'),
      state.members.length ? field('ค้นหา', search) : h('p', { className: 'hint' }, 'ยังไม่มีสมาชิก'), list)];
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
    const history = h('div', {}, h('p', { className: 'hint' }, 'กำลังโหลดรายการ'));
    const name = h('input', { id: 'edit-name', value: m.name, maxLength: 60 });
    const room = h('input', { id: 'edit-room', value: m.room, maxLength: 20 });
    const status = h('select', { id: 'edit-status' }, h('option', { value: 'on' }, 'ใช้งาน'), h('option', { value: 'off' }, 'ปิดบัญชี'));
    status.value = m.active ? 'on' : 'off';
    openDialog(`${m.name} ${m.room}`,
      h('div', { className: 'pair' }, h('p', {}, 'เงินฝาก', h('br'), h('b', {}, baht(m.savings))), h('p', {}, 'หุ้น', h('br'), h('b', {}, baht(m.shares)))),
      isAdmin() && h('details', {}, h('summary', {}, 'แก้ไขข้อมูล'),
        form([field('ชื่อ', name), field('ชั้น', room), field('สถานะ', status)], 'บันทึก', async () => {
          await call('updateMember', { id: m.id, name: name.value, room: room.value, active: status.value === 'on' });
          $('dialog').close();
          toast('แก้ไขแล้ว');
          await reload();
        })),
      history);
    try {
      const list = await call('memberHistory', { id: m.id });
      history.replaceChildren(list.length ? h('ul', { className: 'list' }, list.map((t) => h('li', { className: 'row' },
        h('span', { className: t.voidedBy ? 'void' : '' }, t.label, h('small', {}, `${thaiDate(t.date)} · ${t.no}`)), h('b', {}, signed(t.cash))))) : h('p', { className: 'hint' }, 'ยังไม่มีรายการ'));
    } catch (err) { history.replaceChildren(h('p', { className: 'error' }, err.message)); }
  }

  /* ---------- ปิดยอด ---------- */

  function closedNotice() {
    const error = h('p', { className: 'error' });
    return h('section', {}, h('h2', {}, 'วันนี้ปิดยอดแล้ว'),
      h('p', {}, `นับเงินได้ ${baht(state.closed.counted)} ${state.closed.diff ? 'ผลต่าง ' + signed(state.closed.diff) + ' บาท' : 'ตรงกับระบบ'}`),
      isAdmin() ? h('button', { onclick: (e) => busy(e.currentTarget, error, async () => { await call('reopenDay'); await refresh(); }) }, 'เปิดวันอีกครั้ง')
        : h('p', { className: 'hint' }, 'ถ้าต้องแก้ไข ให้ครูผู้ดูแลเปิดวันอีกครั้ง'), error);
  }

  function closeView() {
    const counted = h('input', { id: 'counted', className: 'money', inputMode: 'decimal', autocomplete: 'off', placeholder: '0', oninput: compare });
    const note = h('input', { id: 'close-note', maxLength: 100, autocomplete: 'off' });
    const result = h('p', { 'aria-live': 'polite' });
    const noteField = field('สาเหตุที่เงินไม่ตรง', note);
    noteField.hidden = true;
    function compare() {
      const valid = validAmount(counted.value);
      const diff = valid ? toSatang(counted.value) - state.cash : 0;
      noteField.hidden = !diff;
      result.className = diff ? 'error' : 'total';
      result.textContent = !valid ? '' : diff ? `เงิน${diff > 0 ? 'เกิน' : 'ขาด'} ${baht(Math.abs(diff))}` : 'เงินตรงพอดี';
    }
    return [
      state.closed ? closedNotice() : h('section', {}, h('h2', {}, 'นับเงินก่อนเลิกงาน'),
        form([field('เงินสดที่นับได้จริง (บาท)', counted), result, noteField], 'ปิดยอดวันนี้', async () => {
          await call('closeDay', { counted: counted.value, note: note.value });
          toast('ปิดยอดแล้ว');
          await reload();
        })),
      h('section', {}, h('h2', {}, 'ปิดยอดที่ผ่านมา'), closingList(state.closings))
    ];
  }

  function closingList(list) {
    if (!list.length) return h('p', { className: 'hint' }, 'ยังไม่มีการปิดยอด');
    return h('ul', { className: 'list' }, list.map((c) => h('li', { className: 'row' },
      h('span', {}, h('b', {}, thaiDate(c.date)), h('small', {}, [c.by, c.closed ? '' : 'เปิดใหม่ภายหลัง', c.note].filter(Boolean).join(' · '))),
      h('span', {}, money(c.counted), h('small', { className: c.diff ? 'error' : '' }, c.diff ? signed(c.diff) : 'ตรง')))));
  }

  /* ---------- รายงาน ---------- */

  function reportView() {
    const month = h('input', { id: 'report-month', type: 'month', value: state.today.slice(0, 7), max: state.today.slice(0, 7), onchange: loadReport });
    const out = h('div');
    let latest = 0;
    async function loadReport() {
      const turn = ++latest;
      out.replaceChildren(h('p', { className: 'hint' }, 'กำลังรวมยอด'));
      let content;
      try { content = reportSection(await call('report', { month: month.value })); } catch (err) { content = h('p', { className: 'error' }, err.message); }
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
        r.totals.filter((t) => t.cash || t.key !== 'opening').map((t) => line(t.label, signed(t.cash))),
        line('เงินสดสิ้นเดือน', baht(r.cashAfter), true)),
      h('ul', { className: 'list' }, line('รายรับหักรายจ่าย', baht(r.net), true),
        line('เงินฝากของสมาชิกทั้งหมด', baht(r.savings)), line('หุ้นทั้งหมด', baht(r.shares)), line('จำนวนรายการ', String(r.count))),
      h('h2', {}, 'การปิดยอด'), closingList(r.closings),
      !config.send && h('button', { className: 'noprint', onclick: () => print() }, 'พิมพ์รายงาน'));
  }

  /* ---------- บัญชีผู้ใช้ ---------- */

  function showAccount() {
    openDialog(state.user.name, h('p', {}, { admin: 'ครูผู้ดูแล', member: 'สมาชิก' }[state.user.role] || 'เจ้าหน้าที่'),
      isAdmin() && h('button', { onclick: showUsers }, 'จัดการผู้ใช้'),
      h('button', { onclick: async () => {
        call('logout').catch(() => {});
        saveToken(''); state = null; draft = emptyDraft(); tab = 'record';
        $('dialog').close();
        showLogin();
      } }, 'ออกจากระบบ'));
  }

  async function showUsers() {
    const list = h('ul', { className: 'list' }, h('li', { className: 'hint' }, 'กำลังโหลด'));
    const error = h('p', { className: 'error' });
    const name = h('input', { id: 'user-name', autocomplete: 'off', maxLength: 30 });
    const pin = pinInput('user-pin', 'new-password');
    const role = h('select', { id: 'user-role' }, h('option', { value: 'staff' }, 'เจ้าหน้าที่ บันทึกและปิดยอด'), h('option', { value: 'admin' }, 'ครูผู้ดูแล ทำได้ทุกอย่าง'));
    const draw = (users) => list.replaceChildren(...users.map((u) => h('li', { className: 'row' },
      h('span', {}, h('b', {}, u.name), h('small', {}, { admin: 'ครูผู้ดูแล', member: 'สมาชิก' }[u.role] || 'เจ้าหน้าที่')),
      u.name === state.user.name ? h('span', { className: 'hint' }, 'คุณ') : h('button', { className: 'link danger', onclick: (e) => {
        const button = e.currentTarget;
        if (button.textContent === 'ลบ') { button.textContent = 'ยืนยันลบ'; return; }
        busy(button, error, async () => draw(await call('deleteUser', { name: u.name })));
      } }, 'ลบ'))));
    const who = h('select', { id: 'login-member' }, state.members.filter((m) => m.active).map((m) => h('option', { value: m.id }, `${m.name} ${m.room} (${m.id})`)));
    const memberPin = pinInput('login-member-pin', 'new-password');
    const memberForm = [h('h2', {}, 'บัญชีสมาชิก (ดูยอดตัวเอง)'),
      form([field('สมาชิก', who), field('PIN ตัวเลข 6 หลักขึ้นไป', memberPin), h('p', { className: 'hint' }, 'ชื่อผู้ใช้ของสมาชิกคือรหัสสมาชิก เช่น M001')], 'ตั้งบัญชีสมาชิก', async () => {
        draw(await call('saveMemberLogin', { id: who.value, pin: memberPin.value }));
        memberPin.value = '';
        toast('ตั้งบัญชีสมาชิกแล้ว');
      })];
    openDialog('ผู้ใช้', list, error, h('h2', {}, 'เพิ่ม หรือตั้ง PIN ใหม่'),
      form([field('ชื่อผู้ใช้', name), field('PIN ตัวเลข 6 หลักขึ้นไป', pin), field('สิทธิ์', role)], 'บันทึกผู้ใช้', async () => {
        const self = name.value.trim() === state.user.name;
        draw(await call('saveUser', { name: name.value, pin: pin.value, role: role.value }));
        name.value = pin.value = '';
        toast(self ? 'เปลี่ยน PIN แล้ว กรุณาเข้าสู่ระบบใหม่' : 'บันทึกผู้ใช้แล้ว');
      }), ...memberForm);
    try { draw(await call('listUsers')); } catch (err) { error.textContent = err.message; }
  }

  /* ---------- เริ่ม ---------- */

  if (!config.apiUrl && !config.send) {
    showSignedOut(h('section', {}, h('h2', {}, 'ยังไม่ได้เชื่อม Google Sheets'),
      h('p', {}, 'ทำตามขั้นตอนในไฟล์ README.md แล้ววางลิงก์ Apps Script ในไฟล์ config.js')));
  } else if (token) {
    refresh().catch((err) => { if (token) showLogin(err.message); });
  } else {
    showLogin();
  }
}
