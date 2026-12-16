// ---------------------------------------------------------------------------
// กติกากลาง "แถวราคานี้คือปลายทางเดียวกันไหม" (r51, 16 ธ.ค.69) — ใช้ร่วมกันทั้ง server / คิดเงิน / หน้าจอ
//
// เหตุจริง 16 ธ.ค.69 (ตรวจ 968 แถวทุกสาขา):
//   - "อ.หล่มสัก" กับ "หล่มสัก" เป็น 2 แถว ราคา 2,211 / 2,126 -> ระบบหยิบแถวที่เจอก่อนโดยไม่เตือน
//   - สาย3 มี 21 คู่ชื่อเดียวกันเป๊ะ (เริ่ม ส.ค. กับ ก.ย.) -> นำเข้าไฟล์ถูกข้ามทุกครั้งเพราะแยกไม่ออก
//   - ชุดอำเภอสลับลำดับ ("ทุ่งเสลี่ยม+สวรรคโลก" กับ "สวรรคโลก + ทุ่งเสลี่ยม") กลายเป็นคนละแถว
// ---------------------------------------------------------------------------
import type { RateMaster } from './types.js';

const squash = (s: any) => String(s ?? '').toLowerCase().replace(/\s+/g, '').replace(/ฎ/g, 'ฏ');

// ตัดคำนำหน้า "อำเภอ / อ." และวงเล็บโน้ตเส้นทางออก เหลือชื่ออำเภอ
// ⚠️ ห้ามตัด "อ" ลอย ๆ — อุ้มผาง / อมก๋อย / อู่ทอง ขึ้นต้นด้วย อ จริง (จะกลายเป็น "ุ้มผาง")
export function cleanDistrict(s: string): string {
  return squash(String(s || '')
    .replace(/[(（][^)）]*[)）]/g, '')
    .replace(/^\s*(อำเภอ|อ\.|อ\s+|อ(?=เมือง))\s*/, ''));
}
export function cleanProvince(s: string): string {
  return squash(String(s || '').replace(/^\s*(จังหวัด|จ\.|จ\s+)\s*/, ''));
}

// กุญแจชื่ออำเภอ: อ.หล่มสัก = หล่มสัก · เมืองพะเยา = เมือง (จ.พะเยา) · ชุดอำเภอไม่สนลำดับ
export function districtKey(district: string, province: string): string {
  const p = cleanProvince(province);
  return [...new Set(String(district || '').split('+').map(cleanDistrict).filter(Boolean)
    .map((d) => (p && d === 'เมือง' + p ? 'เมือง' : d)))].sort().join('+');
}

type KeyRow = Pick<RateMaster, 'provinceName' | 'districtName' | 'priceType'> &
  Partial<Pick<RateMaster, 'productCategory' | 'rateGroup' | 'receiverKeyword' | 'senderKeyword' | 'productKeyword' | 'minQty' | 'maxQty'>>;

// กุญแจ "ราคาเดียวกัน" — เงื่อนไขทุกข้อที่มีผลต่อการเลือกราคา (ไม่รวมวันที่: ไฟล์นำเข้าไม่มีคอลัมน์วันที่)
// กลุ่มรถต่างกัน = คนละราคา (ลำพูนตั้งใจแยกไว้)
export function rateRowKey(r: KeyRow): string {
  return [
    cleanProvince(r.provinceName), districtKey(r.districtName, r.provinceName), r.productCategory || 'normal', r.priceType,
    squash(r.rateGroup), squash(r.receiverKeyword), squash(r.senderKeyword), squash(r.productKeyword),
    r.minQty ?? '', r.maxQty ?? '',
  ].join('|');
}

const from = (r: { effectiveFrom?: string | null }) => String(r.effectiveFrom || '0000-00-00').slice(0, 10);
const to = (r: { effectiveTo?: string | null }) => String(r.effectiveTo || '9999-12-31').slice(0, 10);
export function datesOverlap(a: Pick<RateMaster, 'effectiveFrom' | 'effectiveTo'>, b: Pick<RateMaster, 'effectiveFrom' | 'effectiveTo'>): boolean {
  return from(a) <= to(b) && from(b) <= to(a);
}

export type OverrideLike = { price: number; pieceThreshold?: number | null };
// เก็บคืน / Peat mass คิดจาก "ราคาหลัก" เสมอ (computeReceipt ไม่อ่านราคาเฉพาะรอบของ 2 หมวดนี้)
//   ถ้าเทียบด้วยราคาเฉพาะรอบ จะบอกว่าหายชนกันแล้วทั้งที่เงินยังคิดราคาเดิม (code-review 16 ธ.ค.69)
export const usesCyclePrice = (r: Partial<Pick<RateMaster, 'productCategory'>>) => !['collect_back', 'peat_mass'].includes(r.productCategory || 'normal');
const effective = (r: RateMaster, override?: OverrideLike) => {
  const ov = usesCyclePrice(r) ? override : undefined;
  return { price: Number(ov ? ov.price : r.price), thr: (ov ? ov.pieceThreshold : r.pieceThreshold) ?? null };
};
// ราคาที่คิดจริงของ 2 แถวต่างกันไหม (ราคาหรือจุดตัดชิ้น)
export function samePrice(a: RateMaster, b: RateMaster, overrides?: Map<string, OverrideLike>): boolean {
  const x = effective(a, overrides?.get(a.id)), y = effective(b, overrides?.get(b.id));
  return Math.abs(x.price - y.price) < 0.0001 && x.thr === y.thr;
}

