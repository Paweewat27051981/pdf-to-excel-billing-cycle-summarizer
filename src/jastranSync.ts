// ===========================================================================
// เทียบ "ใบที่บันทึกแล้ว" กับ "ใบล่าสุดในจัสทราน" แล้วรวมจำนวนให้ตรงจัสทราน
// (เจ้าของสั่ง 12 ธ.ค.69: จัสทรานแก้จำนวน -> ยอดสินค้าและยอดเงินในระบบต้องปรับตาม)
//
// ไฟล์นี้เทียบ/รวม "จำนวน" อย่างเดียว ไม่คิดเงิน — การคิดเงินและกฎหาร 3 อยู่ใน calc.ts เหมือนเดิม
// ===========================================================================
import type { ExtractedReceipt, ExtractedReceiptItem, TripDocument, TripReceipt } from './types.js';

const s = (v: any) => String(v ?? '').trim();
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v: any) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
export const qtyOf = (items: any[] | undefined) => r2((items || []).reduce((a, it) => a + num(it?.quantity), 0));
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

// ลายเซ็นรายการสินค้า (ชื่อ+จำนวน ไม่สนลำดับ) — บรรทัดจำนวน 0 ไม่นับ
const itemSig = (items: any[] | undefined) =>
  (items || []).filter((it) => Math.abs(num(it?.quantity)) > 0.004)
    .map((it) => `${s(it?.productName).replace(/\s+/g, ' ')}|${r2(num(it?.quantity))}`).sort().join('\n');

// ลายเซ็นจำนวนของทั้งใบในจัสทราน — เท่าเดิม = จัสทรานไม่ได้แก้อะไรเรื่องจำนวนเลย
export const jastranSigText = (jd: any) =>
  (jd?.receipts || []).map((r: any) => `${s(r?.receiptNo)}\n${itemSig(r?.items)}`).sort().join('\n\n');

// ปลายทางเดียวกันไหม (ตัดคำนำหน้า/ช่องว่าง) — เทียบทั้งปลายทางที่ใช้ และปลายทางเดิมก่อนถูกกฎแก้
const place = (v: any) => s(v).replace(/^(อำเภอ|จังหวัด|เขต|อ\.|จ\.)/, '').replace(/\s+/g, '');
const sameDest = (old: TripReceipt, j: any) => {
  const want = `${place(j?.districtRaw)}|${place(j?.provinceRaw)}`;
  return [[old.districtRaw, old.provinceRaw], [old.origDistrict, old.origProvince]].some(([d, p]) => `${place(d)}|${place(p)}` === want);
};

export interface QtyDiff {
  savedQty: number; nowQty: number;          // ยอดรวมทั้งใบ ก่อน -> หลัง
  savedCount: number; nowCount: number;      // จำนวนใบรับ ก่อน -> หลัง
  added: number; removed: number;            // ใบรับที่เพิ่ม / ถูกนำออก
  changed: { receiptNo: string; from: number; to: number }[]; // ใบรับเดิมที่จำนวน/รายการเปลี่ยน
}
export interface MergeResult {
  diff: QtyDiff | null;                      // null = ตรงกับจัสทรานแล้ว
  receipts: ExtractedReceipt[];              // ใบรับชุดใหม่ พร้อมส่งให้ตัวคิดเงิน
  skippedSuspects: string[];                 // ใบรับที่ไม่เติมให้ เพราะเข้าข่ายบิลซ้ำ/นอกพื้นที่
  retypeBox: string[];                       // ใบรับที่ทีมเคยกรอกกล่องเอง แต่จัสทรานเปลี่ยนจำนวนแล้ว -> ต้องให้คนกรอกใหม่
  destMoved: string[];                       // ใบรับที่จำนวนเปลี่ยน และปลายทางในจัสทรานไม่ตรงกับที่บันทึก -> ราคาอาจผิดปลายทาง ให้คนตรวจ
}

// ใบรับที่บันทึกแล้ว -> รูปแบบที่ตัวคิดเงินรับ (ชุดฟิลด์เดียวกับ recalculate)
export const savedToExtracted = (r: TripReceipt): ExtractedReceipt => ({
  receiptNo: r.receiptNo, receiverName: r.receiverName, senderName: r.senderName,
  items: r.items, provinceRaw: r.provinceRaw, districtRaw: r.districtRaw,
  manualBoxQty: r.manualBoxQty ?? undefined,
} as ExtractedReceipt);

