// ============================================================================
// Calculation engine — pure functions (ใช้ได้ทั้ง client และ server)
// หัวใจ: ตัวหารตามใบรับสินค้า, จับคู่ราคาขนส่ง, สูตรรับสุทธิ
// ============================================================================

import {
  RateMaster,
  ReceiverGroup,
  ReceiverGroupAlias,
  ProductConversionRule,
  ManualBoxSender,
  DestinationOverride,
  RoundingMethod,
  PriceType,
  Vehicle,
  ExtractedTripDocument,
  TripDocument,
  TripReceipt,
  ReceiptAdjustment,
  ExtractedReceipt,
  ExtractedReceiptItem,
  FuelEntry,
  DeductionEntry,
  VehicleSummary,
  SummaryLine,
  MoneyKind,
  CycleHalf,
} from './types';
import { cleanDistrict, rateRowKey, samePrice, conflictText, findRival } from './rateNames.js';

// ---------------------------------------------------------------------------
// การปัดเศษ
// ---------------------------------------------------------------------------
export function applyRounding(value: number, method: RoundingMethod): number {
  switch (method) {
    case 'up':
      return Math.ceil(value);
    case 'down':
      return Math.floor(value);
    case 'half_up':
    default:
      // .5 ปัดขึ้น (ROUND_HALF_UP)
      return Math.floor(value + 0.5);
  }
}

// ---------------------------------------------------------------------------
// normalize ข้อความไทย/อังกฤษ สำหรับ keyword match
// ---------------------------------------------------------------------------
function norm(s: string): string {
  return (s || '').toString().toLowerCase().replace(/\s+/g, '').trim();
}

// norm สำหรับ "ข้อความ/ชื่อพื้นที่" — รวมตัวอักษรหน้าตาเหมือนที่คีย์สลับกันบ่อย
// ฎ (ชฎา) กับ ฏ (ปฏัก): เคสจริง 21 พ.ย.69 JB0226015659 สาย3 จัสทรานสะกด "เขาคิชฌกูฎ"
//   แต่ราคาในระบบ "เขาคิชฌกูฏ" (สะกดถูก) -> ไม่เจอราคาทั้งเหมาและชิ้น
//   (ใบที่บันทึกแล้ว 3 จุดใน 2 ใบโดนแบบเดียวกัน ก.ย.–ต.ค.)
// ⚠️ ห้ามใช้กับทะเบียนรถ (normPlate ใช้ norm ตัวบน) — ทะเบียนจริงมีทั้ง ฎ และ ฏ เป็นหมวดอักษรคนละหมวด
//    (เช่น 3ฒฎ-745) ถ้ารวมกัน รถ 2 คันจะถูกมองเป็นคันเดียว -> ได้กลุ่มราคา/สาขาผิด
function normText(s: string): string {
  return norm(s).replace(/ฎ/g, 'ฏ');
}

// ตัด "(...)" ท้าย/กลางชื่ออำเภอออกก่อนจับคู่ราคา — วงเล็บเป็นโน้ตเส้นทาง ไม่ใช่ชื่ออำเภอจริง
// เช่น "เขาคิชฌกูฏ(จากอำเภอเมือง)" -> "เขาคิชฌกูฏ" (รองรับวงเล็บไทย （）ด้วย)
function stripParen(s: string): string {
  return (s || '').replace(/[(（][^)）]*[)）]/g, '').trim();
}

// normalize ชื่ออำเภอ/จังหวัดสำหรับเทียบตรงเป๊ะ: ตัด "อ./อำเภอ/จ./จังหวัด" นำหน้า + ช่องว่าง + lower
function normDistrict(s: string): string {
  return normText((s || '').replace(/^\s*(อำเภอ|อ\.?)\s*/, ''));
}
function normProvince(s: string): string {
  return normText((s || '').replace(/^\s*(จังหวัด|จ\.?)\s*/, ''));
}

// เทียบทะเบียนรถแบบยืดหยุ่น: ตัดคำว่า "ตู้" (ชนิดรถ) และช่องว่างออกก่อนเทียบ
// เช่น "3ฒต-983 ตู้" (Master) = "3ฒต-983" (อ่านจาก PDF)
export function normPlate(s: string): string {
  return norm(s).replace(/ตู้/g, '');
}

export function textContains(haystack: string, needle: string): boolean {
  if (!needle) return false;
  return norm(haystack).includes(norm(needle));
}

// เทียบ "ชื่อจังหวัด/อำเภอ" — เหมือน textContains แต่รวม ฎ/ฏ (ดู normText)
// ใช้กับชื่อพื้นที่เท่านั้น (Codex P2): ชื่อผู้รับ/ผู้ส่ง/สินค้า/คีย์เวิร์ดกฎ ใช้ textContains ตามเดิม
export function placeContains(haystack: string, needle: string): boolean {
  if (!needle) return false;
  return normText(haystack).includes(normText(needle));
}

// normalize เลขใบกระจาย/ใบสั่ง สำหรับจับคู่ — ตัดอักขระแปลกปลอม (ไทยหลง/เว้นวรรค) + ตัวใหญ่
// เช่น "่ิjb0626075426" -> "JB0626075426"
export function normDoc(s: string): string {
  return (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// รองรับ "หลายคำสะกด" คั่นด้วย | , / (เช่น "ยูบี้|ยูปี้" — คนคีย์สลับ บ/ป)
// คืน true ถ้าตรงคำใดคำหนึ่ง
export function textContainsAny(haystack: string, field: string): boolean {
  if (!field) return false;
  const parts = field.split(/[|,/]/).map((s) => s.trim()).filter(Boolean);
  return parts.some((p) => textContains(haystack, p));
}

// บรรทัดที่ "ชื่อสินค้ายังไม่ระบุ" เช่น "*** โปรดระบุ ***"
// หมายเหตุ: ยังนับเข้ายอดตามเอกสาร (PDF รวมบรรทัดพวกนี้ในยอดรวมสินค้า) แค่เตือนให้ระบุชื่อ
export function isUnspecifiedName(productName: string): boolean {
  const n = (productName || '').trim();
  if (!n) return true;
  if (/^\*{2,}/.test(n)) return true;            // ขึ้นต้นด้วย ** หรือ ***
  if (textContains(n, 'โปรดระบุ')) return true;
  return false;
}

// จับคู่ขนาดสินค้าแบบยืดหยุ่น: ชื่อจริงใน PDF มักไม่เขียน "42 กรัม" ตรง ๆ
// (เช่น "พริงเกิลส์ PIL 42n.(1x2×6)") จึง fallback ไปเทียบเฉพาะตัวเลขของขนาด
export function sizeMatches(productName: string, sizeKeyword: string): boolean {
  if (!sizeKeyword) return true;
  if (textContains(productName, sizeKeyword)) return true;
  const sizeDigits = sizeKeyword.match(/\d+/g);
  if (sizeDigits && sizeDigits.length) {
    const p = norm(productName);
    return sizeDigits.every((d) => p.includes(d));
  }
  return false;
}

// ---------------------------------------------------------------------------
// แยกรอบ 1-15 / 16-31 จากวันที่
// ---------------------------------------------------------------------------
export function halfOfDate(dateStr: string): CycleHalf | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((dateStr || '').trim());
  if (!m) return null;
  const day = parseInt(m[3], 10);
  if (day < 1 || day > 31) return null;
  return day <= 15 ? 'first' : 'second';
}

export function isDateInCycle(
  dateStr: string,
  cycle: { year: number; month: number; half: CycleHalf }
): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((dateStr || '').trim());
  if (!m) return false;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const half = halfOfDate(dateStr);
  return year === cycle.year && month === cycle.month && half === cycle.half;
}

// ---------------------------------------------------------------------------
// effective date check
// ---------------------------------------------------------------------------
function isEffective(
  refDate: string,
  effectiveFrom: string,
  effectiveTo: string | null
): boolean {
  if (!refDate) return true;
  if (effectiveFrom && refDate < effectiveFrom) return false;
  if (effectiveTo && refDate > effectiveTo) return false;
  return true;
}

// ---------------------------------------------------------------------------
// จับคู่กลุ่มผู้รับจากชื่อ (ผ่าน alias)
// ---------------------------------------------------------------------------
export function matchReceiverGroup(
  receiverName: string,
  groups: ReceiverGroup[],
  aliases: ReceiverGroupAlias[]
): ReceiverGroup | null {
  const activeAliases = aliases.filter((a) => a.status === 'active');
  for (const alias of activeAliases) {
    if (textContains(receiverName, alias.aliasName)) {
      const g = groups.find(
        (gr) => gr.id === alias.receiverGroupId && gr.status === 'active'
      );
      if (g) return g;
    }
  }
  // ลองจับจากชื่อกลุ่มตรง ๆ ด้วย
  for (const g of groups) {
    if (g.status === 'active' && textContains(receiverName, g.groupName)) return g;
  }
  return null;
}

// ---------------------------------------------------------------------------
// หากฎตัวหารที่ตรงทุกเงื่อนไข
// เงื่อนไข: ผู้ส่งเข้าซีโน + กลุ่มผู้รับตรง + ชื่อสินค้าตรง + ขนาดตรง
// ---------------------------------------------------------------------------
export function findConversionRule(
  params: {
    senderName: string;
    receiverName?: string;
    receiverGroupId: string | null;
    productName: string;
    province?: string;
    refDate: string;
  },
  rules: ProductConversionRule[]
): ProductConversionRule | null {
  for (const rule of rules) {
    if (rule.status !== 'active') continue;
    if (!isEffective(params.refDate, rule.effectiveFrom, rule.effectiveTo)) continue;
    if (!textContainsAny(params.senderName, rule.senderKeyword)) continue;
    // ถ้ากฎระบุจังหวัด (ว่าง=ทุกจังหวัด) ต้องเจอคำในจังหวัดปลายทาง (รองรับหลายคำคั่น |)
    if (rule.provinceKeyword && !textContainsAny(params.province || '', rule.provinceKeyword)) continue;
    // ถ้ากฎระบุชื่อผู้รับ (ว่าง=ทุกผู้รับ) ต้องเจอคำในชื่อผู้รับ (รองรับหลายคำคั่น |)
    if (rule.receiverKeyword && !textContainsAny(params.receiverName || '', rule.receiverKeyword)) continue;
    // ถ้ากฎไม่ระบุกลุ่มผู้รับ (ว่าง) = ใช้กับทุกผู้รับ; ถ้าระบุ ต้องตรงกลุ่ม
    if (rule.receiverGroupId && params.receiverGroupId !== rule.receiverGroupId) continue;
    if (!textContainsAny(params.productName, rule.productKeyword)) continue;
    if (!sizeMatches(params.productName, rule.productSizeKeyword)) continue;
    return rule;
  }
  return null;
}

