import express from 'express';
import compression from 'compression';
import path from 'path';
import fs from 'fs';
import { randomUUID, timingSafeEqual, createHash } from 'crypto';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import { getDb, peekCache, peekCacheAsync, warmCacheOnBoot, saveDb, saveRecord, saveRecords, removeRecord, removeRecords, flushCollection, isIdKeyed, usingFirebase } from './server-db.js';
import {
  DatabaseState,
  BillingCycle,
  Branch,
  Vehicle,
  BankAccount,
  RateMaster,
  RateMasterHistory,
  RateOverride,
  ReceiverGroup,
  ReceiverGroupAlias,
  ProductConversionRule,
  ManualBoxSender,
  DestinationOverride,
  MoneyCategory,
  TripDocument,
  FuelEntry,
  DeductionEntry,
  LoanPlan,
  TripNote,
  ExtractedTripDocument,
} from './src/types.js';
import { mergeFromJastran, savedToExtracted, tooManyChanges, jastranSigText } from './src/jastranSync.js';
import { computeTripDocument, normPlate, normDoc, round2, textContains, isDateInCycle, makeCollectBackCheck, matchRate, rateImportNameWarnings, type RateNameIssue } from './src/calc.js';
import { rateRowKey, rateLabel, datesOverlap, cleanDistrict, cleanProvince, isConflictWarning } from './src/rateNames.js'; // กติกากลางชื่อพื้นที่/ราคาชนกัน (r51)
import { bankAccountId, bankDigits, checkAccountNo, findVehicle, planBankImport } from './src/bankAccounts.js'; // เลขบัญชีคนขับ (ใบปะ)
import { parseBankSheets } from './bank-import.js';
import { suspectDupReceipts } from './src/serviceArea.js'; // จับบิลซ้ำจากจัสทราน (ใช้ตัวเดียวกับ frontend)
import { originAllowed, originBlockMessage, parseOriginCodes, invalidOriginInput } from './src/docOrigin.js'; // JB+2 หลัก = สาขาต้นทาง (ใช้ตัวเดียวกับ frontend)
import { parseDistributionExcel, parseRateExcel, parseFuelExcel } from './excel-import.js';
import { registerExperimentalRoutes } from './experimental-routes.js'; // [ทดลอง] แยก 100%
import { startOilPriceScheduler } from './src/experimental/oilPriceScheduler.js'; // [ทดลอง] auto 05:30 ไทย

dotenv.config(); // โหลด .env
dotenv.config({ path: '.env.local', override: true }); // และ .env.local (ทับค่าเดิม)

function isAiEnabled(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return !!key && key !== 'MY_GEMINI_API_KEY';
}

function generateId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).substring(2, 11)}`;
}

let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  if (!aiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('Missing GEMINI_API_KEY environment variable.');
    aiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return aiClient;
}

// แปลง cycle เป็น context สำหรับ calc
function cycleCtx(cycle: BillingCycle) {
  return { year: cycle.year, month: cycle.month, half: cycle.half };
}

// คำนวณ trip ใหม่จาก raw extracted + master ปัจจุบัน
function recomputeTrip(
  db: DatabaseState,
  cycle: BillingCycle,
  extracted: ExtractedTripDocument,
  fileName: string,
  branchId: string
): TripDocument {
  // ราคาเฉพาะรอบ -> map (rateMasterId -> {price, threshold}) ของรอบ+สาขานี้
  // งวดที่ยังไม่ถูกเปิดจริง (ใบแรกของงวด / ตอน preview) -> ใช้ราคาของงวดก่อน = ชุดเดียวกับที่ openCycle จะคัดลอกให้
  //   เดิมใบแรกของงวดได้ราคาหลัก (เหตุจริง 16 ธ.ค.69 JB0426037432 ชิ้น 9.50 แทน 9.54)
  const priceCycleId = db.cycles.some((c) => c.id === cycle.id) ? cycle.id : (prevCycleOf(db, cycle)?.id ?? cycle.id);
  const overrides = new Map<string, { price: number; pieceThreshold: number | null }>();
  db.rateOverrides
    .filter((o) => o.branchId === branchId && o.cycleId === priceCycleId)
    .forEach((o) => overrides.set(o.rateMasterId, { price: o.price, pieceThreshold: o.pieceThreshold ?? null }));

  const branch = db.branches.find((b) => b.id === branchId);
  const branchVehicles = db.vehicles.filter((v) => v.branchId === branchId);
  // กลุ่มราคาของรถคันนี้ (จากทะเบียน) -> เลือกราคาของกลุ่มนั้น + ขั้นต่ำของกลุ่ม
  const vehicle = branchVehicles.find((v) => normPlate(v.plateNo) === normPlate(extracted.plateNo) && v.status === 'active');
  const group = vehicle?.rateGroup || '';
  const groupMin = branch?.rateGroups?.find((g) => g.name === group)?.minBoxes;
  const minBoxes = groupMin !== undefined ? groupMin : (branch?.minBoxes ?? null);
  // ราคาที่ใช้: ของกลุ่มเดียวกัน หรือไม่ระบุกลุ่ม (ใช้ร่วมทุกกลุ่ม)
  const branchRates = db.rateMasters.filter((r) => r.branchId === branchId && (!r.rateGroup || r.rateGroup === group));

  // ใช้รถ/ราคา/กฎของสาขานั้น + ราคาเฉพาะรอบ (ถ้ามี)
  const trip = computeTripDocument(
    extracted,
    {
      cycleId: cycle.id,
      cycle: cycleCtx(cycle),
      vehicles: branchVehicles,
      rates: branchRates,
      rateOverrides: overrides,
      groups: db.receiverGroups.filter((g) => g.branchId === branchId),
      aliases: db.receiverGroupAliases.filter((a) => a.branchId === branchId),
      rules: db.conversionRules.filter((r) => r.branchId === branchId),
      manualBoxSenders: db.manualBoxSenders.filter((m) => m.branchId === branchId),
      destOverrides: db.destinationOverrides.filter((d) => d.branchId === branchId),
      minBoxes,
      collectBackHalfPiece: branch?.collectBackHalfPiece,
      fileName,
    },
    () => generateId('rcp')
  );
  trip.branchId = branchId;
  return trip;
}

// สร้าง object รอบจาก ปี/เดือน/ครึ่งเดือน (ใช้ทั้งตอนสร้างเอง และเปิดรอบอัตโนมัติ)
function makeCycle(year: number, month: number, half: 'first' | 'second'): BillingCycle {
  const lastDay = new Date(year, month, 0).getDate();
  const startDate = half === 'first' ? `${year}-${String(month).padStart(2, '0')}-01` : `${year}-${String(month).padStart(2, '0')}-16`;
  const endDate = half === 'first' ? `${year}-${String(month).padStart(2, '0')}-15` : `${year}-${String(month).padStart(2, '0')}-${lastDay}`;
  const thaiMonth = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'][month - 1];
  return {
    id: generateId('cycle'),
    name: `${thaiMonth} ${(year + 543) % 100} รอบ ${half === 'first' ? '1-15' : '16-31'}`,
    year, month, half, startDate, endDate, status: 'open', createdAt: new Date().toISOString(),
  };
}

// งวดก่อนหน้า = งวดล่าสุดที่มีอยู่จริงก่อนงวดนี้ (ข้ามงวดที่ไม่เคยถูกสร้าง — เจ้าของยืนยัน ส.ค.69)
function prevCycleOf(db: DatabaseState, cycle: BillingCycle): BillingCycle | undefined {
  const ord = (c: { year: number; month: number; half: string }) => c.year * 100 + c.month * 2 + (c.half === 'first' ? 0 : 1);
  return db.cycles.filter((c) => c.id !== cycle.id && ord(c) < ord(cycle)).sort((a, b) => ord(b) - ord(a))[0];
}

// หา/สร้างรอบจาก "วันที่ในใบ" (YYYY-MM-DD) — เปิดรอบอัตโนมัติตามรอบ 1-15 / 16-สิ้นเดือน
// ไม่เคยเขียนลง db เอง — งวดใหม่คืนเป็น object ลอย ๆ ต้องเปิดผ่าน openCycle() เท่านั้น (คัดลอกราคาเฉพาะรอบให้ด้วย)
function resolveCycleForDate(
  db: DatabaseState,
  dateStr: string
): { cycle: BillingCycle | null; created: boolean; closed: boolean; invalid: boolean } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((dateStr || '').trim());
  if (!m) return { cycle: null, created: false, closed: false, invalid: true };
  const year = +m[1], month = +m[2], day = +m[3];
  if (month < 1 || month > 12 || day < 1 || day > 31) return { cycle: null, created: false, closed: false, invalid: true };
  const half: 'first' | 'second' = day <= 15 ? 'first' : 'second';
  const existing = db.cycles.find((c) => c.year === year && c.month === month && c.half === half);
  if (existing) return { cycle: existing, created: false, closed: existing.status === 'closed', invalid: false };
  const fresh = makeCycle(year, month, half);
  return { cycle: fresh, created: true, closed: false, invalid: false };
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  // build marker: stripParen district match + แม่กลอง 7.5 (force fresh instance)
  // 📉 บีบอัด (gzip) ทุก response -> ลดแบนด์วิดท์ ~70% (ไฟล์ JS/CSS/JSON เล็กลงมาก)
  app.use(compression());
  // express.json/urlencoded ย้ายไปไว้หลังด่าน login กลาง (ด้านล่าง) — r46

  // รองรับรันใต้ subpath (เช่น /neosiam หลัง reverse proxy บน NAS)
  // ตัด prefix ออกก่อนเข้า routes -> โค้ด routes ทั้งหมด + static ยังทำงานที่ root เหมือนเดิม
  const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/$/, '');
  if (BASE_PATH) {
    app.use((req, _res, next) => {
      if (req.url === BASE_PATH) req.url = '/';
      else if (req.url.startsWith(BASE_PATH + '/')) req.url = req.url.slice(BASE_PATH.length);
      next();
    });
  }

  // ===================== SESSION (ตรวจสิทธิ์ฝั่ง server) =====================
  // เก็บใน memory: restart แล้วหาย -> ผู้ใช้ล็อกอินใหม่ (ยอมรับได้ ปลอดภัยกว่าเก็บถาวร)
  // ใช้ตัดสิน "ใครแก้ราคาได้" ไม่ให้ client โกหกได้ (เดิมไม่มี session เลย ใครยิง API ก็แก้ได้)
  type Session = { branchId: string; name: string; isHQ: boolean; canEditRates: boolean; at: number };
  const sessions = new Map<string, Session>();
  const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 วัน
  const newToken = () => `${Date.now().toString(36)}-${randomUUID()}`;
  const getSession = (req: any): Session | null => {
    const raw = String(req.headers['authorization'] || '');
    const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : '';
    if (!token) return null;
    const s = sessions.get(token);
    if (!s) return null;
    if (Date.now() - s.at > SESSION_TTL_MS) { sessions.delete(token); return null; }
    return s;
  };

  // ===================== 🔒 ด่าน login กลาง (r46, 6 ธ.ค.69) =====================
  // เดิมด่านอยู่ราย endpoint แล้วหลายตัวลืมใส่: /api/state อ่านข้อมูลทั้งระบบได้ และ
  // แก้/ลบ รถ น้ำมัน รายการหัก ใบกระจาย งวด ได้โดยไม่ล็อกอิน (พิสูจน์บน prod 6 ธ.ค.69)
  // -> บังคับ session ที่ประตูเดียวก่อนทุก route; endpoint ใหม่ในอนาคตได้ด่านอัตโนมัติ (ลืมไม่ได้)
  // ⚠️ ห้ามเรียก getDb() ในด่านนี้ — ทุกคำขอจะไปรอ Firebase (เคยค้างจน prod ล่ม ดู getdb-timeout-lock)
  //    ตรวจแค่ token ใน memory; สิทธิ์ละเอียด (admin/HQ/บัญชีปิด) ยังอยู่ที่ด่านเดิมของแต่ละ endpoint
  // ยกเว้นเฉพาะที่ "ต้อง" เปิด (จับคู่ method + path หลังตัด BASE_PATH แล้ว):
  const PUBLIC_API: Record<string, Set<string>> = {
    GET: new Set([
      '/api/config',               // watchdog บน NAS เช็คทุก 5 นาที (curl ไม่มี token)
      '/api/login-branches',       // dropdown หน้า login (id/ชื่อสาขาเท่านั้น)
      '/api/jastran/pull-request', // agent จัสทราน — ตรวจ x-agent-token เองใน handler
    ]),
    POST: new Set([
      '/api/branch-login',         // ล็อกอิน
      '/api/jastran/trips',        // agent ส่งใบเข้า — ตรวจ x-agent-token เองใน handler (GET ตัวเดียวกัน = ของผู้ใช้ ต้องล็อกอิน)
    ]),
  };
  const isPublicApi = (method: string, p: string) => {
    const m = method === 'HEAD' ? 'GET' : method;
    // express จับ route แบบไม่สนตัวพิมพ์ + ยอม / ท้าย -> ทำให้เหมือนกันก่อนเทียบ
    const norm = p.toLowerCase().replace(/\/+$/, '');
    if (PUBLIC_API[m]?.has(norm)) return true;
    // รูปแนบ: <img src> ส่ง token ไม่ได้ — handler ด้านล่างจำกัดเฉพาะไฟล์รูประดับบนสุดอยู่แล้ว
    return (m === 'GET') && norm.startsWith('/api/uploads/');
  };
  // สำรองข้อมูลรายวัน (Google Apps Script — backup-apps-script.gs) ดึง GET /api/state โดยไม่มี session
  // -> ยอมให้ใช้ token เดียวกับ agent จัสทราน (header x-agent-token) "เฉพาะอ่าน state" เท่านั้น
  //    ไม่ต้องตั้งค่าบน NAS เพิ่ม (token อ่านจากไฟล์/ENV เดิม) · เทียบแบบ timing-safe เหมือน handler ของ agent
  const isAgentTokenOk = (req: any) => {
    const got = String(req.headers['x-agent-token'] || '');
    const expect = readAgentToken();
    if (!got || !expect) return false;
    const a = Buffer.from(got), b = Buffer.from(expect);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  app.use('/api', (req, res, next) => {
    const p = req.baseUrl + req.path;
    if (isPublicApi(req.method, p)) return next();
    if (getSession(req)) return next();
    const m = req.method === 'HEAD' ? 'GET' : req.method;
    if (m === 'GET' && p.toLowerCase().replace(/\/+$/, '') === '/api/state' && isAgentTokenOk(req)) return next();
    return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่ (เซสชันหมดอายุ)' });
  });
  // อ่าน body หลังผ่านด่านแล้ว — คำขอที่ไม่ล็อกอินไม่ต้องเสียแรงแปลง JSON ใหญ่ (สูงสุด 50MB) ก่อนโดนปฏิเสธ
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // ===================== 🔒 ด่านกันข้ามสาขา (r47, 6 ธ.ค.69) =====================
  // เดิม server เชื่อ branchId ที่หน้าเว็บส่งมา -> บัญชีสาขาที่ล็อกอินแล้วยิง API อ่าน/แก้/ลบข้อมูลสาขาอื่นได้
  //   (เช่น /api/state ไม่ส่ง branchId = ได้ทุกสาขา, กดคำนวณใหม่ทั้งรอบ = คิดใบทุกสาขาใหม่)
  // "สาขากว้าง" (HQ / บัญชีระบบ / admin ราคา) = ทำงานข้ามสาขาได้เหมือนเดิม (ตรงกับ noteBranchFor/bankCtx/return-fee)
  // "สาขาปกติ" = ล็อกไว้ที่สาขาตัวเองเสมอ ไม่ว่าหน้าเว็บจะส่งอะไรมา:
  //   1) query.branchId ถูกแทนด้วยสาขาตัวเองทุกครั้ง (ไม่ส่ง = สาขาตัวเอง ไม่ใช่ "ทุกสาขา")
  //   2) body.branchId ถูกแทนด้วยสาขาตัวเอง (+ เติมให้ในคำขอที่ "ไม่ส่ง = ทุกสาขา" เช่นคำนวณใหม่)
  //   3) แก้/ลบรายการตาม id ได้เฉพาะรายการของสาขาตัวเอง (ตรวจกับข้อมูลจริงใน server)
  //   4) งานระดับบริษัทที่หน้าจอให้เฉพาะ HQ (ปิด/เปิด/ลบรอบ, หน้าทดลองค่าจ้างน้ำมัน) -> 403
  // ⚠️ ทุกอย่างอิงสิ่งที่หน้าจอปัจจุบันทำอยู่แล้ว (หน้าเว็บสาขาส่งสาขาตัวเองเสมอ) -> การใช้งานปกติไม่เปลี่ยน
  // collection ที่มี branchId ทุกรายการ (ตรวจ snapshot จริง 10,000+ รายการ ไม่มีตัวไหนขาด branchId)
  const BRANCH_OWNED: Record<string, keyof DatabaseState> = {
    'vehicles': 'vehicles', 'fuel': 'fuelEntries', 'deductions': 'deductions',
    'money-categories': 'moneyCategories', 'manual-box-senders': 'manualBoxSenders',
    'receiver-groups': 'receiverGroups', 'receiver-aliases': 'receiverGroupAliases',
    'conversion-rules': 'conversionRules', 'destination-overrides': 'destinationOverrides',
    'trips': 'tripDocuments', 'rate-masters': 'rateMasters', 'rate-overrides': 'rateOverrides',
  };
  const ownedAlt = Object.keys(BRANCH_OWNED).map((s) => s.replace(/-/g, '\\-')).join('|');
  const RE_BY_ID = new RegExp(`^/api/(${ownedAlt})/([^/]+)$`);          // PUT/DELETE /api/<col>/:id
  const RE_BULK = new RegExp(`^/api/(${ownedAlt})/bulk-delete$`);       // POST /api/<col>/bulk-delete
  const RE_CREATE = new RegExp(`^/api/(${ownedAlt})$`);                 // POST /api/<col> (สร้างใหม่)
  // คำขอที่ "ไม่ส่ง branchId = ทำทุกสาขา" -> สาขาปกติต้องถูกเติมสาขาตัวเองให้เสมอ
  const RE_INJECT = /^\/api\/(cycles\/[^/]+\/(recalculate|rate-impact)|trips\/preview|import-fuel|import-excel)$/;
  const isWideBranch = (b: any) => !!(b?.isHQ || b?.isSystemUser || b?.canEditRates);
  app.use('/api', async (req: any, res, next) => {
    try {
      // endpoint สาธารณะ (login/config/agent/รูป) ไม่ล็อกสาขา — ไม่งั้น token ค้างของสาขาเก่าไปทับ branchId ตอน login (รีวิว r47)
      if (isPublicApi(req.method, req.baseUrl + req.path)) return next();
      const sess = getSession(req);
      if (!sess) {
        // ด่าน login กลาง (ด้านบน) ปฏิเสธไปแล้ว — กันซ้ำอีกชั้น (Codex P1 r47): ไม่มี session ผ่านได้ทางเดียว
        //   คือ agent/สคริปต์สำรองอ่าน GET /api/state ด้วย x-agent-token (ไม่มีสาขาให้ล็อก)
        const p0 = (req.baseUrl + req.path).toLowerCase().replace(/\/+$/, '');
        const m0 = req.method === 'HEAD' ? 'GET' : req.method;
        if (m0 === 'GET' && p0 === '/api/state' && isAgentTokenOk(req)) return next();
        return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่ (เซสชันหมดอายุ)' });
      }
      // ⚠️ ห้าม await getDb() ตรงนี้ทุกคำขอ (บทเรียน getdb-timeout-lock) — ใช้แค่ cache ที่พร้อมแล้ว
      //    ไม่มี cache (boot ใหม่ไม่มี snapshot) -> ตัดสิน "กว้าง/ปกติ" จากธงใน session แทน; handler มีด่านของตัวเองอยู่แล้ว
      const db = await peekCacheAsync();
      const me = db ? db.branches.find((b) => b.id === sess.branchId) : null;
      // บัญชีถูกปิด/ลบระหว่างที่ token ยังไม่หมดอายุ -> ตัดทันที (เดิมใช้ต่อได้ถึง 30 วัน)
      if (db && (!me || me.status !== 'active')) return res.status(401).json({ error: 'บัญชีนี้ถูกปิดใช้งานหรือถูกลบแล้ว — กรุณาเข้าสู่ระบบใหม่' });
      if (me ? isWideBranch(me) : (sess.isHQ || sess.canEditRates)) return next();
      const myId = me ? me.id : sess.branchId;

      const p = (req.baseUrl + req.path).toLowerCase().replace(/\/+$/, '');
      const m = req.method === 'HEAD' ? 'GET' : req.method;
      const deny = (msg: string) => res.status(403).json({ error: msg });
      // body ที่เป็น array/ค่าเดี่ยว = หลบการล็อก branchId ได้ (เช่น [] -> คำนวณใหม่ทุกสาขา) — หน้าเว็บส่ง object เสมอ (รีวิว r47)
      if (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))) {
        return res.status(400).json({ error: 'รูปแบบข้อมูลไม่ถูกต้อง' });
      }

      // 4) งานระดับบริษัท (หน้าจอซ่อนไว้ให้เฉพาะ HQ อยู่แล้ว)
      if ((m === 'PUT' || m === 'DELETE') && /^\/api\/cycles\/[^/]+$/.test(p)) return deny('ปิด/เปิด/ลบรอบ ทำได้เฉพาะ HQ หรือผู้ดูแลระบบ');
      if (p === '/api/experimental' || p.startsWith('/api/experimental/')) return deny('หน้านี้สำหรับ HQ หรือผู้ดูแลระบบเท่านั้น');
      // ตั้งค่า: หน้าจอสาขาเปลี่ยนได้แค่ "โมเดล AI" -> รับเฉพาะคีย์นั้น (กันยัดค่าอื่นลง settings ของทั้งบริษัท)
      if (m === 'PUT' && p === '/api/settings') {
        const keys = Object.keys(req.body || {});
        if (keys.some((k) => k !== 'geminiModel')) return deny('สาขาเปลี่ยนได้เฉพาะโมเดล AI');
        return next();
      }

      // 1) query: ล็อกเป็นสาขาตัวเองเสมอ
      req.query.branchId = myId;
      req.branchScoped = true;   // บอก handler ว่าเป็นสาขาปกติ (เช่น state กรองประวัติราคา/ข้อมูลทดลอง)
      // 2) body: แทน/เติมสาขาตัวเอง (ถึงตรงนี้ body เป็น object ธรรมดาแน่นอน)
      const body = req.body;
      if (body) {
        const inject = m === 'POST' && (RE_INJECT.test(p) || RE_CREATE.test(p));
        if (inject || Object.prototype.hasOwnProperty.call(body, 'branchId')) body.branchId = myId;
      }
      // 3) แก้/ลบตาม id: รายการต้องเป็นของสาขาตัวเอง
      //    ตรวจกับข้อมูลที่ verify กับ Firebase แล้ว (getDb) ไม่ใช่ snapshot — snapshot อาจยังไม่มีรายการที่เพิ่งสร้าง
      //    (เฉพาะคำขอแก้/ลบเท่านั้น ซึ่ง handler ก็ await getDb() เป็นอย่างแรกอยู่แล้ว ไม่เพิ่มจุดรอ Firebase)
      //    ไม่พบรายการ = 404 (กัน DELETE ตาม id ที่ handler ลบทิ้งโดยไม่ดูว่ามีอยู่จริงไหม)
      let mm: RegExpExecArray | null;
      const byId = (m === 'PUT' || m === 'DELETE') && (mm = RE_BY_ID.exec(p)) && mm[2] !== 'bulk-delete' ? mm : null;
      const bulk = m === 'POST' ? RE_BULK.exec(p) : null;
      if (byId || bulk) {
        const vdb = await getDb();
        const find = (key: keyof DatabaseState, id: string) => ((vdb[key] as any[]) || []).find((x) => x && x.id === id);
        if (byId) {
          // id จาก path จริง (ไม่ lowercase) — id มีตัวพิมพ์ใหญ่ได้
          let rawId = '';
          try { rawId = decodeURIComponent((req.baseUrl + req.path).replace(/\/+$/, '').split('/').pop() || ''); }
          catch { return res.status(400).json({ error: 'รหัสรายการไม่ถูกต้อง' }); }
          const rec = find(BRANCH_OWNED[byId[1]], rawId);
          if (!rec) return res.status(404).json({ error: 'ไม่พบรายการ' });
          if (rec.branchId !== myId) return deny('รายการนี้เป็นของสาขาอื่น — แก้/ลบไม่ได้');
        } else if (bulk) {
          const ids: any[] = Array.isArray(body?.ids) ? body.ids : [];
          const foreign = ids.filter((id) => { const rec = find(BRANCH_OWNED[bulk[1]], String(id)); return !rec || rec.branchId !== myId; });
          if (foreign.length) return deny(`มี ${foreign.length} รายการเป็นของสาขาอื่นหรือไม่มีอยู่แล้ว — ลบไม่ได้ (โหลดหน้าใหม่แล้วลองอีกครั้ง)`);
        }
      }
      return next();
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ===================== CONFIG =====================
  app.get('/api/config', (_req, res) => {
    res.json({ aiEnabled: isAiEnabled(), storage: 'granular-v2' });
  });

  // ===================== รูปแนบ (เก็บไฟล์บน NAS โฟลเดอร์ uploads/ ไม่เก็บใน Firebase) =====================
  const UPLOADS_DIR = path.join(process.cwd(), 'uploads');
  fs.mkdirSync(UPLOADS_DIR, { recursive: true }); // สร้างโฟลเดอร์ถ้ายังไม่มี (mount เป็น volume บน NAS)
  // เสิร์ฟรูป: ดูได้ที่ /api/uploads/<ชื่อไฟล์>
  // 🔒 กันไฟล์ลับหลุด: uploads/ เป็น volume เดียวที่เขียนได้บน NAS จึงมีไฟล์ตั้งค่า
  //    (เช่น jastran-data/agent-token.txt) มาอยู่ด้วย — ต้องไม่ให้ดึงผ่าน URL ได้
  //    เสิร์ฟเฉพาะไฟล์รูปที่แบนราบในโฟลเดอร์นี้เท่านั้น
  app.use('/api/uploads', (req, res, next) => {
    // decodeURIComponent โยน URIError ถ้า % ไม่ครบคู่ (เช่น /api/uploads/%)
    // ไม่ดักไว้ = ตอบ 500 + รก log (เคยเห็น URIError: Failed to decode param ในล็อก prod)
    let p: string;
    try { p = decodeURIComponent(req.path || ''); }
    catch { return res.status(404).end(); }   // URL เพี้ยน = ไม่มีไฟล์นี้อยู่แล้ว
    // เช็คทั้งก่อนและหลัง decode — กัน %2f ที่ decode แล้วกลายเป็น / (หลบด่านชั้นเดียวได้)
    const raw = req.path || '';
    const nested = (s: string) => s.includes('/', 1) || s.includes('\\');
    if (nested(p) || nested(raw) || !/\.(png|jpe?g|gif|webp|avif)$/i.test(p)) {
      return res.status(404).end();   // ไม่ใช่รูปในระดับบนสุด -> ไม่มีให้ดู
    }
    next();
  }, express.static(UPLOADS_DIR, { maxAge: '7d' }));
  // อัปโหลด: รับ base64 ที่ "ย่อขนาดจากเบราว์เซอร์แล้ว" -> เขียนไฟล์ -> คืนชื่อไฟล์
  app.post('/api/upload-image', async (req, res) => {
    try {
      const b64: string = req.body?.imageBase64 || '';
      const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(b64);
      if (!m) return res.status(400).json({ error: 'รูปไม่ถูกต้อง (รองรับ jpg/png/webp)' });
      const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'รูปใหญ่เกิน 5MB (ควรย่อก่อน)' });
      const name = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      await fs.promises.writeFile(path.join(UPLOADS_DIR, name), buf);
      res.json({ filename: name });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== SETTINGS =====================
  app.put('/api/settings', async (req, res) => {
    try {
      const db = await getDb();
      db.settings = { ...db.settings, ...req.body };
      // เขียนเฉพาะ node ที่แก้ (เดิม saveDb เขียนทั้ง tree -> Firebase "Write too large" เมื่อ DB โต)
      await flushCollection('settings');
      res.json(db.settings);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ด่านสิทธิ์ "แก้ราคา" — ใช้กับทุก endpoint ที่แตะ Master ราคา/ราคาเฉพาะรอบ/นำเข้า Excel
  // อ่านสิทธิ์จาก DB ปัจจุบันทุกครั้ง (ไม่เชื่อค่าที่ติดมากับ token ตอน login):
  // ถอนสิทธิ์/ปิดบัญชีแล้วต้องมีผลทันที ไม่ต้องรอ token หมดอายุ (Codex P2)
  const requireRateEditor = async (req: any, res: any, next: any) => {
    try {
      const sess = getSession(req);
      if (!sess) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่ (เซสชันหมดอายุ)' });
      const db = await getDb();
      const me = db.branches.find((b) => b.id === sess.branchId);
      if (!me || me.status !== 'active') {
        return res.status(403).json({ error: 'บัญชีนี้ถูกปิดใช้งานแล้ว — ติดต่อผู้ดูแลระบบ' });
      }
      if (me.canEditRates) return next();
      // ยังไม่มีบัญชีผู้ดูแลราคาในระบบเลย (เช่น ติดตั้งใหม่) -> ให้ HQ ทำแทนได้ชั่วคราว
      // กันสถานการณ์ "ล็อกตาย" ที่ไม่มีใครแก้ราคาได้เลยและสร้าง admin ไม่ได้ (Codex P1)
      const hasAnyEditor = db.branches.some((b) => b.canEditRates && b.status === 'active');
      if (!hasAnyEditor && me.isHQ) {
        console.warn('[rate-guard] ยังไม่มีบัญชีผู้ดูแลราคา — อนุญาต HQ ชั่วคราว (ควรสร้างบัญชี admin)');
        return next();
      }
      return res.status(403).json({ error: `บัญชี "${me.name}" ไม่มีสิทธิ์แก้ไขราคา — ใช้บัญชีผู้ดูแลราคา (admin) เท่านั้น` });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  };

  // ===================== ใบกระจายจากจัสทราน (เก็บบน NAS ไม่เก็บใน Firebase) =====================
  // เจ้าของกำหนด: หน้าคำนวณค่าเที่ยวทำงานเหมือนเดิมทุกอย่าง เปลี่ยนแค่ "วิธีนำเข้า"
  // agent บนเครื่องจัสทรานส่งใบกระจายมาที่นี่ -> เก็บเป็นไฟล์ JSON รายวันบน NAS
  // -> หน้าเว็บดึงไปเข้า flow เดิม (preview -> ตรวจ -> กดบันทึกทีละใบ)
  // ⚠️ ห้ามวางใต้ uploads/ — โฟลเดอร์นั้นถูกเสิร์ฟสาธารณะด้วย express.static
  //    (ใครก็โหลด /api/uploads/jastran/jb-2026-08-18.json ได้ = ข้อมูลรั่ว แม้ POST จะมี token)
  //    ใช้โฟลเดอร์แยกที่ mount บน NAS เหมือนกันแต่ไม่ถูกเสิร์ฟ
  const JASTRAN_DIR = path.join(process.cwd(), 'jastran-data');

  // ===================== ค่าขนกลับ (จากหมายเหตุใบกระจายในจัสทราน) =====================
  // ชื่อประเภทรายได้เพิ่มที่ระบบสร้าง/ใช้ — ใบไหนบวกแล้วดูจาก deductions(kind=income, label นี้, docNo)
  // ชื่อประเภทที่ทีมใช้อยู่จริงตั้งแต่ ก.ค.69 (12 รายการในสาย3) — ต้องใช้ชื่อเดียวกัน ไม่งั้นระบบมองไม่เห็นของเดิมแล้วบวกซ้ำ
  const RETURN_FEE_LABEL = 'ค่าขนกลับสินค้า';
  // รายได้เพิ่มที่นับว่าเป็น 'ค่าขนกลับ' แล้ว = ชื่อมีคำว่า ขนกลับ (ค่าขนกลับ/ค่าขนกลับสินค้า/…) กันจ่ายซ้ำกับที่ทีมกรอกมือ
  const isReturnFeeLabel = (label?: string) => /ขนกลับ/.test(String(label || ''));
  type ReturnFee = { text: string; qty: number | null; unitPrice: number | null; amount: number | null; ambiguous: boolean; halfPiece?: number; halfMatch?: boolean };
  // อ่าน "มีค่าขนกลับ ... 57 ลัง*7.35=418.95 บาท" -> {qty:57, unitPrice:7.35, amount:418.95}
  //   ยอมรับรูปแบบที่ทีมเขียนจริง (ตรวจ 8 ใบ 24 ก.ย.69): "N ลัง*P=A", "N*P=A", "N ลัง*P บาท" (ไม่มี =), "N กระสอบ*P=A"
  //   ambiguous = อ่านได้หลายค่าขัดกัน (เช่น "195*3.85=395 750.75") หรืออ่านยอดไม่ได้เลย -> คนต้องกรอกเอง
  function parseReturnFee(remark: string): ReturnFee | null {
    const text = String(remark || '').replace(/\s+/g, ' ').trim();
    if (!text || !/ขนกลับ|เก็บ(ของ|สินค้า)?คืน/.test(text)) return null;
    // ปฏิเสธ เช่น "ไม่มีค่าขนกลับ" / "ไม่คิดเก็บคืน" = หมายเหตุธรรมดา ไม่ใช่ค่าขนกลับ (Codex P3)
    //   รวม "ไม่เก็บค่าขนกลับ" / "ไม่ต้องคิดค่าขนกลับ" / "ไม่ได้ขนกลับ" (Codex P2)
    if (/ไม่\s*(มี|คิด|ต้อง|ได้|เก็บ|จ่าย)?\s*(คิด|เก็บ|จ่าย)?\s*(ค่า)?\s*(ขนกลับ|เก็บ(ของ|สินค้า)?คืน)/.test(text)) return null;
    const num = (s: string) => Number(String(s).replace(/,/g, ''));
    // N [หน่วย] * P
    const mul = /(\d[\d,]*(?:\.\d+)?)\s*(?:ลัง|กล่อง|กระสอบ|ชิ้น|ถุง|แพ็ค|หีบ)?\s*[*xX×]\s*(\d[\d,]*(?:\.\d+)?)/.exec(text);
    const qty = mul ? num(mul[1]) : null;
    const unitPrice = mul ? num(mul[2]) : null;
    // ทุกตัวเลขหลัง "=" (อาจมีหลายตัวถ้าเขียนแก้ทับ เช่น "=395 750.75")
    const eqNums = [...text.matchAll(/=\s*([\d,]+(?:\.\d+)?)(?:\s+([\d,]+(?:\.\d+)?))?/g)]
      .flatMap((m) => [m[1], m[2]].filter(Boolean).map(num)).filter((n) => Number.isFinite(n) && n > 0);
    const calc = qty != null && unitPrice != null ? round2(qty * unitPrice) : null;
    let amount: number | null = null, ambiguous = false;
    if (eqNums.length === 1) { amount = round2(eqNums[0]); ambiguous = calc != null && Math.abs(calc - amount) > 0.05; }
    else if (eqNums.length > 1) { amount = calc != null && eqNums.some((n) => Math.abs(n - calc) < 0.05) ? calc : null; ambiguous = true; }
    else if (calc != null) { amount = calc; }             // ไม่มี "=" แต่มี N*P -> คำนวณให้ (คนยืนยันอีกที)
    else ambiguous = true;                                 // อ่านไม่ออกเลย
    return { text, qty, unitPrice, amount, ambiguous };
  }
  fs.mkdirSync(JASTRAN_DIR, { recursive: true });

  // ไฟล์แยกตามแหล่ง: jb-<date>.json (แหล่งหลัก) · jb-<date>__<source>.json (แหล่งอื่น)
  // ชื่อ pattern เดิมไม่เปลี่ยน -> ข้อมูลเก่าอ่านได้เหมือนเดิม
  const jastranFile = (date: string, source = '') =>
    path.join(JASTRAN_DIR, source ? `jb-${date}__${source}.json` : `jb-${date}.json`);

  // รวมใบของวันหนึ่งจาก "ทุกแหล่ง" (จัสทรานมีหลายเครื่อง แยกตามภูมิภาค)
  // ไฟล์: jb-<date>.json (แหล่งหลัก) + jb-<date>__<source>.json (แหล่งอื่น)
  // เลขใบซ้ำข้ามแหล่ง -> เอาอันที่รับเข้ามาทีหลัง (ข้อมูลใหม่กว่า)
  const readDay = async (date: string) => {
    const out: any[] = [];
    let receivedAt = '';
    const seen = new Map<string, number>();   // เลขใบ -> ตำแหน่งใน out
    let files: string[] = [];
    try { files = await fs.promises.readdir(JASTRAN_DIR); } catch { return { docs: out, receivedAt }; }
    // ⚠️ ต้อง match ให้ตรงรูปแบบเป๊ะ — ห้ามใช้ startsWith
    //    ไฟล์ระหว่างเขียนชื่อ jb-<date>__<src>.json.<pid>-<time>.tmp ก็ startsWith ผ่าน
    //    = อ่านข้อมูลที่ยังเขียนไม่เสร็จเข้ามาปน (Codex ชี้)
    const re = new RegExp(`^jb-${date}(?:__[a-z0-9_-]{1,20})?\\.json$`);
    const mine = files.filter((f) => re.test(f));

    // อ่านทุกไฟล์ก่อน แล้วค่อยเรียงตาม receivedAt — ลำดับ readdir ขึ้นกับ OS เชื่อไม่ได้
    // ถ้าไม่เรียง "อันหลังชนะ" จะไม่แน่นอน: ใบเลขซ้ำข้ามแหล่งอาจได้ตัวเก่าหรือใหม่สลับกันแต่ละครั้ง
    const loaded: { at: string; j: any }[] = [];
    for (const f of mine) {
      try {
        const j = JSON.parse(await fs.promises.readFile(path.join(JASTRAN_DIR, f), 'utf8'));
        loaded.push({ at: String(j.receivedAt || ''), j });
      } catch { /* ไฟล์เสีย -> ข้าม ไม่ให้ล้มทั้ง endpoint */ }
    }
    loaded.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));   // เก่า -> ใหม่

    for (const { j } of loaded) {
      if ((j.receivedAt || '') > receivedAt) receivedAt = j.receivedAt || '';
      for (const d of (Array.isArray(j.docs) ? j.docs : [])) {
        const key = String(d?.documentNo || '').trim();
        // _receivedAt = เวลารับ "ไฟล์ที่ใบนี้มาจริง" (r50: ตรวจความสดรายใบ — วันเดียวมีหลายแหล่ง บางแหล่งค้างได้)
        const tagged = { ...d, _source: j.source || '', _receivedAt: String(j.receivedAt || '') };
        const at = key ? seen.get(key) : undefined;
        if (at !== undefined) out[at] = tagged;      // เลขซ้ำข้ามแหล่ง -> เอาข้อมูลที่รับเข้ามาใหม่กว่า
        else { if (key) seen.set(key, out.length); out.push(tagged); }
      }
    }
    return { docs: out, receivedAt };
  };

  // 📅 r50: หาเลขใบในไฟล์จัสทราน "วันอื่น" (จัสทรานเปลี่ยนวันที่ใบ -> ใบย้ายไปอยู่ไฟล์วันใหม่)
  //   ค้นเฉพาะ ±MOVE_WINDOW_DAYS วัน (agent ดึงย้อนหลัง 35 วันตั้งแต่ r52 เดิม 20 — ไฟล์นอกช่วงนี้ไม่ถูกเขียนใหม่แล้ว)
  //   ⚠️ เชื่อเฉพาะใบจากไฟล์ที่ "สดพอ" (ตรวจรายใบจาก _receivedAt ของไฟล์ที่ใบมาจริง):
  //      (ก) รับมาไม่เก่ากว่าไฟล์วันที่เปิดดูเกิน MOVE_FRESH_MS = รอบดึงเดียวกัน  หรือ
  //      (ข) ไฟล์ "หลุดช่วงดึงย้อนหลัง" แล้ว (รับครั้งสุดท้ายตอนวันนั้นเก่า ≥ MOVE_FROZEN_DAYS วัน)
  //          = agent เลิกดึงวันนั้นตามปกติ ไม่ใช่ agent เสีย (ไม่งั้นใบย้ายไปวันก่อนหน้า
  //          จะกลับเป็นกรอบแดงทันทีที่วันนั้นหลุดช่วงดึงย้อนหลัง — รีวิว r50)
  //      ไฟล์ค้างแบบอื่น (แหล่งเลิกส่ง/agent เสีย) อาจยังมีใบที่จัสทรานยกเลิกแล้ว -> ถ้าเชื่อ จะกลบคำเตือนจ่ายซ้ำของจริง
  //   ใบที่จัสทรานยกเลิก (_docCancelled) ไม่นับว่าเจอ
  //   อ่านไฟล์ผ่าน cache (ตาม mtime/size) — ใบยกเลิกจริงที่ค้างอยู่จะทำให้ค้นทุกครั้งที่เปิดวันนั้น (รีวิว r50)
  // ⚠️ ต้องตรงกับ PULL_DAYS ใน auto-pull.bat / watch-pull-request.bat (repo KPI jastran-agent) — เปลี่ยนที่หนึ่ง ต้องเปลี่ยนอีกที่
  //   r52 (23 ธ.ค.69): 20 -> 35 วัน (เจ้าของสั่ง ให้ครอบงวดที่ยังเปิดอยู่ ใบเก่าที่จัสทรานแก้จะได้ตามทัน)
  const MOVE_WINDOW_DAYS = 35;
  const MOVE_FRESH_MS = 90 * 60 * 1000;   // pull ทุกชั่วโมง -> เผื่อพลาด 1 รอบ
  const MOVE_FROZEN_DAYS = 33;            // agent ดึงย้อนหลัง 35 วัน (PULL_DAYS) เผื่อ 2 วัน
  const JB_FILE_RE = /^jb-(\d{4}-\d{2}-\d{2})(?:__[a-z0-9_-]{1,20})?\.json$/;
  const dayCache = new Map<string, { sig: string; docs: any[]; receivedAt: string }>();
  const readDayCached = async (date: string, files: string[]) => {
    const mine = files.filter((f) => JB_FILE_RE.exec(f)?.[1] === date).sort();
    const sig = (await Promise.all(mine.map((f) => fs.promises.stat(path.join(JASTRAN_DIR, f))
      .then((s) => `${f}:${s.mtimeMs}:${s.size}`).catch(() => `${f}:x`)))).join('|');
    const hit = dayCache.get(date);
    if (hit && hit.sig === sig) return hit;
    const v = { sig, ...(await readDay(date)) };
    dayCache.set(date, v);
    if (dayCache.size > 80) dayCache.delete(dayCache.keys().next().value as string);   // ไม่ให้โตไม่สิ้นสุด
    return v;
  };
  const docTrusted = (doc: any, fileDate: string, refMs: number) => {
    const at = Date.parse(String(doc?._receivedAt || ''));
    if (!Number.isFinite(at)) return false;
    if (at >= refMs - MOVE_FRESH_MS) return true;
    return at - Date.parse(`${fileDate}T00:00:00Z`) >= MOVE_FROZEN_DAYS * 86400000;
  };
  const findDocsOnOtherDays = async (date: string, docNos: string[], refAt: string) => {
    const found = new Map<string, { day: string; documentDate: string; doc: any }>();
    const want = new Set(docNos.filter(Boolean));
    if (!want.size) return found;
    const files = await fs.promises.readdir(JASTRAN_DIR).catch(() => [] as string[]);
    const base = Date.parse(`${date}T00:00:00Z`);
    const dates = [...new Set(files.map((f) => JB_FILE_RE.exec(f)?.[1]).filter(Boolean) as string[])]
      .filter((d) => d !== date && Math.abs(Date.parse(`${d}T00:00:00Z`) - base) <= MOVE_WINDOW_DAYS * 86400000)
      .sort((a, b) => Math.abs(Date.parse(`${a}T00:00:00Z`) - base) - Math.abs(Date.parse(`${b}T00:00:00Z`) - base));   // ใกล้สุดก่อน
    // จุดอ้างอิงความสด = "รอบดึงล่าสุดของทั้งระบบ" (ไฟล์ jb-* ที่เขียนล่าสุด) ไม่ใช่แค่ไฟล์วันที่เปิดดู (Codex P1)
    //   ไฟล์วันที่เปิดดูอาจค้างเอง -> ถ้าเทียบกับมัน ไฟล์อื่นที่ค้างพอ ๆ กันจะผ่านว่า "สด" แล้วกลบใบยกเลิกจริง
    //   ไม่ใช้ "เวลาตอนนี้": agent ดึงแค่ 09:05-17:05 -> กลางคืนทุกใบย้ายวันจะกลับเป็นกรอบแดงทุกคืน
    const mts = await Promise.all(files.filter((f) => JB_FILE_RE.test(f)).map((f) => fs.promises.stat(path.join(JASTRAN_DIR, f)).then((x) => x.mtimeMs).catch(() => 0)));
    const latestPull = Math.max(0, ...mts);
    const refMs = Math.max(Number.isFinite(Date.parse(refAt)) ? Date.parse(refAt) : 0, latestPull) || Date.now();
    for (const d of dates) {
      if (found.size === want.size) break;
      const day = await readDayCached(d, files);
      for (const doc of day.docs) {
        const no = String(doc?.documentNo || '').trim();
        if (!want.has(no) || found.has(no) || doc?._docCancelled === true || !docTrusted(doc, d, refMs)) continue;
        found.set(no, { day: d, documentDate: isYmd(String(doc?.documentDate || '')) ? String(doc.documentDate) : d, doc });
      }
    }
    return found;
  };
  // ใบที่บันทึกจาก "วันอื่น" แต่จัสทรานย้ายมาอยู่ไฟล์วันนี้ (วันต้นทางไม่มีใบนี้แล้ว)
  //   ใช้ตอน agent ส่งไฟล์วันนี้ -> ปรับยอดตามจัสทราน/ค่าขนกลับ ยังตามใบที่ย้ายวันได้ (รีวิว r50)
  //   ไม่งั้นใบย้ายวันหลุดการปรับอัตโนมัติถาวร: วันต้นทางหาใบไม่เจอ วันใหม่ไม่ใช่วันต้นทาง
  const movedIntoDay = async (db: DatabaseState, date: string, dayDocs: any[]) => {
    const live = (docs: any[]) => docs.filter((d) => d?._docCancelled !== true);
    const here = new Set(live(dayDocs).map((d) => String(d?.documentNo || '').trim()).filter(Boolean));
    const cand = db.tripDocuments.filter((t) => {
      const no = t.jastranSeen?.no || (t.documentNo || '').trim();
      const src = srcDatesOf(t)[0];
      return !!no && here.has(no) && !!src && src !== date;
    });
    const ids = new Set<string>();
    if (!cand.length) return ids;
    const files = await fs.promises.readdir(JASTRAN_DIR).catch(() => [] as string[]);
    for (const t of cand) {
      const src = await readDayCached(srcDatesOf(t)[0], files);
      if (!syncDocFor(live(src.docs), t)) ids.add(t.id);   // วันต้นทางยังมีใบนี้ = ไม่ได้ย้าย (ซ้ำ 2 วัน) ห้ามแตะ
    }
    return ids;
  };

  // "ยังไม่ส่งเสร็จสักจุด" = ห้ามคิดค่าเที่ยว (กฎเหล็ก)
  // ตัดสินจากตัวเลขเป็นหลัก แล้วค่อยดู flag จาก agent — ข้อมูลเก่าที่ไม่มี flag จึงยังถูกกัน
  const isNotDelivered = (d: any) => {
    const done = Number(d?._delivered);
    const total = Number(d?._totalReceipts);
    if (Number.isFinite(done) && Number.isFinite(total) && total > 0) return done === 0;
    return d?._notDelivered === true;   // ไม่มีตัวเลข -> เชื่อ flag (ถ้ามี)
  };
  const isYmd = (d: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));

  // "สาขานี้วิ่งปลายทางนี้ไหม" — ตัดสินจากราคาที่สาขามีใน Master
  // ใช้ร่วมกันทั้ง /available (นับ) และ /trips (รายการ) เพื่อให้ตัวเลขบนปุ่มตรงกับที่เปิดได้จริง
  // เทียบชื่อด้วย textContains ตัวเดียวกับ matchRate -> ผลตรงกับตอนคิดราคา
  // ปลายทาง "จริง" ของใบ — ต้องผ่านกฎแก้ปลายทางก่อน ไม่งั้นกรองผิดสาขา
  // ใบกระจายบางใบเขียนจังหวัดผิด (เคสจริง JB0626076941 เขียน "อุตรดิตถ์" แต่ส่งพิษณุโลก)
  // กฎจับจาก ชื่อผู้รับ/ผู้ส่ง/ชื่อสินค้า เหมือน computeReceipt ใน calc.ts (บรรทัด ~409)
  // ถ้ากรองด้วยจังหวัดดิบ ใบจะไปโผล่ผิดสาขา หรือหายถ้าสาขาไม่มีราคาจังหวัดที่เขียนผิด
  const realProvinceOf = (d: any, overrides: any[]) => {
    const hay = [d?.receiverName, d?.senderName]
      .concat((d?.receipts || []).map((r: any) => r?.receiverName))
      .concat((d?.receipts || []).map((r: any) => r?.senderName))
      .concat((d?.receipts || []).flatMap((r: any) => (r?.items || []).map((it: any) => it?.productName)))
      .filter(Boolean).join('  ');
    const ov = overrides.find((o) => o.status === 'active' && o.keyword && textContains(hay, o.keyword));
    return (ov && ov.province) ? ov.province : d?.provinceRaw;
  };

  const makeAreaCheck = (rates: any[]) => {
    const active = rates.filter((r) => r.status === 'active');
    // ⚠️ ห้ามใช้ provinceShort เทียบแบบ substring เด็ดขาด
    //    ชื่อย่อ 2 ตัวอักษรไปโผล่กลางชื่อจังหวัดอื่นได้ เช่น
    //      "กำแ[พช]ร"    ตรงกับ เพชรบูรณ์ (พช)  -> นครสวรรค์/พิษณุโลกเห็นใบกำแพงเพชร
    //      "กำแพ[งเพชร]" มี "ชร" ตรงกับ เชียงราย (ชร) -> เชียงใหม่เห็นด้วย
    //    พิสูจน์กับข้อมูลจริง: ใบกำแพงเพชร 1 ใบ ถูก 5 สาขาเห็นพร้อมกัน
    //    ที่นี่ใช้เทียบ "ชื่อเต็มเท่านั้น" (ยังยอมให้มี อ./จ. นำหน้าได้ผ่าน textContains)
    return (prov: string) => {
      if (!active.length) return false;         // สาขาไม่มีราคาเลย = ไม่รู้ว่าวิ่งที่ไหน -> ไม่เดา
      const p = String(prov || '').trim();
      if (!p) return true;                      // ใบไม่มีจังหวัด -> ให้เห็น (ไม่ตกหล่น)
      // ตรงระดับจังหวัด = สาขานี้วิ่งจังหวัดนั้น -> ให้เห็น
      // ไม่เช็คลึกถึงอำเภอ เพราะปลายทางใหม่ที่ยังไม่มีราคาจะตกหล่น
      // (เคสจริง: เชียงราย อ.เมือง — เชียงใหม่วิ่งเชียงรายแต่ยังไม่มีราคาอำเภอนี้
      //  ถ้ากรองด้วยอำเภอจะไม่มีใครเห็นใบนี้เลย = ตกหล่น ไม่ได้เงิน)
      // อำเภอปล่อยให้ ReviewBoard เตือน "ไม่เจอราคา" ตอนตรวจแทน
      return active.some((r) =>
        textContains(p, r.provinceName) || textContains(r.provinceName, p)
      );
    };
  };

  // อ่าน token ได้ 2 ทาง: env หรือไฟล์ agent-token.txt ใน jastran-data/
  //
  // ทำไมต้องมีทางที่ 2: env_file ของ docker-compose ถูกอ่านตอน "สร้าง" container เท่านั้น
  // และ .env ไม่ได้เป็น volume -> แก้ .env แล้ว Stop/Start ค่าไม่เข้า ต้อง recreate container
  // ซึ่งบน NAS ที่ container อยู่ใน Project จะกดยาก + เสี่ยงเว็บล่ม
  // ส่วน jastran-data/ เป็น volume อยู่แล้ว -> วางไฟล์แล้ว restart ธรรมดาก็มีผลทันที
  //
  // ปลอดภัย: jastran-data/ ไม่ได้ถูกเสิร์ฟด้วย express.static (ต่างจาก uploads/)
  // อ่านสดทุกครั้ง ไม่ cache -> เปลี่ยน token แล้วมีผลทันทีโดยไม่ต้อง restart ด้วยซ้ำ
  // หา token ได้หลายที่ เพราะบน NAS มี volume ที่เขียนได้จริงแค่ uploads/
  // (jastran-data/ ต้องเพิ่ม volume ใน compose + recreate container ซึ่งเสี่ยงกับ prod)
  // -> รองรับ uploads/jastran-data/ ด้วย จะได้วางไฟล์ได้เลยโดยไม่ต้องแตะ container
  // ⚠️ uploads/ ถูกเสิร์ฟผ่าน /api/uploads แต่มี guard กรองเฉพาะไฟล์รูประดับบนสุดแล้ว
  //    ไฟล์ในโฟลเดอร์ย่อยจึงดึงผ่าน URL ไม่ได้ (ดูด้านบน + เทสต์ test-token-leak)
  const TOKEN_FILES = [
    path.join(JASTRAN_DIR, 'agent-token.txt'),
    path.join(UPLOADS_DIR, 'jastran-data', 'agent-token.txt'),
  ];
  const readAgentToken = () => {
    // trim ทั้งสองทาง: ก๊อปวาง token แล้วติดช่องว่าง/ขึ้นบรรทัดใหม่มาด้วยเป็นเรื่องปกติ
    // ถ้าไม่ trim จะได้ 403 โดยหาสาเหตุไม่เจอ (ตาเปล่ามองไม่เห็นช่องว่าง)
    // ผลข้างเคียง: token ที่ "ตั้งใจ" ให้มีช่องว่างหัวท้ายจะใช้ไม่ได้ — ซึ่งไม่ควรมีใครทำ
    const fromEnv = (process.env.AGENT_TOKEN || '').trim();
    if (fromEnv) return fromEnv;
    for (const f of TOKEN_FILES) {
      try {
        const t = fs.readFileSync(f, 'utf8').trim();
        if (t) return t;      // ไฟล์ว่าง/มีแต่ช่องว่าง -> ข้ามไปหาที่อื่นต่อ
      } catch (e: any) {
        // ไม่มีไฟล์ = ปกติ (ยังไม่ได้วาง) แต่ permission ผิด/เป็นโฟลเดอร์ = ต้องรู้
        // ไม่งั้นเจอ 503 แล้วหาสาเหตุไม่เจอ (ไฟล์อยู่ตรงนั้นแต่อ่านไม่ได้)
        if (e?.code && e.code !== 'ENOENT') console.warn(`[jastran] อ่าน ${f} ไม่ได้: ${e.code}`);
      }
    }
    return '';                // ไม่เจอที่ไหนเลย = ยังไม่ตั้ง token (ปิดช่องทางไว้)
  };

  // ============================================================
  // "ขอให้ agent ดึงใหม่" — กล่องฝากคำขอ
  //
  // ทำไมต้องฝากคำขอ ไม่สั่งตรง:
  //   จัสทรานอยู่ในออฟฟิศ (192.168.1.5) ส่วนเว็บอยู่บน NAS
  //   agent เป็นฝ่าย "ส่งออก" อย่างเดียว — NAS สั่งเข้าไปในออฟฟิศไม่ได้
  //   ถ้าจะสั่งตรงต้องเปิดพอร์ต/VPN เข้าเครื่องในออฟฟิศ = เพิ่มความเสี่ยงโดยไม่จำเป็น
  //
  // กลไก: เว็บเขียน "ธง" ไว้ -> agent ถามทุก 1 นาทีว่ามีคนขอไหม -> ถ้ามีก็ดึงทันที
  //   ผลคือกดปุ่มแล้วรอไม่เกิน ~1-2 นาที แทนที่จะรอครบชั่วโมง
  const PULL_REQ_FILE = path.join(JASTRAN_DIR, '.pull-request.json');

  // ผู้ใช้กดปุ่ม "ดึงจากจัสทรานใหม่" (ต้องล็อกอิน — ใช้ session เดียวกับหน้าอื่น)
  app.post('/api/jastran/request-pull', async (req, res) => {
    try {
      const sess = getSession(req);
      if (!sess) return res.status(401).json({ error: 'ยังไม่ได้เข้าสู่ระบบ' });
      // กันกดรัว: ถ้ามีคำขอที่ยังไม่ถูกรับไปภายใน 60 วิ ให้ใช้คำขอเดิม
      // (ไม่งั้น 5 สาขากดพร้อมกัน = agent ดึง 5 รอบซ้อน ทั้งที่รอบเดียวได้ข้อมูลเดียวกัน)
      let prev: any = null;
      try { prev = JSON.parse(await fs.promises.readFile(PULL_REQ_FILE, 'utf8')); } catch { /* ไม่มีไฟล์ = ยังไม่เคยขอ */ }
      const now = Date.now();
      if (prev && !prev.takenAt && now - new Date(prev.at).getTime() < 60_000) {
        return res.json({ ok: true, queued: true, at: prev.at, note: 'มีคำขออยู่แล้ว กำลังรอ agent มารับ' });
      }
      const at = new Date().toISOString();
      await fs.promises.mkdir(JASTRAN_DIR, { recursive: true });
      await fs.promises.writeFile(PULL_REQ_FILE, JSON.stringify({ at, by: sess.branchId, takenAt: '' }), 'utf8');
      res.json({ ok: true, queued: true, at });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'ฝากคำขอไม่สำเร็จ' });
    }
  });

  // agent มาถามว่ามีคนขอให้ดึงไหม (ใช้ token เดียวกับตอนส่งข้อมูล)
  // ตอบ {pending:true} ครั้งเดียวต่อคำขอ — ปั๊ม takenAt กันดึงซ้ำถ้า agent ถามถี่
  app.get('/api/jastran/pull-request', async (req, res) => {
    try {
      const token = String(req.headers['x-agent-token'] || '');
      const expect = readAgentToken();
      if (!expect) return res.status(503).json({ error: 'ยังไม่ได้ตั้ง AGENT_TOKEN บนเซิร์ฟเวอร์' });
      const a = Buffer.from(token), b = Buffer.from(expect);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(403).json({ error: 'token ไม่ถูกต้อง' });

      let cur: any = null;
      try { cur = JSON.parse(await fs.promises.readFile(PULL_REQ_FILE, 'utf8')); } catch { /* ยังไม่มีคำขอ */ }
      if (!cur || cur.takenAt) return res.json({ pending: false });
      cur.takenAt = new Date().toISOString();
      await fs.promises.writeFile(PULL_REQ_FILE, JSON.stringify(cur), 'utf8');
      res.json({ pending: true, at: cur.at });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'อ่านคำขอไม่สำเร็จ' });
    }
  });

  // agent ส่งใบกระจายเข้ามา (แทนที่ไฟล์ของวันนั้น — ส่งซ้ำได้ ข้อมูลล่าสุดชนะ)
  app.post('/api/jastran/trips', async (req, res) => {
    try {
      const token = String(req.headers['x-agent-token'] || '');
      const expect = readAgentToken();
      // ต้องตั้ง token ก่อนใช้ — ไม่ตั้ง = ปิดช่องทางนี้ (กันคนอื่นยิงเข้ามา)
      if (!expect) return res.status(503).json({ error: 'ยังไม่ได้ตั้ง AGENT_TOKEN บนเซิร์ฟเวอร์ (วางไฟล์ agent-token.txt ที่ jastran-data/ หรือ uploads/jastran-data/)' });
      // เทียบแบบ timing-safe — `!==` หยุดทันทีที่ตัวอักษรต่างกัน
      // ทำให้เดา token ทีละตัวได้จากเวลาตอบกลับ (timing attack)
      const a = Buffer.from(token), b = Buffer.from(expect);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return res.status(403).json({ error: 'token ไม่ถูกต้อง' });
      }

      // source = ชื่อแหล่งข้อมูล (จัสทรานมีหลายเครื่อง แยกตามภูมิภาค)
      // ถ้าไม่ระบุ = แหล่งหลัก (ของเดิม ทำงานเหมือนเดิมทุกอย่าง)
      // ต้องแยกไฟล์ ไม่งั้นแหล่งที่ส่งทีหลังจะเขียนทับของแหล่งแรก = ใบหายทั้งชุด
      const source = String(req.body?.source || '').trim().toLowerCase();
      // กัน path traversal (/, \, ..) และชื่อสงวนของ Windows (CON/PRN/AUX/NUL/COM1/LPT1...)
      // ชื่อสงวนไม่พังเพราะไฟล์เรามีนามสกุลต่อท้าย แต่กันไว้ดีกว่า ไม่มีข้อเสีย
      const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
      if (source && (!/^[a-z0-9_-]{1,20}$/.test(source) || RESERVED.test(source))) {
        return res.status(400).json({ error: 'source ต้องเป็น a-z 0-9 _ - ยาวไม่เกิน 20 (และห้ามใช้ชื่อสงวนของ Windows)' });
      }

      const { date, docs } = req.body as { date: string; docs: any[] };
      if (!isYmd(date)) return res.status(400).json({ error: 'ต้องระบุ date รูปแบบ YYYY-MM-DD' });
      if (!Array.isArray(docs)) return res.status(400).json({ error: 'ต้องส่ง docs เป็น array' });
      // กันไฟล์ใหญ่ผิดปกติ (ใบกระจายจริง ~130 ใบ/วัน)
      if (docs.length > 2000) return res.status(413).json({ error: `ส่งมา ${docs.length} ใบ มากผิดปกติ` });

      const payload = { date, source, receivedAt: new Date().toISOString(), count: docs.length, docs };
      // เขียนแบบ atomic (tmp + rename) — agent ส่งซ้ำวันเดิมได้ ถ้าเขียนทับตรงๆ
      // คนที่อ่านอยู่พร้อมกันจะได้ JSON ครึ่งไฟล์ (พัง) หรือไฟล์เสียถาวรถ้า crash กลางคัน
      // แพทเทิร์นเดียวกับ snapshot ใน server-db.ts
      const target = jastranFile(date, source);
      // tmp ต้องไม่ซ้ำต่อ request — ถ้าสองคำขอของวันเดียวกันมาพร้อมกัน จะ rename ทับ tmp ของกันและกัน
      // (ตัวหนึ่ง rename ไปแล้ว อีกตัว rename ต่อ -> ENOENT หรือได้ข้อมูลของคำขอผิดตัว)
      const tmp = `${target}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(payload), 'utf8');
      // Windows คืน EPERM/EBUSY ถ้า rename ทับไฟล์ที่มีคนเปิดอ่านอยู่พอดี (Linux/NAS ไม่มีปัญหานี้)
      // agent ส่งซ้ำวันเดียวกันพร้อมกันได้ -> ลองใหม่สั้นๆ แทนที่จะโยน 500 ทิ้งข้อมูล
      let renamed = false;
      for (let i = 0; i < 5 && !renamed; i++) {
        try {
          await fs.promises.rename(tmp, target);
          renamed = true;
        } catch (e: any) {
          if (i === 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) {
            await fs.promises.unlink(tmp).catch(() => {});   // ไม่ทิ้งไฟล์ขยะไว้
            throw e;
          }
          await new Promise((r) => setTimeout(r, 50 * (i + 1)));
        }
      }
      console.log(`[jastran] รับใบกระจาย ${docs.length} ใบ วันที่ ${date}`);
      // 🔁 ค่าขนกลับอัตโนมัติ: ใบที่บันทึกไปแล้ว แต่หมายเหตุเพิ่งมา/เพิ่งแก้ในจัสทราน -> บวกให้ตอนดึงรอบนี้
      //    (ใบที่ยังไม่บันทึก จะถูกบวกตอนกดบันทึกใบ) พลาดไม่ทำให้การรับข้อมูลล้ม
      let returnFeeAdded = 0;
      try {
        const db = await getDb();
        const autoDocs = new Set(db.deductions.filter((x) => x.kind === 'income' && /บวกอัตโนมัติจากหมายเหตุจัสทราน/.test(x.note || '')).map((x) => (x.docNo || '').trim()));
        // ทำงานเมื่อมีหมายเหตุค่าขนกลับเข้ามา หรือมีรายการอัตโนมัติเดิมที่อาจต้องถอน (หมายเหตุถูกลบ/แก้)
        if (autoDocs.size || docs.some((d: any) => /ขนกลับ|เก็บ(ของ|สินค้า)?คืน/.test(String(d?.remark || '')))) {
          const dayMerged = (await readDay(date)).docs; // รวมทุกแหล่ง (ข้อมูลล่าสุด)
          const movedIds = await movedIntoDay(db, date, dayMerged);   // r50: ใบที่จัสทรานย้ายวันมาอยู่วันนี้
          for (const t of db.tripDocuments.filter((x) => x.documentDate === date || String(x.fileName || '') === `จัสทราน ${date}` || movedIds.has(x.id))) {
            const jd = jastranDocForTrip(dayMerged, t);
            if (!jd) continue;                                   // ใบไม่อยู่ในไฟล์วันนี้ = ไม่มีข้อมูลตัดสิน ไม่แตะ
            if (!jd.remark && !autoDocs.has((t.documentNo || '').trim())) continue;
            const r = await autoAddReturnFee(db, t, String(jd.remark || ''));
            if (r.added) returnFeeAdded++;
          }
        }
      } catch (e: any) { console.error('[return-fee:auto] ตอนรับข้อมูลจัสทราน ล้มเหลว:', e.message); }
      // 🚚 r52: ใบที่บันทึกแล้ว แต่จัสทรานเปลี่ยนรถ -> เปลี่ยนทะเบียนตาม (ทุกสาขา งวดที่ยังเปิด เฉพาะยอดเงินไม่เปลี่ยน — ดู evalPlateSync)
      //    ต้องทำก่อนปรับจำนวน: การปรับจำนวนคิดจากใบปัจจุบัน ถ้าทำทีหลังจะเขียนทะเบียนเดิมทับกลับ
      //    เบรก: จัสทรานเปลี่ยนรถหลายใบผิดปกติในวันเดียว (เกณฑ์เดียวกับจำนวน) -> ไม่ปรับเอง รอคนดู
      let plateMoved = 0, plateHeld = 0;
      try {
        const dayDocs = (await readDay(date)).docs;
        const movedIds = await movedIntoDay(await getDb(), date, dayDocs);
        const db = await getDb();   // จากนี้ไม่มี await จนกว่าจะเขียน
        let checked = 0; const evs: PlateEval[] = [];
        for (const t of db.tripDocuments.filter((x) => srcDatesOf(x)[0] === date || movedIds.has(x.id))) {
          const jd = syncDocFor(dayDocs, t);
          if (!jd) continue;
          checked++;
          const e = evalPlateSync(db, t, jd);
          if (e) evs.push(e);
        }
        for (const e of evs) if (e.status === 'review') console.warn(`[plate-sync] ${e.trip.branchId} ${e.trip.documentNo} ${e.from} -> ${e.to} ไม่ปรับเอง: ${e.reason}`);
        const ready = evs.filter((e) => e.status === 'auto');
        // นับเฉพาะใบที่จะเปลี่ยนจริง — ใบต้องตรวจ/รอบปิด/ใบเก่าที่ต่างค้างอยู่ ไม่นับ (ไม่งั้นวันนั้นติดเบรกถาวร — รีวิว r52)
        //   ติดเบรก: ยังกด "⚡ ปรับใบที่พร้อมทั้งหมด" หรือ "อัปเดตใบนี้" ที่หน้าดึงจัสทรานได้
        if (ready.length && tooManyChanges(ready.length, checked)) {
          plateHeld = ready.length;
          console.warn(`[plate-sync] ${date}: จัสทรานเปลี่ยนทะเบียน ${ready.length}/${checked} ใบ มากผิดปกติ -> ไม่ปรับเอง`);
        } else plateMoved = (await applyPlateSync(db, ready, 'อัตโนมัติ')).length;
      } catch (e: any) { console.error('[plate-sync] ล้มเหลว:', e.message); }
      // 🔄 ใบที่บันทึกแล้ว แต่จัสทรานแก้จำนวน -> ปรับยอดสินค้า+ยอดเงินตาม (เฉพาะสาขาที่ตั้งวันเริ่มไว้)
      //    พลาดไม่ทำให้การรับข้อมูลล้ม — รอบดึงถัดไป (ทุกชั่วโมง) จะลองใหม่เอง
      let synced = 0, syncHeld = 0;
      try {
        const dayDocs = (await readDay(date)).docs;
        // r50: ใบที่จัสทรานย้ายวันมาอยู่วันนี้ ต้องตามปรับยอดได้ด้วย — หาก่อน getDb (มี await อ่านไฟล์)
        //   แล้วค่อยอ่าน db ใหม่ จากนั้นไม่มี await จนกว่าจะเขียน (แพทเทิร์นเดียวกับ collectJastranSync)
        const movedIds = await movedIntoDay(await getDb(), date, dayDocs);
        const db = await getDb();
        if (db.branches.some((b) => isYmd(b.jastranSyncFrom))) {
          const mine = db.tripDocuments.filter((t) => inSyncScope(db, t) && (srcDatesOf(t)[0] === date || movedIds.has(t.id)));
          const perBranch = new Map<string, { checked: number; changing: number; ready: SyncEval[] }>();
          const all = { checked: 0, changing: 0 };
          for (const t of mine) {
            const jd = syncDocFor(dayDocs, t);
            if (!jd) continue;   // ไม่อยู่ในไฟล์วันนี้ = ไม่มีข้อมูลตัดสิน (ใบยกเลิกมีแถบเตือนแยกอยู่แล้ว)
            const g = perBranch.get(t.branchId) || { checked: 0, changing: 0, ready: [] };
            perBranch.set(t.branchId, g); g.checked++; all.checked++;
            const e = evalJastranSync(db, t, jd);
            if (!e || e.status === 'team' || e.trip.syncHold || e.trip.jastranSeen?.edited) continue;   // ต่างอยู่ก่อนแล้ว ไม่ใช่การแก้รอบนี้
            holdIfPlateReview(db, e, jd);   // r52: ทะเบียนต้องตรวจ -> จำนวนก็รอคนตรวจพร้อมกัน (ไม่ปรับครึ่งใบ)
            g.changing++; all.changing++;
            if (e.status === 'auto') g.ready.push(e);
          }
          const go: SyncEval[] = [];
          const wholeDay = tooManyChanges(all.changing, all.checked);   // วันงานน้อย แต่ละสาขามี 1-2 ใบ ต้องดูรวมทุกสาขาด้วย
          for (const [b, g] of perBranch) {
            if (g.ready.length && (wholeDay || tooManyChanges(g.changing, g.checked))) {
              syncHeld += g.ready.length;
              console.warn(`[jastran-sync] ${b} ${date}: เปลี่ยน ${g.changing}/${g.checked} ใบ (ทั้งวัน ${all.changing}/${all.checked}) มากผิดปกติ -> ไม่ปรับเอง รอคนกดที่หน้าดึงจากจัสทราน`);
            } else go.push(...g.ready);
          }
          synced = (await applyJastranSync(db, go, 'อัตโนมัติ')).length;
        }
      } catch (e: any) { console.error('[jastran-sync] ล้มเหลว:', e.message); }
      res.json({ success: true, date, count: docs.length, returnFeeAdded, synced, syncHeld, plateMoved, plateHeld });
    } catch (err: any) {
      console.error('[jastran/trips] error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // หน้าเว็บถามว่ามีใบของวันไหนบ้าง (ไว้โชว์ตัวเลขข้างปุ่ม)
  app.get('/api/jastran/available', async (req, res) => {
    try {
      // ต้องล็อกอินก่อน — ข้อมูลใบกระจายเป็นข้อมูลธุรกิจ ไม่ควรเปิดสาธารณะ
      // (ย้ายไฟล์ออกจาก uploads/ แล้ว แต่ถ้า API ยังเปิด ก็เท่ากับประตูหลังยังเปิดอยู่ — Codex P1)
      if (!getSession(req)) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อน' });
      // นับเฉพาะใบที่สาขานั้น "เปิดดูได้จริง" — ไม่งั้นตัวเลขบนปุ่มไม่ตรงกับรายการที่เปิดได้
      // และสาขาหนึ่งจะเห็นปริมาณงานของสาขาอื่น
      const dbA = await getDb();
      const sessA = getSession(req)!;
      const meA = dbA.branches.find((b) => b.id === sessA.branchId);
      // HQ เลือกสาขาทำงานได้ -> ใช้ค่าที่ส่งมา · สาขาปกติบังคับเป็นของตัวเอง (ไม่เชื่อ query)
      const isHQLikeA = !!(meA?.isHQ || meA?.isSystemUser);
      const scopeBranch = isHQLikeA ? String(req.query.branchId || '') : sessA.branchId;
      // เก็บ "ทุกสาขา" ที่มีทะเบียนนี้ ไม่ใช่เจ้าของคนแรกที่เจอ
      // เคสจริง: 3ฒษ-2509 อยู่ทั้งนครสวรรค์และพิษณุโลก -> เดิมเดาเป็นนครสวรรค์
      // ทำให้ใบพิษณุโลกไปโผล่ที่นครสวรรค์ (เจ้าของเห็นแล้วทัก)
      const ownerOf = new Map<string, Set<string>>();
      for (const v of dbA.vehicles) {
        const k = normPlate(v.plateNo || '');
        if (!k) continue;
        if (!ownerOf.has(k)) ownerOf.set(k, new Set());
        ownerOf.get(k)!.add(v.branchId);
      }
      // ต้องกรองเหมือน /trips เป๊ะ ไม่งั้นตัวเลขบนปุ่มไม่ตรงกับรายการที่เปิดได้
      const inAreaA = makeAreaCheck(scopeBranch ? dbA.rateMasters.filter((r) => r.branchId === scopeBranch) : []);
      const ovA = (dbA.destinationOverrides || []).filter((o: any) => !scopeBranch || o.branchId === scopeBranch);
      // ต้องกรองเหมือน /trips ทุกโหมด ไม่งั้นตัวเลขบนปุ่มไม่ตรงกับรายการ
      const unknownOnlyA = String(req.query.unknownPlate || '') === '1';
      // เจ้าของรถที่ "รับรหัสต้นทางของใบนี้ได้" (JB+2 หลัก — ดู src/docOrigin.ts)
      // ไม่มีสาขาไหนตั้งรหัส = เท่ากับเจ้าของรถทั้งหมด (ทำงานเหมือนเดิม)
      const okOwnersA = (d: any) => {
        const owners = ownerOf.get(normPlate(String(d?.plateNo || '')));
        if (!owners) return [] as string[];
        return Array.from(owners).filter((b) => originAllowed(d?.documentNo, dbA.branches.find((x) => x.id === b), dbA.branches));
      };
      // ต้องนิยามเหมือน /trips เป๊ะ ไม่งั้นตัวเลขบนปุ่มไม่ตรงกับรายการ
      const isUnknownPlateA = (d: any) => {
        // ไม่มีเจ้าของ หรือมีแต่รหัสต้นทางไม่ตรงสาขาเจ้าของสักราย -> ชี้ขาดไม่ได้ (ดูได้อย่างเดียว)
        const owners = okOwnersA(d);
        if (owners.length === 0) return true;
        if (owners.length === 1) return false;
        return !owners.some((b) => {
          const chk = makeAreaCheck(dbA.rateMasters.filter((r) => r.branchId === b));
          const ov = (dbA.destinationOverrides || []).filter((o: any) => o.branchId === b);
          return chk(realProvinceOf(d, ov));
        });
      };
      const scopeBrA = scopeBranch ? dbA.branches.find((b) => b.id === scopeBranch) : undefined;
      // r52: ใบที่สาขานี้บันทึกแล้วแสดงเสมอ — ต้องตรงกับ /trips
      const savedHereA = new Set(scopeBranch ? dbA.tripDocuments.filter((t) => t.branchId === scopeBranch).map((t) => (t.documentNo || '').trim()).filter(Boolean) : []);
      const visibleTo = (d: any) => {
        if (unknownOnlyA) return isUnknownPlateA(d);      // หน้า "ทะเบียนไม่รู้จัก" — ทุกสาขาเห็นเท่ากัน
        if (!scopeBranch) return !isUnknownPlateA(d);
        // ใบรหัสต้นทางของสาขาอื่น (เช่น JB16 ที่เชียงใหม่) -> ไม่แสดง แม้รถลงทะเบียนไว้ทั้ง 2 สาขา
        if (!originAllowed(d?.documentNo, scopeBrA, dbA.branches)) return false;
        if (savedHereA.has(String(d?.documentNo || '').trim())) return true;
        const owners = new Set(okOwnersA(d));
        // ทะเบียนอยู่สาขาเดียว -> ชี้ขาดได้
        if (owners.size === 1) return owners.has(scopeBranch);
        // ทะเบียนอยู่หลายสาขา -> ชี้ขาดไม่ได้ ต้องเป็นหนึ่งในนั้น + ผ่านพื้นที่ด้วย
        if (owners.size > 1) {
          if (!owners.has(scopeBranch)) return false;
          // ใช้ปลายทาง "จริง" (ผ่านกฎแก้ปลายทางของสาขานี้) ไม่ใช่จังหวัดดิบในใบ
          return inAreaA(realProvinceOf(d, ovA));
        }
        return false;   // ทะเบียนไม่รู้จัก -> ไปอยู่หน้า "ทะเบียนไม่รู้จัก" แทน
      };

      // กรองตามงวดที่เลือกอยู่ — ใบวันที่ 28/08 ต้องไม่โผล่ตอนเปิดงวด มิ.ย. รอบ 1-15
      // ใช้ isDateInCycle ตัวเดียวกับตอนบันทึกใบจริง -> วันไหนเข้างวดไหน ตรงกันเสมอ
      const cycIdA = String(req.query.cycleId || '');
      const cyc = cycIdA ? dbA.cycles.find((c) => c.id === cycIdA) : null;
      if (cycIdA && !cyc) return res.status(400).json({ error: 'ไม่พบรอบที่ระบุ' });

      const files = await fs.promises.readdir(JASTRAN_DIR).catch(() => [] as string[]);
      const days: { date: string; count: number; receivedAt: string }[] = [];
      const seenDates = new Set<string>();
      for (const f of files) {
        // รับทั้ง jb-<date>.json และ jb-<date>__<source>.json
        const m = /^jb-(\d{4}-\d{2}-\d{2})(?:__[a-z0-9_-]{1,20})?\.json$/.exec(f);
        if (!m) continue;
        if (seenDates.has(m[1])) continue;   // วันนี้รวมไปแล้ว (อีกแหล่งของวันเดียวกัน)
        seenDates.add(m[1]);
        try {
          const j = await readDay(m[1]);   // รวมทุกแหล่งของวันนั้น
          // กรองงวดที่ "ระดับใบ" ด้วย documentDate — ตัวเดียวกับที่ตอนบันทึกใช้เลือกงวด
          // ไม่ใช้วันที่ของไฟล์ เพราะไฟล์ jb-16 อาจมีใบลงวันที่ 15 (คนละงวด) ปนมาได้
          const inCyc = (d: any) => !cyc || isDateInCycle(String(d?.documentDate || ''), cyc);
          const n = Array.isArray(j.docs) ? j.docs.filter((d: any) => inCyc(d) && visibleTo(d)).length : 0;
          if (!n) continue;   // วันที่สาขานี้ไม่มีใบเลย -> ไม่ต้องโชว์
          days.push({ date: m[1], count: n, receivedAt: j.receivedAt || '' });
        } catch { /* ไฟล์เสีย -> ข้าม ไม่ให้ล้มทั้ง endpoint */ }
      }
      days.sort((a, b) => b.date.localeCompare(a.date));
      res.json({ days });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ดึงใบของวันที่ระบุ + บอกว่าใบไหน "บันทึกไปแล้ว" (เทียบเลขใบกับที่มีในระบบ)
  app.get('/api/jastran/trips', async (req, res) => {
    try {
      if (!getSession(req)) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อน' });
      const date = String(req.query.date || '');
      if (!isYmd(date)) return res.status(400).json({ error: 'ต้องระบุ date=YYYY-MM-DD' });
      const day = await readDay(date);
      if (!day.docs.length) return res.json({ date, count: 0, docs: [] });
      const j = { receivedAt: day.receivedAt };
      const docs: any[] = day.docs;

      // ใบที่บันทึกแล้ว — ต้องเทียบด้วย "กติกาเดียวกับกฎเหล็ก" ที่ใช้ตอนบันทึกจริง:
      //   ต่อสาขา + เทียบด้วย .trim() (ไม่ใช่ normDoc ที่ตัดอักขระพิเศษ) + เลขว่างไม่นับซ้ำ
      // ถ้าเทียบคนละแบบ จะบล็อกใบที่บันทึกได้จริง หรือปล่อยใบที่ซ้ำจริงผ่าน
      const db = await getDb();
      const sess = getSession(req)!;   // ผ่านด่านข้างบนมาแล้ว
      // กันเปิดใบข้ามงวด — ต้องตรงกับที่ /available กรองไว้ ไม่งั้นกดจาก URL ตรงๆ ก็ยังเห็น
      // ส่ง cycleId มาแต่หาไม่เจอ = พารามิเตอร์เพี้ยน -> ไม่ยอมปล่อยผ่านแบบไม่กรอง
      const cycIdQ = String(req.query.cycleId || '');
      const cycQ = cycIdQ ? db.cycles.find((c) => c.id === cycIdQ) : null;
      if (cycIdQ && !cycQ) return res.status(400).json({ error: 'ไม่พบรอบที่ระบุ' });
      // สาขาที่ดูได้: HQ ดูได้ทุกสาขา · สาขาปกติดูได้เฉพาะของตัวเอง (ไม่เชื่อ query จากผู้ใช้)
      const asked = String(req.query.branchId || '');
      // อ่านสิทธิ์จาก DB ปัจจุบัน ไม่เชื่อค่าที่ติดมากับ token (แพทเทิร์นเดียวกับ requireRateEditor)
      const me = db.branches.find((b) => b.id === sess.branchId);
      const isHQLike = !!(me?.isHQ || me?.isSystemUser);
      const branchId = isHQLike ? asked : sess.branchId;

      // ⭐ กรองใบตามสาขา — ใบจากจัสทรานไม่มี branchId (จัสทรานไม่รู้จักสาขาของเรา)
      //    แต่ Master รถผูกสาขาไว้แล้ว -> ใช้ "ทะเบียนรถ" เป็นตัวแยก
      //    ได้ทั้งความปลอดภัย (สาขาอื่นไม่เห็นใบเรา) และใช้งานง่ายขึ้น (ไม่ต้องไล่หาในใบทั้งวัน)
      //    ใบที่ทะเบียนไม่อยู่ใน Master เลย -> แสดงให้ทุกสาขาเห็น (ไม่งั้นตกหล่นไปเฉยๆ)
      // เก็บ "ทุกสาขา" ที่มีทะเบียนนี้ (ทะเบียนเดียวอาจลงไว้หลายสาขา — ดู /available)
      const plateOwner = new Map<string, Set<string>>();
      for (const v of db.vehicles) {
        const k = normPlate(v.plateNo || '');
        if (!k) continue;
        if (!plateOwner.has(k)) plateOwner.set(k, new Set());
        plateOwner.get(k)!.add(v.branchId);
      }
      // กรอง 2 ชั้น: ทะเบียนรถ + พื้นที่ (จากราคาที่สาขานั้นมีใน Master)
      //
      // ทำไมต้องมีชั้นพื้นที่: รถในจัสทรานมี 1,712 คัน แต่ Master รถเรามีแค่ 75 คัน
      // ทะเบียนส่วนใหญ่จึง "ไม่รู้จัก" -> ชั้นทะเบียนอย่างเดียวปล่อยผ่านหมด
      // ผลคือเชียงใหม่เห็นใบของนครสวรรค์/พิจิตร/ตาก ปนกันทั้งตาราง
      //
      // ใช้ Master ราคาเป็นตัวบอกพื้นที่: สาขาไหนมีราคาที่ปลายทางไหน = สาขานั้นวิ่งที่นั่น
      // (แหล่งความจริงเดียวกับที่ใช้คิดเงิน ไม่ต้อง sync รายการพื้นที่แยกอีกชุด)
      // เทียบชื่อด้วย textContains ตัวเดียวกับ matchRate -> ผลตรงกับตอนคิดราคา
      const inServiceArea = makeAreaCheck(branchId ? db.rateMasters.filter((r) => r.branchId === branchId) : []);
      const ovT = (db.destinationOverrides || []).filter((o) => !branchId || o.branchId === branchId);
      // โหมด "ทะเบียนไม่รู้จัก" — ใบที่ทะเบียนไม่มีใน Master รถ (หรือไม่มีทะเบียนเลย)
      // แยกออกมาหน้าต่างหาก เพราะเดิมมันกระจายไปปนกับใบปกติของทุกสาขา -> คนดูสับสน
      // ใบกลุ่มนี้ระบบไม่รู้ว่าเป็นของสาขาไหน จึงให้ทุกสาขาเห็นเหมือนกัน แล้วให้คนตัดสิน
      const unknownOnly = String(req.query.unknownPlate || '') === '1';
      // "ชี้ขาดสาขาไม่ได้" = ไม่รู้จักทะเบียน  หรือ  ทะเบียนอยู่หลายสาขาแต่ไม่มีสาขาไหนตรงพื้นที่
      // เคสหลัง (Codex ชี้): ถ้าไม่ดัก ใบจะหายจากทั้งหน้าปกติและหน้านี้ = ไม่ได้เงิน
      // เจ้าของรถที่ "รับรหัสต้นทางของใบนี้ได้" (JB+2 หลัก) — ต้องตรงกับ /available เป๊ะ
      const okOwners = (d: any) => {
        const owners = plateOwner.get(normPlate(String(d?.plateNo || '')));
        if (!owners) return [] as string[];
        return Array.from(owners).filter((b) => originAllowed(d?.documentNo, db.branches.find((x) => x.id === b), db.branches));
      };
      const isUnknownPlate = (d: any) => {
        // ไม่มีใน Master หรือรหัสต้นทางไม่ตรงสาขาเจ้าของรถสักราย (เช่น JB13 งาน EKP) -> ชี้ขาดไม่ได้
        const owners = okOwners(d);
        if (owners.length === 0) return true;
        if (owners.length === 1) return false;              // ชี้ขาดได้ -> ไปหน้าปกติ
        // หลายสาขา: ถ้ามีสาขาเจ้าของสักรายที่พื้นที่ตรง -> ชี้ขาดได้
        return !owners.some((b) => {
          const chk = makeAreaCheck(db.rateMasters.filter((r) => r.branchId === b));
          const ov = (db.destinationOverrides || []).filter((o) => o.branchId === b);
          return chk(realProvinceOf(d, ov));
        });
      };

      // กรองงวดที่ระดับใบ (documentDate) ไม่ใช่วันที่ของไฟล์ — ตรงกับตอนบันทึก
      const docs2 = cycQ ? docs.filter((d) => isDateInCycle(String(d?.documentDate || ''), cycQ)) : docs;
      const scopeBr = branchId ? db.branches.find((b) => b.id === branchId) : undefined;
      // r52: ใบที่สาขานี้บันทึกไว้แล้ว -> แสดงเสมอ แม้จัสทรานเปลี่ยนเป็นรถที่ไม่ใช่ของสาขานี้
      //   ไม่งั้นใบหายจากรายการ ทีมไม่เห็นคำเตือน "ทะเบียนเปลี่ยน ต้องตรวจ" (เงินค้างคันเดิมเงียบ ๆ)
      const savedHere = new Set(branchId ? db.tripDocuments.filter((t) => t.branchId === branchId).map((t) => (t.documentNo || '').trim()).filter(Boolean) : []);
      const visible = unknownOnly
        ? docs2.filter(isUnknownPlate)
        : branchId
        ? docs2.filter((d) => {
            // ใบรหัสต้นทางของสาขาอื่น -> ไม่แสดง (สาขาที่คิดเงิน = ตาม JB+2 หลัก ไม่ใช่ทะเบียนรถ)
            if (!originAllowed(d?.documentNo, scopeBr, db.branches)) return false;
            if (savedHere.has(String(d?.documentNo || '').trim())) return true;
            const owners = new Set(okOwners(d));
            // ทะเบียนอยู่สาขาเดียว -> ชี้ขาดได้
            if (owners.size === 1) return owners.has(branchId);
            // ทะเบียนอยู่หลายสาขา -> ต้องเป็นหนึ่งในนั้น + พื้นที่ตรง
            // (ถ้าไม่มีสาขาไหนพื้นที่ตรงเลย ใบจะถูกจัดเป็น "ชี้ขาดไม่ได้" ไปหน้าทะเบียนไม่รู้จัก)
            if (owners.size > 1) {
              if (!owners.has(branchId)) return false;
              // ใช้ปลายทาง "จริง" (ผ่านกฎแก้ปลายทางของสาขานี้) ไม่ใช่จังหวัดดิบในใบ
              return inServiceArea(realProvinceOf(d, ovT));
            }
            // ทะเบียนไม่รู้จัก -> ไม่แสดงในหน้าปกติ ไปอยู่หน้า "ทะเบียนไม่รู้จัก" แทน
            return false;
          })
        : docs2.filter((d) => !isUnknownPlate(d));   // HQ ไม่เลือกสาขา: ใบปกติทั้งหมด

      // ปกติเช็คซ้ำ "ต่อสาขา" ตามกฎเหล็ก
      // แต่หน้าทะเบียนไม่รู้จักทุกสาขาเห็นใบเดียวกัน -> ถ้าเช็คแค่สาขาตัวเอง
      // สาขา B จะเห็นใบที่สาขา A บันทึกไปแล้วเป็น "ตรวจใบนี้" กดเข้าไปตรวจเสียเวลา
      // แล้วโดน 409 ตอนกดบันทึก -> โหมดนี้จึงเช็คข้ามสาขา
      const mineTrips = db.tripDocuments.filter(
        (t) => unknownOnly || !branchId || t.branchId === branchId
      );
      const savedByBranch = new Set(
        mineTrips.map((t) => (t.documentNo || '').trim()).filter(Boolean)
      );
      // ใบที่บันทึกแล้ว -> เก็บไว้เทียบกับจัสทราน (ตรวจว่าถูกแก้ทีหลังไหม)
      const savedByNo = new Map(
        mineTrips.filter((t) => (t.documentNo || '').trim()).map((t) => [(t.documentNo || '').trim(), t])
      );

      // 🔄 ตรวจ "ใบที่บันทึกแล้ว แต่จัสทรานแก้ทีหลัง"
      //    ระบบดึงใหม่ทุกชั่วโมง แต่ "ใบที่บันทึกแล้ว" จะไม่อัปเดตตามโดยอัตโนมัติ
      //    (ถ้าอัปเดตเอง = ยอดเงินที่ตรวจแล้วเปลี่ยนเงียบๆ อันตรายกว่า)
      //    -> จึงแค่เตือนให้คนเห็น แล้วให้กด "ทับใบเดิม" เอง
      //    เทียบด้วย "ชุดเลขใบรับ" เพราะจับได้ทั้งเพิ่มจุด/ลบจุด/สลับจุด
      const norm = (s: any) => String(s || '').trim();
      // ⚠️ เทียบ "ชุดเลขใบรับ" ตรงๆ ไม่ได้ — จุดเดียวกันมีได้ 2 ชื่อ
      //    จัสทรานมี "บิลแบ่ง": งานหนึ่งบิลถูกแตกเป็นหลายส่วน เป็นคนละแถวใน tb_job
      //      B0226065907     refer=E749561  จำนวน 10     <- บิลเต็ม
      //      *B0226065907/1  refer=E749561  จำนวน 3.33   <- ส่วนแบ่ง (แบ่ง 3 ส่วน)
      //    "*" = เป็นส่วนแบ่ง · "/N" = ส่วนที่เท่าไหร่ · refer_no เดียวกัน = บิลลูกค้าใบเดียวกัน
      //    ⚠️ ทั้งคู่เป็นข้อมูลจริงที่ต้องใช้ ห้ามตัด * หรือ /N ทิ้ง (ส.ค.69 มี 438 บิล/1,107 จุด)
      //
      //    ฝั่งเราบางจุดเก็บ "เลขบิล E" ฝั่งจัสทรานเก็บ "เลขงานที่แบ่ง" = จุดเดียวกันคนละชื่อ
      //    เคสจริง JB0226013390 (จำนวนของตรงกันเป๊ะทุกจุด ไม่มีใครแก้อะไร):
      //      ระบบเรา  E749561(3.33) · E749563(10.5) · B0226065904(78)
      //      จัสทราน  *B0226065907/1(3.33) · *B0226065909/1(10.5) · B0226065904(78)
      //    -> เทียบชุดเลขจะเตือนผิด 42 ใบ (ลอง normalize ตัด * แล้วยังผิด 17 ใบ)
      //
      //    จึงเทียบด้วย "จำนวนจุด" ซึ่งไม่ยุ่งกับรูปแบบเลขเลย และเป็นสิ่งที่กระทบยอดเงินจริง
      //    ตรวจแล้ว: ใบที่มีบิลแบ่ง 399 ใบ จำนวนจุดตรงกัน 399/399 -> เชื่อถือได้
      // r49: เทียบถึง "จำนวนชิ้น" ด้วย (เดิมนับแค่จำนวนจุด -> แก้ 100 เป็น 80 ชิ้นในจุดเดิม ระบบไม่รู้เลย)
      //    ชื่อจุดที่ต่างกันแต่จำนวนเท่ากัน ยังถือว่าตรง (บิลแบ่ง) — ดู mergeFromJastran
      const driftOf = (d: any) => {
        const t = savedByNo.get(norm(d.documentNo));
        if (!t || (t.jastranSeen?.no && t.jastranSeen.no !== norm(d.documentNo))) return null;
        const e0 = evalJastranSync(db, t, d);
        const e = e0 && e0.status !== 'team' ? e0 : null;   // ทีมแก้เอง จัสทรานไม่ได้แก้ = ไม่ต้องเตือน
        const p = evalPlateSync(db, t, d);                   // r52: จัสทรานเปลี่ยนรถ
        if (!e && !p) return null;
        // ทะเบียนที่ต้องเตือน: ปรับเองได้ = รอบดึงถัดไป (ทุกชั่วโมง) เปลี่ยนให้ · ต้องตรวจ = คนกด "อัปเดตใบนี้" แล้ว "ทับใบเดิม"
        const plate = p ? { plateFrom: p.from, plateTo: p.to, plateStatus: p.status, plateReason: p.reason } : {};
        const row = e ? syncRow(db, e) : {
          docNo: t.documentNo, date: t.documentDate, plate: t.plateNo, cycleId: t.cycleId,
          cycleName: db.cycles.find((c) => c.id === t.cycleId)?.name || '',
          savedQty: t.totalQty, nowQty: t.totalQty, savedCount: (t.receipts || []).length, nowCount: (t.receipts || []).length,
          added: 0, removed: 0, plateOnly: true,
          oldAmount: t.tripAmount, needBox: false, newAmount: p!.newAmount ?? t.tripAmount, delta: round2((p!.newAmount ?? t.tripAmount) - t.tripAmount),
          status: p!.status, reason: p!.reason,
        };
        // จำนวนปรับเองได้ แต่ทะเบียนต้องตรวจ -> ทั้งใบต้องตรวจ (ไม่ปรับครึ่งเดียว)
        const status = p && p.status !== 'auto' && row.status === 'auto' ? p.status : row.status;
        // เหตุผลครบทั้งสองเรื่อง (จำนวน + ทะเบียน) — คนตรวจต้องเห็นว่าติดอะไรบ้าง
        const reason = [...new Set([row.reason, p && p.status !== 'auto' ? p.reason : ''].filter(Boolean))].join(' · ');
        return {
          ...row, ...plate, status, reason, scoped: inSyncScope(db, t), retypeBox: e?.retypeBox || [],
          // ใบเดิม + จำนวนใหม่ (คงปลายทาง/กล่องที่ทีมแก้ไว้) -> หน้าตรวจเปิดด้วยชุดนี้ ยอดจึงตรงกับที่แสดงบนแถบเตือน
          //   ทะเบียน: ใช้ของจัสทรานล่าสุดเมื่อจัสทรานเปลี่ยนรถ (r52)
          fileName: t.fileName,
          extracted: {
            documentNo: t.documentNo, documentDate: t.documentDate, plateNo: p ? p.to : t.plateNo,
            provinceRaw: t.provinceRaw, districtRaw: t.districtRaw,
            rateChoice: t.rateChoiceLocked ?? undefined, docNote: t.docNote,
            receipts: e ? e.receipts : (t.receipts || []).map(savedToExtracted),
          },
        };
      };

      // 🔁 ค่าขนกลับจาก "หมายเหตุใบกระจาย" ในจัสทราน (agent ส่งมาเป็น d.remark ตั้งแต่ 24 ก.ย.69)
      //   กติกาเจ้าของ: ค่าเที่ยว = ค่าขนส่งปกติ + ค่าขนกลับที่ทีมเขียนในหมายเหตุ (ของถูกปฏิเสธหน้าร้าน ต้องขนกลับ)
      //   ระบบ "ไม่บวกให้เอง" — แสดงป้าย + ตัวเลขที่อ่านได้ ให้คนกดยืนยัน (ข้อความอิสระ อ่านผิดได้)
      //   "_returnFeeDone" = มีรายได้เพิ่ม "ค่าขนกลับ" ของใบนั้นแล้ว (กันบวกซ้ำ + ใช้เตือนใบที่ยังไม่ได้บวก)
      const returnFeeDone = new Set(
        // ขอบเขตเดียวกับ mineTrips/_alreadySaved (หน้าทะเบียนไม่รู้จัก = ข้ามสาขา) ไม่งั้นสาขาอื่นเห็น "ยังไม่ได้บวก" ค้างตลอด (Codex P2)
        db.deductions.filter((x) => x.kind === 'income' && isReturnFeeLabel(x.label) && (unknownOnly || !branchId || x.branchId === branchId) && x.docNo)
          .map((x) => (x.docNo || '').trim()) // trim ตรงตัว ไม่ใช้ normDoc (Codex P2 — เลขใบต่างแค่เครื่องหมายคือคนละใบ)
      );
      // ตรวจทานครึ่งราคาชิ้นเฉพาะสาขาที่เปิดกฎนั้น (สาย3/นครสวรรค์) — สาขาอื่นอาจมีราคาเก็บคืนของตัวเอง
      //   ถ้าเช็คทุกสาขาจะเตือนแดงผิด ๆ แล้วคนแก้ยอดที่ถูกทิ้ง (Codex P2)
      const halfOn = !!db.branches.find((b) => b.id === branchId)?.collectBackHalfPiece;
      const ratesForHalf = branchId && halfOn ? db.rateMasters.filter((r) => r.branchId === branchId) : [];
      // ใช้ "ราคาที่คิดจริง" ตรวจทาน (Codex P3): ราคาเฉพาะรอบของงวดนั้น + กรองกลุ่มรถของทะเบียน
      //   ไม่งั้นใบที่งวดมี override หรือรถอยู่กลุ่ม 2 จะโดนเตือน "ไม่ตรงครึ่งราคาชิ้น" ทั้งที่ถูก -> คนแก้ยอดผิด
      const ovCache = new Map<string, Map<string, { price: number; pieceThreshold: number | null }>>();
      const ovFor = (cycleId: string) => {
        if (!ovCache.has(cycleId)) ovCache.set(cycleId, new Map(db.rateOverrides.filter((o) => o.cycleId === cycleId && (!branchId || o.branchId === branchId)).map((o) => [o.rateMasterId, { price: Number(o.price), pieceThreshold: o.pieceThreshold ?? null }])));
        return ovCache.get(cycleId)!;
      };
      const cycleOfDoc = (d: any) => cycQ || db.cycles.find((c) => isDateInCycle(String(d?.documentDate || ''), c)) || null;
      const ratesForDoc = (d: any) => {
        const v = db.vehicles.find((x) => x.branchId === branchId && x.status === 'active' && normPlate(x.plateNo) === normPlate(String(d?.plateNo || '')));
        const group = v?.rateGroup || '';
        return ratesForHalf.filter((r) => !r.rateGroup || r.rateGroup === group);
      };
      // ใบที่คนแก้เลขใบตอนตรวจ (UI รองรับ) จะหาด้วยเลขจัสทรานไม่เจอ -> ใช้ "เลขใบรับ" ชี้ไปใบที่บันทึกจริง (Codex P2)
      //   เลขใบรับไม่ใช่ช่องที่คนแก้ตามปกติ (แพทเทิร์นเดียวกับการเช็คใบยกเลิกด้านล่าง) · ต้องชี้ไปใบเดียวเท่านั้น
      const rcpToSaved = new Map<string, string>();
      const rcpAmbiguous = new Set<string>(); // เลขใบรับอยู่หลายใบ = ชี้ไม่ได้ ห้ามเดา (Codex P2)
      for (const t of mineTrips) for (const r of (t.receipts || [])) {
        const rn = String(r.receiptNo || '').trim(); const no = (t.documentNo || '').trim();
        if (!rn) continue;
        if (rcpToSaved.has(rn) && rcpToSaved.get(rn) !== no) rcpAmbiguous.add(rn); else rcpToSaved.set(rn, no);
      }
      for (const rn of rcpAmbiguous) rcpToSaved.delete(rn);
      const savedDocNoOf = (d: any): string => {
        const dn = String(d?.documentNo || '').trim();
        if (dn && savedByNo.has(dn)) return dn;
        const hits = new Set((d?.receipts || []).map((r: any) => rcpToSaved.get(String(r?.receiptNo || '').trim())).filter(Boolean));
        return hits.size === 1 ? [...hits][0] as string : '';
      };
      const withFlag = visible.map((d) => {
        const dn = String(d.documentNo || '').trim();
        // คำนวณ "ยังไม่ส่งเสร็จ" จากตัวเลขเสมอ ไม่พึ่ง flag จาก agent อย่างเดียว
        // (agent เก่า/ข้อมูลเก่าไม่มี _notDelivered -> ถ้าเชื่อ flag อย่างเดียวจะปล่อยใบ 0/N ผ่าน)
        const saved = dn ? savedByBranch.has(dn) : false;
        const fee = parseReturnFee(String(d.remark || ''));
        const savedNo = fee ? savedDocNoOf(d) : '';
        // ตรวจทาน: ราคาต่อลังในหมายเหตุ ควร = ครึ่งราคาชิ้นของปลายทางหัวใบ (กฎครึ่งราคาชิ้นที่เปิดให้สาย3)
        if (fee && fee.unitPrice != null && ratesForHalf.length) {
          // งวดยังไม่ถูกเปิด -> ใช้ราคาของงวดก่อน ให้ตรงกับที่ recomputeTrip จะคิดจริง (r51)
          const virt = cycleOfDoc(d) ? null : resolveCycleForDate(db, String(d.documentDate || '')).cycle;
          const cyc = cycleOfDoc(d) || (virt && prevCycleOf(db, virt)) || null;
          const m = matchRate({ provinceRaw: String(d.provinceRaw || ''), districtRaw: String(d.districtRaw || ''), refDate: String(d.documentDate || '') }, ratesForDoc(d), cyc ? ovFor(cyc.id) : undefined, 'normal');
          if (m.piece?.rateValue != null) {
            fee.halfPiece = round2(m.piece.rateValue / 2);
            fee.halfMatch = Math.abs(fee.halfPiece - fee.unitPrice) < 0.01;
          }
        }
        return {
          ...d,
          _alreadySaved: saved,
          _notDelivered: isNotDelivered(d),
          _drift: saved ? driftOf(d) : null,
          _sig: jastranSig(d),   // ส่งกลับมาตอนบันทึก -> รู้ว่าคนตรวจเห็นข้อมูลจัสทรานชุดไหน
          _returnFee: fee,
          _savedDocNo: savedNo || null,   // เลขใบที่บันทึกจริง (อาจต่างจากเลขจัสทรานถ้าคนแก้ตอนตรวจ)
          _returnFeeDone: savedNo ? returnFeeDone.has(savedNo) : (dn ? returnFeeDone.has(dn) : false),
        };
      });
      // 🚫 ใบที่ "บันทึกแล้ว" แต่หายจากไฟล์จัสทรานของวันเดียวกัน
      //    = จัสทรานยกเลิกใบนั้น (tb_joborder.status=3) หรือย้ายงานออกหมดแล้ว
      //    เสี่ยง "จ่ายซ้ำ" ถ้างานถูกย้ายไปใบใหม่ที่บันทึกไว้แล้วเหมือนกัน
      //    เคสจริง 2 ก.ย.69: JB0226014704 ยกเลิกแล้ว งานย้ายไป JB0226014703
      //      ทั้งคู่อยู่ในระบบ -> ใบรับ B0226098775 ถูกคิดเงิน 2 ครั้ง (฿2,300 x2)
      //    ⚠️ เตือนอย่างเดียว ไม่ลบให้ — บางใบย้ายไม่หมด ถ้าลบทั้งใบจุดที่เหลือจะหายไปด้วย
      //      (JB0226014470: 6/9 จุดย้ายแล้ว อีก 3 จุดยังไม่มีใครคิดเงิน)
      // r50: ใบที่จัสทรานกด "ยกเลิก" (tb_joborder.status=3 -> _docCancelled) ยังติดมาในไฟล์ (agent แค่ติดป้าย)
      //   เดิมนับว่า "ยังอยู่" -> ใบยกเลิกจริงไม่เคยขึ้นกรอบแดง (รีวิว r50) -> ไม่นับใบยกเลิกว่ามีอยู่
      const liveDocs = (docs || []).filter((d: any) => d?._docCancelled !== true);
      const inFileNos = new Set(
        liveDocs.map((d: any) => String(d?.documentNo || '').trim()).filter(Boolean)
      );
      // ⚠️ เทียบด้วย "เลขใบ" อย่างเดียวไม่พอ (Codex P2) — คนแก้เลขใบตอนตรวจได้
      //    ใบที่ถูกแก้เลขจะหาไม่เจอในไฟล์ แล้วโดนเตือนผิดว่า "ยกเลิก" ทั้งที่ยังอยู่
      //    (แบนเนอร์บอกให้ "ลบใบ" -> เตือนผิด = เสี่ยงลบใบที่ยังต้องคิดเงิน)
      //    จึงยืนยันซ้ำด้วย "เลขใบรับ" ซึ่งไม่ใช่ช่องที่คนแก้กันตามปกติ
      //    ถ้าใบรับสักใบยังอยู่ในไฟล์ = ใบนั้นยังมีอยู่จริง แค่เลขไม่ตรง -> ไม่เตือน
      const inFileRcp = new Set<string>();
      liveDocs.forEach((d: any) =>
        (d?.receipts || []).forEach((r: any) => {
          const rn = String(r?.receiptNo || '').trim();
          if (rn) inFileRcp.add(rn);
        })
      );
      const lostTrips = mineTrips
        .filter((t) => {
          const dn = (t.documentNo || '').trim();
          if (!dn || inFileNos.has(dn)) return false;
          // เทียบเฉพาะใบที่ "มาจากจัสทรานวันเดียวกัน" — ใบคีย์มือ/นำเข้า Excel ไม่เกี่ยว
          if (String(t.fileName || '') !== `จัสทราน ${date}`) return false;
          // ต้องอยู่งวดที่กำลังเปิดดูด้วย (Codex P2)
          //   docs ถูกกรองด้วย cycQ อยู่แล้ว (บรรทัด ~623) แต่ mineTrips เอาทุกงวด
          //   ไฟล์ 1 วันมีใบข้ามงวดได้ (agent ดึงย้อนหลังหลายวัน คร่อมรอยต่อ 15/16)
          //   ถ้าไม่กรอง จะเตือนให้ลบใบของงวดอื่นที่ไม่ได้เปิดดูอยู่
          if (cycQ && t.cycleId !== cycQ.id) return false;
          // ใบรับยังอยู่ในไฟล์ไหม -> อยู่ = ใบยังมีจริง (คนแค่แก้เลขใบ) ไม่ใช่ถูกยกเลิก
          const rcps = (t.receipts || [])
            .map((r: any) => String(r?.receiptNo || '').trim())
            .filter(Boolean);
          if (rcps.some((rn: string) => inFileRcp.has(rn))) return false;
          return true;
        });
      // 📅 r50: แยก "จัสทรานแค่เปลี่ยนวันที่ใบ" ออกจาก "ยกเลิกจริง"
      //   เคสจริง 14 ธ.ค.69 JB0326110500 (นครสวรรค์): ทีมแก้วันที่ใบในจัสทรานจาก 5 -> 4 ธ.ค.
      //   ใบหายจากไฟล์วันที่ 5 -> เดิมขึ้นกรอบแดง "เสี่ยงจ่ายซ้ำ ให้ลบใบ" ทั้งที่ใบยังอยู่ครบ 4 จุด
      //   ถ้าทีมลบตามคำเตือน 4 จุดนั้น (319 ชิ้น ฿2,986.79) จะไม่มีใครได้เงิน + คนทำงานตกใจ
      //   -> หาเลขใบเดียวกันในไฟล์จัสทรานวันอื่น (ที่ดึงมารอบเดียวกัน) ถ้าเจอ = ย้ายวัน ไม่ใช่ยกเลิก
      //   ใบที่ย้ายวันยังถูกตรวจ "จัสทรานแก้ทีหลัง" ต่อในหน้าวันใหม่ (เทียบด้วยเลขใบ) จึงไม่หลุดการตรวจ
      const movedAway = lostTrips.length ? await findDocsOnOtherDays(date, lostTrips.map((t) => (t.documentNo || '').trim()), j.receivedAt || '') : new Map();
      const cancelled: { documentNo: string; amount: number; receipts: number }[] = [];
      const movedDate: { documentNo: string; amount: number; receipts: number; fromDate: string; toDate: string; crossCycle: boolean; changed: string }[] = [];
      for (const t of lostTrips) {
        const no = (t.documentNo || '').trim();
        const row = { documentNo: no, amount: t.tripAmount, receipts: (t.receipts || []).length };
        const hit = movedAway.get(no);
        if (!hit) { cancelled.push(row); continue; }
        // ย้ายข้ามงวด = ใบอยู่ผิดงวด ยอดไปตกงวดผิด -> ต้องให้คนตรวจ (แถบเหลือง ไม่ใช่แดง และไม่บอกให้ลบ)
        const tc = db.cycles.find((c) => c.id === t.cycleId);
        const crossCycle = !tc || !isDateInCycle(hit.documentDate, tc);
        // เทียบจำนวนจุด/ชิ้นกับใบในวันใหม่ด้วย (รีวิว r50) — ย้ายวัน + แก้ของในใบพร้อมกัน ห้ามบอกว่า "ไม่ต้องทำอะไร"
        //   (เช่นย้ายบางจุดไปใบอื่นที่บันทึกแล้ว = จ่ายซ้ำ) -> ส่งข้อความความต่างไปให้หน้าจอขึ้นสีเหลือง
        const dr = driftOf(hit.doc);
        const changed = !dr ? '' : [
          'plateOnly' in dr && dr.plateOnly ? '' : `จุด ${dr.savedCount} -> ${dr.nowCount} · ชิ้น ${dr.savedQty} -> ${dr.nowQty}`,
          'plateFrom' in dr && dr.plateFrom ? `ทะเบียน ${dr.plateFrom} -> ${dr.plateTo}` : '',   // r52
        ].filter(Boolean).join(' · ');
        movedDate.push({ ...row, fromDate: String(t.documentDate || date), toDate: hit.documentDate, crossCycle, changed });
      }

      res.json({
        date, receivedAt: j.receivedAt || '', count: withFlag.length, total: docs.length,
        docs: withFlag, cancelled, movedDate,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== รายชื่อสาขาสำหรับหน้า login (เปิดสาธารณะ — r46) =====================
  // แทนการโหลด /api/state ทั้งก้อนตอนยังไม่ล็อกอิน: ส่งเฉพาะที่ dropdown ต้องใช้ ไม่มีรหัสผ่าน/สิทธิ์/พื้นที่
  app.get('/api/login-branches', async (_req, res) => {
    try {
      const db = (await peekCacheAsync()) || await getDb();
      res.set('Cache-Control', 'no-store');
      res.json(db.branches
        .filter((b) => b.status === 'active')
        .map((b) => ({ id: b.id, name: b.name, status: b.status })));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== BRANCH LOGIN =====================
  // ตรวจรหัสผ่านสาขา -> คืนข้อมูลสาขา (ไม่คืน password)
  app.post('/api/branch-login', async (req, res) => {
    try {
      const { branchId, password } = req.body as { branchId: string; password: string };
      const db = await getDb();
      const branch = db.branches.find((b) => b.id === branchId && b.status === 'active');
      if (!branch) return res.status(404).json({ error: 'ไม่พบสาขา' });
      if (String(branch.password) !== String(password)) {
        return res.status(401).json({ error: 'รหัสผ่านไม่ถูกต้อง' });
      }
      // สิทธิ์แก้ราคา: ธงในฐานข้อมูล หรือ HQ ตอนที่ยังไม่มีบัญชี admin เลย (bootstrap — Codex P1)
      const hasAnyEditor = db.branches.some((b) => b.canEditRates && b.status === 'active');
      const canEditRates = !!branch.canEditRates || (!hasAnyEditor && !!branch.isHQ);
      const token = newToken();
      sessions.set(token, { branchId: branch.id, name: branch.name, isHQ: !!branch.isHQ, canEditRates, at: Date.now() });
      res.json({
        ok: true, token,
        branch: { id: branch.id, name: branch.name, isHQ: !!branch.isHQ, canEditRates, isSystemUser: !!branch.isSystemUser },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ด่านจัดการบัญชี/สาขา — ต้องเป็น HQ หรือ admin เท่านั้น
  // สำคัญด้านความปลอดภัย: ถ้าปล่อยเปิด ใครก็ยิง PUT /api/branches/:id ตั้ง canEditRates:true
  // ให้ตัวเอง แล้วข้ามด่านแก้ราคาทั้งหมดได้ (Codex P1)
  const requireBranchAdmin = async (req: any, res: any, next: any) => {
    try {
      const sess = getSession(req);
      if (!sess) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่ (เซสชันหมดอายุ)' });
      const db = await getDb();
      const me = db.branches.find((b) => b.id === sess.branchId);
      if (!me || me.status !== 'active') return res.status(403).json({ error: 'บัญชีนี้ถูกปิดใช้งานแล้ว' });
      if (!me.isHQ && !me.canEditRates) {
        return res.status(403).json({ error: 'จัดการสาขา/บัญชีได้เฉพาะสำนักงานใหญ่ (HQ) หรือผู้ดูแลราคา (admin)' });
      }
      // เฉพาะ HQ เท่านั้นที่แตะ "ฟิลด์ความปลอดภัย" ได้ — กันยกระดับสิทธิ์ตัวเอง (Codex P1)
      // ถ้าไม่ล็อกครบ: admin ตั้ง isHQ:true ให้ตัวเอง หรือแก้รหัสผ่านบัญชี HQ แล้วสวมสิทธิ์ HQ ได้
      const body = req.body || {};
      if (!me.isHQ) {
        const isCreate = req.method === 'POST' && !req.params?.id;
        // สร้างสาขาใหม่: ต้องตั้งรหัสผ่าน/สถานะได้ (จำเป็นต่อการใช้งาน ไม่ใช่การยกระดับสิทธิ์)
        // แต่ห้ามติดธงสิทธิ์มาตั้งแต่แรก — มอบสิทธิ์เป็นเรื่องของ HQ เท่านั้น (Codex P2)
        const SECURITY_FIELDS = isCreate
          ? ['canEditRates', 'isSystemUser', 'isHQ', 'id']
          : ['canEditRates', 'isSystemUser', 'isHQ', 'password', 'id', 'status'];
        const touched = SECURITY_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(body, f));
        if (touched.length) {
          return res.status(403).json({ error: `ตั้งค่า/แก้ไขข้อมูลด้านสิทธิ์ (${touched.join(', ')}) ได้เฉพาะสำนักงานใหญ่ (HQ)` });
        }
        // ห้ามแตะบัญชี HQ / บัญชีระบบอื่น (สร้าง/ลบ/แก้) แม้ไม่ได้ส่งฟิลด์ความปลอดภัย
        const targetId = String(req.params?.id || '');
        if (targetId) {
          const target = db.branches.find((b) => b.id === targetId);
          if (target && (target.isHQ || (target.isSystemUser && target.id !== me.id))) {
            return res.status(403).json({ error: 'แก้ไข/ลบบัญชีสำนักงานใหญ่หรือบัญชีระบบได้เฉพาะ HQ' });
          }
        }
        // สร้างสาขาใหม่: กันตั้งค่าสิทธิ์มาตั้งแต่แรก (ครอบคลุมโดย SECURITY_FIELDS ด้านบนแล้ว)
      }
      // 🏷 รหัสสาขาต้นทาง (JB+2 หลัก) — ตรวจฝั่ง server ด้วย ไม่พึ่งหน้าเว็บอย่างเดียว
      //    ตัวเลขเกิน 2 หลัก = พิมพ์ผิด (เช่น "JB0826") -> ห้ามบันทึกเป็นค่าว่างเงียบๆ (ด่านจะปิดโดยไม่รู้ตัว)
      //    รหัสเดียวกันห้ามอยู่ 2 สาขา -> ไม่งั้นสองสาขาเห็น/บันทึกใบเดียวกันได้
      if (Object.prototype.hasOwnProperty.call(body, 'jastranCodes')) {
        const bad = invalidOriginInput(body.jastranCodes);
        if (bad.length) return res.status(400).json({ error: `รหัสสาขาต้นทางต้องเป็นเลข 2 หลัก เช่น 16 (พบ ${bad.join(', ')})` });
        const codes = parseOriginCodes(body.jastranCodes);
        const selfId = String(req.params?.id || '');
        const clash = db.branches.filter((b) => b.id !== selfId && b.status !== 'inactive' && parseOriginCodes(b.jastranCodes).some((c) => codes.includes(c)));
        if (clash.length) {
          return res.status(409).json({ error: `รหัสนี้ถูกตั้งไว้ที่สาขา ${clash.map((b) => b.name).join(', ')} แล้ว — เอาออกจากสาขานั้นก่อน` });
        }
        body.jastranCodes = codes.join(', ');
      }
      if (Object.prototype.hasOwnProperty.call(body, 'jastranSyncFrom')) {
        const f = String(body.jastranSyncFrom || '').trim();
        const yr = Number(f.slice(0, 4));
        // ปีต้องเป็น ค.ศ. ที่เป็นไปได้: 2569 = เปิดแต่ไม่มีใบไหนเข้าเกณฑ์ · 0002 = ดึงทุกใบย้อนหลังเข้ามา
        if (f && (!isYmd(f) || Number.isNaN(Date.parse(f)) || yr < 2020 || yr > new Date().getFullYear() + 1)) return res.status(400).json({ error: 'วันที่เริ่มปรับตามจัสทรานต้องเป็นวันที่ ค.ศ. (YYYY-MM-DD) หรือเว้นว่าง = ปิด' });
        body.jastranSyncFrom = f;
      }
      next();
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  };

  // ต่ออายุ/ตรวจเซสชัน — client เรียกตอนเปิดแอปเพื่อรู้ว่า token ยังใช้ได้ + สิทธิ์ปัจจุบัน
  app.get('/api/session', async (req, res) => {
    const s = getSession(req);
    if (!s) return res.status(401).json({ error: 'เซสชันหมดอายุ' });
    try {
      const db = await getDb();
      const me = db.branches.find((b) => b.id === s.branchId);
      // บัญชีถูกลบ/ปิดใช้งานระหว่างที่ยังถือ token อยู่ -> ให้ client เด้งกลับหน้า login (Codex P2)
      if (!me || me.status !== 'active') {
        return res.status(401).json({ error: 'บัญชีนี้ถูกปิดใช้งานหรือถูกลบแล้ว — กรุณาเข้าสู่ระบบใหม่' });
      }
      const hasAnyEditor = db.branches.some((b) => b.canEditRates && b.status === 'active');
      // สิทธิ์ที่ใช้ได้จริง = ธงในฐานข้อมูล หรือ HQ ตอนที่ยังไม่มีบัญชี admin (bootstrap)
      const canEditRates = !!me?.canEditRates || (!hasAnyEditor && !!me?.isHQ);
      res.json({ ok: true, branchId: s.branchId, name: me?.name || s.name, isHQ: !!me?.isHQ, canEditRates, hasAnyEditor });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== CLONE MASTER ระหว่างสาขา =====================
  // คัดลอก กฎตัวหาร/กลุ่มผู้รับ/alias/ประเภทเงิน/ผู้ส่งกล่อง จากสาขาต้นแบบ -> สาขาปลายทาง
  app.post('/api/branches/clone', requireBranchAdmin, async (req, res) => {
    try {
      const { sourceBranchId, targetBranchId, replace } = req.body as {
        sourceBranchId: string; targetBranchId: string; replace?: boolean;
      };
      if (!sourceBranchId || !targetBranchId || sourceBranchId === targetBranchId) {
        return res.status(400).json({ error: 'เลือกสาขาต้นแบบและปลายทางให้ถูกต้อง' });
      }
      const db = await getDb();

      // ลบของเดิมในสาขาปลายทางก่อน (ถ้าเลือกแทนที่)
      if (replace) {
        db.receiverGroups = db.receiverGroups.filter((x) => x.branchId !== targetBranchId);
        db.receiverGroupAliases = db.receiverGroupAliases.filter((x) => x.branchId !== targetBranchId);
        db.conversionRules = db.conversionRules.filter((x) => x.branchId !== targetBranchId);
        db.moneyCategories = db.moneyCategories.filter((x) => x.branchId !== targetBranchId);
        db.manualBoxSenders = db.manualBoxSenders.filter((x) => x.branchId !== targetBranchId);
      }

      // กลุ่มผู้รับ: id ใหม่ + จำ map เดิม->ใหม่ (เพื่อ remap alias/rule)
      const groupIdMap: Record<string, string> = {};
      for (const g of db.receiverGroups.filter((x) => x.branchId === sourceBranchId)) {
        const nid = generateId('grp');
        groupIdMap[g.id] = nid;
        db.receiverGroups.push({ ...g, id: nid, branchId: targetBranchId });
      }
      for (const a of db.receiverGroupAliases.filter((x) => x.branchId === sourceBranchId)) {
        db.receiverGroupAliases.push({ ...a, id: generateId('al'), branchId: targetBranchId, receiverGroupId: groupIdMap[a.receiverGroupId] || '' });
      }
      for (const r of db.conversionRules.filter((x) => x.branchId === sourceBranchId)) {
        db.conversionRules.push({ ...r, id: generateId('rule'), branchId: targetBranchId, receiverGroupId: r.receiverGroupId ? (groupIdMap[r.receiverGroupId] || '') : '' });
      }
      for (const c of db.moneyCategories.filter((x) => x.branchId === sourceBranchId)) {
        db.moneyCategories.push({ ...c, id: generateId('cat'), branchId: targetBranchId });
      }
      for (const m of db.manualBoxSenders.filter((x) => x.branchId === sourceBranchId)) {
        db.manualBoxSenders.push({ ...m, id: generateId('mbs'), branchId: targetBranchId });
      }

      // เขียนเฉพาะ node ที่แตะ (ทั้ง 5 เป็น id-keyed) — เดิม saveDb เขียนทั้ง tree 36MB
      // ทำให้ Firebase ตอบ "Write too large" เมื่อ DB โต -> คัดลอกกฎไม่สำเร็จ
      for (const key of ['receiverGroups', 'receiverGroupAliases', 'conversionRules', 'moneyCategories', 'manualBoxSenders'] as const) {
        await flushCollection(key);
      }
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== STATE =====================
  // ?branchId=xxx -> กรองข้อมูลเฉพาะสาขานั้น (ถ้าไม่ส่ง = HQ เห็นทุกสาขา)
  // ตัด password ของสาขาออกเสมอ
  app.get('/api/state', async (req, res) => {
    try {
      // read เร็ว: รอแค่ snapshot โหลด (จาก disk เร็ว) ไม่รอ Firebase verify ที่อาจช้า
      //   ถ้าไม่มี snapshot -> await getDb() ปกติ; write path ยังใช้ getDb() ที่ verify แล้วเสมอ
      const db = (await peekCacheAsync()) || await getDb();
      if (peekCache()) void getDb().catch(() => {}); // เริ่ม verify Firebase พื้นหลัง (ครั้งถัดไปได้ของ verified)
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : '';
      // lazy load ต่องวด: tripsCycleId=<id> -> ส่งใบเฉพาะงวดนั้น (state เล็กลงมาก ไม่โตตามจำนวนงวด)
      // tripsCycleId=current -> server เลือกงวดที่เปิดอยู่ให้ (logic เดียวกับ client auto-pick)
      // ไม่ส่ง param = ส่งเต็มเหมือนเดิม (Dashboard/รายงานที่ใช้ข้ามงวด + client เก่า)
      let tripsCycleId = typeof req.query.tripsCycleId === 'string' ? req.query.tripsCycleId : '';
      if (tripsCycleId === 'current') {
        const open = db.cycles.find((c) => c.status === 'open');
        tripsCycleId = open ? open.id : (db.cycles[db.cycles.length - 1]?.id || '');
      }
      const inBranch = <T extends { branchId?: string }>(arr: T[]) =>
        branchId ? arr.filter((x) => x.branchId === branchId) : arr;
      const trips = tripsCycleId
        ? db.tripDocuments.filter((t) => t.cycleId === tripsCycleId)
        : db.tripDocuments;
      // เฟส 2: น้ำมัน+รายการหัก ก็โตตามงวดเช่นกัน -> กรองต่องวดด้วย param เดียวกัน
      const fuelScoped = tripsCycleId ? db.fuelEntries.filter((f) => f.cycleId === tripsCycleId) : db.fuelEntries;
      const dedScoped = tripsCycleId ? db.deductions.filter((d) => d.cycleId === tripsCycleId) : db.deductions;
      const safe: DatabaseState = {
        ...db,
        branches: db.branches.map((b) => ({ ...b, password: '' })),
        vehicles: inBranch(db.vehicles),
        rateMasters: inBranch(db.rateMasters),
        rateOverrides: inBranch(db.rateOverrides),
        tripDocuments: inBranch(trips),
        fuelEntries: inBranch(fuelScoped),
        deductions: inBranch(dedScoped),
        receiverGroups: inBranch(db.receiverGroups),
        receiverGroupAliases: inBranch(db.receiverGroupAliases),
        conversionRules: inBranch(db.conversionRules),
        manualBoxSenders: inBranch(db.manualBoxSenders),
        destinationOverrides: inBranch(db.destinationOverrides),
        moneyCategories: inBranch(db.moneyCategories),
        tripDistances: inBranch(db.tripDistances || []),
        // ประวัติราคาไม่มี branchId ในตัว -> สาขาปกติ (r47) ได้เฉพาะประวัติของราคาสาขาตัวเอง · HQ/admin เหมือนเดิม
        rateMasterHistory: (req as any).branchScoped
          ? (() => { const mine = new Set(inBranch(db.rateMasters).map((r) => r.id)); return (db.rateMasterHistory || []).filter((h) => mine.has(h.rateMasterId)); })()
          : db.rateMasterHistory,
        // ข้อมูลหน้าทดลองค่าจ้างน้ำมัน (ทั้งบริษัท) — หน้านั้นเปิดได้เฉพาะ HQ/admin -> สาขาปกติไม่ได้รับทาง state (r47)
        ...((req as any).branchScoped ? { oilPrices: [], mountainRoutes: [], fuelPolicy: undefined } : {}),
        // หมายเหตุพิมพ์มือ = ข้อความอิสระ + ชื่อคน -> ส่งให้เฉพาะคนที่ล็อกอินแล้ว (ด่านกลางบังคับ login ตั้งแต่ r46 แต่ยังกรองตามสาขาต่อ) (Codex P2)
        //   สาขาปกติได้เฉพาะของสาขาตัวเอง (ไม่เชื่อ branchId จาก query) · admin/HQ ได้ตามสาขาที่ขอ
        tripNotes: (() => {
          const sess = getSession(req);
          const me = sess ? db.branches.find((b) => b.id === sess.branchId && b.status === 'active') : null;
          if (!me) return [];
          if (me.isHQ || me.isSystemUser || me.canEditRates) return inBranch(db.tripNotes || []);
          return (db.tripNotes || []).filter((n) => n.branchId === me.id);
        })(),
        // สัญญาผ่อนหัก "ไม่ส่งออก" ทาง state (endpoint นี้ไม่มีด่านสิทธิ์) — admin/HQ ดูผ่าน /api/loan-plans
        loanPlans: [],
        // เลขบัญชีคนขับ "ห้ามส่งออก" ทาง state เด็ดขาด — ดูผ่าน /api/bank-accounts (ต้องล็อกอิน)
        bankAccounts: [],
      };
      // บอก client ว่า tripDocuments ในก้อนนี้ครอบคลุมแค่งวดไหน ('' = ทุกงวด)
      res.json({ ...safe, _tripsCycleId: tripsCycleId });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // เลขใบกระจายทุกงวดของสาขา (เบามาก ~ไม่กี่ร้อย KB) — ให้หน้า Review เช็คเลขซ้ำข้ามงวดได้
  // แม้ state จะโหลดใบแค่งวดเดียว (lazy) — กฎเหล็ก docNo ห้ามซ้ำทุกรอบยังเตือนก่อนบันทึกได้
  app.get('/api/doc-numbers', async (req, res) => {
    try {
      const db = (await peekCacheAsync()) || await getDb();
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : '';
      const list = db.tripDocuments
        .filter((t) => !branchId || t.branchId === branchId)
        .map((t) => ({ documentNo: t.documentNo, cycleId: t.cycleId }));
      res.json(list);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== CYCLES =====================
  // 🔑 เปิดงวดใหม่ — "ทางเดียว" ของทั้งระบบ (r51): ปุ่มเปิดรอบ / บันทึกใบแรกของงวด / นำเข้าค่าน้ำมัน
  //   เหตุจริง 16 ธ.ค.69: งวด ธ.ค.16-31 ถูกเปิดเองตอนบันทึกใบแรก 08:38 ทางนั้นไม่คัดลอกราคาเฉพาะรอบ
  //   -> เหลือ 6 จาก 776 รายการ ทุกสาขาคิดด้วยราคาหลักเงียบ ๆ (คลองขลุง ชิ้น 4.50 -> 11)
  // กติกาคัดลอก (เจ้าของกำหนด): จากงวดล่าสุดที่มีอยู่จริงก่อนหน้า ทุกสาขา ทุกรายการ
  // ลำดับสำคัญ: ราคาต้องเสร็จ "ก่อน" ประกาศงวด ไม่งั้นงวดถัดไปที่เปิดไล่กันจะคัดลอกได้ 0 รายการ (Codex P2)
  // ทำทีละงวด (คิว): 2 คนบันทึกใบแรกพร้อมกัน ต้องได้งวดเดียว ไม่ใช่งวดซ้ำ
  // คัดลอก/เขียนไม่สำเร็จ = โยน error ให้ลองใหม่ ห้ามเปิดงวดที่ราคาไม่ครบ
  type OpenedCycle = { cycle: BillingCycle; created: boolean; copiedOverrides: number; copiedFrom: string | null; autoDeductions: number };
  let cycleQueue: Promise<unknown> = Promise.resolve();
  function openCycle(db: DatabaseState, want: BillingCycle): Promise<OpenedCycle> {
    const run = cycleQueue.then(() => openCycleNow(db, want));
    cycleQueue = run.catch(() => { /* ผู้เรียกได้ error เอง — คิวต้องเดินต่อ */ });
    return run;
  }
  // รอให้งวดที่กำลังเปิดเขียนเสร็จก่อน — ไม่งั้นใบของคนที่สองเข้างวดที่ยังเขียนไม่สำเร็จ แล้วงวดถูกถอน = ใบไม่อยู่งวดไหนเลย
  async function cyclesSettled(): Promise<void> {
    let q: Promise<unknown>;
    do { q = cycleQueue; await q; } while (q !== cycleQueue);
  }
  async function openCycleNow(db: DatabaseState, want: BillingCycle): Promise<OpenedCycle> {
    const exists = db.cycles.find((c) => c.year === want.year && c.month === want.month && c.half === want.half);
    if (exists) return { cycle: exists, created: false, copiedOverrides: 0, copiedFrom: null, autoDeductions: 0 };
    const prev = prevCycleOf(db, want);
    const liveRates = new Set(db.rateMasters.map((r) => r.id)); // ไม่คัดลอกรายการกำพร้าต่อไปเรื่อย ๆ
    const copies: RateOverride[] = !prev ? [] : db.rateOverrides
      .filter((o) => o.cycleId === prev.id && liveRates.has(o.rateMasterId))
      .map((o) => ({ id: generateId('rov'), branchId: o.branchId, cycleId: want.id, rateMasterId: o.rateMasterId, price: o.price, pieceThreshold: o.pieceThreshold ?? null }));
    const undo = () => {
      const ids = new Set(copies.map((c) => c.id));
      db.rateOverrides = db.rateOverrides.filter((o) => !ids.has(o.id));
      db.cycles = db.cycles.filter((c) => c.id !== want.id);
    };
    try {
      for (const c of copies) db.rateOverrides.push(c);
      if (copies.length) await saveRecords('rateOverrides', copies);
      db.cycles.push(want);
      await flushCollection('cycles'); // เขียนเฉพาะ node ที่แก้
    } catch (e: any) {
      undo();
      if (copies.length) await removeRecords('rateOverrides', copies.map((c) => c.id)).catch(() => { /* เหลือเป็นขยะที่ไม่มีงวด ไม่กระทบเงิน */ });
      throw new Error(`เปิดรอบ "${want.name}" ไม่สำเร็จ (คัดลอกราคาเฉพาะรอบไม่ครบ) — ลองใหม่อีกครั้ง: ${e.message}`);
    }
    // สัญญาผ่อนหัก: สร้างแถวหักของรอบใหม่ — พลาดไม่ทำให้เปิดรอบล้ม (เรียกซ้ำได้ตอนตั้ง/แก้สัญญา)
    let autoDeductions = 0;
    try { autoDeductions = await reconcileAllPlans(db); }
    catch (e: any) { console.error('[cycles] สร้างแถวสัญญาผ่อนหักไม่สำเร็จ:', e.message); }
    console.log(`[cycles] เปิดรอบ "${want.name}" คัดลอกราคาเฉพาะรอบ ${copies.length} รายการจาก "${prev?.name || '-'}"`);
    return { cycle: want, created: true, copiedOverrides: copies.length, copiedFrom: copies.length ? prev!.name : null, autoDeductions };
  }

  app.post('/api/cycles', async (req, res) => {
    try {
      const { year, month, half } = req.body as { year: number; month: number; half: 'first' | 'second' };
      if (!year || !month || !half) return res.status(400).json({ error: 'ต้องระบุ year, month, half' });
      const db = await getDb();
      const o = await openCycle(db, makeCycle(year, month, half));
      if (!o.created) return res.status(400).json({ error: 'มีรอบนี้อยู่แล้ว' });
      res.status(201).json({ ...o.cycle, copiedOverrides: o.copiedOverrides, copiedFrom: o.copiedFrom, autoDeductions: o.autoDeductions });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/cycles/:id', async (req, res) => {
    try {
      const db = await getDb();
      const idx = db.cycles.findIndex((c) => c.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'ไม่พบรอบ' });
      const { status } = req.body;
      const cyc = db.cycles[idx];
      // ---- สัญญาผ่อนหัก: ปิดรอบแล้วรถคันไหน "ไม่มีเที่ยววิ่งเลย" -> พักงวดนั้นให้อัตโนมัติ เลื่อนไปหักรอบถัดไป ----
      // (กติกาเจ้าของ: ห้ามหักจนติดลบ) ทำก่อนเปลี่ยนสถานะ เพื่อให้แถวถูกแก้ได้ขณะรอบยังเปิด
      const loanSkipped: { plateNo: string; driverName: string; planId: string }[] = [];
      if (status === 'closed' && cyc.status !== 'closed') {
        const plans = (db.loanPlans || []).filter((p) => p.status === 'active');
        for (const p of plans) {
          const row = db.deductions.find((d) => d.planId === p.id && d.cycleId === cyc.id && !d.skipped);
          if (!row) continue;
          const income = db.tripDocuments.filter((t) => t.cycleId === cyc.id && normPlate(t.plateNo) === normPlate(row.plateNo))
            .reduce((s, t) => s + Number(t.tripAmount || 0), 0);
          if (income > 0) continue;
          row.skipped = true; row.amount = 0; row.skipReason = 'ไม่มีเที่ยววิ่งในรอบนี้ — ระบบพักงวดให้ เลื่อนไปหักรอบถัดไป';
          await saveRecord('deductions', row);
          p.history.push({ at: new Date().toISOString(), by: 'system', action: 'พักงวดอัตโนมัติ', detail: `${cyc.name} — ไม่มีเที่ยววิ่ง` });
          p.updatedAt = new Date().toISOString();
          loanSkipped.push({ plateNo: row.plateNo, driverName: p.driverName, planId: p.id });
        }
      }
      if (status) cyc.status = status;
      // เขียนเฉพาะ node ที่แก้ (เดิม saveDb เขียนทั้ง tree -> Firebase "Write too large" เมื่อ DB โต)
      await flushCollection('cycles');
      // ปิด/เปิดรอบเปลี่ยนว่าแถวไหน "แก้ได้" -> ให้สัญญาเรียงงวด/สถานะใหม่ (พลาดไม่ทำให้ปิดรอบล้ม)
      if (status) { try { await reconcileAllPlans(db); for (const s of loanSkipped) { const p = db.loanPlans?.find((x) => x.id === s.planId); if (p) await saveRecord('loanPlans', p); } } catch (e: any) { console.error('[cycles] reconcile สัญญาผ่อนหักไม่สำเร็จ:', e.message); } }
      res.json({ ...cyc, loanSkipped });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ลบรอบ — กันลบถ้ามีข้อมูลอ้างอิง (ใบกระจาย/น้ำมัน/รายการหัก)
  app.delete('/api/cycles/:id', async (req, res) => {
    try {
      const db = await getDb();
      const id = req.params.id;
      const idx = db.cycles.findIndex((c) => c.id === id);
      if (idx === -1) return res.status(404).json({ error: 'ไม่พบรอบ' });
      const nTrip = db.tripDocuments.filter((t) => t.cycleId === id).length;
      const nFuel = db.fuelEntries.filter((f) => f.cycleId === id).length;
      const nDed = db.deductions.filter((d) => d.cycleId === id).length;
      if (nTrip || nFuel || nDed) {
        return res.status(409).json({ error: `รอบนี้มีข้อมูลอยู่ (ใบกระจาย ${nTrip} · น้ำมัน ${nFuel} · รายการหัก ${nDed}) — ลบข้อมูลในรอบก่อนจึงจะลบรอบได้` });
      }
      const name = db.cycles[idx].name;
      db.cycles.splice(idx, 1);
      // ลำดับสำคัญ: ลบ "รอบ" ให้ลงดิสก์ก่อน แล้วค่อยลบราคาเฉพาะรอบที่ผูกอยู่
      // ถ้าลบราคาก่อนแล้วเขียนรอบพลาด -> ราคาหายถาวรทั้งที่รอบยังอยู่ = ข้อมูลเงินหาย กู้ไม่ได้ (Codex P2)
      // สลับลำดับแล้ว กรณีแย่สุดคือเหลือ override กำพร้า ซึ่งไม่กระทบการคำนวณและเก็บกวาดทีหลังได้
      // เขียนเฉพาะ node ที่แก้ (เดิม saveDb เขียนทั้ง tree -> Firebase "Write too large" เมื่อ DB โต)
      await flushCollection('cycles');

      // ลบราคาเฉพาะรอบของรอบนี้ทิ้งด้วย ไม่งั้นกลายเป็นขยะกำพร้าถาวร
      // (สำคัญขึ้นมากตั้งแต่มีการคัดลอกอัตโนมัติ — รอบใหม่พกมาหลายร้อยรายการ)
      const orphans = db.rateOverrides.filter((o) => o.cycleId === id);
      if (orphans.length) {
        db.rateOverrides = db.rateOverrides.filter((o) => o.cycleId !== id);
        // ลบเฉพาะ id ที่เกี่ยว (multi-path update) — ห้าม flush ทั้ง node
        // เพราะ rateOverrides จะโตเร็วมากตั้งแต่มีคัดลอกอัตโนมัติ (~87+/รอบ) แล้วชน Firebase "Write too large"
        try {
          await removeRecords('rateOverrides', orphans.map((o) => o.id));
        } catch (e: any) {
          // รอบถูกลบไปแล้ว (สำเร็จ) — ลบราคาไม่สำเร็จไม่ควรทำให้ทั้ง request พัง
          console.error('[cycles] ลบราคาเฉพาะรอบที่กำพร้าไม่สำเร็จ:', e.message);
        }
      }
      res.json({ success: true, name, removedOverrides: orphans.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ลบ "ราคาเฉพาะรอบ" ที่ผูกกับราคาหลักที่ถูกลบไป
  // ถ้าไม่ลบตาม override จะกลายเป็นขยะกำพร้าที่ชี้ไปยัง rateMasterId ที่ไม่มีแล้ว
  // (เจอจริง 2026-08-22: 616 จาก 1,162 รายการเป็นกำพร้า) — ไม่ทำให้คิดเงินผิดเพราะจับคู่ไม่ติด
  // แต่กินที่ + ถูกคัดลอกต่อไปทุกรอบตั้งแต่มีคัดลอกอัตโนมัติ ทำให้พอกขึ้นเรื่อยๆ
  async function cascadeDeleteOverrides(db: DatabaseState, rateIds: string[]): Promise<number> {
    if (!rateIds.length) return 0;
    const set = new Set(rateIds);
    const doomed = db.rateOverrides.filter((o) => set.has(o.rateMasterId));
    if (!doomed.length) return 0;
    db.rateOverrides = db.rateOverrides.filter((o) => !set.has(o.rateMasterId));
    try {
      // ลบเฉพาะ id ที่เกี่ยว (multi-path) — ห้าม flush ทั้ง node กัน Firebase "Write too large"
      await removeRecords('rateOverrides', doomed.map((o) => o.id));
    } catch (e: any) {
      // ราคาหลักถูกลบไปแล้ว (สำเร็จ) — ลบ override ไม่สำเร็จไม่ควรทำให้ request พัง
      console.error('[rates] ลบราคาเฉพาะรอบที่ผูกกับราคาที่ลบไม่สำเร็จ:', e.message);
    }
    return doomed.length;
  }

  // ===================== Generic master CRUD helper =====================
  function masterRoutes<T extends { id: string }>(
    name: string,
    key: keyof DatabaseState,
    idPrefix: string,
    guard?: (req: any, res: any, next: any) => void   // ด่านสิทธิ์ (ถ้ามี) เช่น ราคาเฉพาะรอบต้องเป็น admin
  ) {
    const g = guard ?? ((_req: any, _res: any, next: any) => next());
    app.post(`/api/${name}`, g, async (req, res) => {
      try {
        const db = await getDb();
        const item = { ...req.body, id: generateId(idPrefix) } as T;
        (db[key] as unknown as T[]).push(item);
        if (isIdKeyed(key)) await saveRecord(key, item as any); else await saveDb(db);
        res.status(201).json(item);
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });
    app.put(`/api/${name}/:id`, g, async (req, res) => {
      try {
        const db = await getDb();
        const arr = db[key] as unknown as T[];
        const idx = arr.findIndex((x) => x.id === req.params.id);
        if (idx === -1) return res.status(404).json({ error: 'ไม่พบรายการ' });
        arr[idx] = { ...arr[idx], ...req.body, id: req.params.id };
        if (isIdKeyed(key)) await saveRecord(key, arr[idx] as any); else await saveDb(db);
        res.json(arr[idx]);
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });
    app.delete(`/api/${name}/:id`, g, async (req, res) => {
      try {
        const db = await getDb();
        (db[key] as unknown as T[]) = (db[key] as unknown as T[]).filter((x) => x.id !== req.params.id) as any;
        if (isIdKeyed(key)) await removeRecord(key, req.params.id); else await saveDb(db);
        // ลบราคาหลัก -> ลบราคาเฉพาะรอบที่ผูกอยู่ด้วย (ทำหลังลบตัวหลักสำเร็จแล้ว)
        const removedOverrides = key === 'rateMasters' ? await cascadeDeleteOverrides(db, [req.params.id]) : 0;
        res.json({ success: true, ...(removedOverrides ? { removedOverrides } : {}) });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });
    // ลบเป็นกลุ่ม (ติ๊กหลายรายการแล้วลบทีเดียว)
    app.post(`/api/${name}/bulk-delete`, g, async (req, res) => {
      try {
        const ids: string[] = req.body?.ids || [];
        const db = await getDb();
        const idset = new Set(ids);
        (db[key] as unknown as T[]) = (db[key] as unknown as T[]).filter((x) => !idset.has(x.id)) as any;
        if (isIdKeyed(key)) await removeRecords(key, ids); else await saveDb(db);
        // ลบราคาหลัก -> ลบราคาเฉพาะรอบที่ผูกอยู่ด้วย (ทำหลังลบตัวหลักสำเร็จแล้ว)
        const removedOverrides = key === 'rateMasters' ? await cascadeDeleteOverrides(db, ids) : 0;
        res.json({ success: true, deleted: ids.length, ...(removedOverrides ? { removedOverrides } : {}) });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  // ===================== ผูกใบ Caltex (ระบบ KPI) กับรายการหักน้ำมัน =====================
  // เจ้าของเคาะ 23 ก.ย.69 (ทาง B): "พิมพ์เลขไม่ไหว คนพิมพ์ผิด" ⇒ ให้ระบบดึงใบ Caltex ของวัน/ยอดนั้นมาให้จิ้ม
  //   server ตัวนี้เป็นคนคุยกับ KPI (token อยู่ฝั่ง server เท่านั้น เบราว์เซอร์สาขาไม่เห็น)
  //   ตั้งใน .env:  KPI_API_URL (default https://neosiam.dscloud.biz:8443) · KPI_FUEL_LINK_TOKEN (ค่าเดียวกับ FUEL_LINK_TOKEN ฝั่ง KPI)
  //   ยังไม่ตั้ง = ตอบ 503 บอกเหตุผล หน้าเว็บซ่อนปุ่มเอง (ระบบเดิมใช้ต่อได้ปกติ)
  const KPI_API_URL = (process.env.KPI_API_URL || 'https://neosiam.dscloud.biz:8443').replace(/\/+$/, '');
  // 🔑 token อ่านได้ 2 ทางเหมือน AGENT_TOKEN (ดู readAgentToken ด้านบน): env หรือไฟล์ kpi-fuel-link-token.txt
  //    ทำไม (CFC พิสูจน์ 23 ก.ย.69): แก้ .env แล้ว Stop/Start container **ค่าไม่เข้า** — env ถูกฝังตอนสร้าง container
  //    การ recreate บน NAS = ห้าม (กติกาโปรเจ็ค) ⇒ วางไฟล์ใน jastran-data/ (volume · ไม่ถูกเสิร์ฟ) แล้วมีผลทันที
  const KPI_TOKEN_FILES = [
    path.join(JASTRAN_DIR, 'kpi-fuel-link-token.txt'),
    path.join(UPLOADS_DIR, 'jastran-data', 'kpi-fuel-link-token.txt'),
  ];
  const kpiToken = () => {
    const fromEnv = (process.env.KPI_FUEL_LINK_TOKEN || '').trim();
    if (fromEnv) return fromEnv;
    for (const f of KPI_TOKEN_FILES) {
      try {
        const t = fs.readFileSync(f, 'utf8').trim();
        if (t) return t;
      } catch (e: any) {
        if (e?.code && e.code !== 'ENOENT') console.warn(`[caltex-link] อ่าน ${f} ไม่ได้: ${e.code}`);
      }
    }
    return '';
  };
  type CaltexCand = { txnKey: string; refNo: string; station: string; at: string; amount: number; cardLast6: string; plate: string; sameDay: boolean };
  /** ถาม KPI ว่าวัน/ยอดนี้มีใบ Caltex อะไรบ้าง — **แหล่งความจริงเดียว** ทั้งตอนให้จิ้มและตอนตรวจก่อนบันทึก */
  const fetchCaltexCandidates = async (date: string, amount: number): Promise<CaltexCand[]> => {
    if (!kpiToken()) throw new Error('ยังไม่ได้ตั้ง KPI_FUEL_LINK_TOKEN (วางไฟล์ jastran-data/kpi-fuel-link-token.txt หรือตั้งใน .env แล้ว recreate) — ยังจิ้มใบ Caltex ไม่ได้ (บันทึกแบบเดิมได้ตามปกติ)');
    const u = `${KPI_API_URL}/api/fuel-txns/candidates?date=${encodeURIComponent(date)}&amount=${encodeURIComponent(String(amount))}&window=1`;
    const r = await fetch(u, { headers: { 'x-fuel-link-token': kpiToken() }, signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    if (!r.ok) throw new Error(`ระบบ KPI ตอบ ${r.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as CaltexCand[];
  };
  app.get('/api/fuel/caltex-candidates', async (req, res) => {
    try {
      // 🔒 ต้องมีเซสชันสาขา — ไม่งั้นใครก็ยิงมาไล่ดูรายการเติมน้ำมัน Caltex ผ่าน token ของ server ได้ (Codex P1)
      if (!getSession(req)) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่ (เซสชันหมดอายุ)' });
      const date = String(req.query.date || '').trim();
      const amount = Number(req.query.amount);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'ต้องระบุวันที่และจำนวนเงินก่อน' });
      // ⚠️ ข้อผิดพลาดฝั่ง KPI/ยังไม่ตั้ง token ⇒ 424 (Failed Dependency) — ห้าม 502/503 เพราะ client `api()` retry 4 รอบ
      const list = await fetchCaltexCandidates(date, amount);
      const db = await getDb();
      // บอกด้วยว่าใบไหนถูกผูกไปแล้ว (กับรายการหักไหน) — จะได้ไม่จิ้มซ้ำ
      const linked = new Map(db.fuelEntries.filter((f) => f.caltexTxnKey).map((f) => [f.caltexTxnKey as string, f]));
      res.json(list.map((c) => {
        const lf = linked.get(c.txnKey);
        return { ...c, linkedTo: lf ? `${lf.plateNo} ${lf.date} (ใบสั่งเติม ${lf.refNo || '-'})` : '' };
      }));
    } catch (err: any) {
      const msg = /timeout|abort/i.test(String(err?.message)) ? 'ต่อระบบ KPI ไม่ทัน (timeout) — ลองใหม่' : err.message;
      res.status(424).json({ error: msg });
    }
  });

  // 🔒 ค่าน้ำมัน: เลขใบสั่งเติมห้ามซ้ำในสาขา (ลงทะเบียน POST ก่อน masterRoutes เพื่อ override)
  app.post('/api/fuel', async (req, res) => {
    try {
      const db = await getDb();
      const body = req.body as FuelEntry;
      const refNo = (body.refNo || '').trim();
      if (refNo) {
        const dup = db.fuelEntries.find((f) => f.branchId === body.branchId && (f.refNo || '').trim() === refNo);
        // บอกด้วยว่าเลขนี้ถูกใช้กับรถคันไหน/วันไหน/งวดไหน (client เห็นแค่งวดที่เลือก หาเองข้ามงวดไม่ได้)
        if (dup) {
          const cyc = db.cycles.find((c) => c.id === dup.cycleId);
          return res.status(409).json({ error: `เลขใบสั่งเติมน้ำมัน "${refNo}" ซ้ำ — ใช้อยู่กับ ${dup.plateNo} วันที่ ${dup.date} ${Number(dup.amount).toLocaleString('th-TH')} บาท (งวด ${cyc?.name || '-'}) ห้ามบันทึกซ้ำ` });
        }
      }
      // 🔒 ใบ Caltex ที่ผูก: **ตรวจกับ KPI ไม่เชื่อค่าจากเบราว์เซอร์** (Codex P2 ×2: วัน/ยอดที่ client ส่งมาปลอมได้)
      //    ถาม KPI ด้วยวัน/ยอดของรายการหักนี้ → txnKey ที่จิ้มต้องอยู่ในคำตอบ = วัน ±1 และยอด ±1 ตรงจริง
      //    แล้ว **เขียนทับฟิลด์ caltex* ทั้งหมดด้วยค่าจาก KPI** (ref/ปั๊ม/เวลา/บัตร/ทะเบียน/ยอด) ไม่ใช่ที่ client ส่งมา
      const ck = String(body.caltexTxnKey || '').trim();
      let trusted: Partial<FuelEntry> = {};
      if (ck) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) || !(Number(body.amount) > 0)) return res.status(422).json({ error: 'ผูกใบ Caltex ต้องมีวันที่และยอดเงินที่ถูกต้องก่อน' });
        let cands: CaltexCand[];
        try { cands = await fetchCaltexCandidates(String(body.date), Number(body.amount)); }
        catch (e: any) { return res.status(424).json({ error: `ตรวจใบ Caltex กับระบบ KPI ไม่ได้: ${e.message}` }); }
        const hit = cands.find((c) => c.txnKey === ck);
        if (!hit) return res.status(422).json({ error: `ใบ Caltex ที่จิ้มไม่ตรงกับวันที่ ${body.date} / ยอด ${Number(body.amount).toLocaleString('th-TH')} บาท ตามข้อมูลจริงในระบบ KPI — กดค้นใบ Caltex ใหม่` });
        trusted = { caltexTxnKey: hit.txnKey, caltexRefNo: hit.refNo, caltexCard: hit.cardLast6, caltexPlate: hit.plate, caltexStation: hit.station, caltexAt: hit.at, caltexAmount: hit.amount };
        // ใบ Caltex 1 ใบ ผูกได้กับรายการหักเดียว (ข้ามสาขาด้วย) — ไม่งั้นน้ำมันใบเดียวถูกหักจาก 2 คัน
        const dupC = db.fuelEntries.find((f) => (f.caltexTxnKey || '') === ck);
        if (dupC) {
          const cyc = db.cycles.find((c) => c.id === dupC.cycleId);
          return res.status(409).json({ error: `ใบ Caltex เลข ${hit.refNo} ถูกผูกไว้แล้วกับ ${dupC.plateNo} วันที่ ${dupC.date} ${Number(dupC.amount).toLocaleString('th-TH')} บาท (งวด ${cyc?.name || '-'}) — ใบเดียวหักได้คันเดียว` });
        }
      }
      // ฟิลด์ caltex* จาก client ทิ้งทั้งหมด (ใช้เฉพาะ `trusted` ที่ตรวจกับ KPI แล้ว) — ห้ามใส่ undefined ลง record (Firebase ไม่รับ)
      const clean: Record<string, unknown> = { ...body };
      for (const k of ['caltexTxnKey', 'caltexRefNo', 'caltexCard', 'caltexPlate', 'caltexStation', 'caltexAt', 'caltexAmount']) delete clean[k];
      const item = { ...clean, ...trusted, id: generateId('fuel') } as FuelEntry;
      db.fuelEntries.push(item);
      await saveRecord('fuelEntries', item);
      res.status(201).json(item);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  masterRoutes<Branch>('branches', 'branches', 'br', requireBranchAdmin); // จัดการสาขา/บัญชี = HQ หรือ admin
  masterRoutes<RateOverride>('rate-overrides', 'rateOverrides', 'rov', requireRateEditor); // ราคาเฉพาะรอบ = admin เท่านั้น
  masterRoutes<MoneyCategory>('money-categories', 'moneyCategories', 'cat');
  masterRoutes<ManualBoxSender>('manual-box-senders', 'manualBoxSenders', 'mbs');
  masterRoutes<Vehicle>('vehicles', 'vehicles', 'veh');
  masterRoutes<ReceiverGroup>('receiver-groups', 'receiverGroups', 'grp');
  masterRoutes<ReceiverGroupAlias>('receiver-aliases', 'receiverGroupAliases', 'al');
  masterRoutes<ProductConversionRule>('conversion-rules', 'conversionRules', 'rule');
  masterRoutes<DestinationOverride>('destination-overrides', 'destinationOverrides', 'do');
  masterRoutes<FuelEntry>('fuel', 'fuelEntries', 'fuel');

  // ===================== สัญญาผ่อนหัก (LoanPlan) =====================
  // คนขับยืมเงินบริษัท -> ระบบสร้าง "แถวรายการหัก" ให้เองทุกรอบจนครบ (เจ้าของสั่ง 15 ก.ย.69)
  // กติกาที่เจ้าของเคาะ: สาขาเห็นแถวหัก (ยอดจ่ายต้องตรง) แต่ไม่เห็นสัญญา/ยอดคงเหลือ (admin/HQ เท่านั้น)
  //   · รอบที่รถไม่มีเที่ยววิ่งเลย -> พักงวดนั้น เลื่อนไปหักรอบถัดไป (ห้ามหักจนติดลบ)
  //   · สัญญาผูกกับคนขับ ย้ายทะเบียนได้ · จ่ายคืนก้อนใหญ่ -> ปิดก่อนกำหนด ระบุยอดที่จ่ายนอกระบบ
  const cycleOrd = (c: { year: number; month: number; half: string }) => c.year * 100 + c.month * 2 + (c.half === 'first' ? 0 : 1);
  const nowIso = () => new Date().toISOString();
  // สิทธิ์ดู/จัดการสัญญา: admin (canEditRates) หรือ HQ — อ่านจาก DB ปัจจุบันเสมอ (แบบเดียวกับ requireRateEditor)
  const requireAdminOrHQ = async (req: any, res: any, next: any) => {
    try {
      const sess = getSession(req);
      if (!sess) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่ (เซสชันหมดอายุ)' });
      const db = await getDb();
      const me = db.branches.find((b) => b.id === sess.branchId);
      if (!me || me.status !== 'active') return res.status(403).json({ error: 'บัญชีนี้ถูกปิดใช้งานแล้ว' });
      if (me.canEditRates || me.isHQ) return next();
      return res.status(403).json({ error: 'สัญญาผ่อนหักดูได้เฉพาะผู้ดูแลราคา (admin) และสำนักงานใหญ่' });
    } catch (err: any) { return res.status(500).json({ error: err.message }); }
  };
  const planRows = (db: DatabaseState, planId: string) => {
    const ord = new Map(db.cycles.map((c) => [c.id, cycleOrd(c)]));
    return db.deductions.filter((d) => d.planId === planId).sort((a, b) => (ord.get(a.cycleId) ?? 0) - (ord.get(b.cycleId) ?? 0));
  };
  const planStats = (db: DatabaseState, p: LoanPlan) => {
    const rows = planRows(db, p.id);
    const cyc = (id: string) => db.cycles.find((c) => c.id === id);
    // "หักแล้ว" = แถวในรอบที่ปิดแล้วเท่านั้น (รอบเปิดอยู่ = ยังไม่จ่าย แค่ "จ่อหัก") — ตรงกับที่บัญชีเข้าใจ
    const paidRows = rows.filter((r) => !r.skipped && cyc(r.cycleId)?.status === 'closed');
    const scheduledRows = rows.filter((r) => !r.skipped && cyc(r.cycleId)?.status !== 'closed');
    const paid = round2(paidRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const scheduled = round2(scheduledRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const remaining = round2(Math.max(0, p.total - paid - Number(p.paidOutside || 0)));
    const installmentsTotal = Math.max(1, Math.ceil(p.total / p.perCycle));
    const installmentsLeft = remaining > 0 ? Math.ceil(remaining / p.perCycle) : 0;
    const nextRow = scheduledRows[0];
    return {
      paid, scheduled, remaining, installmentsTotal, installmentsLeft, paidCount: paidRows.length,
      nextCycleName: p.status === 'active' ? (nextRow ? cyc(nextRow.cycleId)?.name || '' : '(รอเปิดรอบถัดไป)') : '',
      rows: rows.map((r) => ({ id: r.id, cycleId: r.cycleId, cycleName: cyc(r.cycleId)?.name || r.cycleId, cycleStatus: cyc(r.cycleId)?.status || 'open',
        plateNo: r.plateNo, amount: r.amount, installmentNo: r.installmentNo ?? null, skipped: !!r.skipped, skipReason: r.skipReason || '' })),
    };
  };
  // หัวใจของฟีเจอร์ — ทำให้แถวหักของสัญญา "ตรงกับสัญญา" เสมอ (idempotent เรียกซ้ำได้ไม่มีผลข้างเคียง):
  //   1) รอบที่เปิดอยู่และอยู่ตั้งแต่รอบเริ่มเป็นต้นไป ต้องมีแถว 1 แถว (ถ้ายังไม่ครบ)
  //   2) ไล่ตามลำดับรอบ: แถวในรอบที่ "ปิดแล้ว" ถือเป็นเงินที่หักไปจริง ห้ามแตะ
  //      แถวในรอบที่เปิดอยู่ คำนวณใหม่ = min(งวดละ, คงเหลือ) + เรียงเลขงวดใหม่ (พักงวดแล้วเลขต้องเลื่อน)
  //   3) คงเหลือ 0 แล้วยังมีแถวในรอบเปิดเกินมา -> ลบทิ้ง · ปิดก่อนกำหนด -> ลบแถวในรอบเปิดทั้งหมด
  //   4) ครบ -> ปิดสัญญาอัตโนมัติ / พักงวดจนคงเหลือกลับมา > 0 -> เปิดสัญญากลับ
  async function reconcilePlan(db: DatabaseState, p: LoanPlan): Promise<{ created: number; updated: number; removed: number }> {
    const cycById = new Map(db.cycles.map((c) => [c.id, c]));
    const existing = planRows(db, p.id);
    const targets = new Map<string, BillingCycle>();
    for (const r of existing) { const c = cycById.get(r.cycleId); if (c) targets.set(c.id, c); }
    // ดูที่ closedEarly ไม่ใช่ status: สัญญาที่ "ครบแล้ว" (ปิดอัตโนมัติ) ต้องกลับมาจัดตารางได้
    // ถ้ารอบที่มีงวดสุดท้ายถูกเปิดใหม่ -> งวดนั้นไม่นับว่าหักแล้ว -> คงเหลือ > 0 -> ต้องเปิดสัญญากลับ (Codex P2)
    if (!p.closedEarly) {
      for (const c of db.cycles) if (c.status === 'open' && cycleOrd(c) >= p.startOrd) targets.set(c.id, c);
    }
    const ordered = [...targets.values()].sort((a, b) => cycleOrd(a) - cycleOrd(b));
    const installmentsTotal = Math.max(1, Math.ceil(p.total / p.perCycle));
    let remaining = round2(p.total - Number(p.paidOutside || 0));
    let n = 0;
    const created: DeductionEntry[] = [], updated: DeductionEntry[] = [], removed: string[] = [];
    for (const c of ordered) {
      const row = existing.find((r) => r.cycleId === c.id);
      const closedCycle = c.status === 'closed';
      if (row && closedCycle) { // เงินที่หักไปแล้วจริง — ห้ามแตะ
        if (!row.skipped) { remaining = round2(remaining - Number(row.amount || 0)); n++; }
        continue;
      }
      if (row && row.skipped) { // พักงวด: amount ต้องเป็น 0 เสมอ
        if (Number(row.amount) !== 0) { row.amount = 0; updated.push(row); }
        if (p.closedEarly) { removed.push(row.id); }
        continue;
      }
      if (p.closedEarly || remaining <= 0) { // ไม่ต้องหักอีก -> แถวในรอบเปิดที่เกินมาต้องหายไป
        if (row) removed.push(row.id);
        continue;
      }
      const amount = round2(Math.min(p.perCycle, remaining));
      n++;
      // เหตุผลที่ยืม (หมายเหตุสัญญา) ติดไปกับแถวหักด้วย -> สาขา/คนขับเห็นว่าหักเรื่องอะไร (เจ้าของสั่ง 15 ก.ย.69)
      const note = `สัญญาผ่อนหัก ${p.driverName} งวด ${n}/${installmentsTotal}${p.note ? ` — ${p.note}` : ''}`;
      if (!row) {
        const nr: DeductionEntry = { id: generateId('ded'), branchId: p.branchId, cycleId: c.id, plateNo: p.plateNo, categoryId: p.categoryId,
          kind: 'deduction', label: p.label, amount, note, planId: p.id, installmentNo: n };
        db.deductions.push(nr); created.push(nr);
      } else if (row.amount !== amount || row.installmentNo !== n || row.note !== note || row.plateNo !== p.plateNo) {
        row.amount = amount; row.installmentNo = n; row.note = note; row.plateNo = p.plateNo; updated.push(row);
      }
      remaining = round2(remaining - amount);
    }
    if (removed.length) db.deductions = db.deductions.filter((d) => !removed.includes(d.id));
    // สถานะสัญญา (ยกเว้นปิดก่อนกำหนด ซึ่ง admin เป็นคนตัดสิน)
    if (!p.closedEarly) {
      const st = planStats(db, p);
      const shouldClose = st.remaining <= 0;
      if (shouldClose && p.status === 'active') {
        p.status = 'closed'; p.closedAt = nowIso(); p.closedReason = 'หักครบตามสัญญา';
        p.history.push({ at: nowIso(), by: 'system', action: 'ครบสัญญา', detail: `หักครบ ${money2(p.total)} บาท` });
        p.updatedAt = nowIso();
      } else if (!shouldClose && p.status === 'closed') {
        p.status = 'active'; p.closedAt = undefined; p.closedReason = undefined;
        p.history.push({ at: nowIso(), by: 'system', action: 'เปิดสัญญากลับ', detail: 'ยอดคงเหลือกลับมามากกว่า 0 (พักงวด)' });
        p.updatedAt = nowIso();
      }
    }
    if (created.length) await saveRecords('deductions', created);
    if (updated.length) await saveRecords('deductions', updated);
    if (removed.length) await removeRecords('deductions', removed);
    await saveRecord('loanPlans', p);
    return { created: created.length, updated: updated.length, removed: removed.length };
  }
  function money2(n: number) { return Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  // เรียกตอนเปิดรอบใหม่ / ปิดรอบ — ทุกสัญญาที่ยังเปิดอยู่
  async function reconcileAllPlans(db: DatabaseState): Promise<number> {
    let created = 0;
    for (const p of (db.loanPlans || [])) {
      if (p.closedEarly) continue; // ปิดก่อนกำหนด = admin ตัดสินแล้ว ไม่แตะ; สัญญาครบแล้วยังต้องดู (เปิดรอบใหม่อาจทำให้คงเหลือกลับมา)
      try { created += (await reconcilePlan(db, p)).created; }
      catch (e: any) { console.error(`[loan] reconcile ${p.id} ล้มเหลว:`, e.message); }
    }
    return created;
  }
  const withStats = (db: DatabaseState, p: LoanPlan) => ({ ...p, stats: planStats(db, p) });

  app.get('/api/loan-plans', requireAdminOrHQ, async (req, res) => {
    try {
      const db = await getDb();
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : '';
      const plans = (db.loanPlans || []).filter((p) => !branchId || p.branchId === branchId)
        .sort((a, b) => (a.status === b.status ? String(b.createdAt).localeCompare(String(a.createdAt)) : a.status === 'active' ? -1 : 1));
      res.json({ plans: plans.map((p) => withStats(db, p)) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/loan-plans', requireAdminOrHQ, async (req, res) => {
    try {
      const sess = getSession(req)!;
      const db = await getDb();
      const b = req.body || {};
      const branchId = String(b.branchId || '');
      const plateNo = String(b.plateNo || '').trim();
      const total = round2(Number(b.total)), perCycle = round2(Number(b.perCycle));
      if (!branchId || !db.branches.some((x) => x.id === branchId && !x.isHQ && !x.isSystemUser)) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      const veh = db.vehicles.find((v) => v.branchId === branchId && v.status === 'active' && normPlate(v.plateNo) === normPlate(plateNo));
      if (!veh) return res.status(400).json({ error: `ไม่พบทะเบียน "${plateNo}" ในรถของสาขานี้` });
      const driverName = String(b.driverName || veh.driverName || '').trim();
      if (!driverName) return res.status(400).json({ error: 'ต้องระบุชื่อคนขับ' });
      if (!(total > 0)) return res.status(400).json({ error: 'ยอดรวมต้องมากกว่า 0' });
      if (!(perCycle > 0) || perCycle > total) return res.status(400).json({ error: 'หักงวดละต้องมากกว่า 0 และไม่เกินยอดรวม' });
      // เหตุผลที่ยืมบังคับกรอก — อีก 2 เดือนไม่มีใครจำได้ว่ายืมทำไม (เจ้าของสั่ง 15 ก.ย.69)
      const note = String(b.note || '').trim();
      if (!note) return res.status(400).json({ error: 'ต้องระบุเหตุผลที่ยืม (หมายเหตุ) เช่น ซ่อมรถ เปลี่ยนยาง' });
      const start = db.cycles.find((c) => c.id === String(b.startCycleId || ''));
      if (!start) return res.status(400).json({ error: 'ต้องเลือกรอบที่เริ่มหัก' });
      if (start.status === 'closed') return res.status(400).json({ error: `รอบ "${start.name}" ปิดแล้ว เริ่มหักในรอบที่ปิดแล้วไม่ได้` });
      const cat = db.moneyCategories.find((c) => c.branchId === branchId && c.kind === 'deduction' && c.status === 'active' &&
        (b.categoryId ? c.id === b.categoryId : /ยืมเงิน/.test(c.name)));
      if (!cat) return res.status(400).json({ error: 'ไม่พบประเภทรายการหัก "ยืมเงิน" ของสาขานี้ — เพิ่มประเภทก่อน' });
      const dup = (db.loanPlans || []).find((p) => p.branchId === branchId && p.status === 'active' && p.driverName === driverName && p.categoryId === cat.id);
      if (dup) return res.status(409).json({ error: `คนขับ "${driverName}" มีสัญญา "${cat.name}" ที่ยังหักไม่ครบอยู่แล้ว (คงเหลือ ${money2(planStats(db, dup).remaining)}) — ปิดสัญญาเดิมก่อน` });
      const p: LoanPlan = {
        id: generateId('loan'), branchId, plateNo: veh.plateNo, driverName, categoryId: cat.id, label: cat.name,
        total, perCycle, startCycleId: start.id, startCycleName: start.name, startOrd: cycleOrd(start),
        status: 'active', note,
        history: [{ at: nowIso(), by: sess.name, action: 'ตั้งสัญญา', detail: `${money2(total)} บาท หักงวดละ ${money2(perCycle)} เริ่ม ${start.name} ทะเบียน ${veh.plateNo} — ${note}` }],
        createdBy: sess.name, createdAt: nowIso(),
      };
      if (!db.loanPlans) db.loanPlans = [];
      db.loanPlans.push(p);
      await saveRecord('loanPlans', p);
      const r = await reconcilePlan(db, p); // รอบเริ่มเปิดอยู่แล้ว -> สร้างแถวให้ทันที
      res.status(201).json({ ...withStats(db, p), createdRows: r.created });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // แก้สัญญา: ย้ายทะเบียน / แก้ชื่อคนขับ / หมายเหตุ (ยอดรวม-งวดละ แก้ไม่ได้ ให้ปิดแล้วตั้งใหม่ กันตัวเลขเพี้ยนกลางทาง)
  app.put('/api/loan-plans/:id', requireAdminOrHQ, async (req, res) => {
    try {
      const sess = getSession(req)!;
      const db = await getDb();
      const p = (db.loanPlans || []).find((x) => x.id === req.params.id);
      if (!p) return res.status(404).json({ error: 'ไม่พบสัญญา' });
      const b = req.body || {};
      const changes: string[] = [];
      if (b.plateNo != null && String(b.plateNo).trim() && normPlate(String(b.plateNo)) !== normPlate(p.plateNo)) {
        const veh = db.vehicles.find((v) => v.branchId === p.branchId && v.status === 'active' && normPlate(v.plateNo) === normPlate(String(b.plateNo)));
        if (!veh) return res.status(400).json({ error: `ไม่พบทะเบียน "${b.plateNo}" ในรถของสาขานี้` });
        changes.push(`ย้ายทะเบียน ${p.plateNo} -> ${veh.plateNo}`); p.plateNo = veh.plateNo;
      }
      if (b.driverName != null && String(b.driverName).trim() && String(b.driverName).trim() !== p.driverName) { changes.push(`ชื่อคนขับ ${p.driverName} -> ${String(b.driverName).trim()}`); p.driverName = String(b.driverName).trim(); }
      if (b.note != null) {
        const nn = String(b.note).trim();
        if (!nn) return res.status(400).json({ error: 'เหตุผลที่ยืมต้องไม่ว่าง (Codex P3: บังคับเหมือนตอนตั้งสัญญา)' });
        if (nn !== (p.note || '')) { changes.push(`แก้เหตุผล "${p.note || ''}" -> "${nn}"`); p.note = nn; }
      }
      if (!changes.length) return res.json(withStats(db, p));
      p.history.push({ at: nowIso(), by: sess.name, action: 'แก้สัญญา', detail: changes.join(' · ') });
      p.updatedAt = nowIso();
      await reconcilePlan(db, p); // ย้ายทะเบียน -> แถวในรอบเปิดย้ายตาม (รอบปิดแล้วคงเดิม)
      res.json(withStats(db, p));
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // พักงวด / ยกเลิกพัก — เฉพาะรอบที่ยังเปิดอยู่
  app.post('/api/loan-plans/:id/skip', requireAdminOrHQ, async (req, res) => {
    try {
      const sess = getSession(req)!;
      const db = await getDb();
      const p = (db.loanPlans || []).find((x) => x.id === req.params.id);
      if (!p) return res.status(404).json({ error: 'ไม่พบสัญญา' });
      const cycleId = String(req.body?.cycleId || ''), unskip = !!req.body?.unskip;
      const c = db.cycles.find((x) => x.id === cycleId);
      if (!c) return res.status(400).json({ error: 'ต้องระบุรอบ' });
      if (c.status === 'closed') return res.status(400).json({ error: `รอบ "${c.name}" ปิดแล้ว แก้การพักงวดไม่ได้` });
      const row = db.deductions.find((d) => d.planId === p.id && d.cycleId === cycleId);
      if (!row) return res.status(404).json({ error: `สัญญานี้ไม่มีแถวหักในรอบ "${c.name}"` });
      if (unskip) { row.skipped = false; row.skipReason = undefined; }
      else { row.skipped = true; row.amount = 0; row.skipReason = String(req.body?.reason || 'แอดมินสั่งพักงวด').trim(); }
      await saveRecord('deductions', row);
      p.history.push({ at: nowIso(), by: sess.name, action: unskip ? 'ยกเลิกพักงวด' : 'พักงวด', detail: `${c.name}${unskip ? '' : ' — ' + row.skipReason}` });
      p.updatedAt = nowIso();
      await reconcilePlan(db, p);
      res.json(withStats(db, p));
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ปิดก่อนกำหนด (จ่ายคืนนอกระบบ) — แถวในรอบที่เปิดอยู่ถูกลบ รอบที่ปิดแล้วคงเดิม
  app.post('/api/loan-plans/:id/close', requireAdminOrHQ, async (req, res) => {
    try {
      const sess = getSession(req)!;
      const db = await getDb();
      const p = (db.loanPlans || []).find((x) => x.id === req.params.id);
      if (!p) return res.status(404).json({ error: 'ไม่พบสัญญา' });
      if (p.status === 'closed') return res.status(400).json({ error: 'สัญญานี้ปิดแล้ว' });
      const paidOutside = round2(Number(req.body?.paidOutside || 0));
      if (paidOutside < 0) return res.status(400).json({ error: 'ยอดที่จ่ายนอกระบบต้องไม่ติดลบ' });
      p.closedEarly = true; p.paidOutside = paidOutside; p.status = 'closed'; p.closedAt = nowIso();
      p.closedReason = String(req.body?.reason || 'ปิดก่อนกำหนด').trim();
      p.history.push({ at: nowIso(), by: sess.name, action: 'ปิดก่อนกำหนด', detail: `จ่ายคืนนอกระบบ ${money2(paidOutside)} บาท — ${p.closedReason}` });
      p.updatedAt = nowIso();
      const r = await reconcilePlan(db, p);
      res.json({ ...withStats(db, p), removedRows: r.removed });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ลบสัญญา — ได้เฉพาะที่ยังไม่เคยหักจริง (ไม่มีแถวในรอบที่ปิดแล้ว)
  app.delete('/api/loan-plans/:id', requireAdminOrHQ, async (req, res) => {
    try {
      const db = await getDb();
      const p = (db.loanPlans || []).find((x) => x.id === req.params.id);
      if (!p) return res.status(404).json({ error: 'ไม่พบสัญญา' });
      const rows = planRows(db, p.id);
      const paidRows = rows.filter((r) => db.cycles.find((c) => c.id === r.cycleId)?.status === 'closed' && !r.skipped);
      if (paidRows.length) return res.status(409).json({ error: `สัญญานี้หักไปแล้ว ${paidRows.length} งวดในรอบที่ปิดแล้ว ลบไม่ได้ — ใช้ "ปิดก่อนกำหนด" แทน` });
      const ids = rows.map((r) => r.id);
      db.deductions = db.deductions.filter((d) => !ids.includes(d.id));
      db.loanPlans = (db.loanPlans || []).filter((x) => x.id !== p.id);
      if (ids.length) await removeRecords('deductions', ids);
      await removeRecord('loanPlans', p.id);
      res.json({ success: true, removedRows: ids.length });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ===================== บวก "ค่าขนกลับ" ให้ใบกระจาย =====================
  // สร้างรายได้เพิ่มประเภท "ค่าขนกลับ" ผูกเลขใบกระจาย (income + docNo = พิเศษในใบ ตาม income-add-docno-rule)
  //   ใบต้องบันทึกแล้ว · รอบต้องเปิด · 1 ใบบวกได้ครั้งเดียว (409 ถ้ามีแล้ว) · จำนวนต้อง > 0
  //   ประเภทถ้ายังไม่มีในสาขา สร้างให้ (builtin ลบไม่ได้) — รายงานต่อทะเบียนรวมเป็นบรรทัด "ค่าขนกลับ"
  app.post('/api/trips/return-fee', async (req, res) => {
    try {
      const sess = getSession(req);
      if (!sess) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อน' });
      const db = await getDb();
      const me = db.branches.find((b) => b.id === sess.branchId);
      if (!me || me.status !== 'active') return res.status(403).json({ error: 'บัญชีนี้ถูกปิดใช้งานแล้ว' });
      const docNo = String(req.body?.docNo || '').trim();
      const amount = round2(Number(req.body?.amount));
      const note = String(req.body?.note || '').replace(/\s+/g, ' ').trim();
      const askedBranch = String(req.body?.branchId || '');
      // สาขาปกติทำได้เฉพาะสาขาตัวเอง (ไม่เชื่อ branchId จาก client) — HQ/admin ระบุสาขาได้
      const branchId = (me.isHQ || me.isSystemUser || me.canEditRates) ? askedBranch : me.id;
      if (!docNo) return res.status(400).json({ error: 'ต้องระบุเลขใบกระจาย' });
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      if (!(amount > 0)) return res.status(400).json({ error: 'ค่าขนกลับต้องมากกว่า 0' });
      if (amount > 50000) return res.status(400).json({ error: `ค่าขนกลับ ${amount} มากผิดปกติ — ตรวจตัวเลขในหมายเหตุอีกครั้ง` });
      // เทียบเลขใบแบบ trim ตรงตัว (กติกาเดียวกับตอนบันทึกใบ) — ห้ามใช้ normDoc เพราะตัด * / - ทิ้ง
      // แล้วอาจไปจับใบอื่นที่เลขต่างแค่เครื่องหมาย = เงินไปผิดใบ/ผิดรถ (Codex P2)
      const trip = db.tripDocuments.find((t) => t.branchId === branchId && (t.documentNo || '').trim() === docNo);
      if (!trip) return res.status(404).json({ error: `ยังไม่มีใบ ${docNo} ในระบบของสาขานี้ — ต้องบันทึกใบกระจายก่อน แล้วค่อยบวกค่าขนกลับ` });
      const cyc = db.cycles.find((c) => c.id === trip.cycleId);
      if (!cyc) return res.status(400).json({ error: 'ไม่พบรอบของใบนี้' });
      if (cyc.status === 'closed') return res.status(400).json({ error: `รอบ "${cyc.name}" ปิดแล้ว บวกค่าขนกลับไม่ได้ (ให้ HQ เปิดรอบก่อน)` });
      const dup = db.deductions.find((x) => x.branchId === branchId && x.kind === 'income' && isReturnFeeLabel(x.label) && (x.docNo || '').trim() === docNo);
      if (dup) return res.status(409).json({ error: `ใบ ${docNo} บวกค่าขนกลับไปแล้ว ${Number(dup.amount).toLocaleString('th-TH')} บาท (งวด ${db.cycles.find((c) => c.id === dup.cycleId)?.name || '-'}) — ถ้าจะแก้ ให้ลบรายการเดิมในหน้ารายได้เพิ่มก่อน` });
      let cat = db.moneyCategories.find((c) => c.branchId === branchId && c.kind === 'income' && c.name === RETURN_FEE_LABEL)
        || db.moneyCategories.find((c) => c.branchId === branchId && c.kind === 'income' && c.status === 'active' && isReturnFeeLabel(c.name));
      if (!cat) {
        cat = { id: generateId('cat'), branchId, name: RETURN_FEE_LABEL, kind: 'income', status: 'active', builtin: true };
        db.moneyCategories.push(cat);
        await saveRecord('moneyCategories', cat);
      } else if (cat.status !== 'active') {
        cat.status = 'active'; await saveRecord('moneyCategories', cat);
      }
      const entry: DeductionEntry = {
        id: generateId('ded'), branchId, cycleId: trip.cycleId, plateNo: trip.plateNo, categoryId: cat.id, kind: 'income',
        label: cat.name, amount, docNo: trip.documentNo, note: note || undefined,
      };
      db.deductions.push(entry);
      await saveRecord('deductions', entry);
      console.log(`[return-fee] ${branchId} ${trip.documentNo} ${trip.plateNo} +${amount} โดย ${sess.name}`);
      res.status(201).json({ ...entry, cycleName: cyc.name });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ===================== หมายเหตุพิมพ์มือต่อใบกระจาย (เจ้าของสั่ง 9 ต.ค.69) =====================
  // กติกาที่เจ้าของเคาะ: ชื่อผู้ใส่ "พิมพ์อิสระ" แต่บังคับ · สาขาใส่ได้เฉพาะใบของสาขาตัวเอง admin/HQ ใส่ได้ทุกสาขา
  //   · งวดปิดแล้วก็ใส่ได้ (ไม่กระทบเงิน) · แก้ข้อความไม่ได้ ยกเลิกได้ (ต้องใส่ชื่อ) ร่องรอยยังอยู่ · ไม่มี endpoint ลบ
  const noteBranchFor = async (req: any, res: any, askedBranch: string) => {
    const sess = getSession(req);
    if (!sess) { res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อน' }); return null; }
    const db = await getDb();
    const me = db.branches.find((b) => b.id === sess.branchId);
    if (!me || me.status !== 'active') { res.status(403).json({ error: 'บัญชีนี้ถูกปิดใช้งานแล้ว' }); return null; }
    const wide = !!(me.isHQ || me.isSystemUser || me.canEditRates);
    return { db, sess, branchId: wide ? askedBranch : me.id, wide };
  };
  const cleanLine = (v: any, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  app.post('/api/trip-notes', async (req, res) => {
    try {
      const ctx = await noteBranchFor(req, res, String(req.body?.branchId || ''));
      if (!ctx) return;
      const { db, sess, branchId } = ctx;
      const documentNo = String(req.body?.documentNo || '').trim();
      const text = cleanLine(req.body?.text, 300), by = cleanLine(req.body?.by, 60);
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      if (!documentNo) return res.status(400).json({ error: 'ต้องระบุเลขใบกระจาย' });
      if (!text) return res.status(400).json({ error: 'ต้องพิมพ์ข้อความหมายเหตุ' });
      if (by.length < 2) return res.status(400).json({ error: 'ต้องใส่ชื่อผู้ใส่หมายเหตุ (อย่างน้อย 2 ตัวอักษร)' });
      const trip = db.tripDocuments.find((t) => t.branchId === branchId && (t.documentNo || '').trim() === documentNo);
      if (!trip) return res.status(404).json({ error: `ไม่พบใบ ${documentNo} ในสาขานี้` });
      const active = (db.tripNotes || []).filter((n) => n.branchId === branchId && n.documentNo === documentNo && !n.cancelledAt);
      if (active.length >= 20) return res.status(400).json({ error: 'ใบนี้มีหมายเหตุครบ 20 รายการแล้ว' });
      const note: TripNote = { id: generateId('note'), branchId, documentNo, text, by, at: new Date().toISOString(), account: sess.name };
      if (!db.tripNotes) db.tripNotes = [];
      db.tripNotes.push(note);
      await saveRecord('tripNotes', note);
      res.status(201).json(note);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  app.post('/api/trip-notes/:id/cancel', async (req, res) => {
    try {
      const pre = await getDb();
      const target = (pre.tripNotes || []).find((n) => n.id === req.params.id);
      if (!target) return res.status(404).json({ error: 'ไม่พบหมายเหตุ' });
      const ctx = await noteBranchFor(req, res, target.branchId);
      if (!ctx) return;
      if (ctx.branchId !== target.branchId) return res.status(403).json({ error: 'ยกเลิกได้เฉพาะหมายเหตุของสาขาตัวเอง' });
      if (target.cancelledAt) return res.status(400).json({ error: 'หมายเหตุนี้ถูกยกเลิกไปแล้ว' });
      const by = cleanLine(req.body?.by, 60);
      if (by.length < 2) return res.status(400).json({ error: 'ต้องใส่ชื่อผู้ยกเลิก (อย่างน้อย 2 ตัวอักษร)' });
      target.cancelledBy = by; target.cancelledAt = new Date().toISOString(); target.cancelledAccount = ctx.sess.name;
      await saveRecord('tripNotes', target);
      res.json(target);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ===================== เลขบัญชีคนขับ (ใบปะสรุปยอดโอน) — เจ้าของเคาะ 25 พ.ย.69 =====================
  //   · ดู: ต้องล็อกอิน สาขาเห็นเฉพาะของตัวเอง (ไม่เชื่อ branchId จาก client) · HQ/admin ดูตามสาขาที่ขอ
  //   · แก้/นำเข้า: เฉพาะ HQ + admin · ทุกการแก้เก็บประวัติ (ใคร/เมื่อไหร่/เลขเดิม)
  //   · ห้ามเขียนเลขบัญชีลง log
  const bankCtx = async (req: any, res: any, askedBranch: string, write: boolean) => {
    const sess = getSession(req);
    if (!sess) { res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อน' }); return null; }
    const db = await getDb();
    const me = db.branches.find((b) => b.id === sess.branchId);
    if (!me || me.status !== 'active') { res.status(403).json({ error: 'บัญชีนี้ถูกปิดใช้งานแล้ว' }); return null; }
    const canEdit = !!(me.isHQ || me.canEditRates);
    if (write && !canEdit) { res.status(403).json({ error: 'แก้เลขบัญชีคนขับได้เฉพาะสำนักงานใหญ่ (HQ) หรือ admin' }); return null; }
    const branchId = canEdit || me.isSystemUser ? askedBranch : me.id; // บัญชีระบบเลือกดูสาขาได้ (แก้ไม่ได้)
    if (!branchId || !db.branches.some((b) => b.id === branchId)) { res.status(400).json({ error: 'ต้องระบุสาขา' }); return null; }
    return { db, sess, branchId, canEdit };
  };
  const bankNext = (cur: BankAccount | undefined, v: Vehicle, branchId: string, accountNo: string, note: string, by: string, sessName: string, via: 'manual' | 'import'): BankAccount => {
    const at = new Date().toISOString();
    const h = { at, by, account: sessName, oldAccountNo: cur?.accountNo || '', newAccountNo: accountNo, oldNote: cur?.note || '', newNote: note, driverName: v.driverName || '', via };
    return {
      id: cur?.id || bankAccountId(branchId, v.plateNo), branchId, plateNo: v.plateNo, accountNo, note,
      driverName: v.driverName || '', updatedAt: at, updatedBy: by, history: [...(cur?.history || []), h],
    };
  };
  // Firebase ยืนยันก่อน ค่อยแก้หน่วยความจำ -> ใบปะไม่มีวันใช้เลขที่ยังไม่ได้บันทึกจริง
  //   (โหมดไฟล์ local เขียนจาก cache จึงแก้ cache ก่อน ล้มแล้วคืนค่าเดิม)
  // Firebase ค้างเกิน 20 วิ -> ตอบ error ปล่อยคิว แต่ล็อกการเขียนเลขบัญชีไว้จนรู้ผลครั้งก่อน (กันเขียนทับกันจนประวัติหาย)
  let bankPending = false;
  const bankPersist = async (db: DatabaseState, recs: BankAccount[]) => {
    const ids = new Set(recs.map((r) => r.id));
    const put = () => { const live = peekCache() || db; live.bankAccounts = [...(live.bankAccounts || []).filter((a) => !ids.has(a.id)), ...recs]; };
    if (!usingFirebase()) {
      const before = db.bankAccounts;
      put();
      try { await saveRecords('bankAccounts', recs); } catch (e) { db.bankAccounts = before; throw e; }
      return;
    }
    bankPending = true;
    const write = saveRecords('bankAccounts', recs).then(put).finally(() => { bankPending = false; });
    write.catch(() => {}); // ผลที่มาหลังหมดเวลา ไม่ให้เป็น unhandled rejection
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('ฐานข้อมูลไม่ตอบใน 20 วินาที — ยังไม่ยืนยันว่าบันทึกแล้ว รอสักครู่แล้วโหลดหน้าใหม่เพื่อตรวจ')), 20000); });
    try { await Promise.race([write, timeout]); } finally { clearTimeout(timer); }
  };
  // เขียนทีละคำขอ — กัน 2 คนแก้พร้อมกันแล้วประวัติของคนแรกหาย
  let bankQueue: Promise<any> = Promise.resolve();
  const bankSerial = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = () => { if (bankPending) throw new Error('กำลังรอฐานข้อมูลยืนยันการบันทึกเลขบัญชีครั้งก่อน — ลองใหม่ภายหลัง'); return fn(); };
    const p = bankQueue.then(run, run);
    bankQueue = p.catch(() => {});
    return p;
  };
  const findBank = (db: DatabaseState, branchId: string, plateNo: string) =>
    (db.bankAccounts || []).find((a) => a.branchId === branchId && normPlate(a.plateNo) === normPlate(plateNo));

  app.get('/api/bank-accounts', async (req, res) => {
    try {
      const ctx = await bankCtx(req, res, String(req.query.branchId || ''), false);
      if (!ctx) return;
      res.set('Cache-Control', 'no-store');
      const accounts = (ctx.db.bankAccounts || []).filter((a) => a.branchId === ctx.branchId)
        .map((a) => (ctx.canEdit ? a : { ...a, history: [] })); // ประวัติเลขเก่า เห็นเฉพาะ HQ/admin
      res.json({ accounts, canEdit: ctx.canEdit });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  app.put('/api/bank-accounts', async (req, res) => {
    try {
      const ctx = await bankCtx(req, res, String(req.body?.branchId || ''), true);
      if (!ctx) return;
      const by = cleanLine(req.body?.by, 60), note = cleanLine(req.body?.note, 200);
      if (by.length < 2) return res.status(400).json({ error: 'ต้องใส่ชื่อผู้แก้ (อย่างน้อย 2 ตัวอักษร)' });
      const plateNo = String(req.body?.plateNo || '');
      if (!findVehicle(ctx.db.vehicles, ctx.branchId, plateNo)) return res.status(404).json({ error: 'ไม่พบทะเบียนนี้ในสาขา' });
      let digits = '';
      if (String(req.body?.accountNo ?? '').trim()) {
        const c = checkAccountNo(req.body.accountNo);
        if (c.ok === false) return res.status(400).json({ error: c.error });
        digits = c.digits;
      }
      const saved = await bankSerial(async () => {
        const v = findVehicle(ctx.db.vehicles, ctx.branchId, plateNo);
        const cur = findBank(ctx.db, ctx.branchId, plateNo);
        // ต้องตรงกับที่ผู้แก้เห็นในกล่อง — คนขับ/เลขเปลี่ยนไปแล้ว ห้ามยืนยันเลขเก่าให้คนใหม่
        if (!v || String(req.body?.seenDriver ?? '') !== (v.driverName || '') || bankDigits(req.body?.seenAccount) !== (cur?.accountNo || '')) return 'stale' as const;
        if (!cur && !digits) return null;
        const rec = bankNext(cur, v, ctx.branchId, digits, note, by, ctx.sess.name, 'manual');
        await bankPersist(ctx.db, [rec]);
        return rec;
      });
      if (saved === 'stale') return res.status(409).json({ error: 'คนขับหรือเลขบัญชีเปลี่ยนไปแล้วระหว่างแก้ — โหลดหน้าใหม่แล้วแก้อีกครั้ง' });
      if (!saved) return res.status(400).json({ error: 'ยังไม่มีเลขบัญชีให้ลบ' });
      res.json(saved);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  app.post('/api/bank-accounts/import', async (req, res) => {
    try {
      const ctx = await bankCtx(req, res, String(req.body?.branchId || ''), true);
      if (!ctx) return;
      const b64 = String(req.body?.fileBase64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!b64) return res.status(400).json({ error: 'ต้องแนบไฟล์ Excel' });
      let sheetRows: ReturnType<typeof parseBankSheets>;
      try { sheetRows = parseBankSheets(Buffer.from(b64, 'base64')); }
      catch { return res.status(422).json({ error: 'เปิดไฟล์ไม่ได้ — ต้องเป็นไฟล์ Excel (.xls/.xlsx)' }); }
      if (!sheetRows.length) return res.status(422).json({ error: 'ไม่พบตารางที่มีหัวคอลัมน์ "ทะเบียน" และ "เลขบัญชี" ในไฟล์' });
      const apply = req.body?.dryRun === false;
      const by = cleanLine(req.body?.by, 60);
      if (apply && by.length < 2) return res.status(400).json({ error: 'ต้องใส่ชื่อผู้นำเข้า (อย่างน้อย 2 ตัวอักษร)' });
      const result = await bankSerial(async () => {
        const plan = planBankImport(sheetRows, ctx.db.vehicles, ctx.db.bankAccounts || [], ctx.branchId);
        const todo = plan.blocked ? [] : plan.rows.filter((r) => r.status === 'new' || r.status === 'changed');
        // ลายเซ็นของสิ่งที่ผู้ใช้เห็นตอนตรวจ — มีคนแก้ระหว่างนั้น = ไม่ตรง = หยุด ให้ตรวจใหม่
        const expect = todo.map((r) => [normPlate(r.plate), bankDigits(r.oldAccount), r.digits, r.systemDriver, r.newNote].join('>')).join('|');
        if (!apply) return { ...plan, expect, saved: 0, stale: false };
        if (String(req.body?.expect ?? '') !== expect) return { ...plan, expect, saved: 0, stale: true };
        const recs = todo.map((r) => bankNext(findBank(ctx.db, ctx.branchId, r.plate), findVehicle(ctx.db.vehicles, ctx.branchId, r.plate)!, ctx.branchId, r.digits, r.newNote, by, ctx.sess.name, 'import'));
        if (recs.length) await bankPersist(ctx.db, recs);
        return { ...plan, expect, saved: recs.length, stale: false };
      });
      if (apply && result.blocked) return res.status(422).json({ error: result.blocked });
      if (result.stale) return res.status(409).json({ error: 'ข้อมูลเปลี่ยนไประหว่างตรวจ — กดนำเข้าใหม่อีกครั้ง' });
      res.set('Cache-Control', 'no-store');
      res.json({ rows: result.rows, blocked: result.blocked, skippedSheets: result.skippedSheets, saved: result.saved, expect: result.expect });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ===================== บวกค่าขนกลับ "อัตโนมัติ" (เจ้าของเลือกทาง 3 เมื่อ 24 ก.ย.69) =====================
  // บวกทุกใบที่หมายเหตุจัสทรานระบุค่าขนกลับ ตามตัวเลขในหมายเหตุ (ไม่ต้องกดยืนยัน)
  // ด่านกันเงินผิดที่ยังคงไว้ (ไม่ขัดกับที่เจ้าของเลือก — เป็นเรื่องกันจ่ายซ้ำ/จ่ายผิดรอบ ไม่ใช่การยืนยันยอด):
  //   · อ่านยอดไม่ได้เลย (amount = null) -> ข้าม ให้คนกด (ไม่มีตัวเลขจะบวก)
  //   · ใบนั้นมีค่าขนกลับแล้ว (ชื่อมี "ขนกลับ" + เลขใบตรง) -> ข้าม
  //   · รถคันเดียวกัน งวดเดียวกัน มีค่าขนกลับยอดเท่ากันอยู่แล้ว (แม้เลขใบต่าง) -> ข้าม
  //       = น่าจะเป็นรายการที่ทีมกรอกมือแล้วพิมพ์เลขใบผิด (เคสจริง 750.75 ใส่ JB0226015122 แทน JB0226015102)
  //   · รอบปิดแล้ว -> ข้าม
  async function autoAddReturnFee(db: DatabaseState, trip: TripDocument, remark: string): Promise<{ added?: DeductionEntry; skip?: string }> {
    const fee = parseReturnFee(remark);
    // หมายเหตุล่าสุด "ไม่รองรับ" ยอดเดิมแล้ว (ถูกลบ/ปฏิเสธ/อ่านไม่ได้/ขัดกันเอง) -> รายการที่ระบบเคยบวกเองต้องถอนออก (Codex P2)
    //   ถอนเฉพาะรายการอัตโนมัติ ในรอบที่ยังเปิด · รายการที่ทีมกรอกมือไม่แตะ
    const withdrawAuto = async (why: string) => {
      const dn = (trip.documentNo || '').trim();
      const auto = db.deductions.find((x) => x.branchId === trip.branchId && x.kind === 'income' && isReturnFeeLabel(x.label)
        && (x.docNo || '').trim() === dn && /บวกอัตโนมัติจากหมายเหตุจัสทราน/.test(x.note || ''));
      if (auto && db.cycles.find((c) => c.id === auto.cycleId)?.status !== 'closed') {
        db.deductions = db.deductions.filter((x) => x.id !== auto.id);
        await removeRecord('deductions', auto.id);
        console.log(`[return-fee:auto] ถอน ${dn} ${auto.amount} — ${why}`);
        return { skip: `${why} (ถอนค่าขนกลับอัตโนมัติ ${auto.amount} ออกแล้ว)` };
      }
      return { skip: why };
    };
    if (!fee) return withdrawAuto('ไม่มีค่าขนกลับในหมายเหตุ');
    if (fee.amount == null || !(fee.amount > 0)) return withdrawAuto('อ่านยอดจากหมายเหตุไม่ได้ ต้องกดบวกเอง');
    // ตัวเลขในหมายเหตุขัดกันเอง (เช่น "=395 750.75" หรือ จำนวน×ราคา ไม่เท่ากับยอดหลัง =) -> ไม่รู้ว่าตัวไหนคือ "ตามหมายเหตุ" ให้คนตัดสิน (Codex P1)
    if (fee.ambiguous) return withdrawAuto('ตัวเลขในหมายเหตุขัดกันเอง ต้องกดบวกเอง');
    if (fee.amount > 50000) return withdrawAuto(`ยอด ${fee.amount} มากผิดปกติ ต้องกดบวกเอง`);
    const cyc = db.cycles.find((c) => c.id === trip.cycleId);
    if (!cyc || cyc.status === 'closed') return { skip: 'รอบปิดแล้ว' };
    const docNo = (trip.documentNo || '').trim();
    const mine = db.deductions.filter((x) => x.branchId === trip.branchId && x.kind === 'income' && isReturnFeeLabel(x.label));
    const existing = mine.find((x) => (x.docNo || '').trim() === docNo);
    if (existing) {
      // รายการที่ "ระบบบวกเอง" ต้องตามใบ/หมายเหตุล่าสุดเสมอ (ทับใบเดิมแล้วย้ายงวด/ทะเบียน หรือทีมแก้ยอดในหมายเหตุ) (Codex P2)
      //   รายการที่ทีมกรอกมือ = ไม่แตะ · รอบเดิมของรายการปิดแล้ว = ไม่แตะ (เงินที่ปิดงวดแล้ว)
      const isAuto = /บวกอัตโนมัติจากหมายเหตุจัสทราน/.test(existing.note || '');
      const oldCyc = db.cycles.find((c) => c.id === existing.cycleId);
      const changed = existing.cycleId !== trip.cycleId || normPlate(existing.plateNo) !== normPlate(trip.plateNo) || Math.abs(Number(existing.amount) - fee.amount) >= 0.005;
      if (isAuto && changed && oldCyc?.status !== 'closed') {
        existing.cycleId = trip.cycleId; existing.plateNo = trip.plateNo; existing.amount = fee.amount;
        existing.note = `${fee.text} (บวกอัตโนมัติจากหมายเหตุจัสทราน)`;
        await saveRecord('deductions', existing);
        console.log(`[return-fee:auto] อัปเดต ${trip.documentNo} ${trip.plateNo} = ${fee.amount}`);
        return { added: existing };
      }
      return { skip: 'บวกแล้ว' };
    }
    // เฉพาะรายการที่เลขใบ "ไม่ตรงกับใบจริงใบไหนเลย" (น่าจะพิมพ์ผิด) — ถ้าเลขตรงกับใบอื่นที่มีจริง = ค่าขนกลับของใบนั้น ไม่ใช่ของใบนี้ (Codex P2)
    const realDocs = new Set(db.tripDocuments.filter((t) => t.branchId === trip.branchId).map((t) => (t.documentNo || '').trim()));
    const sameAmt = mine.find((x) => x.cycleId === trip.cycleId && normPlate(x.plateNo) === normPlate(trip.plateNo) && Math.abs(Number(x.amount) - fee.amount!) < 0.005
      && !realDocs.has((x.docNo || '').trim()));
    if (sameAmt) return { skip: `รถคันนี้มีค่าขนกลับ ${fee.amount} ในงวดนี้แล้ว (เลขใบ ${sameAmt.docNo || '-'}) — ไม่บวกซ้ำ` };
    let cat = db.moneyCategories.find((c) => c.branchId === trip.branchId && c.kind === 'income' && c.name === RETURN_FEE_LABEL)
      || db.moneyCategories.find((c) => c.branchId === trip.branchId && c.kind === 'income' && c.status === 'active' && isReturnFeeLabel(c.name));
    if (!cat) {
      cat = { id: generateId('cat'), branchId: trip.branchId, name: RETURN_FEE_LABEL, kind: 'income', status: 'active', builtin: true };
      db.moneyCategories.push(cat);
      await saveRecord('moneyCategories', cat);
    } else if (cat.status !== 'active') { cat.status = 'active'; await saveRecord('moneyCategories', cat); }
    const entry: DeductionEntry = {
      id: generateId('ded'), branchId: trip.branchId, cycleId: trip.cycleId, plateNo: trip.plateNo, categoryId: cat.id, kind: 'income',
      label: cat.name, amount: fee.amount, docNo: trip.documentNo, note: `${fee.text} (บวกอัตโนมัติจากหมายเหตุจัสทราน)`,
    };
    db.deductions.push(entry);
    await saveRecord('deductions', entry);
    console.log(`[return-fee:auto] ${trip.branchId} ${trip.documentNo} ${trip.plateNo} +${fee.amount}`);
    return { added: entry };
  }
  // หาใบจัสทรานที่ตรงกับใบที่บันทึก: เลขใบตรงตัวก่อน ไม่งั้นใช้เลขใบรับ (กรณีคนแก้เลขใบตอนตรวจ) ต้องชี้ใบเดียว
  function jastranDocForTrip(docs: any[], trip: TripDocument): any | null {
    const dn = (trip.documentNo || '').trim();
    const exact = docs.find((d) => String(d?.documentNo || '').trim() === dn);
    if (exact) return exact;
    const mineRcp = new Set((trip.receipts || []).map((r) => String(r.receiptNo || '').trim()).filter(Boolean));
    const hits = docs.filter((d) => (d?.receipts || []).some((r: any) => mineRcp.has(String(r?.receiptNo || '').trim())));
    return hits.length === 1 ? hits[0] : null;
  }

  // ===================== 🔄 ปรับใบที่บันทึกแล้วตามจัสทราน (r49, 12 ธ.ค.69) =====================
  // เจ้าของสั่ง: จัสทรานแก้จำนวน -> ยอดสินค้าและยอดเงินในระบบต้องปรับตาม (กฎหาร 3 และช่องกรอกกล่องคงเดิม)
  // หลัก: ปรับเองเฉพาะใบที่ "ต่างเพราะจำนวนล้วน ๆ" ใบที่มีเรื่องอื่นปน ให้คนตรวจ (status: review)
  //   ใช้ตัวเดียวกันทั้ง ตอน agent ส่งข้อมูล / หน้าดูผลก่อนเปิด / ปุ่มปรับทั้งหมด -> ตัวเลขที่เห็นก่อนกด = ที่บันทึกจริง

  // ฟิลด์ของการปรับตามจัสทราน ที่ต้องติดไปกับใบเสมอเมื่อคำนวณใหม่ (ไม่งั้นประวัติ/การพักไว้หาย)
  const syncMeta = (t: TripDocument) => ({
    ...(t.syncLog ? { syncLog: t.syncLog } : {}), ...(t.syncPrev ? { syncPrev: t.syncPrev } : {}), ...(t.syncHold ? { syncHold: true } : {}),
    ...(t.jastranSeen ? { jastranSeen: t.jastranSeen } : {}),
    ...(t.jastranPlateSeen != null ? { jastranPlateSeen: t.jastranPlateSeen } : {}),
  });
  // คำนวณใบที่บันทึกแล้วใหม่ (ใช้ใบรับชุดเดิม หรือชุดที่ส่งมา) — ชุดฟิลด์เดียวกับ recalculate
  const recomputeSaved = (db: DatabaseState, cycle: BillingCycle, t: TripDocument, receipts?: ExtractedTripDocument['receipts']): TripDocument => {
    const extracted: ExtractedTripDocument = {
      documentNo: t.documentNo, documentDate: t.documentDate, plateNo: t.plateNo,
      provinceRaw: t.provinceRaw, districtRaw: t.districtRaw,
      rateChoice: t.rateChoiceLocked ?? undefined, docNote: t.docNote,
      receipts: receipts || (t.receipts || []).map(savedToExtracted),
    };
    const out = recomputeTrip(db, cycle, extracted, t.fileName, t.branchId);
    return { ...out, id: t.id, isVerified: t.isVerified, createdAt: t.createdAt, ...syncMeta(t) };
  };
  // ราคาของใบนี้ล็อกไว้กับงวดครบไหม (เกณฑ์เดียวกับด่านกันราคาผิดยุคใน recalculate) — งวดปัจจุบันไม่ต้องตรวจ
  const ratesNotLocked = (db: DatabaseState, cycle: BillingCycle, t: TripDocument): boolean => {
    const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10); // เวลาไทย
    if (cycle.startDate <= today && today <= cycle.endDate) return false;
    const locked = new Set(db.rateOverrides.filter((o) => o.cycleId === cycle.id && o.branchId === t.branchId).map((o) => o.rateMasterId));
    const v = db.vehicles.find((x) => x.branchId === t.branchId && normPlate(x.plateNo) === normPlate(t.plateNo) && x.status === 'active');
    const rates = db.rateMasters.filter((r) => r.branchId === t.branchId && (!r.rateGroup || r.rateGroup === (v?.rateGroup || '')));
    return (t.receipts || []).some((r) => {
      const m = matchRate({ provinceRaw: r.provinceRaw || t.provinceRaw || '', districtRaw: r.districtRaw || t.districtRaw || '', refDate: t.documentDate }, rates, undefined, 'normal');
      if ((r.flatPrice != null && !m.flat) || (r.piecePrice != null && !m.piece)) return true;
      return [m.flat, m.piece].some((hit) => !!hit && !locked.has(hit.rateMasterId));
    });
  };

  const jastranSig = (jd: any) => createHash('sha1').update(jastranSigText(jd)).digest('hex').slice(0, 16);
  // เทียบ+รวมจำนวนของ 1 ใบ (ยังไม่คิดเงิน)
  function mergeTrip(db: DatabaseState, t: TripDocument, jd: any) {
    // จุดที่สาขาไม่มีราคาจังหวัดนั้น = บิลซ้ำ ห้ามเติมกลับ (เกณฑ์เดียวกับด่านบันทึก)
    //   สร้างตัวตรวจเมื่อมีจุดใหม่เท่านั้น (หน้าดึงจัสทรานเรียกทุกใบของวัน)
    let check: ((r: any) => boolean) | null = null;
    const makeCheck = () => {
      const rates = db.rateMasters.filter((r) => r.status === 'active' && r.branchId === t.branchId);
      const group = db.vehicles.find((v) => v.branchId === t.branchId && v.status === 'active' && normPlate(v.plateNo) === normPlate(t.plateNo))?.rateGroup || '';
      const provs = new Set(rates.filter((r) => r.provinceName).map((r) => String(r.provinceName).trim()));
      const shorts = new Set(rates.filter((r) => r.provinceShort).map((r) => String(r.provinceShort).trim()));
      const ovs = (db.destinationOverrides || []).filter((o) => o.branchId === t.branchId);
      const isBack = makeCollectBackCheck(rates.filter((r) => !r.rateGroup || r.rateGroup === group), {
        refDate: t.documentDate, collectBackHalfPiece: db.branches.find((b) => b.id === t.branchId)?.collectBackHalfPiece,
      });
      return (r: any) => suspectDupReceipts(
        [{ ...r, totalQty: undefined, provinceRaw: realProvinceOf({ provinceRaw: r?.provinceRaw || t.provinceRaw, receipts: [r] }, ovs) }],
        provs, shorts, undefined, isBack).length > 0;
    };
    const isSuspect = (r: any) => (check ||= makeCheck())(r);

    return mergeFromJastran(t, jd, isSuspect);
  }

  type SyncEval = {
    trip: TripDocument; next: TripDocument; diff: NonNullable<ReturnType<typeof mergeFromJastran>['diff']>;
    receipts: ExtractedTripDocument['receipts']; retypeBox: string[]; seen: NonNullable<TripDocument['jastranSeen']>;
    // auto = ปรับเองได้ · review = ให้คนตรวจ · closed = รอบปิด · team = จัสทรานไม่ได้แก้ ทีมแก้ในระบบเอง (ไม่แตะ ไม่เตือน)
    status: 'auto' | 'review' | 'closed' | 'team'; reason: string;
  };
  // เทียบ 1 ใบ -> null = ตรงกับจัสทรานแล้ว (หรือไม่มีข้อมูลพอจะตัดสิน)
  function evalJastranSync(db: DatabaseState, t: TripDocument, jd: any): SyncEval | null {
    const cycle = db.cycles.find((c) => c.id === t.cycleId);
    if (!cycle || !jd) return null;
    const m = mergeTrip(db, t, jd);
    if (!m.diff) return null;
    const sig = jastranSig(jd);
    const next = recomputeSaved(db, cycle, t, m.receipts);
    const base = recomputeSaved(db, cycle, t);   // ใบเดิม คำนวณด้วยราคาตอนนี้ -> ต้องได้เท่าที่บันทึกไว้
    let status: SyncEval['status'] = 'auto', reason = '';
    const review = (msg: string) => { if (status === 'auto') { status = 'review'; reason = msg; } };
    if (cycle.status === 'closed') { status = 'closed'; reason = `รอบ "${cycle.name}" ปิดแล้ว — ไม่ปรับยอดย้อนหลัง`; }
    if (t.syncHold) review('มีคนกดย้อนกลับไว้ — รอตัดสินใจ');
    if (status === 'auto' && t.jastranSeen?.sig === sig) { status = 'team'; reason = 'ทีมแก้ในระบบเอง จัสทรานไม่ได้แก้เพิ่ม — คงตามที่ทีมบันทึก'; }
    if (t.jastranSeen?.edited) review('ใบนี้ทีมแก้ข้อมูลเองตอนบันทึก — ตรวจก่อนใช้เลขจัสทราน');
    if (isNotDelivered(jd)) review('จัสทรานเปลี่ยนสถานะเป็นยังไม่ส่งเสร็จ');
    if (!(m.diff.nowQty > 0)) review('จัสทรานไม่มีสินค้าเหลือในใบนี้ — อาจถูกยกเลิก/ย้ายใบ');
    if (m.destMoved.length) review(`ปลายทางไม่ตรงกับจัสทราน: ${m.destMoved.slice(0, 3).join(', ')} — แก้ปลายทางให้ถูกก่อนบันทึก`);
    const box = next.receipts.filter((r) => r.requiresManualBox && !((r.manualBoxQty ?? 0) > 0));
    if (box.length) review(`ต้องกรอกจำนวนกล่องใหม่: ${box.map((r) => r.receiptNo).slice(0, 3).join(', ')}`);
    // คำเตือนที่ "ใบเดิมไม่มี" (ไม่เจอราคา / ต่ำกว่าขั้นต่ำ / ไม่เจอกฎ ฯลฯ) -> ให้คนดูก่อน
    const newWarn = next.warnings.find((w) => !base.warnings.includes(w));
    // ต่ำกว่าขั้นต่ำ: ทีมมักเติมยอดให้ถึงขั้นต่ำเองตอนตรวจ (เคสจริง JB0826051322: 37 → 190) ห้ามดึงกลับเอง
    if (newWarn) review(/ต่ำกว่าขั้นต่ำ/.test(newWarn) ? `จัสทรานมี ${m.diff.nowQty} ต่ำกว่าขั้นต่ำของสาขา — ดูว่าทีมเติมให้ถึงขั้นต่ำไว้ หรือจัสทรานลดจริง` : newWarn);
    if (!(next.tripAmount > 0)) review('คำนวณแล้วค่าเที่ยวเป็น 0 — ตรวจราคาก่อน');
    const clash = next.warnings.find(isConflictWarning);
    if (clash) review(clash); // ราคาชนกัน: ใบเดิมอาจมีคำเตือนนี้อยู่แล้ว จึงไม่ติดเงื่อนไข newWarn
    // ใบที่บันทึกก่อน r49 (หรือตอนบันทึกยังไม่มีไฟล์จัสทราน): ไม่รู้ว่าที่ต่างเพราะจัสทรานแก้ หรือทีมแก้เอง -> ไม่เดา
    if (!t.jastranSeen) review('ใบเก่า ไม่มีข้อมูลจัสทรานตอนบันทึก — แยกไม่ได้ว่าใครแก้ ตรวจแล้วกดอัปเดต');
    if (Math.abs(base.tripAmount - t.tripAmount) > 0.05) review(`ราคาของใบนี้เปลี่ยนจากตอนบันทึก (${t.tripAmount} → ${base.tripAmount}) — ต่างมากกว่าแค่จำนวน`);
    // ตรวจทั้งใบเดิมและใบใหม่ (จุดที่เพิ่งเพิ่มอาจใช้ราคาที่ยังไม่ล็อก)
    if (ratesNotLocked(db, cycle, t) || ratesNotLocked(db, cycle, next)) review('ราคาของงวดนี้ยังไม่ล็อกครบ — ปรับเองอาจได้ราคาผิดงวด');
    // เปลี่ยนเกิน 2 เท่า/หายเกินครึ่ง = อาจคีย์ผิดหลัก ให้คนกดยืนยัน (เคสจริง JB0226014423: 270 → 810 ชิ้น ฿+4,050)
    const { savedQty: q0, nowQty: q1 } = m.diff;
    if (q0 > 0 && (q1 > q0 * 2 || q1 < q0 / 2)) review(`จำนวนเปลี่ยนมากผิดปกติ (${q0} → ${q1}) — ตรวจกับจัสทรานก่อนกดอัปเดต`);
    return { trip: t, next, diff: m.diff, receipts: m.receipts, retypeBox: m.retypeBox, seen: { no: String(jd.documentNo || '').trim(), sig, edited: false }, status, reason };
  }
  // ใบนี้อยู่ในขอบเขต "ปรับอัตโนมัติ" ของสาขาไหม
  const inSyncScope = (db: DatabaseState, t: TripDocument, from?: string) => {
    const f = from ?? db.branches.find((b) => b.id === t.branchId)?.jastranSyncFrom ?? '';
    return isYmd(f) && isYmd(t.documentDate) && t.documentDate >= f;
  };
  // เขียนใบที่ปรับแล้ว + จดประวัติ — เขียนไม่สำเร็จ = คืนค่าเดิมในหน่วยความจำ (กันหน้าจอกับฐานข้อมูลไม่ตรงกัน)
  async function applyJastranSync(db: DatabaseState, evals: SyncEval[], by: string): Promise<TripDocument[]> {
    const at = new Date().toISOString();
    const done = evals.map((e) => {
      const out: TripDocument = {
        ...e.next,
        syncLog: [...(e.trip.syncLog || []), {
          at, by, fromQty: e.diff.savedQty, toQty: e.diff.nowQty, fromAmount: e.trip.tripAmount, toAmount: e.next.tripAmount,
        }].slice(-20),
        syncPrev: (({ syncPrev: _p, syncLog: _l, ...prev }) => prev)(e.trip),
        jastranSeen: e.seen,
      };
      delete out.syncHold;
      return out;
    });
    if (!done.length) return [];
    const old = new Map(evals.map((e) => [e.trip.id, e.trip]));
    const byId = new Map(done.map((x) => [x.id, x]));
    db.tripDocuments = db.tripDocuments.map((x) => byId.get(x.id) || x);
    try { await saveRecords('tripDocuments', done); }
    catch (err) { db.tripDocuments = db.tripDocuments.map((x) => (byId.get(x.id) === x ? old.get(x.id)! : x)); throw err; }
    for (const x of done) { const l = x.syncLog![x.syncLog!.length - 1]; console.log(`[jastran-sync] ${x.branchId} ${x.documentNo} ${l.fromQty}->${l.toQty} ชิ้น ฿${l.fromAmount}->฿${l.toAmount} (${by})`); }
    return done;
  }

  // ===================== 🚚 ทะเบียนตามจัสทราน (r52, 23 ธ.ค.69) =====================
  // เจ้าของเคาะ: "ให้แก้ไขในระบบอัตโนมัติ เลย ยึดทะเบียนที่จัสทรานอัพเดท ล่าสุด"
  //   เคสจริง JB0326110487: บันทึก 8 ธ.ค. ผฉ-3101 -> จัสทรานเปลี่ยนเป็น ผฉ-302 วันที่ 15 ธ.ค. -> ฿1,598 ค้างคันเดิม
  //   (เดิมการปรับตามจัสทรานดูแค่จำนวน ไม่ดูทะเบียนเลย)
  // ปรับเองเมื่อ "ยอดเงินไม่เปลี่ยนแน่นอน" = รถใหม่อยู่สาขาเดียวกัน + กลุ่มราคาเดียวกัน (ทะเบียนมีผลกับเงินผ่านกลุ่มราคาเท่านั้น — recomputeTrip)
  //   ไม่งั้นให้คนตรวจ (รถไม่อยู่ในสาขา / กลุ่มราคาต่าง = เงินเปลี่ยน)
  // ทีมแก้ทะเบียนเองตอนบันทึก แล้วจัสทรานยังเป็นค่าเดิม (jastranPlateSeen) = ทีมตั้งใจ -> คงไว้
  type PlateEval = {
    trip: TripDocument; from: string; to: string; jastranPlate: string; vehicle: Vehicle | null;
    moved: DeductionEntry[];   // รายได้/รายการหักที่ผูกเลขใบนี้ + ทะเบียนเดิม -> ย้ายตามไปคันใหม่
    newAmount: number | null;   // ค่าเที่ยวถ้าใช้รถคันใหม่ (เฉพาะกลุ่มราคาต่าง — ไว้โชว์ให้คนตรวจ)
    status: 'auto' | 'review' | 'closed'; reason: string;
  };
  const activeVehicleOf = (db: DatabaseState, branchId: string, plate: string) =>
    db.vehicles.find((v) => v.branchId === branchId && v.status === 'active' && normPlate(v.plateNo) === normPlate(plate)) || null;
  function evalPlateSync(db: DatabaseState, t: TripDocument, jd: any): PlateEval | null {
    if (!jd || jd._docCancelled === true) return null;          // ใบยกเลิกในจัสทราน มีแถบเตือนแยกแล้ว
    const jp = String(jd.plateNo || '').trim();
    if (!normPlate(jp) || normPlate(jp) === normPlate(t.plateNo)) return null;
    if (t.jastranPlateSeen != null && normPlate(t.jastranPlateSeen) === normPlate(jp)) return null;   // จัสทรานไม่ได้เปลี่ยน ทีมตั้งใจบันทึกต่าง
    const cycle = db.cycles.find((c) => c.id === t.cycleId);
    if (!cycle) return null;
    const v = activeVehicleOf(db, t.branchId, jp);
    const docNo = (t.documentNo || '').trim();
    const moved = docNo ? db.deductions.filter((d) => !d.planId && d.branchId === t.branchId && d.cycleId === t.cycleId
      && (d.docNo || '').trim() === docNo && normPlate(d.plateNo) === normPlate(t.plateNo)) : [];
    const base = { trip: t, from: t.plateNo, to: v?.plateNo || jp, jastranPlate: jp, vehicle: v, moved, newAmount: null as number | null };
    if (cycle.status === 'closed') return { ...base, status: 'closed', reason: `รอบ "${cycle.name}" ปิดแล้ว — ไม่แก้ย้อนหลัง` };
    if (!v) return { ...base, status: 'review', reason: `ทะเบียน ${jp} ไม่มีในรถของสาขานี้ — ถามทีมว่าคันไหนวิ่งจริง หรือเพิ่มรถที่หน้า "รถ & คนขับ"` };
    const g0 = activeVehicleOf(db, t.branchId, t.plateNo)?.rateGroup || '';
    const g1 = v.rateGroup || '';
    if (g0 !== g1) {
      const next = recomputeSaved(db, cycle, { ...t, plateNo: v.plateNo });
      return { ...base, newAmount: next.tripAmount, status: 'review', reason: `กลุ่มราคาต่างกัน (${g0 || 'ไม่ระบุ'} → ${g1 || 'ไม่ระบุ'}) ค่าเที่ยวอาจเปลี่ยน — กด "อัปเดตใบนี้" ตรวจแล้ว "ทับใบเดิม"` };
    }
    // ใบก่อนวันเริ่มปรับอัตโนมัติของสาขา (ขอบเขตเดียวกับปรับจำนวน r49) = งวดที่อาจโอนเงินไปแล้ว
    //   ย้ายเงินข้ามคนขับย้อนหลังเองไม่ได้ (กฎเจ้าของ 16 ธ.ค.69 "ห้ามแตะยอดงวดเก่า") -> ให้คนตรวจ
    if (!inSyncScope(db, t)) {
      const f = db.branches.find((b) => b.id === t.branchId)?.jastranSyncFrom;
      return { ...base, status: 'review', reason: `ใบลงวันที่ก่อนวันเริ่มปรับอัตโนมัติของสาขา (${f ? f : 'ยังไม่เปิด'}) — งวดนี้อาจโอนเงินไปแล้ว ตรวจก่อนแล้วกด "อัปเดตใบนี้" → "ทับใบเดิม"` };
    }
    return { ...base, status: 'auto', reason: '' };
  }
  // แก้ในหน่วยความจำทั้งหมดก่อน await แรก (แพทเทิร์นเดียวกับ applyJastranSync) — ระหว่างรอเขียน คำขออื่น (ทับใบ/ลบ/ปรับจำนวน)
  //   เห็นข้อมูลชุดใหม่แล้ว จึงไม่มีการเอาใบเก่ากลับมาเขียนทับ (รีวิว r52)
  // เขียน: รายการหัก/รายได้ก่อน แล้วค่อยใบ — ใบล้มตอนเขียน รอบดึงถัดไปทำต่อเองได้ (รายการที่ย้ายแล้วอยู่ทะเบียนใหม่ ไม่ย้ายซ้ำ)
  //   กลับกัน (ใบสำเร็จ รายการล้ม) จะค้างถาวร เพราะรอบหน้าใบตรงจัสทรานแล้ว ไม่มีใครย้ายรายการให้
  async function applyPlateSync(db: DatabaseState, evals: PlateEval[], by: string): Promise<TripDocument[]> {
    const at = new Date().toISOString();
    // ใช้ใบปัจจุบันใน db เท่านั้น — ใบถูกแก้ระหว่างเทียบ (ไม่ใช่ object เดิม) = ข้าม รอบหน้าค่อยเทียบใหม่
    const ok = evals.filter((e) => e.status === 'auto' && e.vehicle && db.tripDocuments.find((x) => x.id === e.trip.id) === e.trip
      && e.moved.every((d) => db.deductions.find((x) => x.id === d.id) === d));
    if (!ok.length) return [];
    const trips: TripDocument[] = ok.map((e) => ({
      ...e.trip, plateNo: e.vehicle!.plateNo, driverName: e.vehicle!.driverName || '', jastranPlateSeen: e.jastranPlate,
      syncLog: [...(e.trip.syncLog || []), {
        at, by, fromQty: e.trip.totalQty, toQty: e.trip.totalQty, fromAmount: e.trip.tripAmount, toAmount: e.trip.tripAmount,
        fromPlate: e.from, toPlate: e.vehicle!.plateNo, note: `เปลี่ยนทะเบียนตามจัสทราน ${e.from} → ${e.vehicle!.plateNo}`,
      }].slice(-20),
    }));
    const deds: DeductionEntry[] = ok.flatMap((e) => e.moved.map((d) => ({ ...d, plateNo: e.vehicle!.plateNo })));
    const oldDed = new Map(ok.flatMap((e) => e.moved).map((d) => [d.id, d]));
    const dById = new Map(deds.map((d) => [d.id, d]));
    const oldTrips = new Map(ok.map((e) => [e.trip.id, e.trip]));
    const tById = new Map(trips.map((x) => [x.id, x]));
    if (deds.length) db.deductions = db.deductions.map((d) => dById.get(d.id) || d);
    db.tripDocuments = db.tripDocuments.map((x) => tById.get(x.id) || x);
    // คืนค่าเฉพาะแถวที่เราเปลี่ยน และยังเป็นของเราอยู่ (ไม่ทับสิ่งที่คำขออื่นเพิ่ง/กำลังเขียน)
    const undoTrips = () => { db.tripDocuments = db.tripDocuments.map((x) => (tById.get(x.id) === x ? oldTrips.get(x.id)! : x)); };
    const undoDeds = () => { db.deductions = db.deductions.map((d) => (dById.get(d.id) === d ? oldDed.get(d.id)! : d)); };
    if (deds.length) {
      try { await saveRecords('deductions', deds); } catch (err) { undoDeds(); undoTrips(); throw err; }
    }
    // ระหว่างรอเขียนรายการหัก คำขออื่น (เช่น "ทับใบเดิม") อาจแทนใบในหน่วยความจำ+เขียนลง Firebase ไปแล้ว
    //   -> เขียนเฉพาะใบที่ยังเป็นของเรา ไม่งั้นใบชุดเก่าของเราไปทับของใหม่ใน Firebase (Codex r52 P1)
    const still = trips.filter((x) => db.tripDocuments.find((y) => y.id === x.id) === x);
    if (still.length) {
      try { await saveRecords('tripDocuments', still); }
      catch (err) { undoTrips(); throw err; }   // รายการหักย้ายไปแล้ว (เขียนสำเร็จ) -> รอบหน้าย้ายใบตามได้เอง
    }
    const stillIds = new Set(still.map((x) => x.id));
    // ใบที่ถูกข้าม: รายการผูกใบย้ายไปคันใหม่แล้ว -> ถ้าใบตอนนี้ไม่ได้อยู่คันใหม่ ต้องพารายการกลับ (ไม่งั้นใบกับรายการอยู่คนละคัน — Codex r52 รอบ 2)
    //   ("ทับใบเดิม" ที่แทรกเข้ามาย้ายรายการเองแล้ว = object ไม่ใช่ของเรา ไม่แตะ)
    const back: DeductionEntry[] = [];
    for (const e of ok.filter((x) => !stillIds.has(x.trip.id))) {
      const cur = db.tripDocuments.find((y) => y.id === e.trip.id);
      if (!cur || normPlate(cur.plateNo) !== normPlate(e.vehicle!.plateNo)) {
        for (const d of e.moved) if (db.deductions.find((x) => x.id === d.id) === dById.get(d.id)) back.push(d);
      }
      console.log(`[plate-sync] ${e.trip.documentNo} ถูกแก้ระหว่างบันทึก — ข้ามใบนี้ (ใช้ชุดที่คำขออื่นเพิ่งบันทึก)${back.length ? ` คืนรายการผูกใบ ${back.length}` : ''}`);
    }
    if (back.length) {
      const bId = new Map(back.map((d) => [d.id, d]));
      db.deductions = db.deductions.map((d) => (bId.has(d.id) && dById.get(d.id) === d ? bId.get(d.id)! : d));
      try { await saveRecords('deductions', back); } catch (err: any) { console.error('[plate-sync] คืนรายการผูกใบไม่สำเร็จ (ต้องตรวจ):', back.map((d) => d.id).join(','), err.message); }
    }
    for (const e of ok.filter((x) => stillIds.has(x.trip.id))) console.log(`[plate-sync] ${e.trip.branchId} ${e.trip.documentNo} ${e.from} -> ${e.vehicle!.plateNo} ฿${e.trip.tripAmount} (ย้ายรายการผูกใบ ${e.moved.length}) (${by})`);
    return still;
  }
  // จำนวนปรับเองได้ แต่ทะเบียนของใบเดียวกันต้องให้คนตรวจ -> ทั้งใบรอคนตรวจ (หน้าจอบอก "ต้องตรวจ" ต้องตรงกับที่ระบบทำจริง)
  const holdIfPlateReview = (db: DatabaseState, e: SyncEval, jd: any, p?: PlateEval | null) => {
    const pe = p === undefined ? evalPlateSync(db, e.trip, jd) : p;
    if (e.status === 'auto' && pe?.status === 'review') { e.status = 'review'; e.reason = pe.reason; }
  };
  const plateRow = (db: DatabaseState, e: PlateEval) => ({
    docNo: e.trip.documentNo, date: e.trip.documentDate, from: e.from, to: e.to,
    cycleId: e.trip.cycleId, cycleName: db.cycles.find((c) => c.id === e.trip.cycleId)?.name || '',
    amount: e.trip.tripAmount, newAmount: e.newAmount ?? e.trip.tripAmount, moved: e.moved.length, status: e.status, reason: e.reason,
  });
  // หาใบจัสทรานของใบที่บันทึก สำหรับ "แก้ยอดเงิน" — ต้องเลขใบตรงเท่านั้น (เลขที่บันทึก หรือเลขต้นทางที่จำไว้ตอนบันทึก)
  //   ห้ามเดาจากใบรับ (ต่างจาก jastranDocForTrip): จัสทรานยกเลิกใบ A แล้วย้ายของไปใบ B ทะเบียนเดียวกัน
  //   ถ้าจับ A กับ B ได้ ใบ A จะถูกเขียนเป็นของใบ B = จ่ายซ้ำ (เคสจริง JB0226014470 -> JB0226014484)
  const syncDocFor = (docs: any[], t: TripDocument) => {
    const no = t.jastranSeen?.no || (t.documentNo || '').trim();
    return (no && docs.find((d) => String(d?.documentNo || '').trim() === no)) || null;
  };
  // วันของไฟล์จัสทรานที่ต้องเปิดหาใบนี้ (วันที่ดึงมา ก่อน แล้วค่อยวันที่ในใบ)
  const srcDatesOf = (t: TripDocument) => [...new Set([(/^จัสทราน (\d{4}-\d{2}-\d{2})$/.exec(String(t.fileName || '')) || [])[1], t.documentDate].filter((d) => isYmd(d)))] as string[];

  // รายการใบที่ไม่ตรงกับจัสทราน ของสาขาหนึ่ง ตั้งแต่วันที่ระบุ (อ่านอย่างเดียว)
  async function collectJastranSync(branchId: string, from: string) {
    const db0 = await getDb();
    const want = (d: DatabaseState) => d.tripDocuments.filter((t) => t.branchId === branchId && inSyncScope(d, t, from));
    const dates = [...new Set(want(db0).flatMap(srcDatesOf))];
    const days = new Map<string, any[]>();
    const dayAt = new Map<string, string>();
    for (const dt of dates) { const d = await readDay(dt); days.set(dt, d.docs); dayAt.set(dt, d.receivedAt); }
    // r50: ใบที่หาไม่เจอในวันของตัวเอง -> อาจถูกจัสทรานย้ายวัน หาในวันอื่น (เกณฑ์เดียวกับหน้าดึงจัสทราน)
    const findIn = (t: TripDocument) => { for (const dt of srcDatesOf(t)) { const jd = syncDocFor(days.get(dt) || [], t); if (jd) return jd; } return null; };
    const lostBy = new Map<string, string[]>();   // วันต้นทาง -> เลขใบที่หาไม่เจอ
    for (const t of want(db0)) {
      const src = srcDatesOf(t)[0];
      if (src && !findIn(t)) lostBy.set(src, [...(lostBy.get(src) || []), t.jastranSeen?.no || (t.documentNo || '').trim()]);
    }
    const movedDoc = new Map<string, any>();   // `${วันต้นทาง}|${เลขใบ}` -> ใบในวันใหม่
    for (const [src, nos] of lostBy) for (const [no, h] of await findDocsOnOtherDays(src, nos, dayAt.get(src) || '')) movedDoc.set(`${src}|${no}`, h.doc);
    const db = await getDb();   // อ่านใหม่หลังเปิดไฟล์ครบ -> จากนี้ไม่มี await จนกว่าจะเขียน
    const items: SyncEval[] = []; const plates: PlateEval[] = []; let checked = 0, noSource = 0;
    for (const t of want(db)) {
      const src0 = srcDatesOf(t)[0];   // ไม่มีวันต้นทาง = ไม่ได้ค้นวันอื่น (Codex P2)
      const jd: any = findIn(t) || (src0 ? movedDoc.get(`${src0}|${t.jastranSeen?.no || (t.documentNo || '').trim()}`) : null) || null;
      if (!jd) { noSource++; continue; }
      checked++;
      const e = evalJastranSync(db, t, jd);
      const p = evalPlateSync(db, t, jd);   // r52 ทะเบียนเปลี่ยน (แยกจากจำนวน)
      if (e) { holdIfPlateReview(db, e, jd, p); items.push(e); }
      if (p) plates.push(p);
    }
    return { db, items, plates, checked, noSource };
  }
  const syncRow = (db: DatabaseState, e: SyncEval) => ({
    docNo: e.trip.documentNo, date: e.trip.documentDate, plate: e.trip.plateNo,
    cycleId: e.trip.cycleId, cycleName: db.cycles.find((c) => c.id === e.trip.cycleId)?.name || '',
    // ยังไม่รู้จำนวนกล่อง = ยังไม่รู้ยอดใหม่ -> ไม่โชว์ตัวเลขที่คิดจากกล่อง 0 (จะดูเหมือนเงินลด ทั้งที่ยังไม่ครบ)
    ...e.diff, oldAmount: e.trip.tripAmount, ...(e.next.receipts.some((r) => r.requiresManualBox && !((r.manualBoxQty ?? 0) > 0))
      ? { needBox: true, newAmount: e.trip.tripAmount, delta: 0 }
      : { needBox: false, newAmount: e.next.tripAmount, delta: round2(e.next.tripAmount - e.trip.tripAmount) }),
    status: e.status, reason: e.reason,
  });

  // ดูผลก่อนเปิดใช้ / ดูใบที่ยังไม่ตรง — ไม่แก้ข้อมูลใด ๆ
  app.get('/api/jastran/sync-preview', async (req, res) => {
    try {
      const branchId = String(req.query.branchId || '');
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      const set = (await getDb()).branches.find((b) => b.id === branchId)?.jastranSyncFrom || '';
      const from = String(req.query.from || set);
      if (!isYmd(from)) return res.status(400).json({ error: 'ต้องระบุวันที่เริ่ม (YYYY-MM-DD)' });
      const { db, items, plates, checked, noSource } = await collectJastranSync(branchId, from);
      const rows = items.map((e) => syncRow(db, e)).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      const sum = (st: string) => { const x = rows.filter((r) => r.status === st); return { count: x.length, delta: round2(x.reduce((a, r) => a + r.delta, 0)) }; };
      res.json({ branchId, from, enabledFrom: set, checked, noSource, auto: sum('auto'), review: sum('review'), closed: sum('closed'), team: sum('team'), rows,
        plates: plates.map((p) => plateRow(db, p)) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ปรับทุกใบที่พร้อมปรับ (status auto) ตั้งแต่วันเริ่มของสาขา — คนกดเอง จึงไม่ติดเบรกฉุกเฉิน
  app.post('/api/jastran/sync-apply', async (req, res) => {
    try {
      const sess = getSession(req)!;
      const branchId = String(req.body?.branchId || '');
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      const from = (await getDb()).branches.find((b) => b.id === branchId)?.jastranSyncFrom || '';
      if (!isYmd(from)) return res.status(400).json({ error: 'สาขานี้ยังไม่ได้ตั้งวันที่เริ่มปรับตามจัสทราน (หน้า สาขา → พื้นที่)' });
      let { db, items, plates } = await collectJastranSync(branchId, from);
      const by = db.branches.find((b) => b.id === sess.branchId)?.name || sess.branchId;
      // r52: ทะเบียนก่อน แล้วเทียบจำนวนใหม่ — ไม่งั้นใบที่ปรับจำนวน (คิดจากใบก่อนเปลี่ยนทะเบียน) จะเขียนทะเบียนเดิมทับกลับ
      const plateDone = await applyPlateSync(db, plates, by);
      if (plateDone.length) ({ db, items } = await collectJastranSync(branchId, from));
      const ready = items.filter((e) => e.status === 'auto');
      await applyJastranSync(db, ready, by);
      res.json({ success: true, count: ready.length, delta: round2(ready.reduce((a, e) => a + e.next.tripAmount - e.trip.tripAmount, 0)), review: items.filter((e) => e.status === 'review').length,
        plateCount: plateDone.length });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ย้อนกลับ: เอาใบรับชุดก่อนปรับกลับมา แล้วพักใบนี้ไว้ (ไม่งั้นรอบดึงถัดไปจะปรับซ้ำ)
  app.post('/api/trips/:id/sync-undo', async (req, res) => {
    try {
      const sess = getSession(req)!;
      const db = await getDb();
      const t = db.tripDocuments.find((x) => x.id === req.params.id);
      if (!t) return res.status(404).json({ error: 'ไม่พบใบนี้' });
      const me = db.branches.find((b) => b.id === sess.branchId);
      if (!isWideBranch(me) && t.branchId !== sess.branchId) return res.status(403).json({ error: 'ใบนี้เป็นของสาขาอื่น — แก้ไม่ได้' });
      if (!t.syncPrev) return res.status(400).json({ error: 'ใบนี้ไม่มีข้อมูลก่อนปรับให้ย้อนกลับ' });
      const cycle = db.cycles.find((c) => c.id === t.cycleId);
      if (!cycle) return res.status(404).json({ error: 'ไม่พบรอบ' });
      if (cycle.status === 'closed') return res.status(400).json({ error: `รอบ "${cycle.name}" ปิดแล้ว — ย้อนกลับไม่ได้` });
      // ราคาของงวดยังเชื่อได้ (งวดปัจจุบัน/ล็อกครบ) -> คิดใหม่ ให้ได้ราคาล่าสุดของงวดนั้น
      // ไม่ล็อก -> ใช้ยอดเดิมที่เก็บไว้ทั้งใบ ไม่คิดใหม่ (กันราคาปัจจุบันรั่วไปงวดเก่า)
      // ย้อนกลับ = เรื่องจำนวน — ทะเบียนคงตามปัจจุบัน (r52 อาจเปลี่ยนทะเบียนตามจัสทรานหลังปรับจำนวน; ชุดก่อนปรับยังเป็นทะเบียนเก่า)
      const prev = { ...(t.syncPrev as TripDocument), plateNo: t.plateNo, driverName: t.driverName };
      const back = ratesNotLocked(db, cycle, prev) ? prev : recomputeSaved(db, cycle, prev);
      const out: TripDocument = {
        ...back, id: t.id, branchId: t.branchId, cycleId: t.cycleId, syncHold: true, ...(t.jastranSeen ? { jastranSeen: t.jastranSeen } : {}),
        ...(t.jastranPlateSeen != null ? { jastranPlateSeen: t.jastranPlateSeen } : {}),
        syncLog: [...(t.syncLog || []), { at: new Date().toISOString(), by: me?.name || sess.branchId, fromQty: t.totalQty, toQty: back.totalQty, fromAmount: t.tripAmount, toAmount: back.tripAmount, note: 'ย้อนกลับ' }].slice(-20),
      };
      delete out.syncPrev;
      db.tripDocuments = db.tripDocuments.map((x) => (x.id === t.id ? out : x));
      try { await saveRecord('tripDocuments', out); }
      catch (err) { db.tripDocuments = db.tripDocuments.map((x) => (x === out ? t : x)); throw err; }
      res.json({ success: true, amount: out.tripAmount });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 🔒 แถวหักที่มาจากสัญญา: ห้ามลบ/แก้ตรงๆ (ลงทะเบียนก่อน masterRoutes เพื่อดักก่อน)
  //    สาขาเห็นแถวนี้ในหน้ารายการหัก ถ้าลบได้ ยอดหักจะหายเงียบๆ และสัญญานับงวดผิด -> ต้อง "พักงวด" ผ่านสัญญาแทน
  const blockPlanRow = (msg: string) => async (req: any, res: any, next: any) => {
    try {
      const db = await getDb();
      const ids: string[] = req.params.id ? [req.params.id] : (req.body?.ids || []);
      const hit = db.deductions.find((d) => ids.includes(d.id) && d.planId);
      if (hit) return res.status(409).json({ error: `${msg} — รายการนี้มาจากสัญญาผ่อนหักของ ${hit.note || hit.plateNo} ให้ผู้ดูแลจัดการที่ "สัญญาผ่อนหัก" แทน` });
      next();
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  };
  app.delete('/api/deductions/:id', blockPlanRow('ลบไม่ได้'));
  app.put('/api/deductions/:id', blockPlanRow('แก้ไม่ได้'));
  app.post('/api/deductions/bulk-delete', blockPlanRow('ลบไม่ได้'));
  masterRoutes<DeductionEntry>('deductions', 'deductions', 'ded');

  // ===================== RATE MASTER (มีประวัติราคา) =====================
  // ปลายทางในใบจริงของสาขา (ใช้จับชื่ออำเภอที่น่าจะสะกดผิด)
  const seenDestinations = (db: DatabaseState, branchId: string) => {
    const out: { provinceRaw: string; districtRaw: string }[] = [];
    for (const t of db.tripDocuments) {
      if (t.branchId !== branchId) continue;
      for (const rc of t.receipts || []) out.push({ provinceRaw: rc.provinceRaw || t.provinceRaw || '', districtRaw: rc.districtRaw || t.districtRaw || '' });
    }
    return out;
  };
  // 🔒 ด่านก่อนเพิ่ม/แก้แถวราคา (r51): ชื่อน่าจะสะกดผิด / ซ้ำกับแถวที่มีอยู่ -> ยังไม่บันทึก ให้คนเลือกก่อน
  //   old = แถวก่อนแก้ (PUT) -> ตรวจเฉพาะสิ่งที่การแก้นี้ทำให้เกิดใหม่ ไม่งั้นแก้ราคาของแถวที่ซ้ำอยู่เดิมไม่ได้
  const nameIssueReply = (issue: RateNameIssue) => ({ error: `"${issue.name}" จ.${issue.province} ไม่เคยพบในใบจริง หมายถึง "${issue.suggest[0]}" หรือเปล่า?`, nameIssue: issue });
  const bangkokToday = () => new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const expiredOn = (r: RateMaster, day: string) => !!r.effectiveTo && String(r.effectiveTo).slice(0, 10) < day;
  // เพิ่มราคาใหม่แทนแถวที่หมดอายุไปแล้ว -> ให้เริ่มวันถัดจากวันหมดอายุ ไม่ให้ซ้อนกับประวัติ (งวดเก่าคิดราคาเดิม)
  const startAfterExpired = (row: RateMaster, others: RateMaster[], day: string): string => {
    const key = rateRowKey(row);
    const last = others.filter((x) => x.branchId === row.branchId && x.status !== 'inactive' && expiredOn(x, day) && x.priceType === row.priceType && rateRowKey(x) === key)
      .map((x) => String(x.effectiveTo).slice(0, 10)).sort().pop();
    const start = row.effectiveFrom || '2020-01-01';
    if (!last || last < start) return start;
    const t = new Date(`${last}T00:00:00Z`);
    if (isNaN(t.getTime())) return start;
    t.setUTCDate(t.getUTCDate() + 1);
    return t.toISOString().slice(0, 10);
  };
  const checkRateRow = (db: DatabaseState, row: RateMaster, others: RateMaster[], old: RateMaster | null, confirmName: boolean): Record<string, any> | null => {
    // วันที่ต้องมีจริง (การเทียบช่วงวันใช้การเทียบตัวอักษร) — ตรวจเฉพาะที่เพิ่ง/กำลังเปลี่ยน ข้อมูลเก่าไม่ถูกบล็อก
    const realDay = (d: any) => {
      if (d == null || d === '') return true;
      const t = /^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? new Date(`${d}T00:00:00Z`) : new Date(NaN);
      return !isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
    };
    if (!old || old.effectiveFrom !== row.effectiveFrom || (old.effectiveTo ?? null) !== (row.effectiveTo ?? null)) {
      if (!realDay(row.effectiveFrom) || !realDay(row.effectiveTo)) return { error: 'วันที่เริ่มใช้/สิ้นสุดไม่ถูกต้อง (ต้องเป็น ค.ศ. แบบ YYYY-MM-DD)' };
      if (row.effectiveFrom && row.effectiveTo && row.effectiveTo < row.effectiveFrom) return { error: 'วันสิ้นสุดอยู่ก่อนวันเริ่มใช้' };
    }
    if (row.status === 'inactive') return null;
    const renamed = !old || old.districtName !== row.districtName || old.provinceName !== row.provinceName;
    if (renamed && !confirmName) {
      const issue = rateImportNameWarnings([row], [], seenDestinations(db, row.branchId)).nameIssues[0];
      if (issue) return nameIssueReply(issue);
    }
    const day = bangkokToday(); // แถวที่หมดอายุแล้ว = ประวัติ ไม่นับว่าซ้ำ
    const twin = (r: RateMaster, x: RateMaster) => x.id !== r.id && x.branchId === r.branchId && x.status !== 'inactive' && !expiredOn(x, day) && datesOverlap(x, r) && rateRowKey(x) === rateRowKey(r);
    const dup = others.find((x) => twin(row, x) && !(old && old.status !== 'inactive' && twin(old, x)));
    if (dup) return { error: `มีราคา ${rateLabel(dup)} อยู่แล้ว (${dup.price} เริ่มใช้ ${dup.effectiveFrom || '-'}) — ให้แก้ราคาที่แถวเดิม ไม่ต้องเพิ่มแถวใหม่`, duplicateOf: dup.id };
    return null;
  };

  app.post('/api/rate-masters', requireRateEditor, async (req, res) => {
    try {
      const db = await getDb();
      const { confirmName, ...body } = req.body || {};
      const item: RateMaster = {
        ...body,
        id: generateId('rate'),
        createdBy: body.createdBy || 'user',
        createdAt: new Date().toISOString(),
      };
      item.effectiveFrom = startAfterExpired(item, db.rateMasters, bangkokToday());
      const stop = checkRateRow(db, item, db.rateMasters, null, confirmName === true);
      if (stop) return res.status(409).json(stop);
      db.rateMasters.push(item);
      await saveRecord('rateMasters', item); // เขียนแค่ record เดียว (ไม่เขียนทั้ง DB)
      res.status(201).json(item);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // นำเข้า "ค่าน้ำมัน" จาก Excel -> FuelEntry (จัดเข้ารอบตามวันที่อัตโนมัติ)
  app.post('/api/import-fuel', async (req, res) => {
    try {
      const { branchId, fileBase64 } = req.body as { branchId: string; fileBase64: string };
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      if (!fileBase64) return res.status(400).json({ error: 'ต้องส่งไฟล์ Excel' });
      const buffer = Buffer.from(fileBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      const { fuel, summary } = parseFuelExcel(buffer);
      if (!fuel.length) return res.status(422).json({ error: 'อ่านไฟล์ไม่พบใบสั่งเติมน้ำมัน — ตรวจสอบหัวคอลัมน์ ทะเบียน/วันที่/จำนวนเงิน' });
      // guard เพดานหลวม: ไฟล์เทมเพลตจริง ~ไม่กี่ร้อยแถว; เกิน 5,000 = ไฟล์ผิด/parse เพี้ยน ไม่ใช่งานจริง
      if (fuel.length > 5000) return res.status(422).json({ error: `ไฟล์มีรายการมากผิดปกติ (${fuel.length} แถว) — ตรวจว่าเลือกไฟล์เทมเพลตค่าน้ำมันถูกไฟล์ไหม` });
      const db = await getDb();
      await cyclesSettled();
      let created = 0, skippedDup = 0;
      const closedCycles = new Set<string>();
      const createdCycles = new Set<string>();
      // เปิดงวดที่ยังไม่มีให้เสร็จก่อน (เรียงเก่า->ใหม่ ราคาจะสืบทอดต่อกันถูก) — เฉพาะงวดของแถวที่จะบันทึกจริง
      {
        const oldRefs = new Set(db.fuelEntries.filter((f) => f.branchId === branchId).map((f) => (f.refNo || '').trim()).filter(Boolean));
        const need = new Map<string, BillingCycle>();
        for (const f of fuel) {
          if (oldRefs.has((f.refNo || '').trim())) continue;
          const rv = resolveCycleForDate(db, f.date);
          if (rv.created && rv.cycle && !need.has(rv.cycle.startDate)) need.set(rv.cycle.startDate, rv.cycle);
        }
        for (const c of [...need.values()].sort((a, b) => (a.startDate < b.startDate ? -1 : 1))) {
          const o = await openCycle(db, c);
          if (o.created) createdCycles.add(`${o.cycle.name}${o.copiedOverrides ? ` (คัดลอกราคาเฉพาะรอบ ${o.copiedOverrides} รายการจาก "${o.copiedFrom}")` : ''}`);
        }
      }
      const createdEntries: FuelEntry[] = [];
      // นับว่าใบไปเข้ารอบไหนบ้าง — ไฟล์เทมเพลตปกติควรเป็นรอบเดียว; แตกหลายรอบ = วันที่ในไฟล์
      // น่าจะพิมพ์ผิด (เคสจริง: ใบ 3242 พิมพ์ 17/6 แทน 17/7 -> เข้ารอบ มิ.ย. เงียบๆ ยอดรอบขาด 1,000)
      const perCycle = new Map<string, { name: string; refs: string[] }>();
      // เลขใบสั่งเติมห้ามซ้ำในสาขา (เทียบกับของเดิม + ในไฟล์เดียวกัน)
      // เก็บ "ของเดิม" ไว้บอกว่าเลขที่ซ้ำใช้กับรถคันไหน/วันไหน/งวดไหน (ไม่ใช่แค่นับจำนวน)
      //   เคสจริง 19 ก.ย.69 กำแพงเพชร: 46737 ชนกับ บว-1406 — สรุปเดิมบอกแค่ "ข้าม 1 รายการ" ทีมหาไม่เจอว่าใบไหน
      const existingByRef = new Map<string, FuelEntry>();
      for (const f of db.fuelEntries) { const rn = (f.refNo || '').trim(); if (f.branchId === branchId && rn && !existingByRef.has(rn)) existingByRef.set(rn, f); }
      const seenRef = new Set(existingByRef.keys());
      const inFileRef = new Map<string, string>(); // เลขที่ซ้ำกันเองในไฟล์ -> แถวแรกที่ใช้
      const dupDetails: string[] = [];
      const thDate = (iso: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? `${+m[3]}/${+m[2]}/${m[1]}` : iso; };
      const cycName = (id: string) => db.cycles.find((c) => c.id === id)?.name || '-';
      for (const f of fuel) {
        const rv = resolveCycleForDate(db, f.date);
        if (rv.invalid || !rv.cycle) continue;
        if (rv.closed) { closedCycles.add(rv.cycle.name); continue; }
        const rn = (f.refNo || '').trim();
        if (rn && seenRef.has(rn)) {
          skippedDup++;
          const ex = existingByRef.get(rn);
          const mine = `${rn} (${f.plateNo} ${thDate(f.date)} ${Number(f.amount).toLocaleString('th-TH')} บาท)`;
          dupDetails.push(ex
            ? `${mine} ชนกับที่บันทึกไว้แล้ว: ${ex.plateNo} ${thDate(ex.date)} ${Number(ex.amount).toLocaleString('th-TH')} บาท งวด "${cycName(ex.cycleId)}"`
            : `${mine} ซ้ำกับแถวก่อนหน้าในไฟล์เดียวกัน: ${inFileRef.get(rn) || '-'}`);
          continue;
        }
        if (rv.created) throw new Error(`เปิดงวดของวันที่ ${thDate(f.date)} ไม่สำเร็จ ลองนำเข้าใหม่`); // ปกติเปิดไว้ครบแล้วด้านบน
        if (rn) { seenRef.add(rn); inFileRef.set(rn, `${f.plateNo} ${thDate(f.date)} ${Number(f.amount).toLocaleString('th-TH')} บาท`); }
        const entry: FuelEntry = { id: generateId('fuel'), branchId, cycleId: rv.cycle.id, plateNo: f.plateNo, refNo: f.refNo, date: f.date, amount: f.amount };
        db.fuelEntries.push(entry);
        createdEntries.push(entry);
        created++;
        const pc = perCycle.get(rv.cycle.id) || { name: rv.cycle.name, refs: [] };
        pc.refs.push(`${rn || '(ไม่มีเลข)'} (${thDate(f.date)}, ${f.plateNo})`);
        perCycle.set(rv.cycle.id, pc);
      }
      await saveRecords('fuelEntries', createdEntries);
      // ---- รายงานแบบมีระดับ (ok/info/warn/error) ให้หน้าจอจัดสี — เจ้าของสั่ง 19 ก.ย.69 ----
      //   summary (ข้อความล้วน) ยังส่งไปด้วย ให้ client เก่า/สคริปต์ที่อ่านอยู่ไม่พัง
      type Level = 'ok' | 'info' | 'warn' | 'error';
      const report: { level: Level; title: string; items?: string[] }[] = [];
      report.push({ level: 'info', title: summary[0] }); // "อ่านได้ N ใบ จาก M ทะเบียน/ชีต" (จาก parser)
      report.push({ level: created ? 'ok' : 'warn', title: `บันทึกใหม่ ${created} รายการ`,
        items: [...perCycle.values()].sort((a, b) => b.refs.length - a.refs.length).map((g) => `งวด "${g.name}": ${g.refs.length} รายการ`) });
      if (summary.length > 1) report.push({ level: 'warn', title: summary[1] }); // แถววันที่อ่านไม่ได้ (จาก parser)
      if (createdCycles.size) summary.push(`เปิดรอบใหม่อัตโนมัติ: ${[...createdCycles].join(', ')}`);
      if (createdCycles.size) report.push({ level: 'info', title: 'เปิดรอบใหม่อัตโนมัติ', items: [...createdCycles] });
      // ⚠️ เตือนเมื่อใบในไฟล์เดียวกระจายเข้าหลายรอบ — ให้ตรวจวันที่ใบส่วนน้อยว่าพิมพ์ผิดเดือน/ปีไหม
      if (perCycle.size > 1) {
        const groups = [...perCycle.values()].sort((a, b) => b.refs.length - a.refs.length);
        const minority = groups.slice(1); // ทุกกลุ่มที่ไม่ใช่กลุ่มใหญ่สุด
        const detail = minority.map((g) => `${g.refs.join(', ')} -> เข้ารอบ "${g.name}"`).join(' | ');
        summary.push(`⚠️ ใบในไฟล์กระจายเข้า ${perCycle.size} รอบ (ส่วนใหญ่เข้า "${groups[0].name}") — โปรดตรวจวันที่ของ: ${detail} ว่าพิมพ์เดือน/ปีถูกต้องไหม (ถ้าผิด ให้ลบใบนั้นในรอบที่เข้าไป แล้วแก้วันที่ในไฟล์และนำเข้าใหม่)`);
        report.push({ level: 'warn', title: `ใบในไฟล์กระจายเข้า ${perCycle.size} รอบ (ส่วนใหญ่เข้า "${groups[0].name}") — ตรวจว่าวันที่ของใบเหล่านี้พิมพ์เดือน/ปีถูกไหม ถ้าผิด ให้ลบใบนั้นในรอบที่เข้าไป แล้วแก้วันที่ในไฟล์และนำเข้าใหม่`,
          items: minority.flatMap((g) => g.refs.map((r) => `${r} -> เข้ารอบ "${g.name}"`)) });
      }
      if (skippedDup) {
        summary.push(`⚠️ ข้ามเลขใบสั่งเติมที่ซ้ำ ${skippedDup} รายการ (ไม่ได้บันทึก ให้ตรวจใบจริงแล้วแก้เลขในไฟล์):\n  - ${dupDetails.join('\n  - ')}`);
        report.push({ level: 'error', title: `ข้ามเลขใบสั่งเติมที่ซ้ำ ${skippedDup} รายการ — ไม่ได้บันทึก ให้ตรวจใบจริงแล้วแก้เลขในไฟล์`, items: dupDetails });
      }
      if (closedCycles.size) {
        summary.push(`⚠️ ข้ามรายการของรอบที่ปิดอยู่: ${[...closedCycles].join(', ')} (ให้ HQ เปิดรอบก่อน)`);
        report.push({ level: 'error', title: 'ข้ามรายการของรอบที่ปิดอยู่ (ให้ HQ เปิดรอบก่อน)', items: [...closedCycles] });
      }
      res.status(201).json({ success: true, created, summary, report });
    } catch (err: any) {
      console.error('import-fuel error:', err);
      res.status(500).json({ error: `นำเข้าค่าน้ำมันไม่สำเร็จ: ${err.message}` });
    }
  });

  // นำเข้า "ตารางราคา" จาก Excel (2 ชีต เหมาคัน/รายชิ้น) -> สร้าง rate masters
  // นำเข้าราคาแบบ "ผสาน (merge)": เทียบไฟล์กับราคาเดิมของสาขา แล้วบอกว่าอะไร ใหม่/อัปเดต/เท่าเดิม
  // - dryRun=1 -> ตรวจอย่างเดียว ไม่เขียน DB (ให้ผู้ใช้ดู diff ก่อนยืนยัน)
  // - ราคาที่มีในระบบแต่ไม่มีในไฟล์ -> คงไว้เฉยๆ (เจ้าของสั่ง: ไม่ลบอัตโนมัติ กันใบใหม่หาราคาไม่เจอ)
  // - อัปเดตราคาเก็บ rateMasterHistory เหมือนแก้ทีละช่อง เพื่อตรวจย้อนหลังได้
  app.post('/api/import-rates', requireRateEditor, async (req, res) => {
    try {
      const { branchId, fileBase64, cycleId } = req.body as { branchId: string; fileBase64: string; cycleId?: string };
      // ชื่ออำเภอที่คนเลือกแล้ว: key -> ชื่อที่ถูก ('' = ยืนยันว่าใช้ชื่อตามไฟล์)
      const nameFixes: Record<string, string> = req.body?.nameFixes && typeof req.body.nameFixes === 'object' ? req.body.nameFixes : {};
      const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true' || req.body?.dryRun === true;
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      if (!fileBase64) return res.status(400).json({ error: 'ต้องส่งไฟล์ Excel' });
      const buffer = Buffer.from(fileBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      const { rates, summary } = parseRateExcel(buffer);
      if (!rates.length) return res.status(422).json({ error: 'อ่านไฟล์ไม่พบราคา — ตรวจสอบหัวคอลัมน์ จังหวัด/อำเภอ/ราคา' });
      // ด่านสุดท้ายก่อนเขียน DB (กันแม้ parser พลาด): ต้องมีจังหวัด + ราคา > 0 เสมอ
      // ส่วน "อำเภอ" ต้องมี ยกเว้นราคาที่ตั้งใจครอบทั้งจังหวัด (หมวดพิเศษ/มีเงื่อนไขจำกัด
      // เช่น เก็บคืนทั้งจังหวัด, CP All ขั้นบันได, คูห์เน่ตาม keyword) — ตรงกับกติกาใน parser
      const scoped = (r: any) => (r.productCategory || 'normal') !== 'normal' || !!r.rateGroup ||
        !!r.receiverKeyword || !!r.senderKeyword || !!r.productKeyword ||
        r.minQty != null || r.maxQty != null || r.pieceThreshold != null;
      const bad = rates.filter((r) => !String(r.provinceName || '').trim() || !(Number(r.price) > 0) ||
        (!String(r.districtName || '').trim() && !scoped(r)));
      if (bad.length) {
        const ex = bad.slice(0, 5).map((r) => `${r.provinceName || '(ไม่มีจังหวัด)'}/${r.districtName || '(ไม่มีอำเภอ)'} ฿${r.price}`).join(', ');
        return res.status(422).json({ error: `ไฟล์มี ${bad.length} แถวที่กรอกไม่ครบ (ต้องมีจังหวัด+ราคา>0 และงานปกติต้องระบุอำเภอ): ${ex}${bad.length > 5 ? ' ...' : ''}` });
      }
      // เพดานหลวมกันไฟล์ผิด/parse เพี้ยน (ตารางราคาจริงต่อสาขา ~ไม่กี่ร้อยแถว)
      if (rates.length > 5000) return res.status(422).json({ error: `ไฟล์มีราคามากผิดปกติ (${rates.length} แถว) — ตรวจว่าเลือกไฟล์ตารางราคาถูกไฟล์ไหม` });

      const db = await getDb();
      // 🔒 ชื่ออำเภอที่น่าจะสะกดผิด (r51): แก้ตามที่คนเลือกก่อน แล้วค่อยเทียบกับราคาเดิม
      //   เดิมแค่เตือนแล้วกดผ่านได้ -> "ตะพานพิน" กลับมา 2 งวดติด จ่ายเกิน 1,294.92 บาท (พ.ย.16-31, ธ.ค.1-15)
      const seenDest = seenDestinations(db, branchId);
      const activeNow = db.rateMasters.filter((r) => r.branchId === branchId && r.status !== 'inactive');
      const nameCheck = (rows: any[]) => {
        const w = rateImportNameWarnings(rows, activeNow, seenDest);
        // ตัดออกเฉพาะชื่อที่คน "ยืนยันว่าใช้ตามที่พิมพ์" ('') — ค่าอื่นที่ระบบไม่ได้แนะนำ ถือว่ายังไม่ได้เลือก (ติดด่าน 422)
        const keptAsTyped = (key: string) => nameFixes[key] === '';
        return { ...w, nameIssues: w.nameIssues.filter((x) => !keptAsTyped(x.key)) };
      };
      {
        const issues = new Map(nameCheck(rates as any[]).nameIssues.map((x) => [x.key, x]));
        for (const r of rates as any[]) {
          for (const x of issues.values()) {
            const pick = String(nameFixes[x.key] || '').trim();
            if (!pick || !x.suggest.includes(pick) || cleanProvince(r.provinceName) !== cleanProvince(x.province)) continue; // รับเฉพาะชื่อที่ระบบแนะนำ
            const parts = String(r.districtName || '').split('+');
            const bad = parts.filter((p) => cleanDistrict(p) === x.name).map((p) => p.trim());
            if (!bad.length) continue;
            r.districtName = parts.map((p) => (cleanDistrict(p) === x.name ? pick : p.trim())).join('+');
            for (const b of bad) r.destinationName = String(r.destinationName || '').replace(b, pick);
          }
        }
      }
      // กุญแจจับคู่ "ราคาเดียวกัน" — ต้องระบุเงื่อนไขให้ครบ ไม่งั้นราคาคนละเงื่อนไขจะทับกัน
      // *ไม่* รวมวันที่มีผล (effectiveFrom/To) เพราะไฟล์นำเข้าไม่มีคอลัมน์วันที่ (parser ตั้ง 2020-01-01 เสมอ)
      // ถ้าเอาวันที่มาเป็นกุญแจ ราคาที่ขึ้นรอบใหม่ (เช่น นครสวรรค์ effectiveFrom=2026-05-01) จะไม่ match
      // แล้วกลายเป็น "สร้างใหม่" ทั้งหมด = ราคาซ้ำซ้อนเต็ม DB และคิดเงินผิด
      // r51: ใช้กุญแจกลาง — "อ.หล่มสัก" = "หล่มสัก", "เมืองพะเยา" = "เมือง", ชุดอำเภอไม่สนลำดับ
      const keyOf = rateRowKey as (r: any) => string;

      // เทียบเฉพาะราคาที่ "ใช้งานอยู่ ณ วันนี้" — ราคาเก่าที่หมดอายุแล้วต้องคงไว้เป็นประวัติ ห้ามถูกทับ
      //
      // โหมดรอบ: ต้องเทียบด้วย "วันแรกของรอบนั้น" ไม่ใช่วันนี้ (Codex P2)
      //   เพราะราคาที่สร้างจากการนำเข้ารอบก่อนหน้ามี effectiveFrom = วันเริ่มรอบ
      //   ถ้านำเข้าล่วงหน้า (งวดยังไม่ถึง) แล้วใช้ "วันนี้" จะมองไม่เห็นราคาพวกนั้น
      //   -> รายงานว่าเป็นของใหม่ แล้วสร้างแถวซ้ำใน Master (พอซ้ำจะกลายเป็น ambiguous
      //      ทำให้นำเข้าครั้งถัดไปข้ามทั้งหมด = ราคาไม่อัปเดตเงียบ ๆ)
      const cycForDate = req.body?.cycleId ? db.cycles.find((c) => c.id === req.body.cycleId) : null;
      const today = (cycForDate?.startDate) || new Date().toISOString().slice(0, 10);
      const inEffect = (r: RateMaster) =>
        (!r.effectiveFrom || r.effectiveFrom <= today) && (!r.effectiveTo || r.effectiveTo >= today);
      const all = db.rateMasters.filter((r) => r.branchId === branchId);
      const mine = all.filter((r) => r.status !== 'inactive' && inEffect(r));
      const expiredCount = all.length - mine.length;
      // หลายแถวที่กุญแจเดียวกัน = ปลายทางเดียวกันทุกเงื่อนไข -> อัปเดต "ทุกแถว" ให้เท่าไฟล์ (r51)
      //   เดิมข้าม + เตือน ทำให้สาย3 21 ปลายทางไม่เคยได้ราคาใหม่เลย และแถวคู่ราคาไม่เท่ากันค้างตลอด
      const byKey = new Map<string, RateMaster[]>();
      for (const r of mine) {
        const k = keyOf(r);
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k)!.push(r);
      }

      const label = (r: any) => `${r.districtName || 'ทั้งจังหวัด'} จ.${r.provinceName}` +
        `${(r.productCategory || 'normal') !== 'normal' ? ` [${r.productCategory}]` : ''}` +
        ` (${r.priceType === 'flat' ? 'เหมา' : 'ชิ้น'})`;

      // 🔑 โหมด "ราคาเฉพาะรอบ" — ส่ง cycleId มา = เขียนลง rateOverrides ของรอบนั้น ไม่แตะ Master
      //
      // ทำไมต้องมีโหมดนี้ (ผู้ใช้กำหนด 4 ก.ย.69):
      //   ราคาจากส่วนกลางเปลี่ยนทุกครึ่งเดือนตามราคาน้ำมัน -> ถ้าเขียนลง Master จะกระทบทุกงวด
      //   ย้อนหลังเมื่อกด Recalculate. เขียนลง override แทน = มีผลเฉพาะรอบนั้น
      //   และตอนเปิดรอบใหม่ระบบคัดลอก override จากรอบก่อนอยู่แล้ว (ดู /api/cycles ~1062)
      //   -> รอบถัดไปสืบทอดราคาเดิมเองจนกว่าจะนำเข้าไฟล์ใหม่ ตรงกับที่ผู้ใช้ต้องการ
      //
      // ราคาที่ใช้เทียบต้องเป็น "ราคาที่รอบนั้นคิดจริง" = override ถ้ามี ไม่งั้นใช้ Master
      //   ถ้าเทียบกับ Master เฉย ๆ จะรายงานผิด (บอกว่าเปลี่ยน ทั้งที่ override เดิมตรงกับไฟล์แล้ว)
      const cyc = cycleId ? db.cycles.find((c) => c.id === cycleId) : null;
      if (cycleId && !cyc) return res.status(404).json({ error: 'ไม่พบรอบที่ระบุ' });
      if (cyc && cyc.status === 'closed') {
        return res.status(400).json({ error: `รอบ "${cyc.name}" ถูกปิดอยู่ — เปิดรอบก่อนจึงนำเข้าราคาได้` });
      }
      const ovByRate = new Map<string, RateOverride>();
      if (cyc) {
        for (const o of db.rateOverrides) {
          if (o.branchId === branchId && o.cycleId === cyc.id) ovByRate.set(o.rateMasterId, o);
        }
      }
      // ราคาที่รอบนี้ใช้จริงของแถว Master นั้น
      const effPrice = (m: RateMaster) => {
        const o = ovByRate.get(m.id);
        return o ? { price: Number(o.price), pieceThreshold: o.pieceThreshold ?? null } : { price: Number(m.price), pieceThreshold: m.pieceThreshold ?? null };
      };

      // กันราคาซ้อนกับ "แถวเดิมที่ตั้งวันมีผลล่วงหน้า" (เหตุจริง เชียงราย 3-6 ธ.ค.69):
      //   มีแถวกุญแจเดียวกัน effectiveFrom 2026-12-01 อยู่แล้ว แต่นำเข้าโหมดรอบ พ.ย. 16-31 (เทียบวันที่ 11-16)
      //   มองไม่เห็นแถวนั้น -> สร้างแถวใหม่ ef 11-16 ที่ "ไม่มีวันหมดอายุ" -> ตั้งแต่ 1 ธ.ค. ทุกอำเภอมี 2 แถว
      //   -> นำเข้ารอบ ธ.ค./โหมดราคาหลักครั้งถัดไปข้ามทั้งหมด (ซ้ำแยกไม่ออก) = ราคาไม่อัปเดตเงียบ ๆ
      // แก้: แถวที่สร้างใหม่ให้ใช้ได้ "ถึงวันก่อนแถวล่วงหน้าเริ่ม" -> แถวใหม่กับแถวล่วงหน้าไม่ซ้อนกันวันไหนเลย
      //   ราคาเดิมที่ตั้งล่วงหน้าไม่ถูกแตะ (ทั้งราคาและวันที่) — หลังวันนั้นระบบคิดตามราคาที่ตั้งล่วงหน้า
      //   (เหมือนพฤติกรรมเดิม: ตอนมี 2 แถว การคำนวณก็หยิบแถวล่วงหน้าอยู่แล้ว ต่างกันแค่ไม่ค้างแถวซ้ำ)
      // (ไม่ได้กันการซ้อนกับ "แถวประวัติที่หมดอายุแล้ว" ย้อนหลัง — เป็นพฤติกรรมเดิมของโหมดราคาหลัก)
      const isYmd = (d: any): d is string => {
        if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
        const t = new Date(`${d}T00:00:00Z`);
        return !isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; // กัน 2026-13-01 / 2026-02-30
      };
      const dayBefore = (d: string) => {
        const t = new Date(`${d}T00:00:00Z`);
        t.setUTCDate(t.getUTCDate() - 1);
        return t.toISOString().slice(0, 10);
      };
      // กุญแจ -> แถวที่ยังไม่ถึงวันมีผล ณ วันที่ใช้เทียบ (ใช้เงื่อนไขเดียวกับ inEffect: effectiveFrom > today)
      //   วันที่ใช้ตัดอายุ = 10 ตัวแรกของ effectiveFrom (เผื่อข้อมูลเก่าเก็บเป็น ISO timestamp)
      //   แถวที่วันที่อ่านไม่ได้ -> ไม่นับ (ไม่โยน error ทั้งการนำเข้า)
      const futureRows = new Map<string, { row: RateMaster; from: string }[]>();
      for (const r of all) {
        if (r.status === 'inactive' || !r.effectiveFrom || r.effectiveFrom <= today) continue;
        const from = String(r.effectiveFrom).slice(0, 10);
        if (!isYmd(from)) continue;
        const k = keyOf(r);
        if (!futureRows.has(k)) futureRows.set(k, []);
        futureRows.get(k)!.push({ row: r, from });
      }
      // วันเริ่มของแถวที่จะสร้าง (ต้องตรงกับตอนเขียนจริงด้านล่าง): โหมดรอบ = วันเริ่มรอบ, โหมดหลัก = ค่าจากไฟล์/2020-01-01
      const newRowFrom = (r: any) => (cycForDate?.startDate) || r.effectiveFrom || '2020-01-01';

      const created: any[] = [], updated: any[] = [], same: any[] = [];
      const thrOf = (x: any) => (x.pieceThreshold == null || x.pieceThreshold === '' ? null : Number(x.pieceThreshold));
      const seenKeys = new Map<string, any>();
      const dupInFile: string[] = [];
      const conflictInFile: string[] = []; // ปลายทางเดียวกัน 2 แถวในไฟล์ ราคาไม่เท่ากัน = ตัดสินแทนไม่ได้
      let twinRows = 0;
      const cappedRows: string[] = [];
      const blockedByFuture: string[] = [];
      for (const r of rates) {
        const k = keyOf(r);
        const first = seenKeys.get(k);
        if (first) { // แถวซ้ำในไฟล์เอง: ราคาเท่ากัน -> ใช้ตัวแรก · ไม่เท่ากัน -> ห้ามนำเข้า
          if (Number(first.price) !== Number(r.price) || thrOf(first) !== thrOf(r)) conflictInFile.push(`${label(first)} ${first.price} กับ ${label(r)} ${r.price}`);
          else dupInFile.push(label(r));
          continue;
        }
        seenKeys.set(k, r);
        const olds = byKey.get(k) || [];
        if (olds.length > 1) twinRows += olds.length - 1;
        if (!olds.length) {
          const futs = futureRows.get(k) || [];
          let capTo: string | null = null;
          // แถวล่วงหน้าที่เริ่ม "ภายในรอบนี้" -> ต้องล็อกราคาในไฟล์ให้แถวนั้นด้วย (เขียน override รอบนี้)
          //   ไม่งั้นครึ่งหลังของรอบคิดราคาหลักของแถวล่วงหน้า ไม่ใช่ราคาในไฟล์ (code-review 6 ธ.ค.69)
          let lockFuture: RateMaster[] = [];
          if (futs.length) {
            const fut = futs.reduce((a, b) => (b.from < a ? b.from : a), futs[0].from);
            capTo = dayBefore(fut); // (parser ไม่มีคอลัมน์วันหมดอายุ — effectiveTo ในไฟล์เป็น null เสมอ)
            // เริ่มไม่ทันก่อนแถวล่วงหน้า = สร้างไม่ได้โดยไม่ซ้อน -> ไม่แตะ ให้แก้ที่หน้า Master
            if (capTo < newRowFrom(r)) { blockedByFuture.push(`${label(r)} (มีราคาตั้งไว้เริ่ม ${fut})`); continue; }
            if (cyc?.endDate) lockFuture = futs.filter((f) => f.from <= cyc.endDate).map((f) => f.row);
            cappedRows.push(`${label(r)} ใช้ถึง ${capTo}` +
              (lockFuture.length ? ` (ส่วนที่เหลือของรอบล็อกราคานี้ให้ราคาที่ตั้งล่วงหน้าด้วย)` : ''));
          }
          created.push({ key: k, row: r, label: label(r), price: r.price, capTo, lockFuture });
          continue;
        }
        // จุดตัดชิ้นไม่อยู่ในกุญแจ (แก้จุดตัด = แก้ราคาเดิม ไม่ใช่สร้างใหม่) จึงต้องเทียบตรงนี้ด้วย
        for (const old of olds) {
        const lb = olds.length > 1 ? `${label(r)} แถว "${old.districtName}"` : label(r);
        // โหมดรอบ: เทียบกับ "ราคาที่รอบนี้คิดจริง" (override ถ้ามี) ไม่ใช่ราคา Master
        const cur = cyc ? effPrice(old) : { price: Number(old.price), pieceThreshold: thrOf(old) };
        const oldThr = cyc ? (cur.pieceThreshold == null ? null : Number(cur.pieceThreshold)) : thrOf(old);
        const newThr = thrOf(r);
        if (Number(cur.price) !== Number(r.price) || oldThr !== newThr) {
          updated.push({ key: k, row: r, old, label: lb, oldPrice: cur.price, newPrice: r.price,
            oldThreshold: oldThr, newThreshold: newThr });
        } else same.push({ key: k, label: lb, old, row: r, newThreshold: newThr });
        }
      }
      // ราคาที่ระบบมีแต่ไม่มีในไฟล์ — รายงานให้เห็น แต่ "ไม่แตะ" ตามที่เจ้าของกำหนด
      const missing = mine
        .filter((r) => !seenKeys.has(keyOf(r)))
        .map((r) => ({ label: label(r), price: r.price }));
      const nameWarn = nameCheck(rates);

      const preview = {
        branchId,
        createdCount: created.length, updatedCount: updated.length,
        sameCount: same.length, missingCount: missing.length,
        created: created.slice(0, 100).map((c) => ({ label: c.label, price: c.price, ...(c.capTo ? { effectiveTo: c.capTo } : {}) })),
        cappedCount: cappedRows.length,
        capped: cappedRows.slice(0, 50),
        blockedByFutureCount: blockedByFuture.length,
        blockedByFuture: blockedByFuture.slice(0, 50),
        updated: updated.slice(0, 100).map((u) => ({ label: u.label, oldPrice: u.oldPrice, newPrice: u.newPrice,
          oldThreshold: u.oldThreshold, newThreshold: u.newThreshold })),
        missing: missing.slice(0, 100),
        duplicateInFile: dupInFile.slice(0, 50),
        twinRows,
        conflictInFileCount: conflictInFile.length,
        conflictInFile: conflictInFile.slice(0, 50),
        nameIssues: nameWarn.nameIssues,
        expiredCount,
        unknownNameCount: nameWarn.unknownName.length,
        unknownNames: nameWarn.unknownName.slice(0, 50),
        nearDuplicateCount: nameWarn.nearDuplicate.length,
        nearDuplicates: nameWarn.nearDuplicate.slice(0, 50),
        summary: [
          ...summary,
          ...(nameWarn.unknownName.length ? [`⚠️ ชื่ออำเภอที่ไม่เคยพบในใบจริง ${nameWarn.unknownName.length} รายการ — อาจสะกดผิด ใบจริงจะไม่ได้ราคานี้: ${nameWarn.unknownName.slice(0, 5).join(' · ')}${nameWarn.unknownName.length > 5 ? ' ...' : ''}`] : []),
          ...(nameWarn.nearDuplicate.length ? [`⚠️ แถวซ้อนกับแถวเดิมที่ชื่อเขียนต่างกันเล็กน้อย ${nameWarn.nearDuplicate.length} รายการ — ระบบอาจหยิบแถวเก่า: ${nameWarn.nearDuplicate.slice(0, 5).join(' · ')}${nameWarn.nearDuplicate.length > 5 ? ' ...' : ''}`] : []),
          ...(dupInFile.length ? [`⚠️ ในไฟล์มีแถวซ้ำกันเอง ${dupInFile.length} แถว — ใช้แถวแรก`] : []),
          ...(twinRows ? [`ℹ️ ในระบบมีแถวชื่อเดียวกันเกิน 1 แถว — อัปเดตให้ราคาเท่ากันทุกแถวแล้ว (แถวซ้ำ ${twinRows} แถว ควรปิดให้เหลือแถวเดียว)`] : []),
          ...(cappedRows.length ? [`ℹ️ ราคาใหม่ ${cappedRows.length} แถวมีราคาเดิมที่ตั้งวันมีผลล่วงหน้าไว้แล้ว — ตั้งให้ใช้ถึงวันก่อนราคาเดิมเริ่ม กันราคาซ้อนกัน หลังวันนั้นระบบใช้ราคาที่ตั้งล่วงหน้า (${cappedRows.slice(0, 3).join(', ')}${cappedRows.length > 3 ? ' ...' : ''})`] : []),
          ...(blockedByFuture.length ? [`⚠️ ข้าม ${blockedByFuture.length} แถว: มีราคาตั้งล่วงหน้าเริ่มก่อนหรือพร้อมวันเริ่มของแถวใหม่ — แก้ในหน้า Master โดยตรง (${blockedByFuture.slice(0, 3).join(', ')}${blockedByFuture.length > 3 ? ' ...' : ''})`] : []),
          ...(expiredCount ? [`ℹ️ ไม่นับราคาที่หมดอายุ/ปิดใช้แล้ว ${expiredCount} รายการ — คงไว้เป็นประวัติ`] : []),
          ...(missing.length ? [`ℹ️ มีในระบบแต่ไม่มีในไฟล์ ${missing.length} รายการ — คงไว้ตามเดิม (ไม่ลบ)`] : []),
        ],
      };
      if (dryRun) return res.json({ dryRun: true, ...preview });
      // ด่านก่อนเขียนจริง (หน้าจอให้เลือกแล้ว แต่กันหน้าเก่าที่เปิดค้าง/ยิง API ตรง)
      if (nameWarn.nameIssues.length) {
        return res.status(422).json({ error: `ชื่ออำเภอน่าจะสะกดผิด ${nameWarn.nameIssues.length} ชื่อ ต้องเลือกชื่อที่ถูกก่อนนำเข้า: ${nameWarn.unknownName.slice(0, 3).join(' · ')} (ถ้าไม่เห็นหน้าต่างให้เลือก กด Ctrl+F5 แล้วนำเข้าใหม่)`, nameIssues: nameWarn.nameIssues });
      }
      if (conflictInFile.length) {
        return res.status(422).json({ error: `ในไฟล์มีปลายทางเดียวกันแต่ราคาไม่เท่ากัน ${conflictInFile.length} คู่ — แก้ไฟล์ให้เหลือราคาเดียวก่อน: ${conflictInFile.slice(0, 3).join(' · ')}` });
      }

      // ---- เขียนจริง: เพิ่มของใหม่ + อัปเดตที่ราคาเปลี่ยน (พร้อมบันทึกประวัติ) ----
      const now = new Date().toISOString();
      const newRows: RateMaster[] = created.map((c) => ({
        ...c.row, branchId, id: generateId('rate'), status: 'active',
        effectiveFrom: c.row.effectiveFrom || '2020-01-01', effectiveTo: c.capTo ?? c.row.effectiveTo ?? null,
        createdBy: 'import', createdAt: now,
      } as RateMaster));
      // ราคาใหม่แทนแถวที่หมดอายุไปแล้ว -> เริ่มวันถัดไป ไม่ให้ซ้อนกับประวัติของงวดเก่า (โหมดรอบตั้งวันเริ่ม = วันแรกของรอบด้านล่าง)
      for (const r of newRows) r.effectiveFrom = startAfterExpired(r, all, today);
      // ---- โหมดรอบ: เขียนลง rateOverrides ของรอบนั้น ไม่แตะราคา Master ----
      // ปลายทางใหม่ที่ยังไม่มีใน Master: เพิ่มเข้า Master ก่อน (เพราะ override ต้องอ้าง rateMasterId)
      //   แล้วค่อยทับด้วย override -> ปลายทางใหม่ใช้งานได้ทันทีในรอบนี้ (ผู้ใช้เลือกทางนี้)
      if (cyc) {
        // ปลายทางใหม่: ต้องเพิ่มเข้า Master ก่อน (override อ้าง rateMasterId)
        // ⚠️ แต่ต้องตั้ง effectiveFrom = วันแรกของงวดนี้ (Codex P2)
        //    ถ้าปล่อยเป็น 2020-01-01 ตามค่าเริ่มต้น -> งวดเก่า (มิ.ย./ก.ค./ส.ค.) ที่ไม่มี override
        //    จะเห็นราคานี้ด้วย = ขัดกับที่หน้าจอสัญญาว่า "ไม่กระทบรอบอื่น"
        //    ตั้งตามวันเริ่มงวด -> งวดก่อนหน้าไม่เห็น · งวดถัดไปเห็น (สืบทอดต่อ ตรงตามที่ผู้ใช้ต้องการ)
        for (const r of newRows) {
          r.effectiveFrom = cyc.startDate || r.effectiveFrom;
          db.rateMasters.push(r);
        }
        if (newRows.length) await saveRecords('rateMasters', newRows);

        const ovs: RateOverride[] = [];
        // ประวัติการแก้ราคาเฉพาะรอบผ่านการนำเข้าไฟล์ (เดิมไม่บันทึกเลย — ตามหลังไม่ได้)
        // เทียบกับ "ราคาที่งวดนี้คิดจริงก่อนนำเข้า" = override เดิม ถ้าไม่มีก็ราคาหลัก
        const ovHists: RateMasterHistory[] = [];
        const put = (rateMasterId: string, price: number, thr: number | null) => {
          const ex = db.rateOverrides.find((o) => o.branchId === branchId && o.cycleId === cyc.id && o.rateMasterId === rateMasterId);
          const before = ex ? Number(ex.price)
            : Number(db.rateMasters.find((m) => m.id === rateMasterId)?.price ?? price);
          if (ex) { ex.price = price; ex.pieceThreshold = thr; ovs.push(ex); }
          else {
            const o: RateOverride = { id: generateId('rov'), branchId, cycleId: cyc.id, rateMasterId, price, pieceThreshold: thr };
            db.rateOverrides.push(o); ovs.push(o);
          }
          if (Math.abs(before - Number(price)) > 0.0001) {
            ovHists.push({
              id: generateId('rhist'), rateMasterId, oldPrice: before, newPrice: Number(price),
              changedBy: 'import', changedAt: new Date().toISOString(),
              changeReason: 'นำเข้าราคาเฉพาะรอบจาก Excel',
              cycleId: cyc.id, cycleName: cyc.name, branchId,
            });
          }
        };
        for (const u of updated) put(u.old.id, Number(u.row.price), u.newThreshold);
        const lockedFutureIds: string[] = [];
        for (let i = 0; i < newRows.length; i++) {
          const src = created[i];
          const thr = src.row.pieceThreshold == null || src.row.pieceThreshold === '' ? null : Number(src.row.pieceThreshold);
          put(newRows[i].id, Number(src.row.price), thr);
          // แถวล่วงหน้าที่เริ่มกลางรอบนี้: ล็อกราคาในไฟล์ให้ด้วย -> ทั้งรอบคิดราคาเดียวกัน
          for (const f of (src.lockFuture || []) as RateMaster[]) {
            if (!db.rateMasters.some((m) => m.id === f.id)) continue; // ถูกลบไประหว่างรอยืนยัน
            put(f.id, Number(src.row.price), thr);
            lockedFutureIds.push(f.id);
          }
        }
        // ⭐ แถวที่ "ราคาเท่าเดิม" ก็ต้องเขียน override ด้วย (Codex P1)
        //   ไม่งั้นรอบนี้จะยัง "ลอยตาม Master" — วันหลังมีคนแก้ Master แล้วกด Recalculate
        //   ราคาของรอบที่ปิดงบไปแล้วจะเปลี่ยนย้อนหลัง = ยอดเพี้ยน
        //   ผู้ใช้กำหนดว่า "ราคาหลัก = ราคาเฉพาะงวดนั้น ๆ" -> ต้องล็อกราคาทั้งไฟล์ไว้กับรอบ
        //   (สำคัญมากตอนนำเข้าไฟล์เดิมซ้ำ เพราะทุกแถวจะกลายเป็น "เท่าเดิม" ทั้งหมด)
        for (const s of same) {
          if (!s.old) continue;                       // กันข้อมูลเก่าที่ไม่มี old ติดมา
          put(s.old.id, Number(s.row.price), s.newThreshold ?? null);
        }
        if (ovs.length) await saveRecords('rateOverrides', ovs);
        if (ovHists.length) { db.rateMasterHistory.push(...ovHists); await saveRecords('rateMasterHistory', ovHists); }
        return res.status(201).json({
          success: true, ...preview, cycleMode: true, cycleName: cyc.name,
          overrideCount: ovs.length, historyCount: ovHists.length,
          // ส่ง id ของ "ทุกราคาที่ค่าที่งวดนี้คิดจริงเปลี่ยนไป" ให้ client เช็คใบที่กระทบ (กฎเหล็ก 9 ก.ย.69)
          // ต้องรวมแถวที่ "เพิ่งถูกล็อกครั้งแรก" ด้วย ไม่ใช่แค่ updated:
          //   แถวที่ราคาในไฟล์ = ราคาหลัก แต่ก่อนหน้านี้งวดนี้มี override คนละราคาอยู่
          //   -> ระบบนับเป็น "เท่าเดิม" (เทียบกับไฟล์) แต่ค่าที่งวดคิดจริงเปลี่ยน = ใบกระทบ
          // ovHists เก็บเฉพาะแถวที่ราคาจริงขยับ จึงเป็นชุดที่ถูกต้องที่สุด
          changedRateIds: [...new Set([
            ...ovHists.map((h) => h.rateMasterId),
            ...updated.map((u) => u.old.id),
            ...newRows.map((r) => r.id),
            ...lockedFutureIds,
          ])],
        });
      }

      const histories: RateMasterHistory[] = [];
      const changedRows: RateMaster[] = [];
      for (const u of updated) {
        const idx = db.rateMasters.findIndex((x) => x.id === u.old.id);
        if (idx === -1) continue; // ถูกลบไประหว่างรอยืนยัน -> ข้าม
        const cur = db.rateMasters[idx];
        const curThr = cur.pieceThreshold == null ? null : Number(cur.pieceThreshold);
        const priceSame = Number(cur.price) === Number(u.row.price);
        if (priceSame && curThr === u.newThreshold) continue; // มีคนแก้ให้ตรงแล้ว -> ไม่ต้องเขียนซ้ำ
        // ประวัติบันทึกเฉพาะตอน "ราคา" เปลี่ยน (โครงสร้าง history เก็บ old/newPrice)
        if (!priceSame) {
          histories.push({
            id: generateId('rhist'), rateMasterId: cur.id, oldPrice: cur.price, newPrice: u.row.price,
            changedBy: 'import', changedAt: now, changeReason: 'นำเข้าราคาจาก Excel',
          });
        }
        // อัปเดตราคา + จุดตัดชิ้น — คงวันที่มีผล/เงื่อนไข/ผู้สร้างเดิมไว้ทั้งหมด
        db.rateMasters[idx] = { ...cur, price: u.row.price, pieceThreshold: u.newThreshold, updatedBy: 'import', updatedAt: now };
        changedRows.push(db.rateMasters[idx]);
      }
      for (const r of newRows) db.rateMasters.push(r);
      // อัปเดต cache ให้ครบก่อนเขียน — โหมด db.json เขียนไฟล์จาก cache ปัจจุบัน
      // ถ้า push ประวัติทีหลัง ประวัติจะหายเมื่อ process ดับก่อนการเขียนครั้งถัดไป
      for (const h of histories) db.rateMasterHistory.push(h);
      // เขียนแบบ granular (id-keyed) — ไม่แตะรายการอื่น ไม่ต้องเขียนทั้ง node
      if (newRows.length || changedRows.length) await saveRecords('rateMasters', [...newRows, ...changedRows]);
      if (histories.length) await saveRecords('rateMasterHistory', histories);

      res.status(201).json({
        success: true, ...preview,
        // ids ของราคาที่เปลี่ยน -> client เอาไปเช็คใบที่กระทบต่อได้ทันที (rate-impact)
        changedRateIds: [...changedRows.map((r) => r.id), ...newRows.map((r) => r.id)],
      });
    } catch (err: any) {
      console.error('import-rates error:', err);
      res.status(500).json({ error: `นำเข้าราคาไม่สำเร็จ: ${err.message}` });
    }
  });

  // นำเข้าราคาแบบชุด (เขียน DB ครั้งเดียว) — ใช้ตอน import ตารางราคาทั้งสาขา
  app.post('/api/rate-masters/bulk-create', requireRateEditor, async (req, res) => {
    try {
      const { rates, confirmName } = req.body as { rates: Partial<RateMaster>[]; confirmName?: boolean };
      if (!Array.isArray(rates) || !rates.length) return res.status(400).json({ error: 'ต้องส่ง rates เป็น array' });
      const db = await getDb();
      const now = new Date().toISOString();
      const created: RateMaster[] = rates.map((r) => ({
        productCategory: 'normal', effectiveFrom: '2020-01-01', effectiveTo: null, status: 'active',
        ...r, id: generateId('rate'), createdBy: r.createdBy || 'import', createdAt: now,
      } as RateMaster));
      // ตรวจทั้งชุดรอบเดียว (ตรวจทีละแถวต้องไล่ใบรับทั้งสาขาใหม่ทุกแถว = server ค้าง) — ไม่ผ่านแถวไหน = ไม่เขียนอะไรเลย
      if (confirmName !== true) {
        for (const b of new Set(created.map((r) => r.branchId))) {
          const issue = rateImportNameWarnings(created.filter((r) => r.branchId === b && r.status !== 'inactive'), [], seenDestinations(db, b)).nameIssues[0];
          if (issue) return res.status(409).json(nameIssueReply(issue));
        }
      }
      const rowsByKey = new Map<string, RateMaster[]>();
      const bucket = (r: RateMaster) => {
        const k = `${r.branchId}|${rateRowKey(r)}`;
        if (!rowsByKey.has(k)) rowsByKey.set(k, []);
        return rowsByKey.get(k)!;
      };
      for (const r of db.rateMasters) bucket(r).push(r);
      for (const item of created) {
        const others = bucket(item);
        item.effectiveFrom = startAfterExpired(item, others, bangkokToday());
        const stop = checkRateRow(db, item, others, null, true);
        if (stop) return res.status(409).json(stop);
        others.push(item);
      }
      db.rateMasters.push(...created);
      await saveRecords('rateMasters', created); // multi-path update = 1 round-trip
      res.status(201).json({ success: true, count: rates.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/rate-masters/:id', requireRateEditor, async (req, res) => {
    try {
      const db = await getDb();
      const idx = db.rateMasters.findIndex((r) => r.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'ไม่พบราคา' });
      const old = db.rateMasters[idx];
      const { confirmName, ...patch } = req.body || {};
      const stop = checkRateRow(db, { ...old, ...patch, id: old.id }, db.rateMasters, old, confirmName === true);
      if (stop) return res.status(409).json(stop);
      // เก็บประวัติถ้าราคาเปลี่ยน
      let hist: RateMasterHistory | null = null;
      if (typeof req.body.price === 'number' && req.body.price !== old.price) {
        hist = {
          id: generateId('rhist'),
          rateMasterId: old.id,
          oldPrice: old.price,
          newPrice: req.body.price,
          changedBy: req.body.updatedBy || 'user',
          changedAt: new Date().toISOString(),
          changeReason: req.body.changeReason || 'แก้ไขราคา',
        };
        db.rateMasterHistory.push(hist);
      }
      db.rateMasters[idx] = { ...old, ...patch, id: old.id, updatedAt: new Date().toISOString() };
      await saveRecord('rateMasters', db.rateMasters[idx]); // เขียนแค่ราคาที่แก้
      if (hist) await saveRecord('rateMasterHistory', hist);
      res.json(db.rateMasters[idx]);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // แก้ราคาหลักหลายช่องทีเดียว = เขียน DB ครั้งเดียว (คงบันทึกประวัติราคาไว้)
  app.post('/api/rate-masters/bulk-update', requireRateEditor, async (req, res) => {
    try {
      const updates = (req.body?.updates || []) as { id: string; price?: number; pieceThreshold?: number | null; changeReason?: string; updatedBy?: string }[];
      if (!Array.isArray(updates) || !updates.length) return res.status(400).json({ error: 'ต้องส่ง updates เป็น array' });
      const byId = new Map(updates.map((u) => [u.id, u]));
      const db = await getDb();
      const now = new Date().toISOString();
      let n = 0;
      const changed: RateMaster[] = [];
      const hists: RateMasterHistory[] = [];
      db.rateMasters = db.rateMasters.map((r) => {
        const u = byId.get(r.id);
        if (!u) return r;
        n++;
        if (typeof u.price === 'number' && u.price !== r.price) {
          hists.push({
            id: generateId('rhist'), rateMasterId: r.id, oldPrice: r.price, newPrice: u.price,
            changedBy: u.updatedBy || 'user', changedAt: now, changeReason: u.changeReason || 'แก้ไขราคา (หลายช่อง)',
          });
        }
        const patch: any = {};
        if (u.price !== undefined) patch.price = u.price;
        if (u.pieceThreshold !== undefined) patch.pieceThreshold = u.pieceThreshold;
        const next = { ...r, ...patch, updatedAt: now };
        changed.push(next);
        return next;
      });
      db.rateMasterHistory.push(...hists);
      await saveRecords('rateMasters', changed); // เขียนเฉพาะรายการที่แก้ (1 round-trip)
      if (hists.length) await saveRecords('rateMasterHistory', hists);
      res.json({ success: true, count: n });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/rate-masters/:id', requireRateEditor, async (req, res) => {
    try {
      const db = await getDb();
      db.rateMasters = db.rateMasters.filter((r) => r.id !== req.params.id);
      await removeRecord('rateMasters', req.params.id); // ลบแค่ node เดียว
      // ลบราคาเฉพาะรอบที่ผูกกับราคานี้ด้วย ไม่งั้นเหลือเป็นขยะกำพร้าที่ชี้ไปยัง id ที่ไม่มีแล้ว
      const removedOverrides = await cascadeDeleteOverrides(db, [req.params.id]);
      res.json({ success: true, ...(removedOverrides ? { removedOverrides } : {}) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/rate-masters/bulk-delete', requireRateEditor, async (req, res) => {
    try {
      const ids: string[] = req.body?.ids || [];
      const idset = new Set(ids);
      const db = await getDb();
      db.rateMasters = db.rateMasters.filter((r) => !idset.has(r.id));
      await removeRecords('rateMasters', ids); // ลบเฉพาะ node ที่ระบุ (1 round-trip)
      // ลบราคาเฉพาะรอบที่ผูกกับราคาเหล่านี้ด้วย (กันขยะกำพร้า)
      const removedOverrides = await cascadeDeleteOverrides(db, ids);
      res.json({ success: true, deleted: ids.length, ...(removedOverrides ? { removedOverrides } : {}) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ตั้งวันเริ่ม/สิ้นสุดมีผลของหลายราคาพร้อมกัน (เขียนครั้งเดียว) — ใช้ตอนอัปเดตราคาทั้งสาขา (ปิดเก่า/เปิดใหม่)
  app.post('/api/rate-masters/bulk-set-effective', requireRateEditor, async (req, res) => {
    try {
      const { ids, effectiveTo, effectiveFrom } = req.body as { ids: string[]; effectiveTo?: string | null; effectiveFrom?: string };
      if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ต้องส่ง ids เป็น array' });
      const idset = new Set(ids);
      const db = await getDb();
      let n = 0;
      const now = new Date().toISOString();
      const changed: RateMaster[] = [];
      db.rateMasters = db.rateMasters.map((r) => {
        if (!idset.has(r.id)) return r;
        n++;
        const next = {
          ...r,
          ...(effectiveTo !== undefined ? { effectiveTo } : {}),
          ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
          updatedAt: now,
        };
        changed.push(next);
        return next;
      });
      await saveRecords('rateMasters', changed); // เขียนเฉพาะรายการที่แก้
      res.json({ success: true, count: n });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---- ประวัติการแก้ "ราคาเฉพาะรอบ" ----
  // ราคาที่คิดเงินจริงคือราคาเฉพาะรอบ ไม่ใช่ราคาหลัก แต่เดิมบันทึกประวัติเฉพาะราคาหลัก
  // -> แก้ราคาเฉพาะรอบแล้วไม่มีร่องรอย ตามไม่ได้ว่าใครแก้เมื่อไหร่ (เจ้าของสั่งเพิ่ม 9 ก.ย.69)
  // ใช้ตาราง rateMasterHistory เดียวกัน + ใส่ cycleId เพื่อแยกว่าเป็นประวัติของงวดไหน
  //   ราคาเดิมที่ใช้เทียบ = override เดิม (ถ้ามี) ไม่งั้นราคาหลัก — ต้องตรงกับ "ราคาที่งวดนั้นคิดจริง"
  const ovHistory = (
    db: DatabaseState, o: RateOverride, oldPrice: number, by: string, reason: string
  ): RateMasterHistory | null => {
    if (Math.abs(Number(oldPrice) - Number(o.price)) < 0.0001) return null; // ราคาไม่เปลี่ยน -> ไม่บันทึก
    const cyc = db.cycles.find((c) => c.id === o.cycleId);
    return {
      id: generateId('rhist'), rateMasterId: o.rateMasterId,
      oldPrice: Number(oldPrice), newPrice: Number(o.price),
      changedBy: by, changedAt: new Date().toISOString(), changeReason: reason,
      cycleId: o.cycleId, cycleName: cyc?.name || '', branchId: o.branchId,
    };
  };
  // ราคาที่งวดนั้นคิดจริงอยู่ตอนนี้ (override ถ้ามี ไม่งั้นราคาหลัก)
  const effectiveNow = (db: DatabaseState, branchId: string, cycleId: string, rateMasterId: string): number => {
    const ex = db.rateOverrides.find((x) => x.branchId === branchId && x.cycleId === cycleId && x.rateMasterId === rateMasterId);
    if (ex) return Number(ex.price);
    const m = db.rateMasters.find((x) => x.id === rateMasterId);
    return m ? Number(m.price) : 0;
  };

  // ราคาเฉพาะรอบ: สร้างหรืออัปเดต (1 รอบ + 1 ราคาหลัก = 1 override)
  app.post('/api/rate-overrides/upsert', requireRateEditor, async (req, res) => {
    try {
      const { branchId, cycleId, rateMasterId, price, pieceThreshold } = req.body as RateOverride;
      if (!branchId || !cycleId || !rateMasterId) return res.status(400).json({ error: 'ข้อมูลไม่ครบ' });
      const db = await getDb();
      const before = effectiveNow(db, branchId, cycleId, rateMasterId); // เก็บก่อนแก้
      let o = db.rateOverrides.find((x) => x.branchId === branchId && x.cycleId === cycleId && x.rateMasterId === rateMasterId);
      if (o) { o.price = price; o.pieceThreshold = pieceThreshold ?? null; }
      else {
        o = { id: generateId('rov'), branchId, cycleId, rateMasterId, price, pieceThreshold: pieceThreshold ?? null };
        db.rateOverrides.push(o);
      }
      await saveRecord('rateOverrides', o); // เขียนแค่ record เดียว (ไม่เขียนทั้ง DB) เบามากแม้ server ฟรี
      const h = ovHistory(db, o, before, req.body?.updatedBy || 'user', 'แก้ราคาเฉพาะรอบ');
      if (h) { db.rateMasterHistory.push(h); await saveRecord('rateMasterHistory', h); }
      res.json(o);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ราคาเฉพาะรอบเป็นชุด (บันทึกหลายช่องทีเดียว = เขียน DB ครั้งเดียว กัน server ฟรีล่มตอนบันทึกเยอะ)
  app.post('/api/rate-overrides/bulk-upsert', requireRateEditor, async (req, res) => {
    try {
      const items = (req.body?.items || []) as RateOverride[];
      if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'ต้องส่ง items เป็น array' });
      const db = await getDb();
      const changed: RateOverride[] = [];
      const hists: RateMasterHistory[] = [];
      for (const it of items) {
        const { branchId, cycleId, rateMasterId, price, pieceThreshold } = it;
        if (!branchId || !cycleId || !rateMasterId) continue;
        const before = effectiveNow(db, branchId, cycleId, rateMasterId); // ต้องอ่านก่อนแก้ทุกตัว
        let o = db.rateOverrides.find((x) => x.branchId === branchId && x.cycleId === cycleId && x.rateMasterId === rateMasterId);
        if (o) { o.price = price; o.pieceThreshold = pieceThreshold ?? null; }
        else { o = { id: generateId('rov'), branchId, cycleId, rateMasterId, price, pieceThreshold: pieceThreshold ?? null }; db.rateOverrides.push(o); }
        changed.push(o);
        const h = ovHistory(db, o, before, req.body?.updatedBy || 'user', 'แก้ราคาเฉพาะรอบ');
        if (h) hists.push(h);
      }
      await saveRecords('rateOverrides', changed); // multi-path update = 1 round-trip (ไม่เขียนทั้ง DB)
      if (hists.length) { db.rateMasterHistory.push(...hists); await saveRecords('rateMasterHistory', hists); }
      res.json({ success: true, count: changed.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== TRIP DOCUMENTS =====================
  // บันทึก trip ที่ผ่าน Review (รับ extracted + คำนวณใหม่ฝั่ง server)
  app.post('/api/trips', async (req, res) => {
    try {
      const { extracted, fileName, branchId, overwrite, jastranNo, jastranSig: sigSeen, jastranPlate: plateSeen } = req.body as {
        extracted: ExtractedTripDocument; fileName: string; branchId: string; overwrite?: boolean; jastranNo?: string; jastranSig?: string;
        jastranPlate?: string;   // r52: ทะเบียนในจัสทรานชุดที่คนตรวจเปิดดู (ไฟล์อาจใหม่กว่าตอนกดบันทึก)
      };
      if (!branchId) return res.status(400).json({ error: 'ต้องระบุสาขา' });
      // guard เพดานหลวม: ใบจริงมี ~10-40 จุด; เกิน 1,000 = ข้อมูล parse เพี้ยน ไม่ใช่ใบจริง
      if ((extracted?.receipts?.length || 0) > 1000) {
        return res.status(422).json({ error: `ใบนี้มีใบรับมากผิดปกติ (${extracted.receipts.length} จุด) — ตรวจไฟล์ว่าถูกต้องไหม` });
      }
      const db = await getDb();
      await cyclesSettled();

      // 📅 เปิดรอบอัตโนมัติ: จัดใบเข้ารอบตาม "วันที่ในใบ" (1-15 / 16-สิ้นเดือน) สร้างรอบให้ถ้ายังไม่มี
      const resolved = resolveCycleForDate(db, extracted.documentDate);
      if (resolved.invalid || !resolved.cycle) {
        return res.status(400).json({ error: `วันที่ในใบไม่ถูกต้อง (${extracted.documentDate || 'ว่าง'}) — ระบุรอบอัตโนมัติไม่ได้ กรุณาแก้วันที่ออกให้ถูกต้อง` });
      }
      if (resolved.closed) {
        return res.status(400).json({ error: `รอบ "${resolved.cycle.name}" ถูกปิดอยู่ — ต้องให้ HQ เปิดรอบก่อนจึงบันทึกได้` });
      }
      const cycle = resolved.cycle;

      const trip = recomputeTrip(db, cycle, extracted, fileName || 'manual.pdf', branchId);

      // 🔒 กฎเหล็ก: ใบกระจายต้องส่งเสร็จอย่างน้อย 1 จุด ถึงคิดค่าเที่ยวได้
      //    UI ซ่อนปุ่มไว้แล้ว แต่ flag _notDelivered ถูกตัดทิ้งก่อนส่งมา (เป็น field แสดงผล)
      //    -> ตรวจย้อนกับไฟล์ต้นทางจากจัสทรานแทน ด่านนี้บายพาสจากฝั่ง client ไม่ได้
      //    ใบที่คีย์เอง/นำเข้าไฟล์ ไม่มีในไฟล์จัสทราน -> ไม่โดนด่านนี้ (ทำงานเหมือนเดิม)
      const srcDate = /^จัสทราน\s+(\d{4}-\d{2}-\d{2})$/.exec(String(fileName || ''))?.[1];
      let srcDocNos: string[] = [];   // เลขใบตามไฟล์จัสทราน (ใช้ตรวจรหัสสาขาต้นทาง แม้ผู้ใช้แก้เลขใบในหน้าตรวจ)
      if (srcDate) {
        try {
          // ต้องอ่านรวมทุกแหล่ง — ใบจากจัสทรานเครื่องอื่นอยู่คนละไฟล์ ถ้าอ่านแค่แหล่งหลักจะหาไม่เจอ = ด่านหลุด
          const raw = await readDay(srcDate);
          const no = (trip.documentNo || '').trim();
          // ⚠️ ห้ามหาด้วยเลขใบอย่างเดียว — คนแก้เลขใบตอนตรวจได้ แก้แล้วจะหาไม่เจอ = หลุดด่าน
          //    จึงหาเผื่อด้วย "เลขใบรับ" ซึ่งไม่ได้อยู่ในช่องที่แก้กันตามปกติ
          const rcpKeys = new Set(
            (extracted?.receipts || []).map((r: any) => String(r?.receiptNo || '').trim()).filter(Boolean)
          );
          const src = (raw.docs || []).find((x: any) => {
            if (String(x?.documentNo || '').trim() === no) return true;
            if (!rcpKeys.size) return false;
            return (x?.receipts || []).some((r: any) => rcpKeys.has(String(r?.receiptNo || '').trim()));
          });
          // เลขใบต้นทางสำหรับด่านรหัสสาขา: หาเลขใบตรงก่อน · ไม่เจอค่อยหาจาก "ใบรับ + ทะเบียนเดียวกัน"
          //   ห้ามใช้ใบรับอย่างเดียว — ใบรับชุดเดียวกันอยู่ในใบลากยาวของสาขาอื่นได้ (เช่น B16... อยู่ใน JB08 หางลาก
          //   ก่อนกระจายเป็น JB16) ถ้าไปจับใบลากยาวมา ใบที่ถูกต้องจะโดนบล็อกผิด
          //   ถ้าแก้ทั้งเลขใบและทะเบียน -> ใช้ "ทุกใบที่มีใบรับร่วม" แล้วบล็อกถ้ามีใบไหนไม่ใช่ของสาขานี้
          const shares = (x: any) => rcpKeys.size > 0 && (x?.receipts || []).some((r: any) => rcpKeys.has(String(r?.receiptNo || '').trim()));
          const exact = (raw.docs || []).find((x: any) => String(x?.documentNo || '').trim() === no);
          const samePlate = exact ? null : (raw.docs || []).find((x: any) => shares(x)
            && normPlate(String(x?.plateNo || '')) === normPlate(String(extracted?.plateNo || '')));
          const cands = exact ? [exact] : samePlate ? [samePlate] : (raw.docs || []).filter(shares);
          srcDocNos = cands.map((x: any) => String(x?.documentNo || '').trim()).filter(Boolean);
          if (src && isNotDelivered(src)) {
            return res.status(400).json({
              error: `ใบ ${no} ยังไม่ส่งเสร็จสักจุด (0/${src._totalReceipts ?? '?'}) — ยังคิดค่าเที่ยวไม่ได้ ต้องรอส่งของเสร็จก่อน`,
            });
          }
        } catch { /* ไม่มีไฟล์/อ่านไม่ได้ -> ปล่อยผ่าน (ไม่บล็อกงานเพราะไฟล์หาย) */ }
      }

      // 🔄 จำว่า "ตอนบันทึก จัสทรานเป็นอย่างไร" -> ภายหลังแยกได้ว่าที่ต่างกันเพราะจัสทรานแก้ หรือทีมแก้เอง
      //    พลาดไม่ทำให้บันทึกใบล้ม (ไม่มี = เทียบแบบเดิม)
      try {
        const no = String(jastranNo || trip.documentNo || '').trim();
        for (const dt of srcDatesOf(trip)) {
          const jd = no ? (await readDay(dt)).docs.find((x: any) => String(x?.documentNo || '').trim() === no) : null;
          if (!jd) continue;
          // คนแก้เลขใบตอนตรวจ -> เลขต้นทางต้องมีใบรับร่วมกันจริง (กันผูกผิดใบ)
          if (no !== (trip.documentNo || '').trim() && !(jd.receipts || []).some((r: any) => r?.receiptNo && trip.receipts.some((x) => x.receiptNo === r.receiptNo))) break;
          const now = jastranSig(jd), edited = !!mergeTrip(db, trip, jd).diff;
          // ตรงกับจัสทรานล่าสุด -> จบ · ไม่ตรง: จำชุดที่คนตรวจเห็นจริง (อาจเก่ากว่าไฟล์ล่าสุด ถ้า agent ส่งเข้ามาระหว่างตรวจ)
          trip.jastranSeen = { no, sig: edited ? String(sigSeen || '').slice(0, 16) : now, edited };
          // r52: จำทะเบียนในจัสทรานตอนบันทึก -> ทีมพิมพ์ทะเบียนต่างจากจัสทราน (จัสทรานผิด) จะไม่ถูกเปลี่ยนกลับ
          //   จนกว่าจัสทรานจะเปลี่ยนรถของใบนี้เอง (ดู evalPlateSync)
          //   ใช้ทะเบียนชุดที่คนตรวจเห็น — ถ้า agent ส่งไฟล์ใหม่ (รถเปลี่ยน) ระหว่างตรวจ ใบจะยังตามจัสทรานล่าสุดได้
          trip.jastranPlateSeen = String(typeof plateSeen === 'string' ? plateSeen : (jd.plateNo || '')).trim();
          break;
        }
      } catch (e: any) { console.error('[jastran-sync] จำข้อมูลตอนบันทึกไม่สำเร็จ:', e.message); }

      // 🏷 สาขาต้นทาง: JB + 2 หลัก = สาขาที่กระจายสินค้า (กฎเจ้าของ 7 ธ.ค.69) — ใบรหัสอื่นห้ามคิดเงินที่สาขานี้
      //    เช่น JB16 (เชียงราย) ห้ามบันทึกที่เชียงใหม่ แม้รถลงไว้ 2 สาขา · JB13 (งาน EKP) ไม่ใช่สาขาใดในระบบ
      //    ตรวจทั้งเลขใบที่ส่งมาและเลขใบตามไฟล์จัสทราน (กันแก้เลขใบในหน้าตรวจเพื่อเลี่ยงด่าน)
      //    สาขาที่ยังไม่ตั้งรหัส = ไม่ตรวจ (ทำงานแบบเดิม)
      {
        const myBranch = db.branches.find((b) => b.id === branchId);
        let msg = originBlockMessage(trip.documentNo, myBranch, db.branches);
        // ใบต้นทาง: ทุกใบที่จับคู่ได้ต้องเป็นของสาขานี้ — ปนใบสาขาอื่นแม้ใบเดียว = กำกวม -> บล็อก (เรื่องเงิน ปลอดภัยไว้ก่อน, Codex P1)
        //   ใบปกติจับคู่ด้วยเลขใบตรง/ทะเบียนเดียวกันได้ 1 ใบเสมอ -> ไม่โดนผลข้างเคียง (เทสต์ A7: ใบรับซ้ำกับใบลากยาวยังบันทึกได้)
        const badSrc = srcDocNos.find((n) => !originAllowed(n, myBranch, db.branches));
        if (!msg && badSrc) msg = originBlockMessage(badSrc, myBranch, db.branches);
        if (msg) return res.status(422).json({ error: `${msg} — บันทึกไม่ได้` });
      }

      // 🔁 กันบิลซ้ำจากจัสทราน — จุดที่สาขาไม่มีราคาจังหวัดนั้นเลยใน Master
      //    เหตุ: บิลสหพัฒน์เลข E ต้องคีย์พร้อมปี (E048130/69) ถ้าลืม "/69"
      //    จัสทรานไปดึงบิลเก่าปีก่อนที่เลขตรงกันมาผูก -> จุดสาขาอื่นหลุดเข้าใบ = คิดเงินผิด
      //    UI บล็อกไว้แล้ว แต่ด่านนี้กันการยิง API ตรง (client บายพาสไม่ได้)
      //    ตรวจกับข้อมูลจริง 1,012 ใบ / 7,830 จุด -> โดนแค่ 4 ใบ (0.4%) จึงบล็อกได้ปลอดภัย
      {
        const myRates = db.rateMasters.filter((r) => r.status === 'active' && r.branchId === branchId);
        // ราคาที่ "รถคันนี้ใช้ได้จริง" — ต้องกรองกลุ่มเหมือน recomputeTrip (ดูบรรทัด ~86)
        //   ถ้าไม่กรอง: ราคา collect_back ของกลุ่มอื่นจะทำให้จุดนอกพื้นที่ถูกยกเว้น
        //   ทั้งที่ตอนคิดเงินจริงรถกลุ่มนี้ใช้ราคานั้นไม่ได้ = ปล่อยของที่ควรจับให้หลุด (Codex P2)
        //   ตอนนี้ยังไม่มีราคา collect_back ที่ผูกกลุ่ม (0/5) แต่ admin เพิ่มได้ทุกเมื่อ
        const myGroup = db.vehicles.find((v) => v.branchId === branchId && v.status === 'active' &&
          normPlate(v.plateNo) === normPlate(extracted.plateNo))?.rateGroup || '';
        const myGroupRates = myRates.filter((r) => !r.rateGroup || r.rateGroup === myGroup);
        const branchProvinces = new Set(
          myRates.filter((r) => r.provinceName).map((r) => String(r.provinceName).trim())
        );
        // ตัวย่อจังหวัด (matchRate รับตัวย่อด้วย) -> ถ้าไม่ส่งมา ใบที่เขียนย่อจะโดนบล็อกผิด
        const branchShorts = new Set(
          myRates.filter((r) => r.provinceShort).map((r) => String(r.provinceShort).trim())
        );
        const bad = suspectDupReceipts(
          // r.provinceRaw จาก recomputeTrip ผ่าน fallback + กฎแก้ปลายทางมาแล้ว (calc.ts ~401)
          // ใช้ค่านี้ให้ตรงกับที่ UI เตือน (UI อ่านจาก prev.receipts ตัวเดียวกัน)
          (trip.receipts || []).map((r: any) => ({
            receiptNo: r.receiptNo,
            provinceRaw: r.provinceRaw || trip.provinceRaw,
            totalQty: r.totalQty,
            // ต้องส่ง items/ชื่อผู้ส่ง-ผู้รับ ไปด้วย ไม่งั้นงาน "เก็บคืน" จะถูกบล็อก
            // (ปลายทางนอกพื้นที่ได้เป็นปกติ เพราะเป็นขากลับ ไม่ใช่จุดกระจาย)
            items: r.items,
            districtRaw: r.districtRaw,
            senderName: r.senderName,
            receiverName: r.receiverName,
          })),
          branchProvinces,
          branchShorts,
          undefined,
          // ยกเว้นเฉพาะจุดที่ "คิดเป็นเก็บคืนได้จริง" (มีราคารองรับ) — เกณฑ์เดียวกับ calc.ts
          makeCollectBackCheck(myGroupRates, {
            refDate: trip.documentDate || extracted.documentDate || '',
            collectBackHalfPiece: db.branches.find((b) => b.id === branchId)?.collectBackHalfPiece,
          })
        );
        if (bad.length) {
          const where = [...new Set(bad.map((r: any) => `จ.${String(r.provinceRaw || '?').trim()}`))].join(', ');
          const list = bad.map((r: any) => r.receiptNo || '(ไม่มีเลข)').slice(0, 5).join(', ');
          return res.status(422).json({
            error: `สงสัยบิลซ้ำจากจัสทราน ${bad.length} จุด (${where}) — ใบรับ: ${list} · ` +
              `สาขานี้ไม่มีราคาจังหวัดดังกล่าวใน Master จึงวิ่งไม่ได้จริง (มักเกิดจากบิลสหพัฒน์เลข E ที่ไม่ได้ใส่ /ปี เช่น E048130/69) ` +
              `— ให้ลบจุดนั้นออกก่อนบันทึก`,
          });
        }
      }

      // 🔒 กฎเหล็ก: เลขใบกระจายห้ามซ้ำภายในสาขา (ทุกรอบ) — ซ้ำ = การเงินผิดเพี้ยน
      // overwrite:true = ผู้ใช้ยืนยันทับใบเดิม (ไฟล์แก้/พิมพ์ใหม่) -> ลบใบเดิมแล้วบันทึกใหม่แทน 409
      // NOTE: ยังไม่ลบตรงนี้ (Codex P2) — ลบหลัง validation ครบ กันข้อมูลหายเมื่อ validate ล้มเหลว
      const docNo = (trip.documentNo || '').trim();
      const dupsToRemove: TripDocument[] = [];
      if (docNo) {
        const dups = db.tripDocuments.filter(
          (t) => t.branchId === branchId && (t.documentNo || '').trim() === docNo
        );
        // 🔒 ด่านที่ 2: ซ้ำ "ข้ามสาขา" — หน้าดึงจากจัสทรานทำให้ใบทะเบียนไม่รู้จัก
        //    ปรากฏกับทุกสาขา ถ้าเช็คแค่สาขาตัวเอง สองสาขาจะบันทึกใบเดียวกันได้ = จ่ายซ้ำ
        //    ตรวจข้อมูลจริงแล้ว 1,012 ใบไม่มีเลขซ้ำข้ามสาขาเลย -> เพิ่มด่านนี้ไม่กระทบของเดิม
        //    ไม่ให้ overwrite ข้ามสาขา (ใบของสาขาอื่น ห้ามลบทับ)
        if (!dups.length) {
          const other = db.tripDocuments.find(
            (t) => t.branchId !== branchId && (t.documentNo || '').trim() === docNo
          );
          if (other) {
            const b = db.branches.find((x) => x.id === other.branchId);
            return res.status(409).json({
              error: `เลขใบกระจาย ${docNo} ถูกบันทึกไปแล้วโดยสาขา "${b?.name || other.branchId}" — ห้ามบันทึกซ้ำ (ถ้าเป็นใบของสาขาคุณจริง ให้สาขานั้นลบออกก่อน)`,
            });
          }
        }
        if (dups.length) {
          if (!overwrite) {
            const dup = dups[0];
            const dupCycle = db.cycles.find((c) => c.id === dup.cycleId);
            const where = dup.cycleId === cycle.id ? 'ในรอบนี้' : `ในรอบ "${dupCycle?.name || dup.cycleId}"`;
            return res.status(409).json({ error: `เลขใบกระจาย ${docNo} ซ้ำ — มีอยู่แล้ว${where} (ห้ามบันทึกซ้ำ ถ้าต้องการแก้ ให้ลบใบเดิมก่อน)`, canOverwrite: true, dupCycleName: dupCycle?.name || dup.cycleId });
          }
          // 🔒 ห้ามทับใบที่อยู่ในรอบปิด (ประวัติการเงินถูกล็อก) — กันแก้ย้อนหลังผ่านการทับ
          const closedDup = dups.find((d) => db.cycles.find((c) => c.id === d.cycleId)?.status === 'closed');
          if (closedDup) {
            const cn = db.cycles.find((c) => c.id === closedDup.cycleId)?.name || closedDup.cycleId;
            return res.status(400).json({ error: `ทับไม่ได้ — ใบเดิมอยู่ในรอบ "${cn}" ที่ปิดแล้ว (ประวัติล็อก) ให้ HQ เปิดรอบก่อนจึงแก้ได้` });
          }
          dupsToRemove.push(...dups); // ทับ: จำใบเดิมไว้ ลบทีหลัง (หลัง validate ครบ)
        }
      }

      // บังคับ: ผู้ส่งที่ต้องกรอกกล่อง แต่ยังไม่กรอก -> บันทึกไม่ได้
      const missingBox = trip.receipts.find((r) => r.requiresManualBox && (r.manualBoxQty == null || r.manualBoxQty <= 0));
      if (missingBox) {
        return res.status(400).json({ error: `ใบรับ ${missingBox.receiptNo}: ต้องกรอกจำนวนกล่องก่อนบันทึก (ผู้ส่งส่งเป็นชิ้น)` });
      }
      // 🔒 ราคาชนกัน: แถวชื่อเดียวกันราคาไม่เท่ากัน -> ห้ามบันทึกจนกว่า admin เลือกราคาที่ถูก (r51)
      const clash = trip.warnings.filter(isConflictWarning);
      if (clash.length) return res.status(422).json({ error: clash[0], rateConflict: true });
      // ใบแรกของงวด -> เปิดงวดจริงตอนนี้ (หลัง validate ครบ กันงวดเปล่า) พร้อมคัดลอกราคาเฉพาะรอบ
      let savedCycle = cycle, copiedOverrides = 0;
      if (resolved.created) {
        const o = await openCycle(db, cycle);
        savedCycle = o.cycle; copiedOverrides = o.copiedOverrides;
        if (savedCycle.status === 'closed') return res.status(400).json({ error: `รอบ "${savedCycle.name}" ถูกปิดอยู่ — ต้องให้ HQ เปิดรอบก่อนจึงบันทึกได้` });
        trip.cycleId = savedCycle.id;
        // ระหว่างรอเปิดงวด อาจมีคนบันทึกเลขใบเดียวกันเข้ามาก่อน -> เช็คซ้ำอีกครั้ง
        const late = docNo && db.tripDocuments.find((t) => (t.documentNo || '').trim() === docNo && !dupsToRemove.some((d) => d.id === t.id));
        if (late) return res.status(409).json({ error: `เลขใบกระจาย ${docNo} เพิ่งถูกบันทึกไปแล้ว (ห้ามบันทึกซ้ำ)` });
      }
      // ✅ ผ่านทุก validation แล้ว -> ค่อยลบใบเดิม (overwrite) กันข้อมูลหายเมื่อ validate ล้มเหลว
      const removedDupIds = dupsToRemove.map((d) => d.id);
      if (removedDupIds.length) db.tripDocuments = db.tripDocuments.filter((t) => !removedDupIds.includes(t.id));
      trip.isVerified = true;
      // ทับใบเดิม (เช่น ปรับตามจัสทราน) -> พกประวัติการปรับเดิมมาด้วย + จดครั้งนี้
      // r52: ทับใบเดิมแล้วทะเบียนเปลี่ยน -> รายได้/รายการหักที่ผูกเลขใบนี้ (งวดเดียวกัน ไม่ใช่สัญญาผ่อน) ย้ายตามคันใหม่
      //   กติกาเดียวกับ applyPlateSync — ไม่งั้นค่าเที่ยวไปคันใหม่ แต่รายได้เพิ่มของใบนี้ค้างจ่ายคันเดิม (รีวิว r52)
      let movedDeds: DeductionEntry[] = [];
      if (dupsToRemove.length) {
        const o = dupsToRemove[0];
        const plateChanged = normPlate(o.plateNo) !== normPlate(trip.plateNo);
        if (o.totalQty !== trip.totalQty || o.tripAmount !== trip.tripAmount || o.syncLog?.length || plateChanged) {
          trip.syncLog = [...(o.syncLog || []), { at: new Date().toISOString(), by: db.branches.find((b) => b.id === getSession(req)?.branchId)?.name || 'ทีม', fromQty: o.totalQty, toQty: trip.totalQty, fromAmount: o.tripAmount, toAmount: trip.tripAmount,
            ...(plateChanged ? { fromPlate: o.plateNo, toPlate: trip.plateNo } : {}), note: plateChanged ? `ทับใบเดิม (ทะเบียน ${o.plateNo} → ${trip.plateNo})` : 'ทับใบเดิม' }].slice(-20);
        }
        const oNo = (o.documentNo || '').trim();
        if (plateChanged && oNo && o.cycleId === trip.cycleId) {
          movedDeds = db.deductions.filter((d) => !d.planId && d.branchId === o.branchId && d.cycleId === o.cycleId
            && (d.docNo || '').trim() === oNo && normPlate(d.plateNo) === normPlate(o.plateNo)).map((d) => ({ ...d, plateNo: trip.plateNo }));
        }
      }
      // r52: ย้ายรายการผูกใบ "ก่อน" เขียนใบ — ล้ม = ยังไม่ทับใบเลย (ใบเดิม+รายการอยู่คันเดิมครบ ให้กดใหม่)
      //   saveRecords = Firebase update() หลาย path ในคำสั่งเดียว (ได้ทั้งชุดหรือไม่ได้เลย) จึงไม่มีกรณีย้ายไปบางรายการ
      //   ถ้าเขียนใบก่อนแล้วรายการล้ม ใบจะไปคันใหม่ แต่รายการค้างคันเดิมถาวร (ใบตรงจัสทรานแล้ว ไม่มีรอบไหนย้ายให้) (Codex r52 P2)
      const dedById = new Map(movedDeds.map((d) => [d.id, d]));
      const dedOld = new Map(db.deductions.filter((d) => dedById.has(d.id)).map((d) => [d.id, d]));
      const undoMovedDeds = () => { db.deductions = db.deductions.map((d) => (dedById.get(d.id) === d ? dedOld.get(d.id)! : d)); };
      if (movedDeds.length) {
        db.deductions = db.deductions.map((d) => dedById.get(d.id) || d);
        try { await saveRecords('deductions', movedDeds); }
        catch (e: any) {
          undoMovedDeds();
          for (const d of dupsToRemove) if (!db.tripDocuments.some((t) => t.id === d.id)) db.tripDocuments.push(d);   // คืนใบเดิมในหน่วยความจำ
          console.error('[plate-sync] ทับใบ: ย้ายรายการผูกใบไม่สำเร็จ — ยังไม่ทับใบ:', e.message);
          return res.status(500).json({ error: `ย้ายรายได้/รายการหักที่ผูกเลขใบ ${trip.documentNo} ไปทะเบียนใหม่ไม่สำเร็จ — ยังไม่ได้ทับใบ (ข้อมูลเดิมครบ) ลองกดอีกครั้ง` });
        }
        console.log(`[plate-sync] ทับใบ ${trip.documentNo}: ย้ายรายการผูกใบ ${movedDeds.length} รายการ -> ${trip.plateNo}`);
      }
      db.tripDocuments.push(trip);
      // เขียนใบใหม่ก่อน แล้วค่อยลบใบเดิม (Codex P2) — ถ้า crash กลางทาง จะเหลือ 2 ใบ (กู้ได้)
      // ดีกว่าลบก่อน-เขียนไม่ทัน = ข้อมูลหายถาวร
      try { await saveRecord('tripDocuments', trip); }   // เขียนใบใหม่ก่อน
      catch (e) {
        // ใบใหม่เขียนไม่ได้ -> พารายการผูกใบกลับคันเดิม (ไม่งั้นรายการไปคันใหม่ แต่ใบยังเป็นคันเดิม)
        if (movedDeds.length) {
          const back = movedDeds.map((d) => dedOld.get(d.id)!).filter(Boolean);
          undoMovedDeds();
          try { await saveRecords('deductions', back); } catch (e2: any) { console.error('[plate-sync] ทับใบล้ม + คืนรายการผูกใบไม่สำเร็จ (ต้องตรวจ):', trip.documentNo, e2.message); }
        }
        throw e;
      }
      for (const id of removedDupIds) if (id !== trip.id) await removeRecord('tripDocuments', id); // แล้วลบเก่า
      // 🔁 ค่าขนกลับอัตโนมัติ: ใบนี้มีหมายเหตุ "มีค่าขนกลับ" ในจัสทรานไหม (อ่านไฟล์ของวันในใบ) -> บวกให้เลย
      //    พลาดไม่ทำให้การบันทึกใบล้ม (ใบบันทึกไปแล้ว) — ยังกดบวกเองที่หน้าดึงจัสทรานได้
      let _returnFee: any = null;
      try {
        // อ่านทั้ง "วันของไฟล์จัสทรานที่ดึงมา" (fileName = "จัสทราน YYYY-MM-DD") และวันที่ในใบ — 2 วันนี้ต่างกันได้ (Codex P2)
        const srcDate = (/^จัสทราน (\d{4}-\d{2}-\d{2})$/.exec(String(trip.fileName || '')) || [])[1];
        let jd: any = null;
        for (const dt of [...new Set([srcDate, trip.documentDate].filter(Boolean))] as string[]) {
          const day = await readDay(dt);
          jd = day.docs.length ? jastranDocForTrip(day.docs, trip) : null;
          if (jd) break;
        }
        // มีใบในจัสทราน -> ตัดสินตามหมายเหตุล่าสุดเสมอ (ว่าง = ถอนรายการอัตโนมัติเดิมถ้ามี เช่นตอนทับใบเดิม)
        if (jd) {
          const r = await autoAddReturnFee(db, trip, String(jd.remark || ''));
          if (r.added) _returnFee = { added: r.added.amount };
          else if (parseReturnFee(String(jd.remark))) _returnFee = { skip: r.skip };
        }
      } catch (e: any) { console.error('[return-fee:auto] ตอนบันทึกใบ ล้มเหลว:', e.message); }
      res.status(201).json({ ...trip, _cycle: savedCycle, _cycleCreated: resolved.created, _copiedOverrides: copiedOverrides, _overwritten: removedDupIds.length, _returnFee });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/trips/:id', async (req, res) => {
    try {
      const db = await getDb();
      db.tripDocuments = db.tripDocuments.filter((t) => t.id !== req.params.id);
      await removeRecord('tripDocuments', req.params.id);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 🛟 กู้คืนใบกระจายจากไฟล์สำรอง — เขียนค่าที่ส่งมา "ตรงๆ" ไม่คำนวณใหม่
  //
  // ทำไมต้องมี: ระบบไม่เคยมีทางเขียนใบกลับเป็นค่าเดิมเลย มีแต่ recalculate
  // ซึ่งคำนวณด้วยราคา "ปัจจุบัน" -> ถ้าแก้ใบงวดเก่าพลาด จะย้อนกลับไม่ได้เลย
  // (เจอจริง 8 ก.ย.69: recalc 1,961 ใบงวด มิ.ย.-ส.ค. ด้วยราคา ก.ย. แล้วย้อนไม่ได้
  //  เพราะราคาเดิมของงวดนั้นไม่มีใน rateOverrides และราคาหลักถูกทับไปแล้ว)
  //
  // กติกาความปลอดภัย:
  //   - ต้องเป็น admin (แก้ยอดเงินโดยตรง = สิทธิ์สูงสุด)
  //   - ใบต้องมีอยู่จริง + id/branchId/cycleId ต้องตรงกับของเดิม (กันเขียนผิดใบ/ผิดสาขา)
  //   - รอบต้องเปิดอยู่ (รอบปิด = ห้ามแตะ เหมือนทุก endpoint)
  //   - ?dryRun=1 -> บอกว่าจะเปลี่ยนอะไร โดยไม่เขียน
  app.post('/api/trips/restore', requireRateEditor, async (req, res) => {
    try {
      const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
      const trips = Array.isArray(req.body?.trips) ? (req.body.trips as TripDocument[]) : null;
      if (!trips || !trips.length) return res.status(400).json({ error: 'ต้องส่ง trips (array ของใบที่จะกู้คืน)' });
      if (trips.length > 500) return res.status(400).json({ error: `ส่งมามากเกินไป (${trips.length}) — แบ่งเป็นชุดละไม่เกิน 500 ใบ` });

      const db = await getDb();
      const byId = new Map(db.tripDocuments.map((t) => [t.id, t]));
      const restored: TripDocument[] = [];
      const changes: { docNo: string; old: number; new: number; delta: number }[] = [];
      const problems: string[] = [];

      for (const t of trips) {
        const cur = byId.get(t.id);
        if (!cur) { problems.push(`${t.documentNo || t.id}: ไม่พบใบนี้ในระบบ`); continue; }
        // กันเขียนผิดใบ: ต้องเป็นใบเดียวกันจริงๆ ทั้งเลขใบ/สาขา/รอบ
        if ((cur.documentNo || '') !== (t.documentNo || '')) { problems.push(`${t.documentNo}: เลขใบไม่ตรงกับ id นี้ (${cur.documentNo})`); continue; }
        if (cur.branchId !== t.branchId) { problems.push(`${t.documentNo}: สาขาไม่ตรง`); continue; }
        if (cur.cycleId !== t.cycleId) { problems.push(`${t.documentNo}: รอบไม่ตรง`); continue; }
        const cyc = db.cycles.find((c) => c.id === cur.cycleId);
        if (!cyc) { problems.push(`${t.documentNo}: ไม่พบรอบ`); continue; }
        if (cyc.status === 'closed') { problems.push(`${t.documentNo}: รอบ "${cyc.name}" ปิดอยู่`); continue; }

        const delta = round2(Number(t.tripAmount || 0) - Number(cur.tripAmount || 0));
        if (Math.abs(delta) > 0.0001 || cur.rateType !== t.rateType) {
          changes.push({ docNo: cur.documentNo, old: Number(cur.tripAmount || 0), new: Number(t.tripAmount || 0), delta });
        }
        // คง id/branchId/cycleId ของจริงไว้เสมอ (ไม่เชื่อค่าที่ส่งมา 100%)
        // ใบในช่วงที่ปรับตามจัสทรานอัตโนมัติ: พักไว้ ไม่งั้นรอบดึงถัดไปจะทับค่าที่เพิ่งกู้
        restored.push({ ...t, id: cur.id, branchId: cur.branchId, cycleId: cur.cycleId, ...(inSyncScope(db, cur) ? { syncHold: true } : {}) });
      }

      const summary = {
        total: trips.length,
        willRestore: restored.length,
        changedCount: changes.length,
        totalDelta: round2(changes.reduce((s, c) => s + c.delta, 0)),
        changes: changes.slice(0, 100),
        problems: problems.slice(0, 50),
        problemCount: problems.length,
      };
      if (dryRun) return res.json({ dryRun: true, ...summary });
      if (!restored.length) return res.status(422).json({ error: 'ไม่มีใบที่กู้คืนได้', ...summary });

      const idx = new Map(db.tripDocuments.map((t, i) => [t.id, i]));
      for (const t of restored) {
        const i = idx.get(t.id);
        if (i != null) db.tripDocuments[i] = t;
      }
      await saveRecords('tripDocuments', restored);
      res.json({ success: true, ...summary });
    } catch (err: any) {
      console.error('trips/restore error:', err);
      res.status(500).json({ error: `กู้คืนไม่สำเร็จ: ${err.message}` });
    }
  });

  // Recalculate: คำนวณ trip เดิมทั้งรอบใหม่ด้วย master ปัจจุบัน
  // ?dryRun=1 -> คำนวณเทียบ old vs new แล้วคืน diff โดยไม่บันทึก (ดูก่อนแตะข้อมูลจริง)
  app.post('/api/cycles/:id/recalculate', async (req, res) => {
    try {
      const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
      const db = await getDb();
      const cycle = db.cycles.find((c) => c.id === req.params.id);
      if (!cycle) return res.status(404).json({ error: 'ไม่พบรอบ' });

      // คำนวณใหม่จาก trip เดิม (ไม่แก้ cache จนกว่าจะ apply จริง)
      //
      // ⚠️ ห้ามส่ง rateChoice = t.rateType (เคยส่ง — เป็นบั๊กที่ทำให้ recalculate ไร้ผล)
      //   rateChoice = "ผู้ใช้บังคับเลือกเอง" ซึ่งชนะการเลือกอัตโนมัติเสมอ (calc.ts:746)
      //   แต่ t.rateType คือ "ผลลัพธ์ที่ระบบเลือกตอนบันทึก" ไม่ใช่เจตนาของผู้ใช้
      //   ส่งกลับเข้าไป = ล็อกผลเดิมไว้ -> ใบที่บันทึกตอนราคายังไม่ครบจะคิดชิ้นค้างตลอดไป
      //   แม้ราคาเหมาจะเข้าระบบทีหลังและสูงกว่า (กติกาคือเลือกยอดสูงกว่า)
      //   เจอจริง 7 ก.ย.69: 34 ใบทั่ว 4 สาขา คิดเงินขาดรวม 24,401.76 บาท
      //   กด "คำนวณใหม่" กี่ครั้งก็ไม่ขยับ เพราะ rateChoice ล็อกไว้
      // ส่งเฉพาะ rateChoiceLocked = "ผู้ใช้กดเลือกเอง" เท่านั้น (null = ให้ระบบเลือกใหม่)
      //   -> ใบที่คนจงใจเลือก คงไว้ตามเจตนา · ใบที่ระบบเลือกให้ คำนวณใหม่ตามราคาปัจจุบัน
      const recompute = (t: TripDocument): TripDocument => {
        const extracted: ExtractedTripDocument = {
          documentNo: t.documentNo,
          documentDate: t.documentDate,
          plateNo: t.plateNo,
          provinceRaw: t.provinceRaw,
          districtRaw: t.districtRaw,
          rateChoice: t.rateChoiceLocked ?? undefined,
          docNote: t.docNote,
          receipts: t.receipts.map((r) => ({
            receiptNo: r.receiptNo,
            receiverName: r.receiverName,
            senderName: r.senderName,
            items: r.items,
            provinceRaw: r.provinceRaw,
            districtRaw: r.districtRaw,
            manualBoxQty: r.manualBoxQty ?? undefined,
          })),
        };
        const recomputed = recomputeTrip(db, cycle, extracted, t.fileName, t.branchId);
        return { ...recomputed, id: t.id, isVerified: t.isVerified, createdAt: t.createdAt, ...syncMeta(t) };
      };

      // เลือกเฉพาะใบที่ระบุ (docNos) — สำหรับแก้ราคาเจาะจงหลัง master เปลี่ยน โดยไม่ให้
      // ราคา master ตัวอื่นที่แก้หลังใบบันทึกรั่วเข้าใบทั้งรอบ (เคยเกือบพลาด: recalc ทั้งรอบ
      // จะเปลี่ยน 126 ใบ +2,889 ทั้งที่ตั้งใจแก้ 6 ใบชัยนาท -274)
      const docNosRaw = Array.isArray(req.body?.docNos) ? req.body.docNos : null;
      const docNos: string[] = docNosRaw ? docNosRaw.map((s: any) => String(s).trim()).filter(Boolean) : [];
      // ส่ง docNos มาแต่กรองแล้วว่างหมด (เช่นเลขใบว่าง) -> ห้าม fallback เป็นทั้งรอบ (อันตราย) — 400 ชัดๆ
      if (docNosRaw && !docNos.length) {
        return res.status(400).json({ error: 'docNos ที่ส่งมาว่างทั้งหมด — ระบุเลขใบที่ต้องการ หรือไม่ส่ง docNos ถ้าต้องการทั้งรอบ' });
      }
      // เลขใบซ้ำได้ข้ามสาขา (unique ต่อสาขาเท่านั้น) — ระบุ scopeBranchId เมื่อใช้ docNos
      // เพื่อไม่ให้ recompute ใบสาขาอื่นที่บังเอิญเลขตรงกัน (Codex P2)
      const scopeBranchId: string = typeof req.body?.branchId === 'string' ? req.body.branchId : '';
      const docNoSet = new Set(docNos);
      let inCycle = db.tripDocuments.filter((t) => t.cycleId === cycle.id && (!scopeBranchId || t.branchId === scopeBranchId));
      let notFound: string[] = [];
      if (docNoSet.size) {
        const found = new Set(inCycle.map((t) => (t.documentNo || '').trim()));
        notFound = docNos.filter((n) => !found.has(n));
        inCycle = inCycle.filter((t) => docNoSet.has((t.documentNo || '').trim()));
        if (!inCycle.length) return res.status(404).json({ error: `ไม่พบใบที่ระบุในรอบนี้: ${docNos.join(', ')}` });
      }

      // ⚠️ ด่านกัน "ราคาผิดยุค" — recalc งวดเก่าที่ไม่มีราคาเฉพาะรอบ = เอาราคาปัจจุบันไปคิดงานเดือนก่อน
      //
      // ราคาส่วนกลางเปลี่ยนทุกครึ่งเดือนตามราคาน้ำมัน ระบบคิดจาก rateOverrides ของงวดนั้นก่อน
      // ถ้าปลายทางไหนไม่มี override -> ถอยไปใช้ rateMasters ปัจจุบัน
      // -> งานเดือน มิ.ย. ถูกคิดด้วยราคาที่ import เข้ามาเดือน ก.ย. = ยอดเพี้ยนทั้งงวด
      //
      // เจอจริง 8 ก.ย.69: recalc 1,961 ใบข้ามงวด มิ.ย.-ส.ค. โดยงวด มิ.ย. มี override แค่ 2 รายการ
      //   -> เกือบทั้งงวดถูกคิดด้วยราคา ก.ย. เช่น JB0826049564 (4 มิ.ย.) 4,100 -> 3,800
      //   -> ย้อนกลับไม่ได้ (ตอนนั้นยังไม่มี /api/trips/restore)
      //
      // กติกา: งวดที่ "ไม่ใช่งวดปัจจุบัน" + มีใบที่ราคาไม่ถูกล็อกไว้กับงวด -> บล็อก
      //   ปลดล็อกด้วย body.allowStaleRates=true (ผู้เรียกยืนยันว่ารู้ตัว)
      //
      // ต้องตรวจถึง "ราคาที่ใบนั้นใช้จริง" ไม่ใช่แค่ "สาขานี้มี override ไหม" (Codex P1)
      //   สาขาที่มี override แค่ 1 รายการ จะปลดล็อกทั้งสาขา แล้วใบที่ปลายทางไม่มี override
      //   ก็ยังถูกคิดด้วยราคาหลักปัจจุบันอยู่ดี = ช่องโหว่เดิมเป๊ะ
      //
      // ⚠️ วิธีตรวจต้องดูที่ "ตัวราคา (rateMasterId) ที่ใบจะใช้" ว่ามี override ของงวดนี้ไหม
      //   ห้ามเทียบด้วย "ตัวเลขราคาที่บันทึกค้างในใบ" (เวอร์ชันแรกทำแบบนั้น — บั๊ก 10 ก.ย.69):
      //   ใบที่ต้องอัปเดตคือใบที่ราคาในใบ "เก่า" อยู่แล้ว เทียบตัวเลขจึงไม่ตรงกับที่ล็อกเสมอ
      //   -> ด่านบล็อกใบที่ควรแก้ทุกใบ ทั้งที่งวดล็อกราคาครบ 81/81 = อัปเดตอัตโนมัติ (r22) ตายทั้งงวด
      //   ผลจริง: ส.ค.16-31 เชียงใหม่ 94 ใบค้างราคาเก่า รายงานต่อทะเบียนไม่ตรงกับ Master
      // ที่ถูกคือ resolve ราคาแบบเดียวกับตอนคิดเงิน (matchRate ตามกลุ่มรถ) แล้วดูว่า id นั้นล็อกหรือยัง
      //
      // วันที่ต้องใช้เวลาไทย ไม่ใช่ UTC (Codex P2) — UTC ช้ากว่าไทย 7 ชม.
      //   ตี 1 ของวันที่ 1 (ไทย) UTC ยังเป็นวันที่ 31 -> งวดปัจจุบันถูกมองเป็นงวดเก่า แล้วบล็อกผิด
      const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10); // Asia/Bangkok
      const isCurrentCycle = cycle.startDate <= today && today <= cycle.endDate;
      if (!isCurrentCycle && !req.body?.allowStaleRates) {
        // id ราคาที่ถูกล็อกไว้กับงวดนี้ (ต่อสาขา)
        const lockedIds = new Map<string, Set<string>>(); // branchId -> rateMasterId ที่มี override
        for (const o of db.rateOverrides) {
          if (o.cycleId !== cycle.id) continue;
          if (!lockedIds.has(o.branchId)) lockedIds.set(o.branchId, new Set());
          lockedIds.get(o.branchId)!.add(o.rateMasterId);
        }
        // ราคาของสาขา+กลุ่มรถ (logic เดียวกับ recomputeTrip) — cache ต่อ branch|group
        const ratesCache = new Map<string, RateMaster[]>();
        const ratesFor = (branchId: string, plateNo: string): RateMaster[] => {
          const v = db.vehicles.find((x) => x.branchId === branchId && normPlate(x.plateNo) === normPlate(plateNo) && x.status === 'active');
          const group = v?.rateGroup || '';
          const k = `${branchId}|${group}`;
          if (!ratesCache.has(k)) {
            ratesCache.set(k, db.rateMasters.filter((r) => r.branchId === branchId && (!r.rateGroup || r.rateGroup === group)));
          }
          return ratesCache.get(k)!;
        };
        // ใบไหน resolve ไปเจอราคาที่ "ไม่มี override ของงวดนี้" = จะถูกคิดด้วยราคาหลักปัจจุบัน = เสี่ยง
        const atRisk = inCycle.filter((t) => {
          const locked = lockedIds.get(t.branchId) || new Set<string>();
          const rates = ratesFor(t.branchId, t.plateNo);
          for (const r of (t.receipts || [])) {
            const m = matchRate({ provinceRaw: r.provinceRaw || t.provinceRaw || '', districtRaw: r.districtRaw || t.districtRaw || '', refDate: t.documentDate }, rates, undefined, 'normal');
            // ใบรับเคยจับราคาได้ แต่ตอนนี้จับไม่ได้แล้ว (ราคาหลักถูกลบ/ปิด/หมดอายุ) -> คิดใหม่จะได้ราคาหาย = เสี่ยง (Codex P1)
            if (r.flatPrice != null && !m.flat) return true;
            if (r.piecePrice != null && !m.piece) return true;
            for (const hit of [m.flat, m.piece]) {
              if (hit && !locked.has(hit.rateMasterId)) return true;
            }
          }
          return false; // ทุกราคาที่ใบจะใช้ล็อกครบ (หรือใบไม่เคยมีราคาเลย = ไม่มีอะไรรั่ว)
        });
        if (atRisk.length) {
          const brs = [...new Set(atRisk.map((t) => t.branchId))];
          const names = brs.map((b) => db.branches.find((x) => x.id === b)?.name || b).join(', ');
          return res.status(409).json({
            error: `รอบ "${cycle.name}" ไม่ใช่รอบปัจจุบัน และมี ${atRisk.length} ใบ (สาขา ${names}) ` +
              `ที่ราคาไม่ได้ถูกล็อกไว้กับงวดนี้ — คำนวณใหม่จะใช้ราคาหลักปัจจุบัน (คนละยุคกับตอนทำงาน) ทำให้ยอดเพี้ยน. ` +
              `ให้ตั้ง "ราคาเฉพาะรอบ" ของงวดนี้ให้ครบก่อน หรือส่ง allowStaleRates=true ถ้ายืนยันว่าต้องการจริง`,
            staleRates: true, cycleName: cycle.name, atRiskCount: atRisk.length,
            atRiskBranches: brs, atRiskDocNos: atRisk.slice(0, 20).map((t) => t.documentNo),
          });
        }
      }

      if (dryRun) {
        // จำแนกผลต่าง: <=0.10 บาท = ปัดเศษล้วน, >0.10 = ราคา/logic เปลี่ยน
        const ROUND_EPS = 0.10;
        const diffs = inCycle.map((t) => {
          const nw = recompute(t);
          const delta = round2(nw.tripAmount - t.tripAmount);
          return { docNo: t.documentNo, plate: t.plateNo, old: t.tripAmount, new: nw.tripAmount, delta };
        });
        const changed = diffs.filter((d) => Math.abs(d.delta) > 0.0001);
        const roundingOnly = changed.filter((d) => Math.abs(d.delta) <= ROUND_EPS);
        const priceChanged = changed.filter((d) => Math.abs(d.delta) > ROUND_EPS);
        const oldSum = round2(diffs.reduce((s, d) => s + d.old, 0));
        const newSum = round2(diffs.reduce((s, d) => s + d.new, 0));
        return res.json({
          dryRun: true,
          cycleId: cycle.id,
          cycleName: cycle.name,
          total: inCycle.length,
          changedCount: changed.length,
          roundingOnlyCount: roundingOnly.length,
          priceChangedCount: priceChanged.length,
          oldSum,
          newSum,
          totalDelta: round2(newSum - oldSum),
          // ใบที่เปลี่ยนราคา/logic (ต่าง > 0.10) เรียงตามผลต่างมากสุด — ต้องดูก่อน apply
          priceChanges: priceChanged.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 50),
          ...(docNoSet.size ? { scopedTo: docNos, notFound } : {}),
        });
      }

      const changed: TripDocument[] = [];
      db.tripDocuments = db.tripDocuments.map((t) => {
        if (t.cycleId !== cycle.id) return t;
        if (scopeBranchId && t.branchId !== scopeBranchId) return t;                // จำกัดสาขา (กันเลขซ้ำข้ามสาขา)
        if (docNoSet.size && !docNoSet.has((t.documentNo || '').trim())) return t; // จำกัดเฉพาะใบที่ระบุ
        const out = recompute(t);
        changed.push(out);
        return out;
      });
      await saveRecords('tripDocuments', changed);
      res.json({ success: true, count: changed.length, ...(docNoSet.size ? { scopedTo: docNos, notFound } : {}) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ตรวจผลกระทบหลังแก้ราคา: ใบที่บันทึกแล้วในรอบนี้ ที่ "ราคาที่เพิ่งแก้" match และยอดจะเปลี่ยน
  // -> UI แสดงแถบเตือน + ปุ่มอัปเดต (เรียก recalculate?docNos) — แก้ปัญหาถาวรเคสชัยนาท:
  // แก้ราคา/override หลังใบถูกบันทึก ใบเก่าค้างราคาเดิมเงียบๆ ไม่มีใครรู้จนยอดไม่ตรง
  app.post('/api/cycles/:id/rate-impact', async (req, res) => {
    try {
      const { rateMasterIds, branchId, extraProvinces, broad } = req.body as {
        rateMasterIds: string[]; branchId?: string; extraProvinces?: string[]; broad?: boolean;
      };
      if (!Array.isArray(rateMasterIds) || !rateMasterIds.length) {
        return res.status(400).json({ error: 'ต้องระบุ rateMasterIds' });
      }
      // จังหวัดเพิ่มเติมที่ต้องตรวจด้วย — เช่นแก้ "จังหวัด" ของ rate ผ่านฟอร์ม: ใบจังหวัดเดิม
      // เคย match ตัวเก่าแต่ไม่ match ตัวใหม่ -> client ส่งจังหวัดเดิมมาให้ตรวจ (Codex P2)
      const extraProvs: string[] = Array.isArray(extraProvinces)
        ? extraProvinces.map((s) => String(s).trim()).filter(Boolean) : [];
      const db = await getDb();
      const cycle = db.cycles.find((c) => c.id === req.params.id);
      if (!cycle) return res.status(404).json({ error: 'ไม่พบรอบ' });
      if (cycle.status === 'closed') return res.json({ closed: true, checked: 0, affected: [], totalDelta: 0 });
      const rates = db.rateMasters.filter((r) => rateMasterIds.includes(r.id));
      if (!rates.length) return res.status(404).json({ error: 'ไม่พบราคาที่ระบุ' });
      const bId = branchId || rates[0].branchId || '';

      // ใบในรอบ+สาขา ที่ "อาจ" เกี่ยวกับราคาที่แก้ — จับกว้างระดับจังหวัด (ไม่ใช้ matchRate แคบๆ)
      // เหตุผล (Codex P2 สองรอบ): แก้อำเภอ/วันที่มีผล/สถานะ/เงื่อนไขพิเศษ ทำให้ใบที่เคย match
      // ตัวเก่าไม่ match ตัวใหม่ -> ถ้ากรองด้วย rate ใหม่จะหลุด. จังหวัดกว้างพอครอบทั้งเก่า/ใหม่
      // (recompute + delta จริงเป็นตัวกรองชั้นสุดท้าย จึงไม่รายงานเกินจริง; recompute เพิ่มไม่กี่ใบ)
      // limitation: ถ้าแก้ "จังหวัด" ของ rate เอง ใบจังหวัดเดิมจะไม่ถูกตรวจ (พบยาก — เท่ากับสร้างเส้นทางใหม่)
      const provinceHit = (prov: string, r: RateMaster) =>
        textContains(prov, r.provinceName) || textContains(prov, (r as any).provinceShort || '') || textContains(r.provinceName || '', prov);
      // rate แบบ keyword/หมวดพิเศษ (เช่น collect_back จับด้วยชื่อผู้ส่ง ไม่เช็คจังหวัด — Codex P2)
      // -> จำกัดจังหวัดไม่ได้ ตรวจทั้งรอบ+สาขาไปเลย (แก้ rate พวกนี้นานๆ ครั้ง ยอม recompute เพิ่ม)
      // broad=true จาก client: rate "ก่อนแก้" เคยเป็น keyword-based (client เห็นค่าเดิม server ไม่เห็น
      // หลัง update แล้ว) เช่นแปลง collect_back->normal + ล้าง keyword -> ตรวจทั้งรอบเช่นกัน
      const keywordBased = broad === true || rates.some((r) =>
        (r.productCategory || 'normal') !== 'normal' || !!r.receiverKeyword || !!r.senderKeyword || !!r.productKeyword);
      // ใบที่ปลายทางถูกแก้ด้วย DestinationOverride (keyword -> จังหวัดจริง): provinceRaw ในใบ
      // เป็นค่าผิดจาก PDF แต่ recompute ใช้จังหวัดจริง -> ถ้าจังหวัดจริงของ override match rate
      // ที่แก้ ให้รวมใบที่มี keyword นั้นด้วย (Codex P2)
      const relevantOv = (db.destinationOverrides || []).filter((o) =>
        o.status === 'active' && (!bId || o.branchId === bId) && rates.some((r) => provinceHit(o.province || '', r)));
      // เช็คทุก field ที่ computeReceipt ใช้จับ override: docNote, ผู้รับ, ผู้ส่ง, ชื่อสินค้า (Codex P2)
      const hitOverride = (t: TripDocument) => relevantOv.some((o) =>
        textContains(t.docNote || '', o.keyword) ||
        (t.receipts || []).some((rc) =>
          textContains(rc.receiverName || '', o.keyword) ||
          textContains(rc.senderName || '', o.keyword) ||
          (rc.items || []).some((it) => textContains(it.productName || '', o.keyword))));
      const inCycle = db.tripDocuments.filter((t) => t.cycleId === cycle.id && (!bId || t.branchId === bId));
      const related = keywordBased ? inCycle : inCycle.filter((t) =>
        (t.receipts || []).some((rc) => {
          const prov = rc.provinceRaw || t.provinceRaw || '';
          return rates.some((r) => provinceHit(prov, r)) ||
            extraProvs.some((p) => textContains(prov, p) || textContains(p, prov));
        }) || hitOverride(t)
      );

      // recompute เฉพาะใบที่เกี่ยว -> เทียบยอด (ไม่บันทึกอะไร — read only)
      const affected: { docNo: string; plate: string; old: number; new: number; delta: number }[] = [];
      for (const t of related) {
        // ใช้ rateChoiceLocked เหมือน recalculate (ดูคอมเมนต์ที่นั่น) — ต้องตรงกันเป๊ะ
        // ไม่งั้นแถบเตือนจะบอกยอดหนึ่ง แต่กดอัปเดตแล้วได้อีกยอดหนึ่ง
        const extracted: ExtractedTripDocument = {
          documentNo: t.documentNo,
          documentDate: t.documentDate,
          plateNo: t.plateNo,
          provinceRaw: t.provinceRaw,
          districtRaw: t.districtRaw,
          rateChoice: t.rateChoiceLocked ?? undefined,
          docNote: t.docNote,
          receipts: t.receipts.map((r) => ({
            receiptNo: r.receiptNo, receiverName: r.receiverName, senderName: r.senderName,
            items: r.items, provinceRaw: r.provinceRaw, districtRaw: r.districtRaw,
            manualBoxQty: r.manualBoxQty ?? undefined,
          })),
        };
        const nw = recomputeTrip(db, cycle, extracted, t.fileName, t.branchId);
        const delta = round2(nw.tripAmount - t.tripAmount);
        // คำเตือน "ราคาชนกัน" ขึ้น/หายไป -> ต้องอัปเดตใบด้วยแม้ยอดเท่าเดิม ไม่งั้นแถบแดงค้างบนใบทั้งที่เลือกราคาแล้ว
        const flagged = (x: TripDocument) => (x.warnings || []).some(isConflictWarning);
        if (Math.abs(delta) > 0.0001 || flagged(nw) !== flagged(t)) {
          affected.push({ docNo: t.documentNo, plate: t.plateNo, old: t.tripAmount, new: nw.tripAmount, delta });
        }
      }
      affected.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      res.json({
        cycleId: cycle.id, cycleName: cycle.name, checked: related.length,
        affected, totalDelta: round2(affected.reduce((s, a) => s + a.delta, 0)),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== PREVIEW (คำนวณก่อนบันทึก โดยไม่เซฟ) =====================
  app.post('/api/trips/preview', async (req, res) => {
    try {
      const { cycleId, extracted, fileName, branchId } = req.body as {
        cycleId: string; extracted: ExtractedTripDocument; fileName: string; branchId: string;
      };
      const db = await getDb();
      // คำนวณตามรอบของ "วันที่ในใบ" (ไม่เซฟรอบ) — ถ้าวันที่ไม่ถูกต้อง fallback ใช้รอบที่เลือก
      const resolved = resolveCycleForDate(db, extracted.documentDate);
      const cycle = resolved.cycle || db.cycles.find((c) => c.id === cycleId);
      if (!cycle) return res.status(404).json({ error: 'ระบุรอบไม่ได้ — ตรวจสอบวันที่ในใบ' });
      const preview = recomputeTrip(db, cycle, extracted, fileName || 'manual.pdf', branchId || '');
      res.json({ ...preview, _cycleName: cycle.name, _cycleClosed: resolved.closed, _cycleCreated: resolved.created });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ===================== AI PDF EXTRACTION (ใบกระจาย) =====================
  app.post('/api/extract-pdf', async (req, res) => {
    try {
      const { pdfBase64 } = req.body;
      if (!pdfBase64) return res.status(400).json({ error: 'ต้องส่ง pdfBase64' });

      if (!isAiEnabled()) {
        return res.status(400).json({ error: 'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน .env.local — ใช้ปุ่ม "กรอกเอง" เพื่อทดสอบได้' });
      }

      const ai = getGeminiClient();
      // เลือกรุ่นโมเดล: จากการตั้งค่าในแอป -> env -> ค่าเริ่มต้น
      const settingsDb = await getDb();
      const geminiModel = settingsDb.settings?.geminiModel || process.env.GEMINI_MODEL || 'gemini-3.5-flash';
      const rawBase64 = pdfBase64.replace(/^data:application\/pdf;base64,/, '');
      const docPart = { inlineData: { mimeType: 'application/pdf', data: rawBase64 } };
      const promptPart = {
        text: `วิเคราะห์ไฟล์ PDF "ใบกระจายสินค้า" ภาษาไทยนี้ ดึงข้อมูลออกมาให้ครบ:
- ระดับใบกระจาย: เลขที่ใบกระจาย (documentNo), วันที่ออก (documentDate รูปแบบ YYYY-MM-DD), ทะเบียนรถ (plateNo), จังหวัด (provinceRaw), อำเภอ (districtRaw)
- โน้ตท้ายใบ (docNote): ข้อความหมายเหตุเส้นทาง/เงื่อนไขราคาที่อยู่ท้ายเอกสาร เช่น "วิ่งย่อยไม่เกิน 13 จุด" หรือ "วิ่งย่อยไม่เกิน 13 จุด (กลุ่ม2)" — ถ้ามีให้ดึงมาทั้งบรรทัดตามที่เห็น, ถ้าไม่มีเว้นว่าง
- ระดับใบรับสินค้า (receipts): เลขที่ใบรับสินค้า (receiptNo), ผู้รับสินค้า (receiverName), ผู้ส่งสินค้า (senderName), ปลายทางของจุดส่งนี้ (provinceRaw=จังหวัด, districtRaw=อำเภอ ถ้าระบุในที่อยู่ผู้รับ), และรายการสินค้า (items) แต่ละชิ้นมี ชื่อสินค้า (productName), จำนวน (quantity), และหน่วยนับ (unit เช่น กล่อง/หีบ/ลัง จากคอลัมน์หน่วย)
ให้ดึงทุกบรรทัดที่มีจำนวนในคอลัมน์จำนวน รวมบรรทัดที่ชื่อสินค้าเป็น "*** โปรดระบุ ***" ด้วย (ใส่ productName ตามที่เห็น) เพื่อให้ยอดรวมตรงกับเอกสาร.

สำคัญมาก — อ่านชื่อสินค้า/แบรนด์ภาษาไทยให้แม่นยำ เพราะตัวอักษรไทยคล้ายกันมาก ให้เทียบกับรายชื่อแบรนด์ที่ถูกต้องด้านล่าง ถ้าอ่านได้ใกล้เคียงให้สะกดตามนี้:
- "ยูปี้" (ห้ามอ่านเป็น ยูบี/ยูจี/ยูปิ) — เช่น ยูปี้ ฟรุตคอกเทล, ยูปี้ กัมมี่พิชซ่า, ยูปี้ เบอร์เกอร์, ยูปี้ มิกซ์
- "พริงเกิลส" (ห้ามอ่านเป็น ทริงเก็ตส์/พริงเกิ้ล) — เช่น พริงเกิลส ออริจินอล PIL 42
- "มอนเด", "บอน โอ บอน", "ซีโน-แปซิฟิค เทรดดิ้ง (ไทยแลนด์)"
- ชื่อผู้รับ/บริษัทให้คงตามต้นฉบับ อย่าสลับตัวอักษร
ถ้าปีเป็น พ.ศ. ให้แปลงเป็น ค.ศ. (ลบ 543). คงชื่อภาษาไทยไว้. ตอบเป็น JSON ตาม schema เท่านั้น.`,
      };

      const response = await ai.models.generateContent({
        model: geminiModel,
        contents: [docPart, promptPart],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              documentNo: { type: Type.STRING },
              documentDate: { type: Type.STRING, description: 'YYYY-MM-DD' },
              plateNo: { type: Type.STRING },
              provinceRaw: { type: Type.STRING },
              districtRaw: { type: Type.STRING },
              docNote: { type: Type.STRING, description: 'โน้ตท้ายใบ เช่น "วิ่งย่อยไม่เกิน 13 จุด" (ถ้ามี)' },
              receipts: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    receiptNo: { type: Type.STRING },
                    receiverName: { type: Type.STRING },
                    senderName: { type: Type.STRING },
                    provinceRaw: { type: Type.STRING, description: 'จังหวัดปลายทางของใบรับนี้ (ถ้ามี)' },
                    districtRaw: { type: Type.STRING, description: 'อำเภอปลายทางของใบรับนี้ (ถ้ามี)' },
                    items: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          productName: { type: Type.STRING },
                          quantity: { type: Type.NUMBER },
                          unit: { type: Type.STRING, description: 'หน่วยนับจากคอลัมน์หน่วย เช่น กล่อง หีบ ลัง' },
                        },
                        required: ['productName', 'quantity'],
                      },
                    },
                  },
                  required: ['receiptNo', 'receiverName', 'senderName', 'items'],
                },
              },
            },
            required: ['documentNo', 'documentDate', 'plateNo', 'provinceRaw', 'districtRaw', 'receipts'],
          },
        },
      });

      const textOutput = response.text;
      if (!textOutput) throw new Error('AI ตอบกลับว่าง');
      res.json({ result: JSON.parse(textOutput.trim()) });
    } catch (err: any) {
      console.error('Gemini extraction error:', err);
      res.status(500).json({ error: `อ่าน PDF ไม่สำเร็จ: ${err.message}` });
    }
  });

  // ===================== IMPORT EXCEL ใบกระจาย (ไม่ใช้ AI) =====================
  app.post('/api/import-excel', async (req, res) => {
    try {
      const { fileBase64 } = req.body as { fileBase64: string };
      if (!fileBase64) return res.status(400).json({ error: 'ต้องส่ง fileBase64' });
      const raw = fileBase64.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(raw, 'base64');
      const results = parseDistributionExcel(buffer);
      if (!results.length) {
        return res.status(422).json({ error: 'อ่านไฟล์ Excel ไม่พบใบกระจาย — ตรวจสอบว่าเป็นไฟล์ใบกระจายที่ถูกต้อง' });
      }
      res.json({ results });
    } catch (err: any) {
      console.error('Excel import error:', err);
      res.status(500).json({ error: `อ่าน Excel ไม่สำเร็จ: ${err.message}` });
    }
  });

  // ===================== [ทดลอง] route แยก (ลบได้ ไม่กระทบของเดิม) =====================
  registerExperimentalRoutes(app, { getDb, saveRecord, removeRecord, flushCollection, genId: generateId });
  startOilPriceScheduler({ getDb, saveRecord, genId: generateId }); // บันทึกราคาน้ำมันอัตโนมัติ 05:30 น. เวลาไทย

  // ===================== Static / Vite =====================
  if (process.env.NODE_ENV !== 'production') {
    // โหลด vite เฉพาะตอน dev (production ไม่มี vite ใน deps)
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    // ไฟล์ asset (js/css) ของ Vite มีรหัส hash ในชื่อ -> cache ถาวรได้ (1 ปี, immutable)
    // เปิดเว็บซ้ำ = ไม่ต้องโหลดไฟล์ใหม่เลย (แบนด์วิดท์ ~0) จนกว่าจะ deploy เวอร์ชันใหม่
    // index:false -> ไม่ให้ static เสิร์ฟ index.html (กันถูก cache ถาวรจนอัปเดตไม่เห็น)
    app.use(express.static(distPath, { index: false, maxAge: '1y', immutable: true }));
    // index.html ต้องไม่ cache (อ้างชื่อไฟล์ asset ใหม่ทุก deploy) -> โหลดสดเสมอ แต่เล็กมาก
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT}`);
    // warm cache ตอน boot: โหลด snapshot ก่อน (peekCache พร้อม -> /api/state ตอบได้แม้ Firebase ช้า)
    // แล้ว verify กับ Firebase พื้นหลัง; ไม่ block listen (พอร์ตเปิดแล้ว config ตอบได้ทันที)
    warmCacheOnBoot().then(() => console.log('[boot] cache พร้อมใช้งาน'))
      .catch((e) => console.error('[boot] warm cache ล้มเหลว (จะ retry ตอน request):', e.message));
  });
}

startServer().catch((error) => console.error('Failed to start server:', error));