const cleanItems = (items: any[] | undefined): ExtractedReceiptItem[] =>
  (items || []).map((it) => ({ productName: s(it?.productName), quantity: num(it?.quantity), unit: s(it?.unit) } as ExtractedReceiptItem));

export function mergeFromJastran(
  trip: Pick<TripDocument, 'receipts' | 'fileName'>,
  jd: any,
  isSuspect: (r: any) => boolean = () => false,
): MergeResult {
  const saved = trip.receipts || [];
  // แถวว่าง (ไม่มีทั้งเลขและของ) ไม่นับเป็นจุดส่ง · ไม่มีเลขแต่มีของ = จุดจริง ห้ามทิ้ง (เคสจริง JB0226014544)
  const isBlank = (r: any) => !s(r?.receiptNo) && same(qtyOf(r?.items), 0);
  const now: any[] = (jd?.receipts || []).filter((r: any) => !isBlank(r));
  // ใบที่มาจากจัสทราน ชื่อสินค้าตรงต้นทางเป๊ะ -> เทียบถึงระดับรายการได้
  // ใบที่นำเข้าจาก Excel/PDF ชื่ออาจสะกดต่าง -> เทียบแค่ยอดรวมต่อใบรับ (กันปรับโดยไม่จำเป็น)
  const strict = /^จัสทราน /.test(s(trip.fileName));

  // 1) จับคู่ด้วยเลขใบรับ (เลขเดียวกันมีได้หลายแถว -> จับตามลำดับ)
  const pool = new Map<string, TripReceipt[]>();
  for (const r of saved) { const k = s(r.receiptNo); if (!pool.has(k)) pool.set(k, []); pool.get(k)!.push(r); }
  const pair = new Map<any, TripReceipt>();
  for (const j of now) { const q = pool.get(s(j.receiptNo)); if (q?.length) pair.set(j, q.shift()!); }
  // 2) จุดเดียวกันมีได้ 2 ชื่อ (บิลแบ่ง *B…/1 กับเลขบิล E…) -> ที่เหลือจับคู่ด้วย ปลายทางเดียวกัน + จำนวนเท่ากัน
  //    ห้ามใช้จำนวนอย่างเดียว: จุดถูกสลับเป็นคนละอำเภอแต่จำนวนเท่ากัน จะคิดราคาปลายทางเก่า (เคสจริง JB0826051385)
  //    ใบรับที่ไม่มีเลขในระบบเราก็ตกมาที่นี่ (คีย์ว่าง)
  const rest = [...pool.values()].flat();
  for (const j of now) {
    if (pair.has(j)) continue;
    const i = rest.findIndex((r) => same(qtyOf(r.items), qtyOf(j.items)) && sameDest(r, j));
    if (i >= 0) pair.set(j, rest.splice(i, 1)[0]);
  }

  const changed: QtyDiff['changed'] = [];
  const skippedSuspects: string[] = [];
  const retypeBox: string[] = [];
  const destMoved: string[] = [];
  const receipts: ExtractedReceipt[] = [];
  let added = 0;
  for (const j of now) {
    const old = pair.get(j);
    if (!old) {
      // จุดที่สาขาไม่มีราคาจังหวัดนั้น = บิลซ้ำจากจัสทราน (ทีมเคยลบออกก่อนบันทึก) ห้ามเติมกลับเอง
      if (isSuspect(j)) { skippedSuspects.push(s(j.receiptNo)); continue; }
      added++;
      receipts.push({
        receiptNo: s(j.receiptNo), receiverName: s(j.receiverName), senderName: s(j.senderName),
        provinceRaw: s(j.provinceRaw), districtRaw: s(j.districtRaw), items: cleanItems(j.items),
      } as ExtractedReceipt);
      continue;
    }
    const from = qtyOf(old.items), to = qtyOf(j.items);
    const isSame = same(from, to) && (!strict || itemSig(old.items) === itemSig(j.items));
    if (isSame) { receipts.push(savedToExtracted(old)); continue; }
    changed.push({ receiptNo: s(old.receiptNo) || s(j.receiptNo), from, to });
    if (!sameDest(old, j)) destMoved.push(`${s(old.receiptNo) || s(j.receiptNo)} (${s(old.districtRaw)} → ${s(j.districtRaw)})`);
    // จำนวนกล่อง (ผู้ส่งที่ส่งเป็นชิ้น เช่น ซี.พี.คอนซูเมอร์):
    //   ใช้เลขที่ระบบเติมจากจัสทราน (กล่อง = จำนวนเดิมเป๊ะ) -> ตามเลขใหม่
    //   ทีมแปลงเป็นกล่องเอง (เช่น 48 ชิ้น = 2 กล่อง) -> เดาเลขใหม่ไม่ได้ ให้คนกรอกใหม่
    let manualBoxQty: number | undefined;
    if (old.requiresManualBox && old.manualBoxQty != null) {
      if (same(num(old.manualBoxQty), from)) manualBoxQty = to;
      else retypeBox.push(s(old.receiptNo) || s(j.receiptNo));
    }
    // จำนวนมาจากจัสทราน · ปลายทางคงของเดิม (ทีมอาจแก้ปลายทางไว้แล้วตอนตรวจ)
    receipts.push({ ...savedToExtracted(old), items: cleanItems(j.items), manualBoxQty } as ExtractedReceipt);
  }
  const removed = rest.filter((r) => !isBlank(r)).length;
  if (!added && !removed && !changed.length) return { diff: null, receipts: saved.map(savedToExtracted), skippedSuspects, retypeBox, destMoved };
  const sum = (rs: any[]) => r2(rs.reduce((a, r) => a + qtyOf(r.items), 0));
  return {
    diff: {
      savedQty: sum(saved), nowQty: sum(receipts), savedCount: saved.length, nowCount: receipts.length,
      added, removed, changed,
    },
    receipts, skippedSuspects, retypeBox, destMoved,
  };
}