// ---------------------------------------------------------------------------
// จับคู่ราคาขนส่งจากจังหวัด/อำเภอ + effective date
// คืนราคาเหมา (flat) ก่อน ถ้าไม่มีค่อยใช้ราคาชิ้น (piece)
// ---------------------------------------------------------------------------
export interface RateMatch {
  rateMasterId: string;
  rateType: PriceType;
  rateValue: number;
  threshold?: number | null;
  conflict?: string;        // มีอีกแถวชื่อเดียวกันราคาไม่เท่ากัน (r51)
}

// ชื่อสินค้าที่นับเป็น "งานเก็บคืน" — ใช้ทั้งตอนคิดเงิน (isCollect) และด่านนอกพื้นที่ (makeCollectBackCheck)
// ต้องเป็นตัวเดียวกันเสมอ ไม่งั้นด่านกับการคิดเงินตัดสินคนละแบบ
// รับ "เก็บของคืน" ด้วย (เจ้าของสั่ง 5 พ.ย.69): บิลคืนเพนส์ของนครสวรรค์พิมพ์แบบนี้ เดิมไม่ถูกจับ
//   -> ถูกคิดเป็นงานปกติที่ปลายทาง กทม. แล้วโดนด่านนอกพื้นที่บล็อกทั้งใบ (JB0326109668/9791/9864)
//   ตรงกับ parseReturnFee ใน server.ts ที่รับ เก็บ(ของ|สินค้า)?คืน อยู่แล้ว
export const COLLECT_BACK_RE = /เก็บ(ของ|สินค้า)?คืน/;

// ตัวตัดสิน "จุดนี้คิดเป็นงานเก็บคืนได้จริงไหม" — ใช้ร่วมกับด่านตรวจปลายทางนอกพื้นที่
//
// ทำไมต้องอยู่ที่นี่: เกณฑ์ต้องตรงกับ isCollect ใน recompute เป๊ะ ๆ
//   isCollect = ชื่อมี "เก็บคืน" && (สาขา half || มีราคา collect_back)
// ถ้าด่านตรวจใช้เกณฑ์หลวมกว่า (ชื่ออย่างเดียว) -> บิลซ้ำจากจังหวัดที่สาขาวิ่งไม่ได้
// ที่บังเอิญมีคำว่า "เก็บคืน" จะหลุดด่าน ทั้งที่ระบบคิดเงินมันเป็นงานปกติ (Codex P2)
//
// วางไว้ติดกับ matchRate เพื่อให้คนแก้ราคาเห็นพร้อมกัน — แก้ที่เดียวไม่หลุดคู่
export function makeCollectBackCheck(
  rates: RateMaster[],
  opts: { refDate: string; collectBackHalfPiece?: boolean },
): (r: { provinceRaw?: string; districtRaw?: string; senderName?: string; receiverName?: string;
        productName?: string; items?: { productName?: string }[] }) => boolean {
  const RE = COLLECT_BACK_RE;
  // ⚠️ ต้องเป็น "เก็บคืนล้วนทั้งใบรับ" เท่านั้น ห้ามใช้ some() (Codex P2 รอบ 3)
  //   computeTripDocument แยกเฉพาะ "รายการ" ที่เป็นเก็บคืน ส่วนที่เหลือยังคิดเป็นสินค้าปกติ
  //   ถ้ายกเว้นทั้งใบรับเพราะเจอเก็บคืนแค่รายการเดียว -> บิลซ้ำที่มีสินค้าปกติปนอยู่จะหลุดด่าน
  //   ข้อมูลจริง 3 ก.ย.69: ใบรับที่ "เก็บคืนปนสินค้าปกติ" มี 33 จุดในงวดปัจจุบัน = เกิดได้จริงบ่อย
  //   (เช่น B0926183715 จ.พิจิตร: เก็บสินค้าคืน + แคบหมู + M&M + จูปาจุ๊ปส์)
  const isAllCollectBack = (r: any): boolean => {
    const items = Array.isArray(r?.items) ? r.items : [];
    if (items.length) return items.every((it: any) => RE.test(String(it?.productName || '')));
    // ไม่มีรายการย่อย -> ใช้ชื่อระดับใบรับแทน (ข้อมูลบางแหล่งไม่มี items)
    return RE.test(String(r?.productName || ''));
  };

  return (r) => {
    if (!isAllCollectBack(r)) return false;
    // สาขาแบบครึ่งราคา (นครสวรรค์): จับด้วยชื่อเสมอ ตรงกับ isCollect
    if (opts.collectBackHalfPiece) return true;
    // สาขาอื่น: ต้องมีราคา collect_back รองรับ ไม่งั้นถือเป็นงานปกติ -> ไม่ยกเว้น
    const byKw = rates.some((x) => {
      if (x.status !== 'active' || x.productCategory !== 'collect_back' || x.priceType !== 'piece') return false;
      if (!isEffective(opts.refDate, x.effectiveFrom, x.effectiveTo)) return false;
      if (!x.senderKeyword && !x.receiverKeyword) return false;
      if (x.senderKeyword && !textContains(String(r.senderName || ''), x.senderKeyword)) return false;
      if (x.receiverKeyword && !textContains(String(r.receiverName || ''), x.receiverKeyword)) return false;
      return true;
    });
    if (byKw) return true;
    const params = { provinceRaw: String(r.provinceRaw || ''), districtRaw: String(r.districtRaw || ''), refDate: opts.refDate };
    return matchRate(params, rates, undefined, 'collect_back').piece?.rateValue != null;
  };
}

export function matchRate(
  params: { provinceRaw: string; districtRaw: string; refDate: string },
  rates: RateMaster[],
  overrides?: Map<string, { price: number; pieceThreshold: number | null }>,
  category: string = 'normal'
): { flat?: RateMatch; piece?: RateMatch } {
  const candidates = rates.filter((r) => {
    if (r.status !== 'active') return false;
    if ((r.productCategory || 'normal') !== category) return false;
    if ((r.districtName || '').includes('+')) return false; // ราคาชุดอำเภอ (คิดระดับใบ ไม่ใช่ต่อจุด)
    // ราคางานปกติที่มีเงื่อนไขพิเศษ (จำนวนกล่อง/ผู้รับ/ผู้ส่ง/สินค้า) -> จัดการโดย matchTieredFlat เท่านั้น
    // ไม่ให้ถูกจับเป็นราคาต่อจุดแบบไม่มีเงื่อนไข (เช่น ราคาเหมามีคำว่า "วิ่งย่อยไม่เกิน 13 จุด")
    if (category === 'normal' && (r.minQty != null || r.maxQty != null || r.receiverKeyword || r.senderKeyword || r.productKeyword)) return false;
    if (!isEffective(params.refDate, r.effectiveFrom, r.effectiveTo)) return false;
    const provOk =
      placeContains(params.provinceRaw, r.provinceName) ||
      placeContains(params.provinceRaw, r.provinceShort) ||
      placeContains(r.provinceName, params.provinceRaw);
    // ตัดวงเล็บออกจากชื่ออำเภอ master ก่อนเทียบ -> ทนทานต่อ "อ." นำหน้า/จังหวัดต่อท้ายในใบ
    const rDist = stripParen(r.districtName || '');
    const distOk =
      !rDist ||
      placeContains(params.districtRaw, rDist) ||
      placeContains(rDist, params.districtRaw);
    return provOk && distOk;
  });

  // 🔒 จัดลำดับความแม่นของการจับอำเภอ (กันราคาเพี้ยน): อำเภอตรงเป๊ะต้องชนะ substring
  //    เช่น districtRaw "เมือง" เจอทั้ง "เมืองลำปาง"(1700) และ "เมืองปาน"(2200) ->
  //    substring หลวมทำให้เผลอเลือก "เมืองปาน" = เก็บเงินเกิน. ให้ตรงเป๊ะ (เมืองลำปาง) ชนะ
  const dRaw = normDistrict(params.districtRaw);
  const distScore = (r: RateMaster): number => {
    const rd = normDistrict(stripParen(r.districtName || ''));
    if (!rd) return 0;                       // master ไม่ระบุอำเภอ = จับได้แต่คะแนนต่ำสุด
    if (!dRaw) return 0;
    if (rd === dRaw) return 3;               // ตรงเป๊ะ
    if (rd === dRaw + normProvince(params.provinceRaw)) return 3; // "เมือง"+"ลำปาง" = "เมืองลำปาง" เป๊ะ
    if (dRaw.startsWith(rd) || rd.startsWith(dRaw)) return 2; // ขึ้นต้นตรงกัน (เมือง~เมืองลำปาง)
    return 1;                                // substring กลางคำ (หลวมสุด — เช่น เมือง~เมืองปาน)
  };

  const pick = (type: 'flat' | 'piece'): RateMatch | undefined => {
    const same = candidates.filter((r) => r.priceType === type);
    if (!same.length) return undefined;
    // เลือกอำเภอที่แม่นที่สุด (score สูงสุด); เสมอ = ตัวแรกตามลำดับเดิม
    let best = same[0], bestScore = distScore(same[0]);
    for (const r of same.slice(1)) { const s = distScore(r); if (s > bestScore) { best = r; bestScore = s; } }
    const ov = overrides?.get(best.id);
    // แถวชื่อเดียวกันอีกแถวราคาไม่เท่ากัน -> บอกให้รู้ (เดิมหยิบตัวแรกเงียบ ๆ = จ่ายผิด)
    const key = rateRowKey(best);
    const rival = same.find((r) => r.id !== best.id && rateRowKey(r) === key && !samePrice(r, best, overrides));
    return { ...(rival ? { conflict: conflictText(best, rival, overrides) } : {}), rateMasterId: best.id, rateType: best.priceType, rateValue: ov ? ov.price : best.price, threshold: ov ? ov.pieceThreshold : (best.pieceThreshold ?? null) };
  };

  return { flat: pick('flat'), piece: pick('piece') };
}

// ---------------------------------------------------------------------------
// ด่านเตือนตอนนำเข้าราคา (เจ้าของสั่ง 16 ต.ค.69) — เตือนเท่านั้น ไม่บล็อก
//
// เจอจริงงวด ต.ค.69:
//   1) ไฟล์ทีมพิมพ์ "ตะพานพิน" (จริง ตะพานหิน) -> นำเข้าเป็นแถวใหม่ที่ใบจริงไม่เคยจับได้
//      ใบตะพานหินยังได้ราคาแถวเก่า 1500 แทน 1511 (และงวด ก.ย.16-31 จ่ายเกิน) โดยไม่มีใครรู้
//   2) แถว "เมืองพิจิตร" (เก่า) กับ "เมือง" (ไฟล์ใหม่) อยู่คู่กัน — matchRate ให้คะแนนเท่ากัน
//      เสมอกัน = หยิบแถวที่เจอก่อน -> แถวเก่าชนะ ใบนครสวรรค์ 102 ใบค้างราคาเก่า (+6,162.02)
// ---------------------------------------------------------------------------
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 99; // ต่างกันเกิน 2 ตัวอักษร ไม่ใช่สะกดผิด
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]; dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

