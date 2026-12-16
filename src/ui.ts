// ============================================================================
// UI helpers — SweetAlert2 ปรับธีมเข้ากับระบบ (น้ำเงิน 1B365D)
// ใช้แทน window.alert / confirm / prompt และ toast
// ============================================================================
import Swal from 'sweetalert2';

const NAVY = '#1B365D';
const RED = '#C00000';

// instance หลัก: ปุ่มโค้งมน สีเข้าธีม ฟอนต์เดียวกับแอป
const Themed = Swal.mixin({
  buttonsStyling: true,
  confirmButtonColor: NAVY,
  cancelButtonColor: '#9ca3af',
  reverseButtons: true,
  customClass: {
    popup: 'rounded-2xl',
    title: 'text-natural-brand',
    confirmButton: 'rounded-full px-5 py-2 text-sm font-semibold',
    cancelButton: 'rounded-full px-5 py-2 text-sm font-semibold',
  },
});

const DELETE_PASSWORD = '1234';

// ยืนยันการลบ + กรอกรหัสผ่าน (กันเผลอกด)
export async function confirmDelete(itemLabel?: string): Promise<boolean> {
  const res = await Themed.fire({
    title: 'ยืนยันการลบ',
    html: itemLabel
      ? `ต้องการลบ <b>"${escapeHtml(itemLabel)}"</b> หรือไม่?<br><span style="font-size:12px;color:${RED}">ลบแล้วกู้คืนไม่ได้</span>`
      : `กรอกรหัสผ่านเพื่อยืนยันการลบ<br><span style="font-size:12px;color:${RED}">ลบแล้วกู้คืนไม่ได้</span>`,
    icon: 'warning',
    iconColor: RED,
    input: 'password',
    inputPlaceholder: 'รหัสผ่าน',
    inputAttributes: { autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off' },
    showCancelButton: true,
    confirmButtonText: '🗑 ลบ',
    confirmButtonColor: RED,
    cancelButtonText: 'ยกเลิก',
    focusCancel: true,
    inputValidator: (v) => (v === DELETE_PASSWORD ? undefined : 'รหัสผ่านไม่ถูกต้อง'),
  });
  return res.isConfirmed;
}

// ยืนยันด้วยรหัสผ่าน (สำหรับการแก้ไข) — คืน true ถ้ารหัสถูก
export async function confirmPassword(actionLabel = 'แก้ไข'): Promise<boolean> {
  const res = await Themed.fire({
    title: `ยืนยันการ${actionLabel}`,
    html: `กรอกรหัสผ่านเพื่อ${actionLabel}`,
    icon: 'warning',
    iconColor: NAVY,
    input: 'password',
    inputPlaceholder: 'รหัสผ่าน',
    inputAttributes: { autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off' },
    showCancelButton: true,
    confirmButtonText: `✎ ${actionLabel}`,
    cancelButtonText: 'ยกเลิก',
    inputValidator: (v) => (v === DELETE_PASSWORD ? undefined : 'รหัสผ่านไม่ถูกต้อง'),
  });
  return res.isConfirmed;
}

// ยืนยันทั่วไป (ใช่/ไม่ใช่) — คืน true ถ้ากดยืนยัน
export async function confirmAction(opts: {
  title: string; text?: string; html?: string; confirmText?: string; danger?: boolean;
}): Promise<boolean> {
  const res = await Themed.fire({
    title: opts.title,
    text: opts.text,
    html: opts.html,
    icon: 'question',
    showCancelButton: true,
    confirmButtonText: opts.confirmText || 'ยืนยัน',
    confirmButtonColor: opts.danger ? RED : NAVY,
    cancelButtonText: 'ยกเลิก',
  });
  return res.isConfirmed;
}

// เลือกชื่ออำเภอที่ถูก เมื่อชื่อที่พิมพ์น่าจะสะกดผิด (r51) — ต้องเลือกครบทุกชื่อ ไม่มีค่าเริ่มต้น
//   คืน { key: ชื่อที่ถูก } · '' = ยืนยันว่าใช้ชื่อตามที่พิมพ์ · null = ยกเลิก
export async function pickDistrictNames(issues: { key: string; province: string; name: string; suggest: string[] }[]): Promise<Record<string, string> | null> {
  const css = 'width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:10px;padding:8px 10px;font-size:14px;font-family:inherit;margin-top:4px;background:#fff';
  const res = await Themed.fire({
    title: 'ชื่ออำเภอน่าจะสะกดผิด',
    html: `<div style="text-align:left;font-size:13px">
      <div style="color:#64748b">ถ้าชื่อผิด ใบจริงจะไม่ได้ราคานี้ แต่ไปได้ราคาเก่าแทน — เลือกชื่อที่ถูกก่อนบันทึก</div>
      <div style="max-height:320px;overflow:auto">${issues.map((x, i) => `
        <label for="dn-${i}" style="display:block;margin-top:12px;font-weight:700">พิมพ์มาว่า <span style="color:#C00000">"${escapeHtml(x.name)}"</span> จ.${escapeHtml(x.province)}</label>
        <select id="dn-${i}" style="${css}">
          <option value="?">— เลือกชื่อที่ถูก —</option>
          ${x.suggest.map((n, j) => `<option value="${j}">แก้เป็น "${escapeHtml(n)}" (มีในใบจริง)</option>`).join('')}
          <option value="keep">ใช้ "${escapeHtml(x.name)}" ตามที่พิมพ์ (ตรวจแล้วว่าถูก)</option>
        </select>`).join('')}</div>
    </div>`,
    icon: 'warning', showCancelButton: true, confirmButtonText: 'ใช้ชื่อที่เลือก', cancelButtonText: 'ยกเลิก', focusConfirm: false,
    preConfirm: () => {
      const el = Swal.getPopup()!;
      const out: Record<string, string> = {};
      for (let i = 0; i < issues.length; i++) {
        const v = el.querySelector<HTMLSelectElement>(`#dn-${i}`)?.value ?? '?';
        if (v === '?') { Swal.showValidationMessage(`ยังไม่ได้เลือกชื่อของ "${issues[i].name}"`); return false; }
        out[issues[i].key] = v === 'keep' ? '' : issues[i].suggest[Number(v)];
      }
      return out;
    },
  });
  return res.isConfirmed && res.value ? (res.value as Record<string, string>) : null;
}

// แจ้งเตือนแบบ toast มุมจอ
export function notify(type: 'success' | 'error' | 'warning' | 'info', message: string) {
  Swal.fire({
    toast: true,
    position: 'top-end',
    icon: type,
    title: message,
    showConfirmButton: false,
    timer: 3500,
    timerProgressBar: true,
    customClass: { popup: 'rounded-xl' },
  });
}

// กล่องข้อความสั้น (แทน window.alert)
export function alertBox(title: string, text?: string, icon: 'success' | 'error' | 'warning' | 'info' = 'info') {
  Themed.fire({ title, text, icon, confirmButtonText: 'ตกลง' });
}

// กล่องกรอก "หมายเหตุพิมพ์มือ" + ชื่อผู้ใส่ (บังคับทั้งคู่) — เจ้าของสั่ง 9 ต.ค.69
//   withText=false = ใช้ตอนยกเลิกหมายเหตุ (ขอแค่ชื่อ) · จำชื่อล่าสุดไว้ในเครื่อง (แก้ได้ทุกครั้ง)
//   ใส่ค่าใน input ผ่าน DOM (ไม่ต่อ string ลง html) กันอักขระพิเศษในชื่อ/ข้อความทำ html พัง
const NOTE_NAME_KEY = 'neosiam.noteAuthor';
export async function promptNote(opts: { title: string; subtitle?: string; withText?: boolean; confirmText?: string; danger?: boolean; byLabel?: string; hint?: string }): Promise<{ text: string; by: string } | null> {
  const withText = opts.withText !== false;
  let remembered = '';
  try { remembered = localStorage.getItem(NOTE_NAME_KEY) || ''; } catch { /* บางเบราว์เซอร์ปิด storage */ }
  const inputCss = 'width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:10px;padding:8px 10px;font-size:14px;font-family:inherit;margin-top:4px';
  const res = await Themed.fire({
    title: opts.title,
    html: `<div style="text-align:left;font-size:13px">
      ${opts.subtitle ? `<div style="color:#64748b;margin-bottom:8px">${escapeHtml(opts.subtitle)}</div>` : ''}
      ${withText ? `<label for="nt-text" style="font-weight:600">หมายเหตุ <span style="color:#C00000">*</span></label>
      <textarea id="nt-text" rows="3" maxlength="300" placeholder="เช่น รถเสียกลางทาง เปลี่ยนคันส่งต่อ" style="${inputCss};resize:vertical"></textarea>` : ''}
      <label for="nt-by" style="font-weight:600;display:block;margin-top:10px">${escapeHtml(opts.byLabel || `ชื่อผู้${withText ? 'ใส่หมายเหตุ' : 'ยกเลิก'}`)} <span style="color:#C00000">*</span></label>
      <input id="nt-by" maxlength="60" placeholder="พิมพ์ชื่อของคุณ" autocomplete="off" style="${inputCss}" />
      <div style="color:#94a3b8;font-size:11px;margin-top:6px">${opts.hint ? escapeHtml(opts.hint) : `ระบบบันทึกชื่อ วันเวลา และบัญชีที่ล็อกอินอยู่ ${withText ? 'แก้ข้อความทีหลังไม่ได้ ทำได้แค่ยกเลิก' : 'หมายเหตุที่ยกเลิกยังอยู่ในประวัติ'}`}</div>
    </div>`,
    showCancelButton: true, confirmButtonText: opts.confirmText || 'บันทึก', cancelButtonText: 'ปิด',
    confirmButtonColor: opts.danger ? RED : NAVY, focusConfirm: false,
    didOpen: (el) => {
      const by = el.querySelector<HTMLInputElement>('#nt-by'); if (by) by.value = remembered;
      (el.querySelector<HTMLElement>(withText ? '#nt-text' : '#nt-by'))?.focus();
    },
    preConfirm: () => {
      const el = Swal.getPopup()!;
      const text = withText ? (el.querySelector<HTMLTextAreaElement>('#nt-text')?.value || '').replace(/\s+/g, ' ').trim() : '';
      const by = (el.querySelector<HTMLInputElement>('#nt-by')?.value || '').replace(/\s+/g, ' ').trim();
      if (withText && !text) { Swal.showValidationMessage('พิมพ์ข้อความหมายเหตุก่อน'); return false; }
      if (by.length < 2) { Swal.showValidationMessage('ต้องใส่ชื่อ (อย่างน้อย 2 ตัวอักษร)'); return false; }
      return { text, by };
    },
  });
  if (!res.isConfirmed || !res.value) return null;
  try { localStorage.setItem(NOTE_NAME_KEY, res.value.by); } catch { /* ไม่เป็นไร */ }
  return res.value as { text: string; by: string };
}

// กล่องแก้เลขบัญชีคนขับ (ใบปะ) — HQ/admin เท่านั้น (server ตัดสินสิทธิ์) · บังคับชื่อผู้แก้ · โชว์ประวัติ
export async function promptBank(opts: {
  title: string; subtitle?: string; accountNo: string; note: string; history: string[]; validate: (s: string) => string;
}): Promise<{ accountNo: string; note: string; by: string } | null> {
  let remembered = '';
  try { remembered = localStorage.getItem(NOTE_NAME_KEY) || ''; } catch { /* บางเบราว์เซอร์ปิด storage */ }
  const css = 'width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:10px;padding:8px 10px;font-size:14px;font-family:inherit;margin-top:4px';
  const label = 'font-weight:600;display:block;margin-top:10px';
  const res = await Themed.fire({
    title: opts.title,
    html: `<div style="text-align:left;font-size:13px">
      ${opts.subtitle ? `<div style="color:#64748b">${escapeHtml(opts.subtitle)}</div>` : ''}
      <label for="bk-no" style="${label}">เลขบัญชี (10 หรือ 12 หลัก · ลบให้ว่าง = เอาเลขออก)</label>
      <input id="bk-no" inputmode="numeric" maxlength="24" autocomplete="off" style="${css}" />
      <label for="bk-note" style="${label}">หมายเหตุท้ายแถวใบปะ (ถ้ามี)</label>
      <input id="bk-note" maxlength="200" autocomplete="off" placeholder="เช่น โอนเป็นคุณ..." style="${css}" />
      <label for="bk-by" style="${label}">ชื่อผู้แก้ <span style="color:#C00000">*</span></label>
      <input id="bk-by" maxlength="60" autocomplete="off" placeholder="พิมพ์ชื่อของคุณ" style="${css}" />
      ${opts.history.length ? `<div style="${label}">ประวัติการแก้</div><ul style="margin:4px 0 0;padding-left:18px;max-height:130px;overflow:auto;font-size:11px;color:#64748b">${opts.history.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}</ul>` : ''}
    </div>`,
    showCancelButton: true, confirmButtonText: 'บันทึก', cancelButtonText: 'ปิด', focusConfirm: false,
    didOpen: (el) => {
      const set = (id: string, v: string) => { const i = el.querySelector<HTMLInputElement>(id); if (i) i.value = v; };
      set('#bk-no', opts.accountNo); set('#bk-note', opts.note); set('#bk-by', remembered);
      el.querySelector<HTMLElement>('#bk-no')?.focus();
    },
    preConfirm: () => {
      const el = Swal.getPopup()!;
      const get = (id: string) => (el.querySelector<HTMLInputElement>(id)?.value || '').replace(/\s+/g, ' ').trim();
      const accountNo = get('#bk-no'), note = get('#bk-note'), by = get('#bk-by');
      const err = opts.validate(accountNo);
      if (err) { Swal.showValidationMessage(err); return false; }
      if (by.length < 2) { Swal.showValidationMessage('ต้องใส่ชื่อผู้แก้ (อย่างน้อย 2 ตัวอักษร)'); return false; }
      return { accountNo, note, by };
    },
  });
  if (!res.isConfirmed || !res.value) return null;
  try { localStorage.setItem(NOTE_NAME_KEY, res.value.by); } catch { /* ไม่เป็นไร */ }
  return res.value as { accountNo: string; note: string; by: string };
}

// กล่องรายงานแบบมีระดับ (ok/info/warn/error) — ใช้กับสรุปการนำเข้า
//   เดิม alertBox ยัดทุกอย่างเป็นข้อความก้อนเดียว อ่านไม่ออกเมื่อมี 45 รายการ (เจ้าของสั่งจัดรูปแบบ 19 ก.ย.69)
//   แต่ละหัวข้อเป็นการ์ดสีตามระดับ รายการย่อยเป็น bullet เลื่อนดูได้ ไอคอนใหญ่เลือกตามระดับที่แย่ที่สุด
export type ReportLevel = 'ok' | 'info' | 'warn' | 'error';
export interface ReportSection { level: ReportLevel; title: string; items?: string[] }
const LEVEL_STYLE: Record<ReportLevel, { bg: string; border: string; fg: string; badge: string; label: string }> = {
  ok:    { bg: '#ecfdf5', border: '#6ee7b7', fg: '#065f46', badge: '#059669', label: 'สำเร็จ' },
  info:  { bg: '#eff6ff', border: '#93c5fd', fg: '#1e3a8a', badge: '#2563eb', label: 'ข้อมูล' },
  warn:  { bg: '#fffbeb', border: '#fcd34d', fg: '#92400e', badge: '#d97706', label: 'ควรตรวจ' },
  error: { bg: '#fef2f2', border: '#fca5a5', fg: '#991b1b', badge: '#dc2626', label: 'ไม่ได้บันทึก' },
};
const LEVEL_RANK: Record<ReportLevel, number> = { ok: 0, info: 1, warn: 2, error: 3 };
export function reportBox(title: string, sections: ReportSection[]) {
  const worst = sections.reduce<ReportLevel>((w, s) => (LEVEL_RANK[s.level] > LEVEL_RANK[w] ? s.level : w), 'ok');
  const icon = worst === 'error' ? 'error' : worst === 'warn' ? 'warning' : worst === 'ok' ? 'success' : 'info';
  const html = sections.map((s) => {
    const st = LEVEL_STYLE[s.level] || LEVEL_STYLE.info;
    const items = (s.items || []).length
      ? `<ul style="margin:6px 0 0;padding-left:18px;max-height:220px;overflow:auto;font-size:12px;line-height:1.5">${s.items!.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
      : '';
    return `<div style="background:${st.bg};border:1px solid ${st.border};border-left:5px solid ${st.badge};color:${st.fg};border-radius:10px;padding:8px 10px;margin:6px 0;text-align:left">
      <div style="font-weight:600;font-size:13px;display:flex;gap:8px;align-items:flex-start">
        <span style="background:${st.badge};color:#fff;border-radius:999px;padding:1px 8px;font-size:11px;white-space:nowrap">${st.label}</span>
        <span>${escapeHtml(s.title)}${s.items?.length ? ` <span style="opacity:.7;font-weight:400">(${s.items.length})</span>` : ''}</span>
      </div>${items}</div>`;
  }).join('');
  return Themed.fire({ title, icon, html, confirmButtonText: 'ตกลง', width: 720, customClass: { popup: 'rounded-2xl', htmlContainer: 'text-left' } });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