// เติมช่องกล่องของผู้ส่งที่ต้องกรอกเอง (เช่น ซี.พี.คอนซูเมอร์) ด้วยจำนวนจากจัสทราน — ทีมแก้ทับได้เสมอ
//   เติมเฉพาะช่องว่าง ไม่ทับเลขที่ทีมกรอกไว้ · ใบรับใน skip = ทีมเคยแปลงเป็นกล่องเอง แต่จัสทรานเปลี่ยนจำนวน -> ให้คนกรอกใหม่
//   คืน null = ไม่มีอะไรต้องเติม
export function fillBoxFromJastran(receipts: any[], preview: Pick<TripReceipt, 'requiresManualBox'>[], skip: string[] = []): any[] | null {
  let hit = false;
  const out = (receipts || []).map((r, i) => {
    const q = qtyOf(r?.items);
    if (!preview?.[i]?.requiresManualBox || num(r?.manualBoxQty) > 0 || !(q > 0) || skip.includes(s(r?.receiptNo))) return r;
    hit = true;
    return { ...r, manualBoxQty: q };
  });
  return hit ? out : null;
}

// เบรกฉุกเฉิน: ถ้ารอบดึงเดียวทำให้ใบของวันนั้นเปลี่ยนเกือบครึ่ง มักเป็นตัวดึงผิดปกติ ไม่ใช่ทีมแก้จริง
// (เคสจริง 31 ส.ค.69: ตัวกรองผิดตัวเดียว ทำ 371 ใบจำนวนหายพร้อมกัน) -> หยุดรอคนกด ไม่ปรับเอง
// ของจริงปกติ: แก้ ~6% ของใบใน 3 สัปดาห์ (วัดจากไฟล์ดึง 20 พ.ย.–12 ธ.ค.69)
//   นับทุกใบที่จะเปลี่ยน รวมใบที่ต้องตรวจเอง (ข้อมูลยิ่งเสีย ใบยิ่งตกไปกอง "ตรวจเอง" ถ้าไม่นับ เบรกจะไม่ทำงาน)
//   เริ่มที่ 3 ใบ เพราะสาขาเล็กมีวันละ 5-6 ใบ
export const tooManyChanges = (changing: number, checked: number) => changing >= 3 && changing / Math.max(1, checked) > 0.4;