type ImportRateRow = Pick<RateMaster, 'provinceName' | 'districtName' | 'priceType'> &
  Partial<Pick<RateMaster, 'productCategory' | 'rateGroup' | 'receiverKeyword' | 'senderKeyword' | 'productKeyword' | 'minQty' | 'maxQty'>>;

// ชื่ออำเภอที่น่าจะสะกดผิด (ต่างจากชื่อในใบจริง 1 ตัวอักษร) — ต้องให้คนเลือกก่อนบันทึก (r51)
export interface RateNameIssue { key: string; province: string; name: string; suggest: string[] }

export function rateImportNameWarnings(
  rows: ImportRateRow[],
  existing: RateMaster[],                                // ราคาของสาขาที่ใช้งานอยู่ ณ วันอ้างอิง
  seen: { provinceRaw: string; districtRaw: string }[],  // ปลายทางที่เคยมีในใบจริงของสาขานี้
): { unknownName: string[]; nearDuplicate: string[]; nameIssues: RateNameIssue[] } {
  const parts = (d: string) => (d || '').split('+').map((s) => cleanDistrict(s)).filter(Boolean);
  // ปลายทางในใบจริง แยกตามจังหวัด (normalize แล้ว)
  const seenByProv = new Map<string, Set<string>>();
  for (const s of seen) {
    const p = normProvince(s.provinceRaw), d = cleanDistrict(s.districtRaw);
    if (!p || !d) continue;
    if (!seenByProv.has(p)) seenByProv.set(p, new Set());
    seenByProv.get(p)!.add(d);
  }
  const provSeen = (prov: string): Set<string> | null => {
    const rp = normProvince(prov);
    if (!rp) return null;
    const out = new Set<string>();
    for (const [p, ds] of seenByProv) if (p.includes(rp) || rp.includes(p)) ds.forEach((d) => out.add(d));
    return out.size ? out : null;
  };
  // "จับได้" ใช้เกณฑ์เดียวกับ matchRate (substring สองทาง)
  const caught = (d: string, ds: Set<string>) => [...ds].some((x) => x.includes(d) || d.includes(x));
  // ชื่อเดียวกันต่างแค่การเขียน: อ. นำหน้า / เมือง vs เมือง+จังหวัด / สะกดต่าง 1-2 ตัว
  const sameName = (a: string, b: string, prov: string) => {
    const x = parts(a).join('+'), y = parts(b).join('+');
    if (!x || !y) return false;
    if (x === y) return true;
    const p = normProvince(prov);
    if (x === y + p || y === x + p) return true;
    // ต่าง 1 ตัวอักษรเท่านั้น — ทดสอบกับข้อมูลจริง: 2 ตัวจับอำเภอจริงคนละอำเภอ (แม่ออน/แม่อาย, แม่วาง/แม่แตง)
    return Math.min(x.length, y.length) >= 4 && editDistance(x, y) <= 1;
  };
  // เงื่อนไขที่ต้องเหมือนกันถึงจะ "แข่งกัน" ใน matchRate — ไม่รวมกลุ่มรถ เพราะแถวไม่ระบุกลุ่มใช้กับทุกกลุ่ม
  // (server เลือกราคา: !r.rateGroup || r.rateGroup === กลุ่มรถ) -> เทียบกลุ่มแยกด้วย groupOverlap (Codex P2)
  const cond = (r: ImportRateRow) => [r.productCategory || 'normal', r.priceType,
    norm(r.receiverKeyword || ''), norm(r.senderKeyword || ''), norm(r.productKeyword || ''), r.minQty ?? '', r.maxQty ?? ''].join('|');
  const groupOverlap = (a: ImportRateRow, b: ImportRateRow) => {
    const x = norm(a.rateGroup || ''), y = norm(b.rateGroup || '');
    return !x || !y || x === y;
  };
  const label = (r: ImportRateRow) => `${r.districtName} จ.${r.provinceName} (${r.priceType === 'flat' ? 'เหมา' : 'ชิ้น'})`;

  // ---- ดัชนีค้น "ชื่อใกล้เคียง" แทนการเทียบทุกคู่ (Codex P2: ไฟล์ 5,000 แถวเคยใช้ 40 วินาที บล็อก server) ----
  // canon: ชื่อมาตรฐาน — ตัด อ./วงเล็บ แล้ว "เมือง"+ชื่อจังหวัด = "เมือง" (ชื่อเท่ากันหลัง canon = ชื่อเดียวกัน)
  // คีย์ = canon + ทุกแบบที่ลบ 1 ตัวอักษร -> สองชื่อที่ต่างกัน ≤1 ตัว (แทน/เพิ่ม/ลบ) จะมีคีย์ร่วมกันเสมอ
  const canon = (d: string, prov: string) => {
    const x = parts(d).join('+'), p = normProvince(prov);
    return p && x === 'เมือง' + p ? 'เมือง' : x;
  };
  const nearKeys = (x: string): string[] => {
    if (!x) return [];
    if (x.length < 4) return [x];             // ชื่อสั้น: นับเฉพาะตรงกันหลัง canon (ตรงกับ sameName)
    const out = new Set<string>([x]);
    for (let i = 0; i < x.length; i++) out.add(x.slice(0, i) + x.slice(i + 1));
    return [...out];
  };
  const addIdx = <T,>(idx: Map<string, T[]>, k: string, v: T) => { if (!idx.has(k)) idx.set(k, []); idx.get(k)!.push(v); };
  const lookup = <T,>(idx: Map<string, T[]>, prefix: string, x: string): T[] => {
    const out = new Set<T>();
    for (const nk of nearKeys(x)) for (const v of idx.get(prefix + nk) || []) out.add(v);
    return [...out];
  };

  // ชื่อในใบจริงต่อจังหวัด -> ดัชนีชื่อใกล้เคียง (ใช้แนะนำ "หมายถึง ... หรือเปล่า?")
  const seenIdx = new Map<string, Map<string, string[]>>();
  const seenIdxFor = (prov: string, ds: Set<string>) => {
    const key = normProvince(prov);
    if (!seenIdx.has(key)) {
      const idx = new Map<string, string[]>();
      for (const d of ds) for (const nk of nearKeys(d)) addIdx(idx, nk, d);
      seenIdx.set(key, idx);
    }
    return seenIdx.get(key)!;
  };

  const unknownName: string[] = [], nearDuplicate: string[] = [];
  const nameIssues: RateNameIssue[] = [];
  const doneUnknown = new Set<string>();
  const bucketKey = (r: ImportRateRow) => `${normProvince(r.provinceName)}|${cond(r)}|`;
  const exIdx = new Map<string, RateMaster[]>();
  for (const ex of existing) for (const nk of nearKeys(canon(ex.districtName, ex.provinceName))) addIdx(exIdx, bucketKey(ex) + nk, ex);
  const fileIdx = new Map<string, ImportRateRow[]>(); // แถวในไฟล์ที่ผ่านมาแล้ว
  const MAX_WARN = 200; // เพดานคำเตือน (หน้าจอแสดงแค่ 50 + จำนวนรวม)
  rows.forEach((r) => {
    if (!String(r.districtName || '').trim()) return;
    const ds = provSeen(r.provinceName);
    // จังหวัดที่สาขายังไม่เคยวิ่ง = เส้นทางใหม่ ตัดสินไม่ได้ว่าสะกดผิด -> ไม่เตือน
    if (ds && unknownName.length < MAX_WARN) {
      for (const p of parts(r.districtName)) {
        const k = `${normProvince(r.provinceName)}|${p}`;
        if (doneUnknown.has(k) || caught(p, ds)) continue;
        doneUnknown.add(k);
        // เตือนเฉพาะที่ "ใกล้ชื่อในใบจริง 1 ตัวอักษร" = น่าจะพิมพ์ผิด
        // ชื่อที่แค่ยังไม่เคยวิ่ง (อำเภอจริงแต่นาน ๆ ไป) ไม่เตือน — ทดสอบกับไฟล์ ต.ค.69 เตือนเกิน 29 ชื่อ
        const near = p.length < 4 ? [] : lookup(seenIdxFor(r.provinceName, ds), '', p)
          .filter((x) => x.length >= 4 && editDistance(x, p) <= 1);
        if (!near.length) continue;
        nameIssues.push({ key: k, province: r.provinceName, name: p, suggest: near });
        unknownName.push(`"${p}" จ.${r.provinceName} — ไม่เคยพบในใบจริงของสาขานี้ หมายถึง "${near[0]}" หรือเปล่า?`);
      }
    }
    // แถวที่จังหวัด+เงื่อนไขเดียวกัน แต่ชื่ออำเภอเขียนต่างกันเล็กน้อย = จะมี 2 แถวแข่งกันใน matchRate
    const competes = (o: ImportRateRow) =>
      groupOverlap(o, r) &&
      rateRowKey(o) !== rateRowKey(r) &&                              // ระบบนับเป็นแถวเดียวกันแล้ว (r51) -> อัปเดตพร้อมกัน ไม่ใช่แถวซ้อน
      norm(o.districtName) !== norm(r.districtName) &&                // ชื่อเดียวกันเป๊ะ = แถวเดียวกัน (จะถูกอัปเดต)
      sameName(o.districtName, r.districtName, r.provinceName);
    const bk = bucketKey(r), cn = canon(r.districtName, r.provinceName);
    if (nearDuplicate.length < MAX_WARN) {
      for (const ex of lookup(exIdx, bk, cn)) {
        if (nearDuplicate.length >= MAX_WARN || !competes(ex)) continue;
        nearDuplicate.push(`${label(r)} ซ้อนกับแถวเดิม "${ex.districtName}" ราคา ${ex.price} — ระบบอาจหยิบแถวเดิมแทน ควรปิดแถวที่ไม่ใช้`);
      }
      // แถวในไฟล์เดียวกันก็ซ้อนกันได้ (เช่น ไฟล์ใหม่มีทั้ง "เมืองพิจิตร" และ "เมือง") — Codex P2
      for (const o of lookup(fileIdx, bk, cn)) {
        if (nearDuplicate.length >= MAX_WARN || !competes(o)) continue;
        nearDuplicate.push(`${label(r)} ซ้อนกับแถวในไฟล์เดียวกัน "${o.districtName}" — ระบบจะมี 2 แถวแข่งกัน ควรเหลือชื่อเดียว`);
      }
    }
    for (const nk of nearKeys(cn)) addIdx(fileIdx, bk + nk, r);
  });
  return { unknownName, nearDuplicate, nameIssues };
}