// อีกแถวที่เป็นปลายทางเดียวกัน ใช้ได้วันเดียวกัน แต่ราคาไม่เท่ากัน (undefined = ไม่ชน)
export function findRival(best: RateMaster, rates: RateMaster[], overrides: Map<string, OverrideLike> | undefined, refDate: string): RateMaster | undefined {
  const key = rateRowKey(best);
  return rates.find((r) => r.id !== best.id && r.status === 'active' && from(r) <= refDate && refDate <= to(r) &&
    r.priceType === best.priceType && rateRowKey(r) === key && !samePrice(r, best, overrides));
}

export interface RateConflict { key: string; label: string; masterOnly: boolean; rows: { id: string; name: string; from: string; price: number; threshold: number | null }[] }

// แถวชื่อเดียวกัน ใช้งานช่วงเดียวกัน แต่ราคาไม่เท่ากัน — เฉพาะแถวที่มีผลในงวด [start, end]
export function findRateConflicts(
  rates: RateMaster[], overrides: Map<string, OverrideLike> | undefined, start: string, end: string,
): RateConflict[] {
  const groups = new Map<string, RateMaster[]>();
  for (const r of rates) {
    if (r.status !== 'active' || from(r) > end || to(r) < start) continue;
    const k = `${r.branchId}|${rateRowKey(r)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  const out: RateConflict[] = [];
  for (const [key, rows] of groups) {
    const clash = rows.filter((a) => rows.some((b) => b !== a && datesOverlap(a, b) && !samePrice(a, b, overrides)));
    if (!clash.length) continue;
    out.push({
      key, label: rateLabel(clash[0]), masterOnly: !usesCyclePrice(clash[0]),
      rows: clash.map((r) => {
        const e = effective(r, overrides?.get(r.id));
        return { id: r.id, name: r.districtName || 'ทั้งจังหวัด', from: r.effectiveFrom || '', price: e.price, threshold: e.thr };
      }),
    });
  }
  return out;
}

const CATEGORY_TH: Record<string, string> = { collect_back: 'เก็บคืน', peat_mass: 'Peat mass', fixed_addon: 'บวกเพิ่ม' };
export function rateLabel(r: KeyRow): string {
  const cat = CATEGORY_TH[r.productCategory || 'normal'];
  const cond = [
    r.rateGroup && `กลุ่ม ${r.rateGroup}`, r.receiverKeyword && `ผู้รับ "${r.receiverKeyword}"`, r.senderKeyword && `ผู้ส่ง "${r.senderKeyword}"`,
    r.productKeyword && `สินค้า "${r.productKeyword}"`, (r.minQty != null || r.maxQty != null) && `${r.minQty ?? 0}-${r.maxQty ?? 'ขึ้นไป'} กล่อง`,
  ].filter(Boolean).join(' · ');
  return `${r.districtName || 'ทั้งจังหวัด'} จ.${r.provinceName} (${cat ? cat + ' ' : ''}${r.priceType === 'flat' ? 'เหมา' : 'ชิ้น'}${cond ? ' · ' + cond : ''})`;
}

// คำเตือนในใบ — ขึ้นต้นด้วยคำนี้เสมอ (server และหน้าตรวจใช้จับเพื่อห้ามบันทึก)
export const CONFLICT_PREFIX = 'ราคาชนกัน';
export const isConflictWarning = (w: string) => String(w || '').startsWith(CONFLICT_PREFIX);
export function conflictText(a: RateMaster, b: RateMaster, overrides?: Map<string, OverrideLike>): string {
  const show = (r: RateMaster) => {
    const e = effective(r, overrides?.get(r.id));
    return `"${r.districtName || 'ทั้งจังหวัด'}" ${e.price}${e.thr != null ? ` (จุดตัด ${e.thr})` : ''}`;
  };
  return `${CONFLICT_PREFIX}: ${rateLabel(a)} มี 2 แถวราคาไม่เท่ากัน ${show(a)} กับ ${show(b)} — ให้ผู้ดูแลราคา (admin) เลือกราคาที่ถูกในหน้า Master ราคาขนส่งก่อน`;
}

// ---------------------------------------------------------------------------
// งวดที่ราคาเฉพาะรอบ "หายผิดปกติ" เทียบงวดก่อน (เหตุจริง 16 ธ.ค.69: งวดใหม่มี 6 จาก 776 รายการ)
// ดูเฉพาะงวดที่ยังไม่จบ — งวดเก่าห้ามชวนให้เติมราคาย้อนหลัง
// ---------------------------------------------------------------------------
type CycleLike = { id: string; name: string; startDate: string; endDate: string; status?: string };
type OvRow = { branchId: string; cycleId: string; rateMasterId: string; price: number; pieceThreshold?: number | null };
export function missingCyclePrices(
  cycles: CycleLike[], overrides: OvRow[], rates: Pick<RateMaster, 'id' | 'status'>[], branchId: string, cycle: CycleLike | undefined | null, today: string,
): { prevName: string; prevCount: number; missing: OvRow[] } | null {
  if (!cycle || !branchId || cycle.endDate < today || cycle.status === 'closed') return null;
  const prev = cycles.filter((c) => c.startDate < cycle.startDate).sort((a, b) => (a.startDate < b.startDate ? 1 : -1))[0];
  if (!prev) return null;
  const live = new Set(rates.filter((r) => r.status === 'active').map((r) => r.id));
  const mine = overrides.filter((o) => o.branchId === branchId && live.has(o.rateMasterId));
  const now = new Set(mine.filter((o) => o.cycleId === cycle.id).map((o) => o.rateMasterId));
  const before = mine.filter((o) => o.cycleId === prev.id);
  const missing = before.filter((o) => !now.has(o.rateMasterId));
  if (before.length < 5 || missing.length * 2 < before.length) return null; // ขาดไม่ถึงครึ่ง = ปกติ (ทีมลบบางรายการเอง)
  return { prevName: prev.name, prevCount: before.length, missing };
}