// ราคาชุดอำเภอ (เช่น "เมือง+คีรีมาศ" = 1400 / "เมือง+น้ำปาด" = 2350) — เทียบ "รายจังหวัด"
// คืน 2 ค่า:
//   exact = ใบส่งตรงชุดพอดี (ทุกจุดอยู่ในจังหวัดของชุด + อำเภอครบเท่ากัน) -> บังคับคิดเหมาราคาชุด
//           เจอหลายชุด เลือกถูกสุด (ชุดที่ตั้งใจให้ถูกกว่าเหมาแยก เช่น เมือง+คีรีมาศ)
//   floor = ใบวิ่งครบทุกอำเภอในชุด + มีจุดอื่นเพิ่ม (อำเภออื่นในจังหวัดเดียวกัน หรือจุดต่างจังหวัด)
//           -> ราคาชุดเป็น "พื้น" (caller ใช้ max กับเหมาสูงสุดต่อจุด) เจอหลายชุด เลือกสูงสุด
//           เช่น ชุด เมือง+น้ำปาด ใบวิ่ง เมือง+น้ำปาด+ท่าปลา -> ได้อย่างน้อยราคาชุด (เจ้าของยืนยัน ส.ค.69)
//
// ⚠️ ทำไมต้องเทียบรายจังหวัด (บั๊กจริง 19 พ.ย.69 JB0626078701 สาขาพิษณุโลก):
//   เดิมใช้ "จังหวัดของจุดแรก" ตัดสินทั้งใบ — ใบนี้จุดแรก พรหมพิราม จ.พิษณุโลก
//   ตามด้วย เมือง+น้ำปาด จ.อุตรดิตถ์ -> ชุด อุตรดิตถ์ ถูกข้ามทั้งที่วิ่งครบชุด
//   = ได้ 2,184 (เหมาน้ำปาด) แทน 2,555 (ราคาชุด) — จ่ายขาด
//   และเดิมรวมอำเภอข้ามจังหวัดเป็นรายการเดียว ("เมือง" ของ 2 จังหวัดนับเป็นจุดเดียว / จับชุดผิดจังหวัด)
// จุดที่ไม่มีชื่อจังหวัด: caller ต้องเติมจังหวัดหลักของใบให้ก่อน (ห้ามส่งค่าว่าง — ค่าว่างไม่ match ชุดไหนเลย)
// จับคู่ 1:1 — ทุกตัวใน need ต้องได้คู่ใน have คนละตัวกัน (bipartite matching แบบ augmenting path)
// ขนาดเล็กมาก (ชุดอำเภอ 2-4 ชื่อ × จุดในใบไม่กี่อำเภอ) จึงไม่มีปัญหาเรื่องความเร็ว
function coverDistinct(need: string[], have: string[], match: (h: string, n: string) => boolean): boolean {
  const owner: number[] = new Array(have.length).fill(-1); // have[j] ถูกจับโดย need[owner[j]]
  const tryAssign = (i: number, seen: boolean[]): boolean => {
    for (let j = 0; j < have.length; j++) {
      if (seen[j] || !match(have[j], need[i])) continue;
      seen[j] = true;
      if (owner[j] < 0 || tryAssign(owner[j], seen)) { owner[j] = i; return true; }
    }
    return false;
  };
  return need.every((_, i) => tryAssign(i, new Array(have.length).fill(false)));
}

export function matchCombinedFlatDests(
  dests: { province: string; district: string }[],
  rates: RateMaster[],
  refDate: string,
  overrides?: Map<string, { price: number; pieceThreshold: number | null }>
): { exact: number | null; floor: number | null; conflict?: string } {
  const dm = (a: string, b: string) => placeContains(a, b) || placeContains(b, a);
  const provOk = (prov: string, r: RateMaster) =>
    placeContains(prov, r.provinceName) || placeContains(prov, r.provinceShort) || placeContains(r.provinceName, prov);
  let exact: number | null = null, floor: number | null = null;
  const matched: RateMaster[] = [];
  for (const r of rates) {
    if (r.status !== 'active' || r.priceType !== 'flat') continue;
    if ((r.productCategory || 'normal') !== 'normal') continue;
    if (!(r.districtName || '').includes('+')) continue;
    if (!isEffective(refDate, r.effectiveFrom, r.effectiveTo)) continue;
    // แยกจุดในใบ: อยู่ในจังหวัดของชุด / อยู่จังหวัดอื่น (นับไม่ซ้ำ)
    const inDistricts = new Set<string>(), outKeys = new Set<string>();
    const inRaw: string[] = [];
    for (const d of dests) {
      if (provOk(d.province, r)) {
        const k = normDistrict(d.district);
        if (!inDistricts.has(k)) { inDistricts.add(k); inRaw.push(d.district); }
      } else outKeys.add(normProvince(d.province) + '|' + normDistrict(d.district));
    }
    if (!inRaw.length) continue;
    const rDistricts = r.districtName.split('+').map((s) => stripParen(s)).filter(Boolean);
    // ทุกอำเภอในชุดต้องจับกับอำเภอในใบ (ในจังหวัดเดียวกับชุด) "คนละจุดกัน" ได้ครบ
    // dm เป็น substring -> "เมืองปาน" ในใบจับได้ทั้ง "เมือง" และ "เมืองปาน" ของชุด "เมือง+เมืองปาน"
    // ถ้าแค่เช็คว่าทุกชื่อมีคู่ ใบที่ไม่ได้ไป อ.เมือง จะได้ราคาชุด (Codex P2) -> บังคับจับคู่ 1:1
    if (rDistricts.length > inRaw.length || !coverDistinct(rDistricts, inRaw, dm)) continue;
    // ราคาเฉพาะรอบ (ถ้ามี) ทับราคาหลัก — เหมือน matchRate/matchTieredFlat
    const ov = overrides?.get(r.id);
    const eff = ov ? ov.price : r.price;
    matched.push(r);
    if (outKeys.size === 0 && rDistricts.length === inRaw.length) {
      if (exact === null || eff < exact) exact = eff;      // ตรงชุดพอดี
    } else if (floor === null || eff > floor) floor = eff;  // ครบชุด + มีจุดอื่นเพิ่ม (ในหรือนอกจังหวัด)
  }
  // ชุดเดียวกัน (สลับลำดับ/เขียนต่างกัน) แต่ราคาไม่เท่ากัน
  for (const a of matched) {
    const b = matched.find((x) => x.id !== a.id && rateRowKey(x) === rateRowKey(a) && !samePrice(x, a, overrides));
    if (b) return { exact, floor, conflict: conflictText(a, b, overrides) };
  }
  return { exact, floor };
}

// ราคาเหมาแบบมีเงื่อนไขพิเศษ: จำนวนกล่อง(ขั้นบันได) + ชื่อผู้รับ/ผู้ส่ง/สินค้า
// เช่น CP All ลำพูน (1-150=500, 151+=1200) หรือ adidas (สินค้า AD จากคูห์เน่ = เหมาต่อจังหวัด)
export function matchTieredFlat(
  ctx: { province: string; totalBoxes: number; receiverNames: string[]; senderNames: string[]; productNames: string[] },
  rates: RateMaster[],
  refDate: string,
  overrides?: Map<string, { price: number; pieceThreshold: number | null }>,
  onMatch?: (r: RateMaster) => void // แถวที่ถูกเลือก (ใช้ตรวจราคาชนกัน)
): number | null {
  // รองรับหลายคำสะกดคั่นด้วย | เช่น "วิ่งย่อยไม่เกิน 13 จุด|วิ่งย่อย≤13จุด" (เหมือน keyword ของกฎตัวหาร)
  const anyContains = (arr: string[], kw: string) => arr.some((n) => textContainsAny(n, kw));
  for (const r of rates) {
    if (r.status !== 'active' || r.priceType !== 'flat') continue;
    if ((r.productCategory || 'normal') !== 'normal') continue;
    // เป็นกฎพิเศษเท่านั้น (มีเงื่อนไขข้อใดข้อหนึ่ง)
    if (r.minQty == null && r.maxQty == null && !r.receiverKeyword && !r.senderKeyword && !r.productKeyword) continue;
    if (!isEffective(refDate, r.effectiveFrom, r.effectiveTo)) continue;
    const provOk =
      placeContains(ctx.province, r.provinceName) ||
      placeContains(ctx.province, r.provinceShort) ||
      placeContains(r.provinceName, ctx.province);
    if (!provOk) continue;
    if (r.receiverKeyword && !anyContains(ctx.receiverNames, r.receiverKeyword)) continue;
    if (r.senderKeyword && !anyContains(ctx.senderNames, r.senderKeyword)) continue;
    if (r.productKeyword && !anyContains(ctx.productNames, r.productKeyword)) continue;
    if (r.minQty != null && ctx.totalBoxes < r.minQty) continue;
    if (r.maxQty != null && ctx.totalBoxes > r.maxQty) continue;
    // ราคาเฉพาะรอบ (ถ้ามี) ทับราคาหลักของ rate row นี้ — เหมือน matchRate
    const ov = overrides?.get(r.id);
    onMatch?.(r);
    return ov ? ov.price : r.price;
  }
  return null;
}

// ราคาเก็บคืนที่ผูกกับชื่อร้าน(ผู้ส่ง)/ผู้รับ — ชนะราคาเก็บคืนตามจังหวัด
function findCollectByKeyword(r: { senderName: string; receiverName: string }, rates: RateMaster[], refDate: string): RateMaster | undefined {
  return rates.find((x) => {
    if (x.status !== 'active' || x.productCategory !== 'collect_back' || x.priceType !== 'piece') return false;
    if (!isEffective(refDate, x.effectiveFrom, x.effectiveTo)) return false;
    if (!x.senderKeyword && !x.receiverKeyword) return false; // ต้องระบุชื่ออย่างน้อย 1
    if (x.senderKeyword && !textContains(r.senderName, x.senderKeyword)) return false;
    if (x.receiverKeyword && !textContains(r.receiverName, x.receiverKeyword)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// คำนวณ 1 ใบรับสินค้า: ปรับจำนวนตามตัวหาร -> billingQty
//   special_qty = จำนวนสินค้าที่เข้ากฎ
//   converted_qty = ROUND(special_qty / divisor)
//   billing_qty = total_qty - special_qty + converted_qty
// ---------------------------------------------------------------------------
export function computeReceipt(
  extracted: ExtractedReceipt,
  ctx: {
    groups: ReceiverGroup[];
    aliases: ReceiverGroupAlias[];
    rules: ProductConversionRule[];
    rates: RateMaster[];
    rateOverrides?: Map<string, { price: number; pieceThreshold: number | null }>;
    manualBoxSenders: ManualBoxSender[];
    destOverrides?: DestinationOverride[];
    refDate: string;
    fallbackProvince: string;
    fallbackDistrict: string;
    collectBackHalfPiece?: boolean; // true = เก็บคืนคิดครึ่งราคาชิ้นปกติ (นครสวรรค์)
  },
  idFactory: () => string
): TripReceipt {
  const group = matchReceiverGroup(extracted.receiverName, ctx.groups, ctx.aliases);
  const groupId = group ? group.id : null;

  // ปลายทางของจุดส่งนี้ (ถ้าใบรับไม่ระบุ ใช้ของใบกระจาย)
  let provinceRaw = (extracted.provinceRaw || '').trim() || ctx.fallbackProvince;
  let districtRaw = (extracted.districtRaw || '').trim() || ctx.fallbackDistrict;
  // แก้ปลายทาง: ใบกระจายระบุผิด — จับคีย์เวิร์ดจากชื่อผู้รับ + ทุกบรรทัดสินค้า/โน้ต (*...*)
  let destCorrected = false, origProvince: string | undefined, origDistrict: string | undefined, destFixKeyword: string | undefined;
  // จับจากชื่อผู้รับ + ผู้ส่ง (งานเก็บคืนใช้ผู้ส่งเป็นปลายทางจริง) + ทุกบรรทัดสินค้า/โน้ต
  const destHay = [extracted.receiverName, extracted.senderName, ...(extracted.items || []).map((it) => it.productName)].join('  ');
  // โน้ตเปลี่ยนปลายทาง "*ส่ง...*" (เตือนให้ตรวจ แม้ยังไม่มีกฎ)
  const destNote = (extracted.items || []).map((it) => (it.productName || '').trim()).find((p) => /\*\s*ส่ง/.test(p));
  const ov = (ctx.destOverrides || []).find((o) => o.status === 'active' && o.keyword && textContains(destHay, o.keyword));
  if (ov && (ov.province || ov.district)) {
    origProvince = provinceRaw; origDistrict = districtRaw;
    if (ov.province) provinceRaw = ov.province;
    if (ov.district) districtRaw = ov.district;
    destCorrected = true; destFixKeyword = ov.keyword;
  }
  const rateParams = { provinceRaw, districtRaw, refDate: ctx.refDate };
  const rm = matchRate(rateParams, ctx.rates, ctx.rateOverrides, 'normal');
  const flatPrice = rm.flat ? rm.flat.rateValue : null;
  const piecePrice = rm.piece ? rm.piece.rateValue : null;
  const pieceThreshold = rm.flat?.threshold ?? rm.piece?.threshold ?? null;
  // ราคาเก็บคืน:
  //  A) นครสวรรค์ (collectBackHalfPiece): = ครึ่งของราคาชิ้นปกติของปลายทางนั้น อัตโนมัติ
  //     ไม่มีราคาชิ้น -> collectPrice=null -> เตือน+บันทึกไม่ได้ (จัดการที่ระดับใบกระจาย)
  //  B) สาขาอื่น: ตาราง collect_back แยก — จับตามชื่อร้าน(ผู้ส่ง)/ผู้รับ ก่อน ไม่งั้นจับตามจังหวัด (พิษณุโลก)
  let collectPrice: number | null;
  if (ctx.collectBackHalfPiece) {
    collectPrice = piecePrice != null ? round2(piecePrice / 2) : null;
  } else {
    const collectByKw = findCollectByKeyword(extracted, ctx.rates, ctx.refDate);
    collectPrice = collectByKw ? collectByKw.price : (matchRate(rateParams, ctx.rates, undefined, 'collect_back').piece?.rateValue ?? null);
  }
  // ราคาเก็บคืน "เหมา" ของปลายทาง (ถ้ามี) — ใช้เฉพาะเที่ยวเก็บคืนอย่างเดียว เทียบกับยอดชิ้นแล้วเลือกสูงกว่า
  // (สาขาแบบครึ่งราคา/half ไม่ใช้ราคาเหมา)
  const collectFlatPrice = ctx.collectBackHalfPiece
    ? null
    : (matchRate(rateParams, ctx.rates, undefined, 'collect_back').flat?.rateValue ?? null);
  const peatPrice = matchRate(rateParams, ctx.rates, undefined, 'peat_mass').piece?.rateValue ?? null;

  // แยกประเภทสินค้า จับได้ทั้ง "เก็บสินค้าคืน" "เก็บของคืน" และ "สินค้าเก็บคืน"
  //  - นครสวรรค์ (half): จับด้วยชื่อเสมอ แม้ไม่มีราคาชิ้น (เพื่อเตือน+บล็อกบันทึก ไม่ปล่อยเป็นงานปกติ)
  //  - สาขาอื่น: ต้องมีราคา collect_back ก่อน ไม่งั้นถือเป็นงานปกติ (พฤติกรรมเดิม)
  const isCollect = (it: ExtractedReceiptItem) =>
    COLLECT_BACK_RE.test(it.productName) && (ctx.collectBackHalfPiece || collectPrice != null);
  // Peat: ครอบ "Peat mass" + "Peat Ash" (ขาว-ฟ้า) — ใช้ราคา/เส้นทางเดียวกัน (เฉพาะปลายทางที่มีราคา peat_mass)
  const isPeat = (it: ExtractedReceiptItem) => peatPrice != null && /peat\s*(mass|ash)/i.test(it.productName || '');
  const normalItems = extracted.items.filter((it) => !isCollect(it) && !isPeat(it));
  const collectQty = extracted.items.filter(isCollect).reduce((s, it) => s + (it.quantity || 0), 0);
  const peatQty = extracted.items.filter(isPeat).reduce((s, it) => s + (it.quantity || 0), 0);
  const normalQty = trunc2(normalItems.reduce((s, it) => s + (it.quantity || 0), 0));
  // นับทุกบรรทัด (รวม "*** โปรดระบุ ***") ให้ยอดตรงกับใบกระจาย
  const totalQty = trunc2(extracted.items.reduce((sum, it) => sum + (it.quantity || 0), 0));

  // ผู้ส่งนี้ส่งเป็นชิ้น ต้องกรอกจำนวนกล่องเอง?
  const requiresManualBox = ctx.manualBoxSenders.some(
    (s) => s.status === 'active' && textContains(extracted.senderName, s.senderKeyword)
  );
  const manualBoxQty = typeof extracted.manualBoxQty === 'number' ? extracted.manualBoxQty : null;

  const adjustments: ReceiptAdjustment[] = [];
  const divisorSkipped: { productName: string; qty: number; divisor: number; groupTotal: number }[] = [];
  let billingQty = normalQty; // คิดค่าเที่ยวงานปกติเท่านั้น (เก็บคืน/Peat คิดแยก)

  // ถ้าผู้ส่งต้องกรอกกล่องเอง: ใช้จำนวนกล่อง เป็น billingQty (ไม่ใช้ตัวหาร)
  if (requiresManualBox) {
    billingQty = manualBoxQty ?? 0;
  } else {
    // รวมสินค้าที่เข้ากฎ "ตัวหารเดียวกัน" ในใบรับ (ข้ามแบรนด์ เช่น ยูปี้ + พริงเกิลส์ ที่หาร 3)
    // -> รวมจำนวนทั้งหมดที่หาร 3 แล้วค่อยหารทีเดียว เช่น 1 + 4 = 5 ÷3 = 2
    const groups = new Map<number, { rule: ProductConversionRule; items: ExtractedReceiptItem[]; sumQty: number }>();
    for (const item of normalItems) {
      const rule = findConversionRule(
        {
          senderName: extracted.senderName,
          receiverName: extracted.receiverName,
          receiverGroupId: groupId,
          productName: item.productName,
          province: provinceRaw,
          refDate: ctx.refDate,
        },
        ctx.rules
      );
      if (!rule) continue;
      const g = groups.get(rule.divisor) || { rule, items: [], sumQty: 0 };
      g.items.push(item); g.sumQty = trunc2(g.sumQty + (item.quantity || 0));
      groups.set(rule.divisor, g);
    }
    for (const g of groups.values()) {
      // รวมแล้วยังน้อยกว่าตัวหาร -> ไม่หาร แต่ติดธงไว้ให้ไฮไลท์
      if (g.sumQty < g.rule.divisor) {
        for (const it of g.items) divisorSkipped.push({ productName: it.productName, qty: it.quantity || 0, divisor: g.rule.divisor, groupTotal: g.sumQty });
        continue;
      }
      const convertedQty = applyRounding(g.sumQty / g.rule.divisor, g.rule.roundingMethod);
      billingQty = trunc2(billingQty - g.sumQty + convertedQty);
      const names = g.items.map((i) => i.productName);
      adjustments.push({
        productName: names.length === 1 ? names[0] : `${names[0]} +${names.length - 1} รายการ`,
        originalQty: g.sumQty,
        specialQty: g.sumQty,
        divisor: g.rule.divisor,
        convertedQty,
        ruleId: g.rule.id,
        note: names.length === 1 ? `${g.sumQty} ÷${g.rule.divisor} = ${convertedQty}` : `${g.items.map((i) => i.quantity || 0).join('+')} = ${g.sumQty} ÷${g.rule.divisor} = ${convertedQty}`,
        items: names,
      });
    }
  }

  return {
    id: idFactory(),
    receiptNo: extracted.receiptNo,
    receiverName: extracted.receiverName,
    senderName: extracted.senderName,
    receiverGroupId: groupId,
    totalQty,
    billingQty,
    normalQty,
    collectQty,
    collectPrice,
    collectFlatPrice,
    peatQty,
    peatPrice,
    hasAdjustment: adjustments.length > 0,
    adjustments,
    divisorSkipped,
    items: extracted.items,
    provinceRaw,
    districtRaw,
    flatPrice,
    piecePrice,
    pieceThreshold,
    receiptAmount: 0, // คำนวณจริงในระดับใบกระจาย (หลังรู้ว่าเลือกเหมา/ชิ้น)
    requiresManualBox,
    manualBoxQty,
    destCorrected,
    origProvince,
    origDistrict,
    destFixKeyword,
    destNote,
  };
}

// ---------------------------------------------------------------------------
// คำนวณ 1 ใบกระจาย: รวมใบรับ -> จับราคา -> ค่าเที่ยว + warnings
// ---------------------------------------------------------------------------
export function computeTripDocument(
  extracted: ExtractedTripDocument,
  ctx: {
    cycleId: string;
    cycle: { year: number; month: number; half: CycleHalf };
    vehicles: Vehicle[];
    rates: RateMaster[];
    rateOverrides?: Map<string, { price: number; pieceThreshold: number | null }>;
    groups: ReceiverGroup[];
    aliases: ReceiverGroupAlias[];
    rules: ProductConversionRule[];
    manualBoxSenders: ManualBoxSender[];
    destOverrides?: DestinationOverride[];
    minBoxes?: number | null;
    collectBackHalfPiece?: boolean; // true = เก็บคืนคิดครึ่งราคาชิ้นปกติ (นครสวรรค์)
    fileName: string;
  },
  idFactory: () => string
): TripDocument {
  const warnings: string[] = [];
  const refDate = extracted.documentDate;

  // ตรวจวันที่
  if (!refDate || !halfOfDate(refDate)) {
    warnings.push('อ่านวันที่ไม่ได้ — ต้องแก้ไขก่อนคำนวณ');
  } else if (!isDateInCycle(refDate, ctx.cycle)) {
    warnings.push(`วันที่ ${refDate} อยู่นอกรอบที่เลือก (${ctx.cycle.year}-${String(ctx.cycle.month).padStart(2, '0')} รอบ ${ctx.cycle.half === 'first' ? '1-15' : '16-31'})`);
  }

  // จับรถ (ตัดคำว่า "ตู้" ออกก่อนเทียบ)
  const vehicle = ctx.vehicles.find(
    (v) => normPlate(v.plateNo) === normPlate(extracted.plateNo) && v.status === 'active'
  );
  if (!vehicle) {
    warnings.push(`ทะเบียนรถ "${extracted.plateNo}" ไม่อยู่ใน Master รายชื่อรถร่วม`);
  }

  // คำนวณใบรับ (แต่ละใบมีปลายทาง+ราคาของตัวเอง)
  const receipts: TripReceipt[] = extracted.receipts.map((r) =>
    computeReceipt(
      r,
      {
        groups: ctx.groups, aliases: ctx.aliases, rules: ctx.rules, rates: ctx.rates,
        rateOverrides: ctx.rateOverrides,
        manualBoxSenders: ctx.manualBoxSenders, destOverrides: ctx.destOverrides, refDate,
        fallbackProvince: extracted.provinceRaw, fallbackDistrict: extracted.districtRaw,
        collectBackHalfPiece: ctx.collectBackHalfPiece,
      },
      idFactory
    )
  );

  // เตือน: ผู้ส่งต้องกรอกจำนวนกล่อง แต่ยังไม่ได้กรอก
  for (const r of receipts) {
    if (r.requiresManualBox && (r.manualBoxQty == null || r.manualBoxQty <= 0)) {
      warnings.push(`ใบรับ ${r.receiptNo}: ผู้ส่ง "${r.senderName}" ส่งเป็นชิ้น — ต้องกรอกจำนวนกล่องก่อนบันทึก`);
    }
  }

  const totalQty = trunc2(receipts.reduce((s, r) => s + r.totalQty, 0));
  const billingQty = trunc2(receipts.reduce((s, r) => s + r.billingQty, 0));

  if (totalQty <= 0) warnings.push('จำนวนสินค้าเป็น 0 หรืออ่านไม่ได้');

  // เตือน: เข้าข่ายกลุ่มแม็คโคร/เซลส์ + สินค้าเข้าข่าย แต่ไม่มีกฎตัวหาร
  for (const r of receipts) {
    for (const it of r.items) {
      const looksSpecial =
        textContains(it.productName, 'ยูปี้') || textContains(it.productName, 'พริงเกิล');
      const hasRuleApplied = r.adjustments.some((a) => a.productName === it.productName);
      if (looksSpecial && r.receiverGroupId && !hasRuleApplied) {
        warnings.push(`สินค้า "${it.productName}" ในใบรับ ${r.receiptNo} เข้าข่ายตัวหารแต่ไม่เจอกฎใน Master`);
      }
    }
  }

  // ราคาที่มีให้เลือก (ระดับใบกระจาย — รวมจากทุกจุด)
  const anyFlat = receipts.some((r) => r.flatPrice != null);
  const anyPiece = receipts.some((r) => r.piecePrice != null);
  // ราคาชิ้นของเที่ยว = สูงสุดในบรรดาจุดที่มีราคาชิ้น
  // ปลายทาง "เหมาอย่างเดียว" (มีราคาเหมา ไม่มีราคาชิ้น) ที่ถูกรวมในเที่ยวคิดชิ้น -> ยืมราคาชิ้นของเที่ยวมาคิด
  // เช่น พรหมพิราม (เหมา 1000): ส่งเดี่ยว=เหมา 1000 · แต่ส่งรวมอุตรดิตถ์(คิดชิ้น) -> คิด 7.40/ชิ้น ตามเที่ยว
  const docPiecePrice = anyPiece ? Math.max(...receipts.filter((r) => r.piecePrice != null).map((r) => r.piecePrice as number)) : 0;
  const piecePriceFor = (r: TripReceipt): number | null =>
    r.piecePrice != null ? r.piecePrice : (r.flatPrice != null && docPiecePrice > 0 ? docPiecePrice : null);

  // ราคาชุดอำเภอ: ถ้าใบส่งหลายอำเภอ (งานปกติ) ตรงชุดที่ตั้งไว้ ใช้ราคาเหมาของชุดแทนเหมาสูงสุด
  // จุดปลายทาง = (จังหวัด, อำเภอ) ของทุกจุดงานปกติ — เทียบชุดรายจังหวัด (ดู matchCombinedFlatDests)
  const docProvince = receipts.find((r) => r.normalQty > 0)?.provinceRaw || extracted.provinceRaw;
  // จุดที่ไม่มีชื่อจังหวัด -> ใช้จังหวัดหลักของใบ (จุดงานปกติแรกที่มีจังหวัด / หัวใบ) ไม่งั้นค่าว่างไม่ match ชุดไหน
  const fallbackProv = receipts.find((r) => r.normalQty > 0 && (r.provinceRaw || '').trim())?.provinceRaw || extracted.provinceRaw || '';
  const docDests = receipts
    .filter((r) => r.normalQty > 0 && (r.districtRaw || '').trim())
    .map((r) => ({ province: (r.provinceRaw || '').trim() || fallbackProv, district: (r.districtRaw || '').trim() }));
  // ข้ามเมื่อใบมีปลายทางเดียว (นับไม่ซ้ำ จังหวัด|อำเภอ) — ชุดต้องมี ≥2 อำเภอ จับไม่ได้อยู่แล้ว
  const docDestCount = new Set(docDests.map((d) => d.province.replace(/\s/g, '') + '|' + d.district.replace(/\s/g, ''))).size;
  const combo = docDestCount >= 2
    ? matchCombinedFlatDests(docDests, ctx.rates, refDate, ctx.rateOverrides)
    : { exact: null, floor: null, conflict: undefined };
  let combinedFlat: number | null = combo.exact;
  // ไม่ตรงชุดพอดี -> ลองแบบ "ชุดเป็นส่วนหนึ่งของใบ": ใบวิ่งครบชุด + มีจุดอื่นเพิ่ม (รวมจุดต่างจังหวัด)
  // ราคาชุด = "พื้น" (floor): ใบวิ่งครบชุดต้องไม่ได้น้อยกว่าราคาชุด และไม่น้อยกว่าเหมาสูงสุดต่อจุด
  // -> flatTotal = max(เหมาสูงสุดทุกจุด, ราคาชุดสูงสุดที่ครบ) — ถูกทุก combination แม้ใบครอบหลายชุด
  // (Codex P2: เลือกชุดก่อนแล้วค่อยคิดจุดนอกชุด อาจแพ้ combination อื่น — ใช้ max รวมตัดปัญหา)
  let combinedIsSubsetFloor = false; // subset = แค่ยกพื้นราคาเหมา ไม่บังคับทั้งใบเป็นเหมา (ชิ้นยังแข่งได้)
  if (combinedFlat == null) {
    const subFloor = combo.floor;
    if (subFloor != null) {
      const maxFlatAll = Math.max(0, ...receipts.filter((r) => r.flatPrice != null).map((r) => r.flatPrice as number));
      combinedFlat = Math.max(subFloor, maxFlatAll);
      combinedIsSubsetFloor = true;
    }
  }

  // ราคาเหมาแบบเงื่อนไขพิเศษ (จำนวนกล่อง/ผู้รับ/ผู้ส่ง/สินค้า) เช่น CP All ลำพูน, adidas
  const totalBoxes = trunc2(receipts.reduce((s, r) => s + r.totalQty, 0));
  let tieredRow: RateMaster | undefined;
  const tieredFlat = matchTieredFlat({
    province: docProvince,
    totalBoxes,
    receiverNames: receipts.map((r) => r.receiverName),
    senderNames: receipts.map((r) => r.senderName),
    // รวมโน้ตท้ายใบ (เช่น "วิ่งย่อยไม่เกิน 13 จุด") เข้าไปด้วย เพื่อจับราคาเหมาแบบมีเงื่อนไขจากโน้ต
    productNames: [...receipts.flatMap((r) => r.items.map((it) => it.productName)), extracted.docNote || ''],
  }, ctx.rates, refDate, ctx.rateOverrides, (r) => { tieredRow = r; });

  // เตือนจำนวนกล่องขั้นต่ำต่อเที่ยว (เช่น เชียงใหม่ ต้อง >=190) — ยกเว้นเที่ยวที่เข้าราคาขั้นบันได
  if (ctx.minBoxes != null && tieredFlat == null && totalBoxes < ctx.minBoxes) {
    warnings.push(`จำนวน ${totalBoxes} กล่อง ต่ำกว่าขั้นต่ำ ${ctx.minBoxes} กล่อง/เที่ยว — ต้องแก้ไขให้ถึง ${ctx.minBoxes}`);
  }

  // ยอดถ้าคิดเหมา (ขั้นบันได > ชุดอำเภอ > เหมาสูงสุด) vs ยอดถ้าคิดชิ้น (รวมทุกจุด)
  const maxFlat = anyFlat ? Math.max(...receipts.filter((r) => r.flatPrice != null).map((r) => r.flatPrice as number)) : 0;
  const flatTotal = tieredFlat ?? combinedFlat ?? maxFlat;
  const pieceTotal = anyPiece ? receipts.reduce((s, r) => { const pp = piecePriceFor(r); return s + (pp != null ? r.billingQty * pp : 0); }, 0) : 0;

  // จุดตัดชิ้นของใบนี้ (ใช้ตัวแรกที่เจอ — ปกติทั้งใบเป็นจังหวัดเดียวกัน)
  const docThreshold = receipts.map((r) => r.pieceThreshold).find((t) => t != null) ?? null;
  // อัตโนมัติ (เมื่อมีทั้งเหมา+ชิ้น):
  //  - มีจุดตัด -> จำนวนคิดค่าเที่ยว(หลังหาร) <=จุดตัด=เหมา, >จุดตัด=ชิ้น (กำแพงเพชร)
  //  - ไม่มีจุดตัด -> "สูงกว่า": เลือกอันที่ยอดเงินมากกว่า (พิษณุโลก/สุโขทัย/อุตรดิตถ์/เพชรบูรณ์)
  const hasFlat = anyFlat || combinedFlat != null || tieredFlat != null;
  let autoType: PriceType | null = null;
  if (hasFlat && anyPiece) {
    if (docThreshold != null) autoType = billingQty <= docThreshold ? 'flat' : 'piece';
    else autoType = pieceTotal > flatTotal ? 'piece' : 'flat';
  }
  // ราคาขั้นบันได / ส่งหลายอำเภอตรงชุดพอดี -> คิดราคาเหมาเสมอ
  // (subset floor ไม่บังคับ — แค่ยกพื้นราคาเหมา ใบจำนวนมากที่คิดชิ้นแพงกว่ายังคิดชิ้นตามปกติ)
  if ((combinedFlat != null && !combinedIsSubsetFloor) || tieredFlat != null) autoType = 'flat';
  // subset floor: แม้จุดตัดชี้ให้คิดชิ้น แต่ถ้ายอดชิ้น "ต่ำกว่า" ราคาพื้นชุด -> ใช้เหมา (พื้นชุด)
  // กติกา: ใบที่วิ่งครบชุดต้องไม่ได้น้อยกว่าราคาชุด (Codex P2: จุดตัด+ชิ้นถูก เลี่ยงพื้นได้)
  if (autoType === 'piece' && combinedIsSubsetFloor && combinedFlat != null && pieceTotal < combinedFlat) autoType = 'flat';

  // เลือกแบบเดียวกันทั้งใบ: ผู้ใช้เลือกเอง > อัตโนมัติ > default (เหมาก่อน)
  let rateType: PriceType | null = extracted.rateChoice ?? null;
  if (rateType === 'flat' && !hasFlat) rateType = null;
  if (rateType === 'piece' && !anyPiece) rateType = null;
  if (!rateType) rateType = autoType ?? (hasFlat ? 'flat' : anyPiece ? 'piece' : null);

  // มีงานปกติในเที่ยวนี้ไหม (มีผลกับการคิด Peat mass: ผสม=ชิ้นละ 20, อย่างเดียว=ราคาอำเภอ)
  const hasNormal = receipts.some((r) => r.normalQty > 0);
  const PEAT_MIXED_PRICE = 20;
  // ปลายทางที่มี "ค่าเหมาบวกเพิ่มตายตัว" (เช่น ท่าสองยาง +700) = คิดแค่ค่าบวกตายตัว ไม่ต้องมีราคาฐาน (ชิ้น/เหมา)
  // -> ไม่ต้องเตือน "ไม่เจอราคา" (กันบล็อกบันทึกโดยไม่จำเป็น) เพราะ +700 คือค่าของจุดนั้นครบแล้ว
  const receiptHasAddon = (r: TripReceipt) =>
    matchRate({ provinceRaw: r.provinceRaw, districtRaw: r.districtRaw, refDate }, ctx.rates, ctx.rateOverrides, 'fixed_addon').flat != null;

  // ----- งานปกติ (เหมา/ชิ้น) -----
  let normalAmount = 0;
  if (hasNormal) {
    if (rateType === 'piece') {
      for (const r of receipts) {
        if (r.normalQty <= 0) continue;
        const pp = piecePriceFor(r); // ราคาชิ้นของจุดนี้ หรือยืมราคาชิ้นของเที่ยว (ปลายทางเหมาอย่างเดียวที่ถูกรวมในเที่ยวคิดชิ้น)
        // เก็บทศนิยมเต็ม (ไม่ปัดรายใบ) -> ไปปัดครั้งเดียวที่ยอดรวมต่อคัน/ต่อใบ ตามหลักบัญชี
        // ถ้าปัดตรงนี้ ผลรวมจะเพี้ยนจากการปัดสะสม เช่น 18 ใบรับที่สามพราน = 1,912.44 แทนที่จะเป็น 1,912.43
        if (pp != null) { r.receiptAmount = r.billingQty * pp; normalAmount += r.receiptAmount; }
        else if (receiptHasAddon(r)) warnings.push(`ปลายทาง "${r.provinceRaw} ${r.districtRaw}" (ใบรับ ${r.receiptNo}): คิดค่าเหมาบวกเพิ่มตายตัวเท่านั้น — กล่องไม่คิดชิ้น`);
        else warnings.push(`ปลายทาง "${r.provinceRaw} ${r.districtRaw}" (ใบรับ ${r.receiptNo}) ไม่เจอราคาชิ้น`);
      }
    } else if (rateType === 'flat') {
      // ราคาชุดอำเภอ (ถ้าเจอ) > เหมาสูงสุดต่อจุด
      if (flatTotal > 0) {
        normalAmount = flatTotal;
        for (const r of receipts) if (r.normalQty > 0 && r.flatPrice != null) r.receiptAmount = r.flatPrice;
      } else if (receipts.some((r) => r.normalQty > 0 && !receiptHasAddon(r))) {
        warnings.push('ไม่เจอราคาเหมาของปลายทางใดเลย');
      }
    } else {
      warnings.push('ไม่เจอ Master ราคาขนส่งของปลายทาง (งานปกติ)');
    }
  }

  // ----- เก็บสินค้าคืน -----
  // เที่ยว "เก็บคืนอย่างเดียว" (ไม่มีงานปกติ + ไม่มี Peat) และมีราคาเหมาเก็บคืน
  //   -> เลือกยอดสูงกว่าระหว่าง "เหมา" (คิดครั้งเดียว/เที่ยว) กับ "รวมราคาชิ้นทุกจุด"
  // ผสมงานปกติ / ไม่มีราคาเหมา -> คิดราคาชิ้นต่อจุดเหมือนเดิม
  const hasCollect = receipts.some((r) => r.collectQty > 0);
  const hasPeatWork = receipts.some((r) => r.peatQty > 0);
  const collectOnly = hasCollect && !hasNormal && !hasPeatWork;
  const collectFlatRates = receipts.filter((r) => r.collectQty > 0 && r.collectFlatPrice != null).map((r) => r.collectFlatPrice as number);
  const collectFlat = collectFlatRates.length ? Math.max(...collectFlatRates) : 0; // ราคาเหมาสูงสุดต่อจุด คิดครั้งเดียว
  const collectPieceTotal = round2(receipts.reduce((s, r) => s + (r.collectQty > 0 && r.collectPrice != null ? r.collectQty * r.collectPrice : 0), 0));

  let collectAmount = 0;
  if (collectOnly && collectFlat > 0) {
    const useFlat = collectFlat >= collectPieceTotal; // เสมอกัน -> ใช้เหมา
    collectAmount = useFlat ? collectFlat : collectPieceTotal;
    if (useFlat) {
      // คิดเหมาครั้งเดียวต่อเที่ยว -> ลงยอดที่จุดเก็บคืนจุดแรก
      const first = receipts.find((r) => r.collectQty > 0);
      if (first) first.receiptAmount = round2(first.receiptAmount + collectFlat);
    } else {
      for (const r of receipts) {
        if (r.collectQty > 0 && r.collectPrice != null) r.receiptAmount = round2(r.receiptAmount + round2(r.collectQty * r.collectPrice));
      }
    }
  } else {
    for (const r of receipts) {
      if (r.collectQty > 0 && r.collectPrice != null) {
        const a = round2(r.collectQty * r.collectPrice);
        r.receiptAmount = round2(r.receiptAmount + a);
        collectAmount += a;
      } else if (r.collectQty > 0) {
        // ไม่เจอราคา -> warning เข้าเงื่อนไข /ไม่เจอ.*ราคา/ ของ Review = บล็อกบันทึก
        warnings.push(
          ctx.collectBackHalfPiece
            ? `เก็บสินค้าคืน ใบรับ ${r.receiptNo}: ไม่เจอราคาชิ้นปกติของ "${r.districtRaw ? 'อ.' + r.districtRaw + ' ' : ''}จ.${r.provinceRaw}" — คิดครึ่งราคาไม่ได้ (ต้องเพิ่มราคาชิ้นใน Master ก่อน)`
            : `เก็บสินค้าคืน ใบรับ ${r.receiptNo}: ไม่เจอราคาเก็บคืนของ "${r.provinceRaw}"`
        );
      }
    }
    collectAmount = round2(collectAmount);
  }

  // ----- Peat mass (ผสมงานอื่น=ชิ้นละ 20, อย่างเดียว=ราคาอำเภอ 26-47) -----
  let peatAmount = 0;
  for (const r of receipts) {
    if (r.peatQty <= 0) continue;
    const rate = hasNormal ? PEAT_MIXED_PRICE : r.peatPrice;
    if (rate == null) { warnings.push(`Peat mass ใบรับ ${r.receiptNo}: ไม่เจอราคา Peat mass ของ "${r.districtRaw}"`); continue; }
    const a = round2(r.peatQty * rate);
    r.receiptAmount = round2(r.receiptAmount + a);
    peatAmount += a;
  }

  // ----- ค่าเหมาบวกเพิ่มตายตัว (เช่น ท่าสองยาง +700) — ครั้งเดียวต่อปลายทาง ไม่เข้า max -----
  let addonAmount = 0;
  const addonSeen = new Set<string>();
  const addonByDest: { prov: string; dist: string; amount: number }[] = [];
  for (const r of receipts) {
    const key = (r.provinceRaw || '') + '|' + (r.districtRaw || '');
    if (addonSeen.has(key)) continue;
    const a = matchRate({ provinceRaw: r.provinceRaw, districtRaw: r.districtRaw, refDate }, ctx.rates, ctx.rateOverrides, 'fixed_addon').flat;
    if (a) { addonAmount += a.rateValue; addonSeen.add(key); addonByDest.push({ prov: r.provinceRaw || '', dist: r.districtRaw || '', amount: a.rateValue }); }
  }

  // ----- ราคาชนกัน: แถวชื่อเดียวกันราคาไม่เท่ากัน -> ห้ามบันทึกจนกว่า admin จะเลือก (server + หน้าตรวจจับจากคำเตือนนี้) -----
  // ตรวจ "ทุกราคาที่ใบนี้ใช้คิดเงินจริง" และเฉพาะราคานั้น:
  //   ตรวจขาด = จ่ายผิดเงียบ ๆ ทั้งที่แผงแดงบอกว่ากันไว้ · ตรวจเกิน = ใบที่คิดถูกอยู่แล้วบันทึกไม่ได้
  const conflicts = new Set<string>();
  const note = (m?: RateMatch) => { if (m?.conflict) conflicts.add(m.conflict); };
  const noteRow = (row: RateMaster | undefined, overrides?: typeof ctx.rateOverrides) => {
    const rival = row && findRival(row, ctx.rates, overrides, refDate);
    if (row && rival) conflicts.add(conflictText(row, rival, overrides));
  };
  // คนเลือกเหมา/ชิ้นเอง -> ดูเฉพาะแบบที่เลือก · ระบบเลือกให้ -> ทั้งสองแบบมีผลกับการเลือก (Codex P2)
  const forced = extracted.rateChoice && extracted.rateChoice === rateType ? rateType : null;
  const useFlat = hasNormal && forced !== 'piece', usePiece = hasNormal && forced !== 'flat';
  if (useFlat) noteRow(tieredRow, ctx.rateOverrides);
  if (useFlat && tieredFlat == null && combo.conflict) conflicts.add(combo.conflict);
  // เหมาทั้งใบ (ขั้นบันได/ชุดอำเภอตรงพอดี) ไม่ได้ใช้ราคาต่อจุดเลย
  const wholeFlat = rateType === 'flat' && (tieredFlat != null || (combinedFlat != null && !combinedIsSubsetFloor));
  const checkedDest = new Set<string>();
  for (const r of receipts) {
    const at = { provinceRaw: r.provinceRaw, districtRaw: r.districtRaw, refDate };
    const halfCollect = !!ctx.collectBackHalfPiece && r.collectQty > 0; // ครึ่งของราคาชิ้นงานปกติ
    const k = `${r.provinceRaw}|${r.districtRaw}|${halfCollect}`;
    if (!checkedDest.has(k)) {
      checkedDest.add(k);
      const m = matchRate(at, ctx.rates, ctx.rateOverrides, 'normal');
      if (useFlat && !wholeFlat) note(m.flat);
      if ((usePiece && !wholeFlat) || halfCollect) note(m.piece);
      note(matchRate(at, ctx.rates, ctx.rateOverrides, 'fixed_addon').flat);
    }
    if (r.collectQty > 0 && !ctx.collectBackHalfPiece) {
      const kw = findCollectByKeyword(r, ctx.rates, refDate);
      const m = matchRate(at, ctx.rates, undefined, 'collect_back');
      if (kw) noteRow(kw); else note(m.piece);
      if (collectOnly) note(m.flat);
    }
    if (r.peatQty > 0 && !hasNormal) note(matchRate(at, ctx.rates, undefined, 'peat_mass').piece); // ผสมงานปกติ = ราคาคงที่ ไม่ดูตาราง
  }
  warnings.push(...conflicts);

  const tripAmount = round2(normalAmount + collectAmount + peatAmount + addonAmount);

  const rateOptions = {
    // ราคาเหมาที่ใช้จริง (พิเศษ/ชุดอำเภอ ถ้ามี > เหมาสูงสุดต่อจุด) — ให้ป้ายตรงกับยอดรวม
    flat: hasFlat ? flatTotal : null,
    piece: anyPiece ? round2(receipts.reduce((s, r) => { const pp = piecePriceFor(r); return s + (pp != null ? r.billingQty * pp : 0); }, 0)) : null,
  };

  return {
    id: idFactory(),
    branchId: '', // กำหนดในชั้น server ตามสาขาที่บันทึก
    cycleId: ctx.cycleId,
    documentNo: extracted.documentNo,
    documentDate: refDate,
    plateNo: extracted.plateNo,
    driverName: vehicle ? vehicle.driverName : '',
    provinceRaw: extracted.provinceRaw,
    districtRaw: extracted.districtRaw,
    rateMasterId: null,
    rateType,
    rateValue: rateType === 'flat' ? rateOptions.flat : null,
    rateOptions,
    // เก็บ "เจตนาคน" ไว้ต่างหาก (null = ระบบเลือกให้อัตโนมัติ)
    // recalculate ใช้ค่านี้ตัดสินว่าจะคงการเลือกไว้ หรือคำนวณใหม่ตามราคาปัจจุบัน
    rateChoiceLocked: extracted.rateChoice ?? null,
    // true = คิดราคาเหมา "ทั้งใบ" (พิเศษ/ชุดอำเภอ) ไม่ใช่ราคาต่อจุด -> UI ซ่อนราคาต่อจุดที่ไม่ได้คิดจริง
    wholeDocFlat: rateType === 'flat' && (tieredFlat != null || combinedFlat != null),
    totalQty,
    billingQty,
    tripAmount: round2(tripAmount),
    breakdown: { normal: round2(normalAmount), collect: round2(collectAmount), peat: round2(peatAmount), addon: round2(addonAmount) },
    addonByDest,
    receipts,
    warnings,
    docNote: extracted.docNote || '',
    fileName: ctx.fileName,
    isVerified: false,
    createdAt: new Date().toISOString(),
  };
}

// ปัดเป็น 2 ตำแหน่งแบบ "ครึ่งขึ้น" (0.005 ขึ้นไป -> ปัดขึ้น) ตามหลักบัญชี
// ทำไมไม่ใช้ Math.round(n*100) ตรงๆ: floating point ทำให้ค่าครึ่งหน่วยต่ำกว่าความจริง
//   1.005*100 = 100.49999999999999 -> ปัดลงเป็น 1.00 (ผิด ต้องได้ 1.01)
// Number.EPSILON (2.2e-16) เล็กเกินกว่าจะชดเชย error ระดับ 1e-14 จึงต้อง toFixed(6) ตัด noise ก่อน
export function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const scaled = Number((n * 100).toFixed(6)); // 100.49999999999999 -> 100.5
  return (Math.sign(scaled) * Math.floor(Math.abs(scaled) + 0.5)) / 100;
}

// ตัดทศนิยมที่ 2 ตำแหน่ง (ไม่ปัดขึ้น) — ใช้กับ "จำนวน" กัน float error เช่น 1.9999999998 -> 1.99
export function trunc2(n: number): number {
  return Math.floor((n + 1e-9) * 100) / 100;
}

// ---------------------------------------------------------------------------
// สรุปยอดต่อทะเบียน (สูตรรับสุทธิ)
//   รายได้ทั้งหมด = รวมค่าเที่ยว
//   หัก 1% = รายได้ทั้งหมด * 1%
//   รับสุทธิ = รายได้ - 1% - ค่าน้ำมัน + ค่าอัพเดทบิล
//             - โทรศัพท์ - GPS - ยืมเงิน - GPS รายปี - ประกัน - อื่นๆ
// ---------------------------------------------------------------------------
export function summarizeByVehicle(
  cycleId: string,
  trips: TripDocument[],
  fuel: FuelEntry[],
  deductions: DeductionEntry[],
  vehicles: Vehicle[]
): VehicleSummary[] {
  // รวมทะเบียนจากทุกแหล่ง โดย dedupe ตาม normPlate (เช่น "3ฒต-983" กับ "3ฒต-983 ตู้" = คันเดียวกัน)
  const plateKeys = new Map<string, string>(); // normKey -> display plate (เลือกชื่อจาก Master ก่อน)
  const addPlate = (p: string) => {
    const key = normPlate(p);
    if (!key) return;
    const master = vehicles.find((v) => normPlate(v.plateNo) === key);
    if (master) plateKeys.set(key, master.plateNo);
    else if (!plateKeys.has(key)) plateKeys.set(key, p);
  };
  trips.filter((t) => t.cycleId === cycleId).forEach((t) => addPlate(t.plateNo));
  fuel.filter((f) => f.cycleId === cycleId).forEach((f) => addPlate(f.plateNo));
  deductions.filter((d) => d.cycleId === cycleId).forEach((d) => addPlate(d.plateNo));

  const out: VehicleSummary[] = [];
  for (const [key, plate] of plateKeys) {
    // ทะเบียนซ้ำ (คันเก่าปิดใช้งาน + คันใหม่) -> ใช้ชื่อคนขับของคันที่ใช้งานอยู่ (กติกาเดียวกับ findVehicle ของใบปะ)
    const same = vehicles.filter((x) => normPlate(x.plateNo) === key);
    const v = same.find((x) => x.status === 'active') || same[0];
    const plateTrips = trips.filter((t) => t.cycleId === cycleId && normPlate(t.plateNo) === key);
    const totalTripAmount = round2(plateTrips.reduce((s, t) => s + t.tripAmount, 0));

    const fuelTotal = round2(
      fuel
        .filter((f) => f.cycleId === cycleId && normPlate(f.plateNo) === key)
        .reduce((s, f) => s + f.amount, 0)
    );

    // แถวสัญญาผ่อนหักที่ "พักงวด" (skipped, amount 0) ไม่ต้องโผล่ในรายงานเป็นบรรทัด 0 บาท
    const plateDeductions = deductions.filter(
      (d) => d.cycleId === cycleId && normPlate(d.plateNo) === key && !d.skipped
    );

    // หัก 1%: คิดจากค่าเที่ยว + รายได้เพิ่มทุกประเภท ยกเว้น "ค่าอัพเดทบิล"
    const isBillUpdate = (d: DeductionEntry) => d.categoryId === 'cat-bill_update' || /อัพ.*บิล/.test(d.label || '');
    const taxableIncome = plateDeductions
      .filter((d) => (d.kind ?? (d.type === 'bill_update' ? 'income' : 'deduction')) === 'income' && !isBillUpdate(d))
      .reduce((s, d) => s + d.amount, 0);
    const deduction1Percent = round2((totalTripAmount + taxableIncome) * 0.01);

    // รวมตามประเภท (category) แบบ data-driven
    const lineMap = new Map<string, SummaryLine>();
    for (const d of plateDeductions) {
      // รองรับข้อมูลเก่าที่ยังไม่มี kind/categoryId
      const kind: MoneyKind = d.kind ?? (d.type === 'bill_update' ? 'income' : 'deduction');
      const categoryId = d.categoryId ?? `cat-${d.type ?? 'other'}`;
      const key = categoryId;
      const existing = lineMap.get(key);
      if (existing) existing.amount = round2(existing.amount + d.amount);
      else lineMap.set(key, { categoryId, label: d.label, kind, amount: round2(d.amount) });
    }
    const lines = [...lineMap.values()];
    const incomeAdd = round2(lines.filter((l) => l.kind === 'income').reduce((s, l) => s + l.amount, 0));
    const deductionTotal = round2(lines.filter((l) => l.kind === 'deduction').reduce((s, l) => s + l.amount, 0));

    const netReceive = round2(
      totalTripAmount - deduction1Percent - fuelTotal + incomeAdd - deductionTotal
    );

    out.push({
      plateNo: plate,
      driverName: v ? v.driverName : '',
      totalTripAmount,
      deduction1Percent,
      fuelTotal,
      incomeAdd,
      deductionTotal,
      lines,
      netReceive,
    });
  }
  return out.sort((a, b) => a.plateNo.localeCompare(b.plateNo));
}
