import React, { useState, useEffect, useRef, Fragment } from 'react';
import {
  UploadCloud, AlertTriangle, FileSpreadsheet, Trash2, Plus, Save,
  RefreshCw, Lock, Unlock, Database, Truck, Tag, Filter, Calculator, Fuel, Receipt, Coins,
  Building2, LogOut, Search, Calendar, Menu, X, ChevronsLeft, ChevronsRight, TrendingUp, MapPin, History, Beaker,
} from 'lucide-react';
import FuelTripTab from './experimental/FuelTripTab'; // [ทดลอง] แยก 100%
import { fillBoxFromJastran, qtyOf } from './jastranSync'; // จำนวนตามจัสทราน (แชร์ backend)
import { type RateConflict, findRateConflicts, missingCyclePrices, isConflictWarning, cleanDistrict } from './rateNames'; // กติกากลางชื่อพื้นที่/ราคาชนกัน (r51)
import { parseServiceAreas, inServiceArea, suspectDupReceipts } from './serviceArea'; // พื้นที่ให้บริการสาขา (แชร์ backend)
import { originBlockMessage, parseOriginCodes, invalidOriginInput } from './docOrigin'; // JB+2 หลัก = สาขาต้นทาง (แชร์ backend)
import {
  DatabaseState, BillingCycle, Branch, Vehicle, RateMaster, RateOverride, ReceiverGroup, ReceiverGroupAlias,
  ProductConversionRule, TripDocument, TripReceipt, FuelEntry, DeductionEntry, ExtractedTripDocument, MoneyCategory, ManualBoxSender, DestinationOverride, TripNote, BankAccount,
} from './types';
import { exportCycleToExcel, exportPerVehicleReport, downloadRateTemplate, downloadFuelTemplate, exportBranchSummary, tripSubRows, exportDriverKpi, exportCostAreas, exportRatesToExcel } from './excel-export';
import { summarizeByVehicle, isUnspecifiedName, normPlate, normDoc, makeCollectBackCheck } from './calc';
import { confirmDelete, confirmAction, confirmPassword, notify, alertBox, reportBox, promptNote, promptBank, pickDistrictNames } from './ui';
import { fmtAccountNo, normDriver, checkAccountNo, type BankImportRow } from './bankAccounts'; // เลขบัญชีคนขับ (ใบปะ)
// token เซสชัน (server ใช้ตัดสินสิทธิ์ + บังคับ login ทุก /api ตั้งแต่ r46) — เก็บแยกจากข้อมูลผู้ใช้
import { TOKEN_KEY, getToken, authFetch, AUTH_EXPIRED_EVENT, signalAuthExpired } from './authFetch';

// base path เมื่อรันใต้ subpath (เช่น /neosiam บน NAS) — vite ตั้ง import.meta.env.BASE_URL ให้ตอน build
// root (Render) = '' ; NAS build (VITE_BASE_PATH=/neosiam/) = '/neosiam'
const API_PREFIX = (((import.meta as any).env?.BASE_URL as string) || '/').replace(/\/$/, '');

// URL รูปแนบบน NAS
const imgUrl = (name?: string) => (name ? `${API_PREFIX}/api/uploads/${name}` : '');
// ย่อรูปในเบราว์เซอร์ก่อนอัปโหลด -> JPEG เล็ก (กันไฟล์ใหญ่ + โหลดเร็ว)
async function resizeImageToDataUrl(file: File, maxDim = 900, quality = 0.72): Promise<string> {
  const dataUrl = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.onerror = rej; r.readAsDataURL(file); });
  const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl; });
  let w = img.width, h = img.height;
  if (Math.max(w, h) > maxDim) { const s = maxDim / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  canvas.getContext('2d')!.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', quality);
}

// โมเดลที่มีจริง (ตรวจจาก ListModels API) — flash=เร็ว/ฟรีกว่า, pro=แม่นกว่า
const GEMINI_MODELS = [
  'gemini-3.5-flash',
  'gemini-2.5-flash',
  'gemini-flash-latest',
  'gemini-2.5-pro',
  'gemini-3-pro-preview',
  'gemini-3.1-pro-preview',
  'gemini-pro-latest',
];

const EMPTY: DatabaseState = {
  settings: { geminiModel: 'gemini-3.5-flash' },
  branches: [],
  cycles: [], vehicles: [], rateMasters: [], rateOverrides: [], rateMasterHistory: [], receiverGroups: [],
  receiverGroupAliases: [], conversionRules: [], manualBoxSenders: [], destinationOverrides: [], moneyCategories: [], tripDocuments: [], fuelEntries: [], deductions: [],
};


type BranchAuth = { id: string; name: string; isHQ: boolean; canEditRates?: boolean; isSystemUser?: boolean };
type Tab = 'calc' | 'jastran' | 'jastran-unknown' | 'rates' | 'rules' | 'vehicles' | 'fuel' | 'dashboard' | 'branches' | 'reports' | 'driverkpi' | 'costarea' | 'destfix' | 'activity' | 'fueltrip';
type Toast = { type: 'success' | 'error' | 'warning'; message: string };

const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const money = (n: number) => n.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// จำนวน: ตัดทศนิยมที่ 2 ตำแหน่ง (ไม่ปัดขึ้น) กัน float error เช่น 1.9999999998 -> 1.99
const qtyFmt = (n: number) => String(Math.floor(((n ?? 0) + 1e-9) * 100) / 100);

// วันนี้ตามเวลาไทย (YYYY-MM-DD)
const thaiToday = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

export default function App() {
  const [db, setDb] = useState<DatabaseState>(EMPTY);
  PRINT_NOTES = db.tripNotes || []; // ใบพิมพ์ทุกเส้นทางใช้หมายเหตุชุดล่าสุด (ดูคำอธิบายที่ PRINT_NOTES)
  const [loading, setLoading] = useState(true);
  const [booted, setBooted] = useState(false); // โหลดสำเร็จครั้งแรกแล้ว — reload หลังจากนี้ไม่ขึ้นสปินเนอร์เต็มจอ (กันแท็บ remount/รีเซ็ตสถานะ)
  const [selectedCycleId, setSelectedCycleId] = useState('');
  const [tab, setTab] = useState<Tab>('calc');
  const [navOpen, setNavOpen] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [aiEnabled, setAiEnabled] = useState(true);
  const [auth, setAuth] = useState<BranchAuth | null>(() => {
    try { return JSON.parse(localStorage.getItem('branchAuth') || 'null'); } catch { return null; }
  });
  // สาขาที่กำลังทำงาน: ผู้ใช้สาขา = สาขาตัวเอง; HQ = เลือกได้
  const [workBranchId, setWorkBranchId] = useState('');

  const showToast = (type: Toast['type'], message: string) => notify(type, message);

  const api = async (url: string, method: string, body?: any) => {
    // ลองใหม่อัตโนมัติเมื่อเจอ 502/503 หรือเชื่อมต่อไม่ได้ (server ฟรีกำลัง restart ชั่วคราว)
    // 502/503 = คำขอยังไม่ถูกประมวลผล -> retry ได้ปลอดภัย ไม่ทำให้บันทึกซ้ำ
    const MAX = 4;
    for (let attempt = 1; attempt <= MAX; attempt++) {
      let res: Response;
      try {
        const tk = getToken();
        res = await fetch(API_PREFIX + url, {
          method,
          // แนบ token ให้ server ตรวจสิทธิ์ (เช่น แก้ราคาได้เฉพาะ admin)
          headers: { 'Content-Type': 'application/json', ...(tk ? { Authorization: `Bearer ${tk}` } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        if (attempt < MAX) { await new Promise((r) => setTimeout(r, attempt * 1500)); continue; }
        throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ — ลองใหม่อีกครั้ง');
      }
      if ((res.status === 502 || res.status === 503) && attempt < MAX) {
        await new Promise((r) => setTimeout(r, attempt * 1500)); // 1.5s, 3s, 4.5s
        continue;
      }
      // 401 = เซสชันตาย (ยกเว้นหน้า login ที่ 401 แปลว่ารหัสผิด) -> พากลับหน้า login
      if (res.status === 401 && url !== '/api/branch-login') signalAuthExpired();
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw Object.assign(new Error(data.error || 'เกิดข้อผิดพลาด'), { data }); // data = รายละเอียดให้หน้าจอถามต่อได้ (เช่น ชื่ออำเภอสะกดผิด)
      }
      return res.json();
    }
    throw new Error('เซิร์ฟเวอร์ไม่พร้อมชั่วคราว (restart อยู่) — รอสักครู่แล้วลองใหม่');
  };

  // branchId ที่ใช้กรอง/บันทึก
  // admin (ผู้ใช้ระบบ) ทำงานได้เหมือน HQ ทุกอย่าง — เลือกสาขาที่จะทำงานเองได้
  const isHQLike = !!(auth?.isHQ || auth?.isSystemUser);
  const effBranchId = isHQLike ? workBranchId : (auth?.id || '');

  // lazy load ต่องวด: db.tripDocuments ตอนนี้ครอบคลุมงวดไหน ('' = ยังไม่โหลด, 'all' = ทุกงวด, อื่น = cycleId)
  const tripsLoadedRef = useRef<string>('');

  // scope 'cycle' = โหลดใบเฉพาะงวด (หน้าคำนวณ — state เล็ก ~9MB แทน 37MB+ ที่โตตามงวด)
  // scope 'all' = โหลดใบทุกงวด (Dashboard/รายงานที่สรุปข้ามงวด)
  const fetchState = async (autoCycle?: string, tripsScope?: 'cycle' | 'all') => {
    setLoading(true);
    try {
      // default: หน้าคำนวณโหลดแค่งวด, หน้าอื่นโหลดเต็ม (ใช้ข้ามงวด)
      // แท็บที่ใช้ข้อมูลแค่งวดเดียว (คำนวณ + น้ำมัน/รายการหัก) -> โหลดเฉพาะงวด; แท็บอื่นสรุปข้ามงวด -> เต็ม
      const cycleScoped = tab === 'calc' || tab === 'jastran' || tab === 'jastran-unknown' || tab === 'fuel';
      const scope = tripsScope || (cycleScoped ? 'cycle' : 'all');
      const params = new URLSearchParams();
      if (effBranchId) params.set('branchId', effBranchId);
      if (scope === 'cycle') params.set('tripsCycleId', autoCycle || selectedCycleId || 'current');
      const qs = params.toString();
      const url = `/api/state${qs ? `?${qs}` : ''}`;
      // ลองใหม่อัตโนมัติเมื่อ server กำลัง restart (502/503/เชื่อมต่อไม่ได้) กันหน้าโหลดข้อมูลไม่ครบ
      let data: (DatabaseState & { _tripsCycleId?: string }) | null = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          // แนบ token — r46 state บังคับล็อกอิน (เดิมเปิดสาธารณะ ใครก็โหลดข้อมูลทั้งระบบได้)
          const res = await authFetch(API_PREFIX + url);
          if ((res.status === 502 || res.status === 503) && attempt < 4) { await new Promise((r) => setTimeout(r, attempt * 1500)); continue; }
          // 401 = token ตาย (เช่น server restart) -> ไม่ต้องลองซ้ำ; ตัวจัดการกลาง (AUTH_EXPIRED_EVENT) พากลับหน้า login
          if (res.status === 401) signalAuthExpired();   // รวมกรณีมีข้อมูลผู้ใช้แต่ไม่มี token (authFetch ไม่ส่งสัญญาณให้)
          if (res.status === 401) throw Object.assign(new Error('เซสชันหมดอายุ — กรุณาเข้าสู่ระบบใหม่'), { noRetry: true });
          if (!res.ok) throw new Error('โหลดไม่สำเร็จ');
          data = await res.json();
          break;
        } catch (err: any) {
          if (attempt < 4 && !err?.noRetry) { await new Promise((r) => setTimeout(r, attempt * 1500)); continue; }
          throw err;
        }
      }
      if (!data) throw new Error('เซิร์ฟเวอร์ไม่พร้อม (restart อยู่) — รีเฟรชอีกครั้ง');
      tripsLoadedRef.current = data._tripsCycleId || 'all'; // '' จาก server = ส่งเต็ม
      setDb(data);
      if (autoCycle) setSelectedCycleId(autoCycle);
      else if (!selectedCycleId && data.cycles.length) {
        const open = data.cycles.find((c) => c.status === 'open');
        setSelectedCycleId(open ? open.id : data.cycles[data.cycles.length - 1].id);
      }
    } catch (e: any) {
      // 401 (noRetry) = เซสชันหมดอายุ -> ตัวจัดการกลางแจ้งเตือน+พากลับหน้า login เอง ไม่ต้องขึ้น error ซ้อน
      if (!e?.noRetry) showToast('error', `โหลดข้อมูลไม่ได้: ${e.message}`);
    } finally {
      setLoading(false);
      setBooted(true);
    }
  };

  // โหลด config + branches เสมอ (สำหรับหน้า login)
  useEffect(() => {
    fetch(API_PREFIX + '/api/config').then((r) => r.json()).then((c) => setAiEnabled(!!c.aiEnabled)).catch(() => setAiEnabled(false));
  }, []);

  // 🔒 ตัวจัดการกลาง "เซสชันหมดอายุ" (r46): server บังคับ login ทุก /api แล้ว
  //   คำขอไหนได้ 401 (api()/authFetch/เช็ค session) -> ล้างข้อมูลเข้าระบบแล้วกลับหน้า login ทันที
  //   แจ้งเตือนครั้งเดียวแม้หลายคำขอ 401 พร้อมกัน (กัน toast ซ้อน)
  const expiredRef = useRef(false);
  useEffect(() => {
    const onExpired = () => {
      if (expiredRef.current) return;
      expiredRef.current = true;
      localStorage.removeItem('branchAuth');
      try { localStorage.removeItem(TOKEN_KEY); } catch { /* ไม่เป็นไร */ }
      setAuth(null); setWorkBranchId(''); setDb(EMPTY);
      notify('warning', 'เซสชันหมดอายุ (ระบบเพิ่งอัปเดต/รีสตาร์ท) — กรุณาเข้าสู่ระบบใหม่');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);
  useEffect(() => { if (auth) expiredRef.current = false; }, [auth]);   // ล็อกอินใหม่แล้ว -> รอบหน้าแจ้งได้อีก

  // ซิงก์สิทธิ์จาก server ทุกครั้งที่เปิดแอป — ค่าที่เก็บใน localStorage อาจล้าสมัย
  // (เช่น HQ ได้สิทธิ์ชั่วคราวเพราะยังไม่มีบัญชี admin หรือถูกถอนสิทธิ์ไปแล้ว)
  useEffect(() => {
    if (!auth) return;
    fetch(API_PREFIX + '/api/session', { headers: { Authorization: `Bearer ${getToken()}` } })
      .then(async (r) => {
        // เซสชันหมดอายุ/เซิร์ฟเวอร์ restart -> ล้างข้อมูลเข้าระบบแล้วกลับไปหน้า login
        // (ถ้าปล่อยค้างไว้ ผู้ใช้จะอยู่ในแอปพร้อม token ตาย แล้วบันทึกอะไรไม่ได้เลย — Codex P2)
        if (r.status === 401) { signalAuthExpired(); return null; }   // ตัวจัดการกลางด้านล่างพากลับหน้า login
        return r.ok ? r.json() : null;
      })
      .then((sess) => {
        if (!sess?.ok) return;
        setAuth((prev) => {
          if (!prev) return prev;
          if (prev.canEditRates === sess.canEditRates && prev.isHQ === sess.isHQ) return prev;
          const next = { ...prev, isHQ: sess.isHQ, canEditRates: sess.canEditRates };
          try { localStorage.setItem('branchAuth', JSON.stringify(next)); } catch { /* ไม่เป็นไร */ }
          return next;
        });
      })
      .catch(() => { /* ออฟไลน์/เซิร์ฟเวอร์ยังไม่พร้อม -> ใช้ค่าที่มีไปก่อน server บังคับสิทธิ์อยู่แล้ว */ });
  }, [auth?.id]);

  // โหลดข้อมูลตามสาขาที่เลือก (HQ workBranchId='' = ทุกสาขา)
  useEffect(() => {
    // ยังไม่ล็อกอิน: โหลดแค่รายชื่อสาขาสำหรับ dropdown หน้า login (r46 — เดิมโหลด /api/state ทั้งก้อนโดยไม่ล็อกอิน)
    if (!auth) {
      fetch(API_PREFIX + '/api/login-branches')
        .then((r) => (r.ok ? r.json() : []))
        .then((branches) => setDb({ ...EMPTY, branches: Array.isArray(branches) ? branches : [] }))
        .catch(() => setDb(EMPTY))
        .finally(() => { setLoading(false); setBooted(true); });
      return;
    }
    fetchState();
  }, [auth, workBranchId]);

  // เข้าแท็บที่สรุปข้ามงวด (Dashboard/รายงาน ฯลฯ) แต่ตอนนี้มีใบแค่งวดเดียว -> โหลดเต็มครั้งเดียว
  // deps มี loading ด้วย: กัน race ตอนสลับแท็บระหว่าง initial fetch ยังไม่จบ (Codex P2) —
  // พอโหลดเสร็จ effect รันซ้ำ เห็นว่าแท็บนี้ต้องการเต็มแต่มีแค่งวดเดียว -> โหลดเต็มให้
  useEffect(() => {
    if (!auth || loading) return;
    if (tab !== 'calc' && tab !== 'jastran' && tab !== 'jastran-unknown' && tab !== 'fuel' && tripsLoadedRef.current && tripsLoadedRef.current !== 'all') fetchState(selectedCycleId, 'all');
  }, [tab, loading]);

  // อยู่หน้าคำนวณ + เปลี่ยนงวด แต่ใบที่โหลดไว้เป็นงวดอื่น -> โหลดใบงวดใหม่
  useEffect(() => {
    if (!auth || !booted || (tab !== 'calc' && tab !== 'jastran' && tab !== 'jastran-unknown' && tab !== 'fuel') || !selectedCycleId) return;
    const loaded = tripsLoadedRef.current;
    if (loaded && loaded !== 'all' && loaded !== selectedCycleId) fetchState(selectedCycleId, 'cycle');
  }, [selectedCycleId]);

  const doLogin = async (a: BranchAuth) => {
    localStorage.setItem('branchAuth', JSON.stringify(a));
    setAuth(a);
    // HQ และ admin (ผู้ใช้ระบบ ไม่ใช่สาขาจริง) ต้องเลือกสาขาที่จะทำงานเอง
    setWorkBranchId(a.isHQ || a.isSystemUser ? '' : a.id);
    if (a.isHQ) setTab('dashboard'); // HQ เริ่มที่ภาพรวมทุกสาขา
    setLoading(true);
  };
  const logout = () => {
    localStorage.removeItem('branchAuth');
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ไม่เป็นไร */ }
    setAuth(null); setWorkBranchId(''); setDb(EMPTY);
  };

  // ยังไม่ login -> หน้าเลือกสาขา + รหัสผ่าน
  if (!auth) return <BranchLogin branches={db.branches} api={api} onLogin={doLogin} />;

  const cycle = db.cycles.find((c) => c.id === selectedCycleId) || null;
  const cycleTrips = db.tripDocuments.filter((t) => t.cycleId === selectedCycleId);
  const activeBranchName = db.branches.find((b) => b.id === effBranchId)?.name || (isHQLike ? '— เลือกสาขา —' : auth.name);

  const tabs: [Tab, string, any][] = [
    ['calc', 'คำนวณค่าเที่ยว', Calculator],
    ['jastran', 'ดึงจากจัสทราน', Database],
    ['jastran-unknown', 'ทะเบียนไม่รู้จัก ⚠️', Truck],
    ['fuel', 'ค่าน้ำมัน & รายการหัก', Fuel],
    ['dashboard', 'Dashboard', Database],
    ['reports', 'รายงานต่อทะเบียน', FileSpreadsheet],
    ['costarea', 'พื้นที่ต้นทุนสูง', MapPin],
    ['rates', 'Master ราคาขนส่ง', Tag],
    ['rules', 'เงื่อนไขตัวหาร', Filter],
    ['destfix', 'แก้ปลายทาง 📍', MapPin],
    ['vehicles', 'รถ & คนขับ', Truck],
  ];
  if (isHQLike) tabs.push(['driverkpi', 'วิเคราะห์รายได้ พขร 🔒', TrendingUp]);
  if (isHQLike) tabs.push(['activity', 'บันทึกการแก้ไข 📋', History]);
  if (isHQLike) tabs.push(['branches', 'จัดการสาขา', Building2]);
  if (isHQLike) tabs.push(['fueltrip', '🧪 ค่าจ้างรถร่วม (น้ำมัน)', Beaker]);

  const activeTabLabel = tabs.find(([k]) => k === tab)?.[1] || '';

  return (
    <div className="min-h-screen bg-natural-bg text-natural-text font-sans flex">
      {/* Mobile overlay */}
      {navOpen && <div className="fixed inset-0 bg-black/50 z-40 md:hidden" onClick={() => setNavOpen(false)} />}

      {/* ===== Sidebar ===== */}
      <aside className={`fixed md:sticky top-0 z-50 md:z-10 h-screen w-60 ${navCollapsed ? 'md:w-16' : 'md:w-60'} shrink-0 bg-brand-navy text-white flex flex-col transition-all duration-200 ${navOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'}`}>
        <div className={`py-4 border-b border-white/10 flex items-center gap-2.5 ${navCollapsed ? 'md:px-3 md:justify-center px-5' : 'px-5'}`}>
          <img src="/iconneo.png" alt="NEOSIAM" className="w-10 h-10 rounded-lg object-cover shadow-md shrink-0" />
          <div className={`leading-tight text-center ${navCollapsed ? 'md:hidden' : ''}`}>
            <div className="brand-wordmark text-xl">NEOSIAM</div>
            <div className="text-[10px] text-brand-gold font-semibold tracking-wide">ส่งด่วน · ส่งไว · แน่นอน</div>
          </div>
          <button type="button" aria-label="ปิดเมนู" onClick={() => setNavOpen(false)} className="ml-auto md:hidden text-white/70 hover:text-white"><X className="w-5 h-5" /></button>
        </div>
        <nav className="flex-1 overflow-y-auto py-3 px-2 flex flex-col gap-0.5">
          {tabs.map(([key, label, Icon]) => (
            <button key={key} onClick={() => { setTab(key); setNavOpen(false); }} title={navCollapsed ? label : ''}
              className={`relative flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-semibold text-left transition ${navCollapsed ? 'md:justify-center md:px-0' : ''} ${
                tab === key ? 'bg-white/10 text-white' : 'text-white/60 hover:text-white hover:bg-white/5'}`}>
              {tab === key && <span className="absolute left-0 top-2 bottom-2 w-1 rounded-full bg-brand-red" />}
              <Icon className={`w-[18px] h-[18px] shrink-0 ${tab === key ? 'text-brand-red' : ''}`} /> <span className={navCollapsed ? 'md:hidden' : ''}>{label}</span>
            </button>
          ))}
        </nav>
        <div className="px-2 py-2 border-t border-white/10 space-y-0.5">
          {/* ปุ่มย่อ/ขยาย (เฉพาะจอใหญ่) */}
          <button type="button" onClick={() => setNavCollapsed((c) => !c)} title={navCollapsed ? 'ขยายเมนู' : 'ย่อเมนู'}
            className={`hidden md:flex w-full items-center gap-3 px-3 py-2 rounded-lg text-xs font-semibold text-white/45 hover:text-white hover:bg-white/5 ${navCollapsed ? 'justify-center px-0' : ''}`}>
            {navCollapsed ? <ChevronsRight className="w-[18px] h-[18px]" /> : <><ChevronsLeft className="w-[18px] h-[18px]" /> ย่อเมนู</>}
          </button>
          <button type="button" onClick={logout} title={navCollapsed ? 'ออกจากระบบ' : ''}
            className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-semibold text-white/60 hover:text-white hover:bg-white/5 ${navCollapsed ? 'md:justify-center md:px-0' : ''}`}>
            <LogOut className="w-[18px] h-[18px] shrink-0" /> <span className={navCollapsed ? 'md:hidden' : ''}>ออกจากระบบ</span>
          </button>
        </div>
      </aside>

      {/* ===== Main column ===== */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Topbar */}
        <header className="bg-white border-b border-natural-border px-4 md:px-6 py-3 flex items-center gap-3 sticky top-0 z-30">
          <button type="button" aria-label="เปิดเมนู" onClick={() => setNavOpen(true)} className="md:hidden text-natural-muted"><Menu className="w-6 h-6" /></button>
          <h1 className="text-base md:text-xl font-bold text-brand-navy truncate">{activeTabLabel}</h1>
          <div className="flex items-center gap-2.5 flex-wrap ml-auto">
            <div className="flex items-center gap-1.5 bg-natural-secondary border border-natural-border rounded-full px-3 py-1.5">
              <Building2 className="w-4 h-4 text-brand-navy" />
              {isHQLike ? (
                <select aria-label="เลือกสาขา" value={workBranchId} onChange={(e) => setWorkBranchId(e.target.value)}
                  className="bg-transparent text-xs font-bold text-brand-navy outline-none cursor-pointer">
                  <option value="">🌐 ทุกสาขา (ภาพรวม)</option>
                  {db.branches.filter((b) => !b.isHQ && !b.isSystemUser && b.status === 'active').map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
              ) : (
                <span className="text-xs font-bold text-brand-navy">{activeBranchName}</span>
              )}
              {auth.isHQ && <span className="text-[10px] bg-brand-red text-white rounded-full px-1.5 py-0.5 font-bold">HQ</span>}
              {auth.canEditRates && <span className="text-[10px] bg-emerald-600 text-white rounded-full px-1.5 py-0.5 font-bold" title="แก้ไข/นำเข้าราคาได้">ADMIN</span>}
            </div>
            <CycleBar cycles={db.cycles} selectedCycleId={selectedCycleId} setSelectedCycleId={setSelectedCycleId}
              onCreated={(id: string) => fetchState(id)} api={api} showToast={showToast} isHQ={isHQLike} />
          </div>
        </header>

        <main className="flex-1 max-w-[1440px] w-full p-4 md:p-6">
          {loading && !booted ? (
            <div className="flex flex-col items-center justify-center py-20">
              <RefreshCw className="w-10 h-10 text-brand-red animate-spin mb-3" />
              <p className="text-sm text-natural-dark-muted">กำลังโหลด...</p>
            </div>
          ) : (
            <>
            {tab !== 'rates' && (() => {
              const m = missingCyclePrices(db.cycles, db.rateOverrides || [], db.rateMasters, effBranchId, cycle, thaiToday());
              return m && (
                <div className="bg-rose-50 border-2 border-rose-500 rounded-xl p-3 mb-3 text-xs text-rose-900 font-semibold flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>ราคาเฉพาะรอบของงวดนี้หายไป {m.missing.length} จาก {m.prevCount} รายการ (เทียบ "{m.prevName}") — ใบที่บันทึกตอนนี้อาจได้ราคาผิด ให้ผู้ดูแลราคา (admin) เปิดหน้า Master ราคาขนส่ง แล้วกด "คัดลอกที่ขาด" ก่อน</span>
                </div>
              );
            })()}
            {tab === 'calc' && <CalcTab db={db} cycle={cycle} cycleTrips={cycleTrips} api={api} aiEnabled={aiEnabled} branchId={effBranchId}
              reload={() => fetchState(selectedCycleId)} gotoCycle={(id: string) => fetchState(id)} showToast={showToast} />}
            {tab === 'jastran' && <JastranTab key="jas-normal" db={db} cycle={cycle} cycleTrips={cycleTrips} api={api} branchId={effBranchId}
              reload={() => fetchState(selectedCycleId)} gotoCycle={(id: string) => fetchState(id)} showToast={showToast} />}
            {/* key ต่างกัน = React remount ใหม่ ไม่เอา state ของอีกโหมดมาปน (ไม่พึ่งตำแหน่งใน JSX) */}
            {tab === 'jastran-unknown' && <JastranTab key="jas-unknown" db={db} cycle={cycle} cycleTrips={cycleTrips} api={api} branchId={effBranchId} unknownPlate
              reload={() => fetchState(selectedCycleId)} gotoCycle={(id: string) => fetchState(id)} showToast={showToast} />}
            {tab === 'fuel' && <FuelDeductionTab db={db} cycle={cycle} api={api} branchId={effBranchId}
              reload={() => fetchState(selectedCycleId)} showToast={showToast}
              isAdminHQ={!!(auth?.canEditRates || isHQLike)} />}
            {tab === 'dashboard' && <DashboardTab db={db} cycle={cycle} branchId={effBranchId} isHQ={isHQLike} />}
            {tab === 'driverkpi' && <DriverKpiTab db={db} cycle={cycle} />}
            {tab === 'costarea' && <CostAreaTab db={db} cycle={cycle} branchId={effBranchId} showToast={showToast} />}
            {tab === 'reports' && <ReportsTab db={db} cycle={cycle} branchId={effBranchId} showToast={showToast} api={api} reload={() => fetchState(selectedCycleId)} />}
            {tab === 'rates' && <RatesTab db={db} api={api} branchId={effBranchId} cycle={cycle} reload={() => fetchState(selectedCycleId)} showToast={showToast} canEdit={!!auth.canEditRates} />}
            {tab === 'rules' && <RulesTab db={db} api={api} branchId={effBranchId} reload={() => fetchState(selectedCycleId)} showToast={showToast} />}
            {tab === 'destfix' && <DestFixTab db={db} api={api} branchId={effBranchId} reload={() => fetchState(selectedCycleId)} showToast={showToast} />}
            {tab === 'vehicles' && <VehiclesTab db={db} api={api} branchId={effBranchId} reload={() => fetchState(selectedCycleId)} showToast={showToast} />}
            {tab === 'activity' && <ActivityTab db={db} />}
            {tab === 'fueltrip' && <FuelTripTab />}
            {tab === 'branches' && <BranchesTab db={db} api={api} reload={() => fetchState(selectedCycleId)} showToast={showToast} />}
          </>
        )}
        </main>
      </div>
    </div>
  );
}

// ===========================================================================
// หน้า Login: เลือกสาขา + ใส่รหัสผ่าน
// ===========================================================================
function BranchLogin({ branches, api, onLogin }: any) {
  const active = (branches as Branch[]).filter((b) => b.status === 'active');
  const [branchId, setBranchId] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (!branchId && active.length) setBranchId(active[0].id); }, [branches]);

  const submit = async () => {
    if (!branchId) return;
    setBusy(true);
    try {
      const r = await api('/api/branch-login', 'POST', { branchId, password });
      try { localStorage.setItem(TOKEN_KEY, r.token || ''); } catch { /* โหมดไม่อนุญาตเก็บ -> ใช้ได้จนปิดแท็บ */ }
      onLogin(r.branch);
    } catch (e: any) { notify('error', e.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-brand-navy to-[#081627] flex items-center justify-center p-6">
      <div className="bg-white rounded-2xl shadow-2xl p-8 w-full max-w-sm flex flex-col items-center">
        <img src="/iconneo.png" alt="NEOSIAM" className="w-16 h-16 rounded-2xl shadow-md mb-3 object-cover" />
        <div className="brand-wordmark text-3xl text-brand-navy">NEOSIAM</div>
        <div className="text-[11px] text-brand-red font-bold tracking-wide">ส่งด่วน · ส่งไว · แน่นอน</div>
        <p className="text-xs text-natural-muted mt-1 mb-5">ระบบค่าเที่ยว + ค่าน้ำมันรถร่วม</p>
        <label className="w-full text-xs font-semibold text-natural-dark-muted mb-1">สาขา</label>
        <select aria-label="สาขา" value={branchId} onChange={(e) => setBranchId(e.target.value)}
          className="w-full border border-natural-border rounded-lg px-3 py-2 text-sm mb-3 focus:border-brand-navy outline-none">
          {active.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <label className="w-full text-xs font-semibold text-natural-dark-muted mb-1">รหัสผ่าน</label>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submit()} aria-label="รหัสผ่าน"
          className="w-full border border-natural-border rounded-lg px-3 py-2 text-sm mb-5 focus:border-brand-navy outline-none" placeholder="••••" />
        <button type="button" onClick={submit} disabled={busy || !branchId}
          className="w-full bg-brand-red hover:bg-brand-red-hover disabled:bg-natural-muted text-white rounded-lg py-2.5 text-sm font-bold flex items-center justify-center gap-2 transition-colors">
          {busy ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Unlock className="w-4 h-4" />} เข้าใช้งาน
        </button>
        <p className="text-[10px] text-natural-muted/70 mt-5 font-semibold tracking-wide">NEOSIAM LOGISTICS &amp; TRANSPORT</p>
      </div>
    </div>
  );
}

// ===========================================================================
// Tab: จัดการสาขา (เฉพาะ HQ)
// ===========================================================================
function BranchesTab({ db, api, reload, showToast }: any) {
  const realBranches = (db.branches as Branch[]).filter((b) => !b.isHQ && !b.isSystemUser);
  const defaultSource = realBranches[0]?.id || '';
  const blank = { name: '', password: '1234', cloneFrom: defaultSource };
  const [form, setForm] = useState(blank);
  const [areaEdit, setAreaEdit] = useState<string | null>(null);
  const [areaText, setAreaText] = useState('');
  const [splitText, setSplitText] = useState('');
  const [codeText, setCodeText] = useState('');
  const [syncFrom, setSyncFrom] = useState('');           // วันเริ่มปรับตามจัสทราน ('' = ปิด)
  const [syncPv, setSyncPv] = useState<any>(null);        // ผลลองก่อนเปิดใช้
  const [syncBusy, setSyncBusy] = useState(false);
  const openArea = (b: Branch) => { setAreaEdit(b.id); setAreaText(b.serviceAreaText || ''); setSplitText(b.splitZoneText || ''); setCodeText(b.jastranCodes || ''); setSyncFrom(b.jastranSyncFrom || ''); setSyncPv(null); };
  const previewSync = async (b: Branch) => {
    if (!syncFrom) return showToast('warning', 'เลือกวันที่เริ่มก่อน');
    setSyncBusy(true);
    try { setSyncPv(await api(`/api/jastran/sync-preview?branchId=${encodeURIComponent(b.id)}&from=${syncFrom}`, 'GET')); }
    catch (e: any) { showToast('error', e.message); }
    finally { setSyncBusy(false); }
  };
  const autoArea = (b: Branch) => {
    const provMap = new Map<string, Set<string>>();
    for (const r of (db.rateMasters as RateMaster[]).filter((x) => x.branchId === b.id && x.status === 'active')) {
      const prov = (r.provinceName || '').trim(), dist = (r.districtName || '').trim();
      if (!prov) continue;
      if (!provMap.has(prov)) provMap.set(prov, new Set());
      if (dist && !dist.includes('+')) provMap.get(prov)!.add(dist);
    }
    setAreaText([...provMap.entries()].map(([p, ds]) => ds.size ? `${p}: ${[...ds].join(', ')}` : p).join('\n'));
  };
  const saveArea = async (b: Branch) => {
    // รหัสสาขาต้นทาง: เก็บแบบจัดรูปแล้ว ("16" / "02, 03") — พิมพ์ JB16 หรือ 3 ก็ได้
    const badCodes = invalidOriginInput(codeText);
    if (badCodes.length) return showToast('warning', `รหัสสาขาต้นทางต้องเป็นเลข 2 หลัก เช่น 16 (พบ ${badCodes.join(', ')})`);
    const codes = parseOriginCodes(codeText);
    // รหัสเดียวกันห้ามอยู่ 2 สาขา — ไม่งั้นสองสาขาบันทึกใบเดียวกันได้ทั้งคู่ (ด่านซ้ำข้ามสาขายังกันจ่ายซ้ำ แต่ใบโผล่ผิดที่)
    const clash = (db.branches as Branch[]).filter((x) => x.id !== b.id && parseOriginCodes(x.jastranCodes).some((c) => codes.includes(c)));
    if (clash.length) {
      return showToast('warning', `รหัส ${codes.filter((c) => clash.some((x) => parseOriginCodes(x.jastranCodes).includes(c))).map((c) => 'JB' + c).join(', ')} ถูกตั้งไว้ที่สาขา ${clash.map((x) => x.name).join(', ')} แล้ว — เอาออกจากสาขานั้นก่อน`);
    }
    await api(`/api/branches/${b.id}`, 'PUT', { serviceAreaText: areaText, splitZoneText: splitText.trim(), jastranCodes: codes.join(', '), jastranSyncFrom: syncFrom });
    showToast('success', `บันทึกพื้นที่สาขา ${b.name} แล้ว`); setAreaEdit(null); reload();
  };
  // สลับโหมด "เก็บสินค้าคืน = ครึ่งราคาชิ้นปกติ" (เช่น นครสวรรค์)
  const toggleCollectHalf = async (b: Branch) => {
    const next = !b.collectBackHalfPiece;
    await api(`/api/branches/${b.id}`, 'PUT', { collectBackHalfPiece: next });
    showToast('success', `${b.name}: เก็บคืนคิดครึ่งราคาชิ้น — ${next ? 'เปิด ✅' : 'ปิด'}`);
    reload();
  };

  const countMaster = (bid: string) =>
    db.conversionRules.filter((r: ProductConversionRule) => r.branchId === bid).length;

  const add = async () => {
    if (!form.name.trim()) return showToast('warning', 'กรอกชื่อสาขา');
    try {
      const b = await api('/api/branches', 'POST', { name: form.name.trim(), password: form.password || '1234', status: 'active' });
      if (form.cloneFrom) {
        await api('/api/branches/clone', 'POST', { sourceBranchId: form.cloneFrom, targetBranchId: b.id, replace: true });
      }
      showToast('success', `เพิ่มสาขา "${form.name}" แล้ว${form.cloneFrom ? ' (คัดลอกกฎ/กลุ่ม/ประเภทมาให้)' : ''}`);
      setForm(blank);
      reload();
    } catch (e: any) { showToast('error', e.message); }
  };

  const cloneInto = async (target: Branch) => {
    const sources = realBranches.filter((b) => b.id !== target.id);
    if (!sources.length) return showToast('warning', 'ไม่มีสาขาต้นแบบให้คัดลอก');
    // เลือกสาขาต้นแบบที่มีกฎมากสุด (ปกติ = นครสวรรค์)
    const src = sources.slice().sort((a, b) => countMaster(b.id) - countMaster(a.id))[0];
    const ok = await confirmAction({
      title: `คัดลอกกฎจาก "${src.name}" → "${target.name}"?`,
      text: `จะแทนที่ กฎตัวหาร/กลุ่มผู้รับ/ประเภทรายได้-หัก/ผู้ส่งกล่อง ของ "${target.name}" ด้วยของ "${src.name}" (ไม่กระทบราคา/รถ)`,
      confirmText: 'คัดลอก',
    });
    if (!ok) return;
    await api('/api/branches/clone', 'POST', { sourceBranchId: src.id, targetBranchId: target.id, replace: true });
    showToast('success', `คัดลอกจาก "${src.name}" แล้ว`);
    reload();
  };
  const setPwd = async (b: Branch) => {
    const np = prompt(`ตั้งรหัสผ่านใหม่ของสาขา "${b.name}"`, '');
    if (np == null || np === '') return;
    await api(`/api/branches/${b.id}`, 'PUT', { password: np });
    showToast('success', 'เปลี่ยนรหัสผ่านแล้ว');
    reload();
  };
  const del = async (b: Branch) => {
    if (b.isHQ) return showToast('warning', 'ลบสำนักงานใหญ่ไม่ได้');
    if (b.canEditRates || b.isSystemUser) return showToast('warning', 'ลบบัญชีผู้ดูแลราคา (admin) ไม่ได้ — ถ้าต้องการปิดใช้งาน ให้เปลี่ยนสถานะแทน');
    if (!(await confirmDelete(`สาขา "${b.name}"`))) return;
    await api(`/api/branches/${b.id}`, 'DELETE');
    reload();
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="bg-white rounded-2xl border border-natural-border p-4">
        <h3 className="font-bold text-brand-navy mb-3 flex items-center gap-2"><Building2 className="w-4 h-4" />เพิ่มสาขาใหม่</h3>
        <div className="flex flex-wrap gap-2 items-end">
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="ชื่อสาขา เช่น ตาก"
            className="border border-natural-border rounded-lg px-3 py-2 text-sm flex-1 min-w-[140px]" />
          <input value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="รหัสผ่าน"
            className="border border-natural-border rounded-lg px-3 py-2 text-sm w-28" />
          <label className="flex items-center gap-1 text-[11px] text-natural-muted">
            คัดลอกกฎจาก:
            <select aria-label="สาขาต้นแบบ" value={form.cloneFrom} onChange={(e) => setForm({ ...form, cloneFrom: e.target.value })}
              className="border border-natural-border rounded-lg px-2 py-2 text-xs">
              <option value="">— ไม่คัดลอก (เริ่มว่าง) —</option>
              {realBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <button onClick={add} className="bg-brand-red text-white rounded-lg px-4 py-2 text-sm font-semibold flex items-center gap-1"><Plus className="w-4 h-4" />เพิ่ม</button>
        </div>
        <p className="text-[11px] text-natural-muted mt-2">💡 คัดลอกกฎตัวหาร/กลุ่มผู้รับ/ประเภทรายได้-หัก จากสาขาต้นแบบมาเป็นจุดเริ่ม (ราคา/รถ ตั้งใหม่แยกต่อสาขา)</p>
      </div>

      <div className="bg-white rounded-2xl border border-natural-border overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-natural-bg text-natural-dark-muted text-xs">
            <tr><th className="text-left px-4 py-2">สาขา</th><th className="text-left px-4 py-2">รถ</th><th className="text-left px-4 py-2">ราคา</th><th className="text-left px-4 py-2">กฎตัวหาร</th><th className="px-4 py-2"></th></tr>
          </thead>
          <tbody>
            {(db.branches as Branch[]).map((b) => (
              <Fragment key={b.id}>
              <tr className="border-t border-natural-border">
                <td className="px-4 py-2 font-semibold text-brand-navy">{b.name} {b.isHQ && <span className="text-[10px] bg-emerald-600 text-white rounded-full px-1.5 py-0.5 ml-1">HQ</span>}{b.canEditRates && <span className="text-[10px] bg-emerald-600 text-white rounded-full px-1.5 py-0.5 ml-1" title="บัญชีผู้ดูแลราคา — แก้/นำเข้าราคาได้เพียงผู้เดียว">ADMIN</span>}{!b.isHQ && (b.serviceAreaText || '').trim() && <span className="text-[10px] bg-brand-navy text-white rounded-full px-1.5 py-0.5 ml-1" title={b.serviceAreaText}>📍 ตั้งพื้นที่แล้ว</span>}{!b.isHQ && b.collectBackHalfPiece && <span className="text-[10px] bg-amber-500 text-white rounded-full px-1.5 py-0.5 ml-1" title="เก็บสินค้าคืน คิดครึ่งราคาชิ้นปกติอัตโนมัติ">♻ เก็บคืน½</span>}{!b.isHQ && parseOriginCodes(b.jastranCodes).length > 0 && <span className="text-[10px] bg-sky-700 text-white rounded-full px-1.5 py-0.5 ml-1" title="รับเฉพาะใบกระจายที่เลขขึ้นต้นด้วยรหัสนี้">🏷 {parseOriginCodes(b.jastranCodes).map((c) => 'JB' + c).join(', ')}</span>}</td>
                <td className="px-4 py-2 text-natural-muted">{db.vehicles.filter((v: Vehicle) => v.branchId === b.id).length}</td>
                <td className="px-4 py-2 text-natural-muted">{db.rateMasters.filter((r: RateMaster) => r.branchId === b.id).length}</td>
                <td className="px-4 py-2 text-natural-muted">{countMaster(b.id)}</td>
                <td className="px-4 py-2 text-right whitespace-nowrap">
                  {!b.isHQ && <button type="button" onClick={() => (areaEdit === b.id ? setAreaEdit(null) : openArea(b))} className="text-xs text-brand-navy font-semibold mr-3">📍 พื้นที่</button>}
                  {!b.isHQ && <button type="button" title="เปิด/ปิด: เก็บสินค้าคืน คิด=ครึ่งราคาชิ้นปกติของปลายทาง อัตโนมัติ" onClick={() => toggleCollectHalf(b)} className={`text-xs font-semibold mr-3 ${b.collectBackHalfPiece ? 'text-amber-600' : 'text-natural-muted'}`}>♻ เก็บคืน½ {b.collectBackHalfPiece ? 'เปิด' : 'ปิด'}</button>}
                  {!b.isHQ && <button type="button" onClick={() => cloneInto(b)} className="text-xs text-emerald-700 font-semibold mr-3">⬇ คัดลอกกฎ</button>}
                  <button onClick={() => setPwd(b)} className="text-xs text-brand-navy font-semibold mr-3">ตั้งรหัสผ่าน</button>
                  {!b.isHQ && <button type="button" title="ลบสาขา" onClick={() => del(b)} className="text-red-500"><Trash2 className="w-4 h-4 inline" /></button>}
                </td>
              </tr>
              {areaEdit === b.id && (
                <tr className="border-t border-natural-border bg-natural-secondary/40"><td colSpan={5} className="px-4 py-3">
                  <div className="text-xs font-semibold text-brand-navy mb-1">📍 พื้นที่ให้บริการของสาขา {b.name} (ตรวจตอนบันทึกใบกระจาย)</div>
                  <p className="text-[11px] text-natural-muted mb-2">บรรทัดละ 1 จังหวัด · ใส่ทั้งจังหวัด เช่น <b>พิจิตร</b> หรือเจาะอำเภอ เช่น <b>เพชรบูรณ์: ชนแดน, เมือง</b> (นครสวรรค์/พิษณุโลกมีเพชรบูรณ์เหมือนกัน ใส่อำเภอแยก) · เว้นว่าง = ไม่ตรวจ</p>
                  <textarea value={areaText} onChange={(e) => setAreaText(e.target.value)} rows={6} placeholder={'นครสวรรค์\nพิจิตร\nเพชรบูรณ์: ชนแดน, เมือง'} className="w-full border border-natural-border rounded-lg px-2 py-1.5 text-sm font-mono" />
                  <div className="text-xs font-semibold text-brand-navy mt-3 mb-1">📑 แยกตารางในรายงานสรุปรวมต่อทะเบียน (Excel)</div>
                  <p className="text-[11px] text-natural-muted mb-2">เที่ยวที่มีจุดส่งในพื้นที่นี้จะแยกเป็นตารางที่ 2 พร้อมหมายเหตุท้ายแถว · บรรทัดละ 1 พื้นที่ เช่น <b>แม่ฮ่องสอน</b> หรือ <b>ตาก: แม่สอด</b> · เว้นว่าง = ไม่แยก</p>
                  <textarea aria-label="พื้นที่แยกตาราง" value={splitText} onChange={(e) => setSplitText(e.target.value)} rows={2} placeholder={'แม่ฮ่องสอน'} className="w-full border border-natural-border rounded-lg px-2 py-1.5 text-sm font-mono" />
                  <div className="text-xs font-semibold text-brand-navy mt-3 mb-1">🏷 รหัสสาขาต้นทางในเลขใบจัสทราน (2 หลักหลัง JB)</div>
                  <p className="text-[11px] text-natural-muted mb-2">สาขานี้คิดเงินได้เฉพาะใบที่เลขขึ้นต้นด้วยรหัสนี้ เช่น <b>16</b> = ใบ JB16… · หลายรหัสคั่นด้วยจุลภาค · ใบรหัสอื่นจะไม่โผล่ในหน้าดึงจัสทรานของสาขานี้และบันทึกไม่ได้ · เว้นว่าง = ไม่ตรวจ</p>
                  <input aria-label="รหัสสาขาต้นทาง" value={codeText} onChange={(e) => setCodeText(e.target.value)} placeholder="เช่น 16" className="w-40 border border-natural-border rounded-lg px-2 py-1.5 text-sm font-mono" />
                  <span className="text-[11px] text-natural-muted ml-2">{parseOriginCodes(codeText).length ? `= รับเฉพาะ ${parseOriginCodes(codeText).map((c) => 'JB' + c).join(', ')}` : 'ไม่ตรวจ'}</span>
                  <div className="text-xs font-semibold text-brand-navy mt-3 mb-1">🔄 ปรับใบที่บันทึกแล้วตามจัสทรานอัตโนมัติ</div>
                  <p className="text-[11px] text-natural-muted mb-2">จัสทรานแก้จำนวน → จำนวนและค่าเที่ยวของใบที่บันทึกแล้วปรับตามเอง เฉพาะใบลงวันที่ <b>ตั้งแต่วันที่เลือก</b> · เว้นว่าง = ปิด (แค่เตือน) · อย่าเลือกย้อนไปงวดที่จ่ายเงินแล้ว · กด "ดูผลก่อนเปิด" ดูใบและยอดเงินที่จะเปลี่ยนก่อนบันทึก</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input type="date" min="2020-01-01" max={`${new Date().getFullYear() + 1}-12-31`} aria-label="วันที่เริ่มปรับตามจัสทราน" value={syncFrom} onChange={(e) => { setSyncFrom(e.target.value); setSyncPv(null); }} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm" />
                    <button type="button" disabled={syncBusy} onClick={() => previewSync(b)} className="text-xs border border-brand-navy text-brand-navy rounded-lg px-3 py-1.5 font-semibold disabled:opacity-40">{syncBusy ? 'กำลังเทียบ…' : '👁 ดูผลก่อนเปิด'}</button>
                    <span className="text-[11px] text-natural-muted">{b.jastranSyncFrom ? `เปิดอยู่ ตั้งแต่ ${fmtD(b.jastranSyncFrom)}` : 'ปิดอยู่'}</span>
                  </div>
                  {syncPv && (
                    <div className="mt-2 bg-white border border-natural-border rounded-lg p-2 text-[11px]">
                      <div className="font-semibold text-brand-navy">เทียบแล้ว {syncPv.checked} ใบ{syncPv.noSource ? ` (อีก ${syncPv.noSource} ใบไม่มีข้อมูลจัสทรานให้เทียบ)` : ''} · จะปรับเอง {syncPv.auto.count} ใบ ({syncPv.auto.delta >= 0 ? '+' : ''}{money(syncPv.auto.delta)} บาท) · ต้องตรวจเอง {syncPv.review.count} ใบ · ทีมแก้เอง คงไว้ {syncPv.team.count} ใบ · รอบปิด ไม่แตะ {syncPv.closed.count} ใบ</div>
                      {(syncPv.plates || []).length > 0 && (
                        // r52: จัสทรานเปลี่ยนรถของใบที่บันทึกแล้ว
                        <div className="mt-1 text-amber-900">🚚 จัสทรานเปลี่ยนทะเบียน {syncPv.plates.length} ใบ:{' '}
                          {syncPv.plates.map((p: any) => `${p.docNo} ${p.from} → ${p.to} (${p.status === 'auto' ? `เปลี่ยนเอง ค่าเที่ยวเท่าเดิม${p.moved ? ` · ย้ายรายได้/รายการหักผูกใบ ${p.moved} รายการไปคันใหม่` : ''}` : p.status === 'closed' ? 'รอบปิด' : `ต้องตรวจ: ${p.reason}`})`).join(' · ')}
                        </div>
                      )}
                      {syncPv.rows.length > 0 && (
                        <div className="mt-1 max-h-72 overflow-auto">
                          <table className="w-full min-w-[640px]">
                            <thead><tr className="text-left text-natural-muted border-b border-natural-border"><th className="py-1">ใบกระจาย</th><th>วันที่</th><th>ทะเบียน</th><th className="text-right">จำนวน</th><th className="text-right">ค่าเที่ยวเดิม</th><th className="text-right">ใหม่</th><th className="text-right">ต่าง</th><th className="pl-2">สถานะ</th></tr></thead>
                            <tbody>{syncPv.rows.map((r: any) => (
                              <tr key={r.docNo + r.cycleId} className="border-b border-natural-border/50">
                                <td className="py-1 font-semibold">{r.docNo}</td><td>{fmtD(r.date)}</td><td>{r.plate}</td>
                                <td className="text-right">{qtyFmt(r.savedQty)} → {qtyFmt(r.nowQty)}</td><td className="text-right">{money(r.oldAmount)}</td><td className="text-right">{r.needBox ? 'รอกล่อง' : money(r.newAmount)}</td>
                                <td className={`text-right font-semibold ${r.delta > 0 ? 'text-emerald-700' : r.delta < 0 ? 'text-rose-700' : ''}`}>{r.delta > 0 ? '+' : ''}{money(r.delta)}</td>
                                <td className="pl-2">{r.status === 'auto' ? 'ปรับเอง' : r.status === 'closed' ? 'รอบปิด' : r.status === 'team' ? 'ทีมแก้เอง (คงไว้)' : `ต้องตรวจ: ${r.reason}`}</td>
                              </tr>
                            ))}</tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="flex gap-2 mt-2">
                    <button type="button" onClick={() => autoArea(b)} className="text-xs border border-emerald-500 text-emerald-700 rounded-lg px-3 py-1.5 font-semibold">⚡ สร้างจากราคาที่มี ({db.rateMasters.filter((r: RateMaster) => r.branchId === b.id).length})</button>
                    <button type="button" onClick={() => saveArea(b)} className="text-xs bg-brand-red text-white rounded-lg px-4 py-1.5 font-bold">บันทึก</button>
                    <button type="button" onClick={() => setAreaEdit(null)} className="text-xs text-natural-muted border border-natural-border rounded-lg px-3 py-1.5">ยกเลิก</button>
                  </div>
                </td></tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ===========================================================================
// Cycle bar (เลือกเดือน/รอบ + เปิดรอบใหม่)
// ===========================================================================
function CycleBar({ cycles, selectedCycleId, setSelectedCycleId, onCreated, api, showToast, isHQ }: any) {
  const [open, setOpen] = useState(false);
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [half, setHalf] = useState<'first' | 'second'>('first');

  const create = async () => {
    try {
      const c = await api('/api/cycles', 'POST', { year, month, half });
      // บอกให้ชัดว่าคัดลอกราคาเฉพาะรอบมาให้กี่รายการ จากรอบไหน (ไม่งั้นผู้ใช้ไม่รู้ว่ามีราคาทับอยู่)
      showToast('success', c.copiedOverrides
        ? `เปิดรอบ "${c.name}" สำเร็จ — คัดลอกราคาเฉพาะรอบ ${c.copiedOverrides} รายการจาก "${c.copiedFrom}"`
        : `เปิดรอบ "${c.name}" สำเร็จ`);
      setOpen(false);
      onCreated(c.id);
    } catch (e: any) { showToast('error', e.message); }
  };

  const cur = cycles.find((c: BillingCycle) => c.id === selectedCycleId);
  const toggleLock = async () => {
    const closing = cur.status === 'open';
    const ok = await confirmAction({
      title: closing ? `ปิดรอบ "${cur.name}"?` : `เปิดรอบ "${cur.name}" อีกครั้ง?`,
      text: closing ? 'เมื่อปิดรอบแล้วจะเพิ่ม/แก้ไขข้อมูลในรอบนี้ไม่ได้จนกว่าจะเปิดใหม่' : 'เปิดเพื่อให้บันทึก/แก้ไขข้อมูลในรอบนี้ได้',
      confirmText: closing ? 'ปิดรอบ' : 'เปิดรอบ',
      danger: closing,
    });
    if (!ok) return;
    try {
      const r = await api(`/api/cycles/${cur.id}`, 'PUT', { status: closing ? 'closed' : 'open' });
      onCreated(cur.id);
      // สัญญาผ่อนหัก: รถที่ไม่มีเที่ยววิ่งในรอบนี้ถูกพักงวดให้อัตโนมัติ -> บอกแอดมินทันที (กติกาเจ้าของ)
      const sk: any[] = r?.loanSkipped || [];
      if (closing && sk.length) showToast('warning', `ปิดรอบแล้ว — พักงวดสัญญาผ่อนหักให้ ${sk.length} ราย (ไม่มีเที่ยววิ่ง): ${sk.map((s) => `${s.plateNo} ${s.driverName}`).join(', ')} — เลื่อนไปหักรอบถัดไป`);
      else showToast('success', closing ? 'ปิดรอบแล้ว' : 'เปิดรอบแล้ว');
    } catch (e: any) { showToast('error', e.message); }
  };

  const delCycle = async () => {
    const ok = await confirmDelete(`รอบ "${cur.name}" (รอบที่มีข้อมูลจะลบไม่ได้)`);
    if (!ok) return;
    try {
      await api(`/api/cycles/${cur.id}`, 'DELETE');
      showToast('success', `ลบรอบ "${cur.name}" แล้ว`);
      const other = cycles.find((c: BillingCycle) => c.id !== cur.id);
      setSelectedCycleId(other ? other.id : '');
      onCreated(other ? other.id : '');
    } catch (e: any) { showToast('error', e.message); }
  };

  return (
    <div className="flex items-center gap-2 flex-wrap relative">
      <select aria-label="เลือกรอบคำนวณ" value={selectedCycleId} onChange={(e) => setSelectedCycleId(e.target.value)}
        className="bg-natural-secondary border border-natural-border text-sm font-semibold rounded-full px-4 py-2">
        <option value="" disabled>— เลือกรอบ —</option>
        {cycles.map((c: BillingCycle) => <option key={c.id} value={c.id}>{c.name} {c.status === 'closed' ? '🔒' : ''}</option>)}
      </select>
      {cur && isHQ && (
        <button onClick={toggleLock} className="border border-natural-border rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1">
          {cur.status === 'open' ? <><Lock className="w-3.5 h-3.5" />ปิดรอบ</> : <><Unlock className="w-3.5 h-3.5" />เปิดรอบ</>}
        </button>
      )}
      {cur && isHQ && (
        <button onClick={delCycle} title="ลบรอบนี้" className="border border-rose-200 text-rose-600 hover:bg-rose-50 rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1">
          <Trash2 className="w-3.5 h-3.5" />ลบรอบ
        </button>
      )}
      {cur && !isHQ && cur.status === 'closed' && (
        <span className="border border-natural-border rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1 text-natural-muted bg-natural-secondary"><Lock className="w-3.5 h-3.5" />รอบนี้ถูกปิด (เฉพาะ HQ เปิด/ปิดได้)</span>
      )}
      <button onClick={() => setOpen(!open)} className="bg-brand-red text-white rounded-full px-4 py-2 text-xs font-semibold flex items-center gap-1">
        <Plus className="w-4 h-4" />เปิดรอบใหม่
      </button>
      {open && (
        <div className="absolute top-12 right-0 bg-white border border-natural-border rounded-2xl shadow-lg p-4 z-40 flex flex-col gap-3 w-72">
          <h4 className="font-bold text-sm text-brand-navy">เปิดรอบคำนวณใหม่</h4>
          <div className="flex gap-2">
            <select aria-label="เลือกเดือน" value={month} onChange={(e) => setMonth(+e.target.value)} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm flex-1">
              {THAI_MONTHS.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
            </select>
            <input type="number" aria-label="ปี ค.ศ." value={year} onChange={(e) => setYear(+e.target.value)} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-24" />
          </div>
          <div className="flex gap-2">
            {(['first', 'second'] as const).map((h) => (
              <button key={h} onClick={() => setHalf(h)} className={`flex-1 py-1.5 rounded-lg text-sm font-semibold border ${half === h ? 'bg-brand-navy text-white border-brand-navy' : 'border-natural-border'}`}>
                {h === 'first' ? 'รอบ 1-15' : 'รอบ 16-31'}
              </button>
            ))}
          </div>
          <button onClick={create} className="bg-brand-red text-white rounded-lg py-2 text-sm font-semibold">สร้างรอบ</button>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// Tab: คำนวณค่าเที่ยว (upload + review + list)
// ===========================================================================
function CalcTab({ db, cycle, cycleTrips, api, aiEnabled, branchId, reload, gotoCycle, showToast }: any) {
  const [extracting, setExtracting] = useState(false);
  const [pending, setPending] = useState<{ extracted: ExtractedTripDocument; fileName: string; preview: TripDocument } | null>(null);
  const [filter, setFilter] = useState<'all' | 'divider' | 'warning'>('all');
  const [search, setSearch] = useState('');
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const excelRef = useRef<HTMLInputElement>(null);

  if (!cycle) return <EmptyHint text="กรุณาเลือกหรือเปิดรอบคำนวณก่อน" />;
  if (!branchId) return <EmptyHint text="กรุณาเลือกสาขาก่อน (มุมเมนูบน) เพื่อเริ่มทำงาน" />;

  const preview = async (extracted: ExtractedTripDocument, fileName: string) => {
    const p: TripDocument = await api('/api/trips/preview', 'POST', { cycleId: cycle.id, extracted, fileName, branchId });
    setPending({ extracted, fileName, preview: p });
  };

  const onFiles = async (files: FileList) => {
    if (!aiEnabled) {
      showToast('warning', 'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน .env.local — กรุณาใช้ปุ่ม "กรอกเอง" เพื่อทดสอบ');
      return;
    }
    for (const file of Array.from(files)) {
      if (file.type !== 'application/pdf') { showToast('error', 'รองรับเฉพาะ PDF'); continue; }
      const b64 = await new Promise<string>((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve((r.result as string).split(',')[1]);
        r.readAsDataURL(file);
      });
      setExtracting(true);
      try {
        const data = await api('/api/extract-pdf', 'POST', { pdfBase64: b64 });
        await preview(data.result, file.name);
        showToast('success', `อ่าน ${file.name} สำเร็จ — ตรวจสอบด้านล่าง`);
      } catch (e: any) { showToast('error', e.message); }
      finally { setExtracting(false); }
    }
  };

  const onExcelFiles = async (files: FileList) => {
    const list = Array.from(files);
    if (list.length > 1) showToast('warning', 'นำเข้า Excel ได้ทีละ 1 ไฟล์เท่านั้น — ใช้ไฟล์แรก');
    const file = list[0];
    if (!file) return;
    const name = file.name.toLowerCase();
    if (!name.endsWith('.xls') && !name.endsWith('.xlsx')) { showToast('error', 'รองรับเฉพาะไฟล์ Excel (.xls/.xlsx)'); return; }
    const b64 = await new Promise<string>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve((r.result as string).split(',')[1]);
      r.readAsDataURL(file);
    });
    setImporting(true);
    try {
      const data = await api('/api/import-excel', 'POST', { fileBase64: b64 });
      const docs: ExtractedTripDocument[] = data.results || [];
      for (const doc of docs) await preview(doc, file.name);
      showToast('success', `นำเข้า ${file.name} สำเร็จ — พบ ${docs.length} ใบกระจาย ตรวจสอบด้านล่าง`);
    } catch (e: any) { showToast('error', e.message); }
    finally { setImporting(false); }
  };

  const manual = () => {
    const today = new Date().toISOString().slice(0, 10);
    const ext: ExtractedTripDocument = {
      documentNo: `MAN-${Date.now().toString().slice(-5)}`, documentDate: today, plateNo: '',
      provinceRaw: '', districtRaw: '', receipts: [{ receiptNo: '', receiverName: '', senderName: '', items: [{ productName: '', quantity: 0 }] }],
    };
    preview(ext, 'manual.pdf');
  };

  const save = async (overwrite = false) => {
    if (!pending) return;
    try {
      const saved = await api('/api/trips', 'POST', { extracted: pending.extracted, fileName: pending.fileName, branchId, overwrite });
      const cy = saved?._cycle;
      const msg = saved?._overwritten ? `ทับใบเดิม + บันทึกเข้ารอบ "${cy?.name}" แล้ว`
        : saved?._cycleCreated ? `เปิดรอบ "${cy?.name}" อัตโนมัติ${saved._copiedOverrides ? ` (คัดลอกราคาเฉพาะรอบ ${saved._copiedOverrides} รายการ)` : ''} + บันทึกแล้ว` : `บันทึกเข้ารอบ "${cy?.name}" แล้ว`;
      showToast('success', msg);
      setPending(null);
      if (cy?.id && cy.id !== cycle?.id) gotoCycle(cy.id); // สลับไปรอบที่ใบนั้นเข้าจริง
      else reload();
    } catch (e: any) { showToast('error', e.message); }
  };

  const del = async (id: string) => {
    if (!(await confirmDelete('ใบกระจายนี้'))) return;
    await api(`/api/trips/${id}`, 'DELETE');
    reload();
  };

  const recalc = async () => {
    const ok = await confirmAction({
      title: 'คำนวณใหม่ทั้งรอบ?',
      text: 'ระบบจะคำนวณใบกระจายทุกใบในรอบนี้ใหม่ด้วย Master ราคา/เงื่อนไขปัจจุบัน ยอดที่บันทึกไว้อาจเปลี่ยน',
      confirmText: 'คำนวณใหม่',
    });
    if (!ok) return;
    await api(`/api/cycles/${cycle.id}/recalculate`, 'POST');
    showToast('success', 'คำนวณใหม่ทั้งรอบด้วย Master ปัจจุบันแล้ว');
    reload();
  };

  const exportExcel = async () => {
    if (!cycleTrips.length) { showToast('warning', 'ยังไม่มีข้อมูลในรอบนี้'); return; }
    await exportCycleToExcel(cycle, db.tripDocuments, db.fuelEntries, db.deductions, db.vehicles, db.rateMasters);
    showToast('success', 'Export Excel สำเร็จ');
  };

  const q = search.trim().toLowerCase();
  const visibleTrips = cycleTrips.filter((t: TripDocument) => {
    if (filter === 'divider' && !t.receipts.some((r) => r.hasAdjustment)) return false;
    if (filter === 'warning' && t.warnings.length === 0) return false;
    if (q) {
      const hay = [
        t.documentNo, t.plateNo, t.driverName, t.provinceRaw, t.districtRaw,
        ...t.receipts.map((r) => r.receiptNo),
        ...t.receipts.map((r) => r.receiverName),
        ...t.receipts.flatMap((r) => (r.items || []).map((it) => it.productName)),
      ].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalTrip = cycleTrips.reduce((s: number, t: TripDocument) => s + t.tripAmount, 0);

  return (
    <div className="flex flex-col gap-5">
      {/* action bar */}
      <div className="bg-white rounded-2xl border border-natural-border p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          <span className="font-bold text-brand-navy">{cycle.name}</span>
          <span className="text-natural-muted ml-2">{cycleTrips.length} ใบกระจาย · ค่าเที่ยวรวม ฿{money(totalTrip)}</span>
        </div>
        <div className="flex gap-2">
          <button onClick={recalc} className="border border-natural-border rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1"><RefreshCw className="w-3.5 h-3.5" />Recalculate</button>
          <button onClick={exportExcel} className="bg-brand-red text-white rounded-full px-4 py-2 text-xs font-semibold flex items-center gap-1"><FileSpreadsheet className="w-4 h-4" />Export Excel</button>
        </div>
      </div>

      {/* upload */}
      <div onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const all = Array.from(e.dataTransfer.files) as File[];
          const xls = all.filter((f: File) => /\.xlsx?$/i.test(f.name));
          const pdfs = all.filter((f: File) => !/\.xlsx?$/i.test(f.name));
          if (xls.length) onExcelFiles(xls as unknown as FileList);
          if (pdfs.length) onFiles(pdfs as unknown as FileList);
        }}
        className="bg-white rounded-2xl border-2 border-dashed border-natural-border p-6 text-center flex flex-col items-center">
        <input ref={fileRef} type="file" aria-label="เลือกไฟล์ PDF ใบกระจาย" accept="application/pdf" multiple className="hidden" onChange={(e) => e.target.files && onFiles(e.target.files)} />
        <input ref={excelRef} type="file" aria-label="นำเข้า Excel ใบกระจาย" accept=".xls,.xlsx" className="hidden" onChange={(e) => e.target.files && onExcelFiles(e.target.files)} />
        {extracting || importing ? (
          <div className="flex flex-col items-center gap-2 py-2"><RefreshCw className="w-8 h-8 text-brand-navy animate-spin" /><p className="text-sm font-semibold text-brand-navy">{importing ? 'กำลังอ่าน Excel ใบกระจาย...' : 'AI กำลังอ่าน PDF ใบกระจาย...'}</p></div>
        ) : (
          <>
            <UploadCloud className="w-8 h-8 text-brand-navy mb-2" />
            <p className="font-semibold text-sm text-brand-navy">ลากวางไฟล์ใบกระจาย — Excel (.xls/.xlsx) หรือ PDF (หลายไฟล์ได้)</p>
            <p className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-3 py-1 mt-2">
              💡 แนะนำ Excel — ฟรี ไม่ใช้ AI ชื่อสินค้าเป๊ะ 100% ตัวหารจับอัตโนมัติ
            </p>
            {!aiEnabled && (
              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-3 py-1 mt-2">
                ⚠️ ยังไม่ได้ตั้งค่า GEMINI_API_KEY — อ่าน PDF จริงไม่ได้ (Excel ยังใช้ได้ปกติ)
              </p>
            )}
            <div className="flex gap-2 mt-3 items-center flex-wrap justify-center">
              <button onClick={() => excelRef.current?.click()}
                className="bg-emerald-600 text-white rounded-full px-4 py-2 text-xs font-semibold flex items-center gap-1"><FileSpreadsheet className="w-4 h-4" />นำเข้า Excel</button>
              <button onClick={() => fileRef.current?.click()} disabled={!aiEnabled}
                className="bg-brand-red disabled:bg-natural-muted disabled:cursor-not-allowed text-white rounded-full px-4 py-2 text-xs font-semibold">เลือกไฟล์ PDF</button>
              <button onClick={manual} className="border border-natural-border rounded-full px-4 py-2 text-xs font-semibold">กรอกเอง</button>
              <label className="flex items-center gap-1 text-[11px] text-natural-muted ml-1">
                โมเดล AI:
                <select aria-label="เลือกโมเดล AI" value={db.settings?.geminiModel || 'gemini-3.5-flash'}
                  onChange={async (e) => {
                    await api('/api/settings', 'PUT', { geminiModel: e.target.value });
                    showToast('success', `เปลี่ยนโมเดลเป็น ${e.target.value}`);
                    reload();
                  }}
                  className="border border-natural-border rounded-lg px-2 py-1 text-[11px] font-semibold text-brand-navy">
                  {GEMINI_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
            </div>
          </>
        )}
      </div>

      {/* review */}
      {pending && <ReviewBoard pending={pending} rateMasters={db.rateMasters} branches={db.branches} setPending={setPending} onPreview={preview} onSave={save} locked={cycle.status === 'closed'} existingTrips={db.tripDocuments} cycles={db.cycles} cycleId={cycle.id} branchId={branchId} serviceAreaText={(db.branches as Branch[]).find((b) => b.id === branchId)?.serviceAreaText || ''} branchLabel={(db.branches as Branch[]).find((b) => b.id === branchId)?.name || ''} collectBackHalfPiece={!!(db.branches as Branch[]).find((b) => b.id === branchId)?.collectBackHalfPiece} rateGroup={(db.vehicles as Vehicle[]).find((v) => v.branchId === branchId && v.status === 'active' && normPlate(v.plateNo) === normPlate(pending?.extracted?.plateNo || ''))?.rateGroup || ''} />}

      {/* filter + search */}
      <div className="flex flex-wrap items-center gap-2">
        {([['all', 'ทั้งหมด'], ['divider', '🟧 เฉพาะมีตัวหาร'], ['warning', '⚠️ ต้องตรวจสอบ']] as const).map(([k, l]) => (
          <button key={k} onClick={() => setFilter(k)} className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${filter === k ? 'bg-brand-navy text-white border-brand-navy' : 'border-natural-border'}`}>{l}</button>
        ))}
        <div className="relative ml-auto">
          <Search className="w-4 h-4 text-natural-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="ค้นหา: เลขใบกระจาย / ทะเบียน / คนขับ / เลขใบรับ / ผู้รับ / ชื่อสินค้า"
            className="border border-natural-border rounded-full pl-8 pr-8 py-1.5 text-xs w-72 focus:outline-none focus:border-brand-navy"
          />
          {search && <button onClick={() => setSearch('')} title="ล้าง" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-natural-muted hover:text-rose-600 font-bold">×</button>}
        </div>
      </div>
      {q && <div className="text-xs text-natural-muted -mt-2">พบ {visibleTrips.length} ใบ จากทั้งหมด {cycleTrips.length} ใบ</div>}

      {/* saved trips */}
      {visibleTrips.length === 0 ? <EmptyHint text={q ? `ไม่พบใบกระจายที่ตรงกับ "${search}"` : 'ยังไม่มีใบกระจายในรอบนี้'} /> :
        visibleTrips.map((t: TripDocument) => <TripCard key={t.id} trip={t} onDelete={() => { void del(t.id); }} onUndoSync={() => { void undoJastranSync(t, api, reload, showToast); }} branchName={(db.branches as Branch[]).find((b) => b.id === branchId)?.name || ''} cycleName={cycle?.name || ''} />)}
    </div>
  );
}

// ===========================================================================
// Tab: ดึงจากจัสทราน
// หน้านี้ "เหมือนหน้าคำนวณค่าเที่ยวทุกอย่าง" ต่างแค่ที่มาของข้อมูล:
// แทนที่จะลากไฟล์ Excel/PDF -> เลือกใบที่ agent ดึงมาจากจัสทรานให้อัตโนมัติ
// หลังจากเลือกใบแล้ว ใช้ของเดิมทั้งหมด: preview -> ReviewBoard -> บันทึก -> TripCard
// ===========================================================================
function JastranTab({ db, cycle, cycleTrips, api, branchId, reload, gotoCycle, showToast, unknownPlate = false }: any) {
  // srcDocNo = เลขใบ "ตอนดึงมาจากจัสทราน" (ก่อนคนแก้) ใช้ชี้แถวในตารางให้ถูกใบ
  // delivery  = สถานะส่งของใบนั้น ส่งต่อให้หน้ายืนยันเห็นด้วย (ตารางอย่างเดียวคนมองข้าม)
  const [pending, setPending] = useState<{
    extracted: ExtractedTripDocument; fileName: string; preview: TripDocument;
    srcDocNo?: string;
    srcSig?: string; // ลายเซ็นข้อมูลจัสทรานชุดที่เปิดตรวจ (server ใช้แยกว่าใครแก้)
    srcPlate?: string; // r52: ทะเบียนในจัสทรานชุดที่เปิดตรวจ (server ใช้แยกว่าทีมพิมพ์ทะเบียนต่างเอง หรือจัสทรานเปลี่ยนรถ)
    delivery?: {
      done: number; total: number;
      // เลขใบรับที่ยังไม่ส่งเสร็จ — แสดงให้คนตรวจเห็นว่าค้างจุดไหน
      pending?: { no: string; name: string; prov: string; st: number }[];
    };
  } | null>(null);
  const [filter, setFilter] = useState<'all' | 'divider' | 'warning'>('all');
  const [search, setSearch] = useState('');
  const [days, setDays] = useState<{ date: string; count: number; receivedAt: string }[]>([]);
  const [docs, setDocs] = useState<any[]>([]);
  // ใบที่บันทึกแล้วแต่หายจากไฟล์จัสทราน = จัสทรานยกเลิก/ย้ายงานออกหมด -> เสี่ยงจ่ายซ้ำ
  const [cancelled, setCancelled] = useState<{ documentNo: string; amount: number; receipts: number }[]>([]);
  // r50: ใบที่บันทึกแล้วแต่จัสทรานแก้วันที่ใบ -> ไปอยู่วันอื่น (ไม่ใช่ยกเลิก ห้ามบอกให้ลบ)
  const [movedDate, setMovedDate] = useState<{ documentNo: string; amount: number; receipts: number; fromDate: string; toDate: string; crossCycle: boolean; changed?: string }[]>([]);
  const [date, setDate] = useState('');
  const [loading, setLoading] = useState(false);
  const [pulling, setPulling] = useState(false);          // กำลังรอ agent ดึงข้อมูลใหม่จากจัสทราน
  const [onlyPending, setOnlyPending] = useState(true);   // ซ่อนใบที่บันทึกไปแล้ว
  const reqRef = useRef(0);      // กันผลลัพธ์ที่มาช้าทับผลของวันที่เลือกล่าสุด
  const dateRef = useRef('');    // อ่านค่าวันที่ล่าสุดได้ใน callback โดยไม่ต้องผูก dependency

  // "ยังไม่ส่งเสร็จสักจุด" — คิดจากตัวเลขเป็นหลัก ไม่พึ่ง flag อย่างเดียว
  // (ข้อมูลเก่า/agent เก่าไม่มี _notDelivered -> ถ้าเชื่อ flag อย่างเดียวจะปล่อยใบ 0/N ผ่าน)
  const notDelivered = (d: any) => {
    const done = Number(d?._delivered), total = Number(d?._totalReceipts);
    if (Number.isFinite(done) && Number.isFinite(total) && total > 0) return done === 0;
    return d?._notDelivered === true;
  };

  // query ร่วมของทุก endpoint: งวดที่เลือก + โหมดทะเบียนไม่รู้จัก
  // cycleId ทำให้เห็นเฉพาะใบของงวดนั้น (ใบ 28/08 ต้องไม่โผล่ตอนเปิดงวด มิ.ย. 1-15)
  const qs = `${unknownPlate ? '&unknownPlate=1' : ''}${cycle?.id ? `&cycleId=${encodeURIComponent(cycle.id)}` : ''}`;

  // ⚠️ hook ทุกตัวต้องอยู่ "ก่อน" early return — ไม่งั้นจำนวน hook ต่างกันระหว่าง render
  //    ทำให้ React พัง "Rendered more hooks than during the previous render" = จอขาว
  useEffect(() => {
    let alive = true;
    const req = ++reqRef.current;
    // ล้างใบที่กำลังตรวจค้างอยู่ด้วย — สลับงวด/โหมดแล้วใบเก่ายังโชว์
    // = เสี่ยงกดบันทึกเข้างวดผิด (ReviewBoard ผูกกับ cycle.id ตอน preview)
    setDays([]); setDocs([]); setCancelled([]); setMovedDate([]); setDate(''); dateRef.current = ''; setPending(null);
    (async () => {
      if (!branchId) return;
      setLoading(true);
      try {
        // ส่ง branchId ด้วย — HQ ที่เลือกสาขาทำงานอยู่ ต้องเห็นตัวเลขของสาขานั้น ไม่ใช่ทุกสาขา
        const r = await api(`/api/jastran/available?branchId=${encodeURIComponent(branchId)}${qs}`);
        if (!alive || req !== reqRef.current) return;
        const list = r.days || [];
        setDays(list);
        if (list.length) await loadDate(list[0].date, req);
      } catch { /* ไม่มีข้อมูลจัสทราน = ไม่เป็นไร แสดงข้อความแนะนำแทน */ }
      finally { if (alive && req === reqRef.current) setLoading(false); }
    })();
    return () => { alive = false; };
  }, [branchId, cycle?.id, unknownPlate]);   // สลับสาขา/งวด/โหมด -> โหลดใหม่ ไม่งั้นเห็นของเดิมค้าง

  // โหลดใบของวันที่เลือก — req ใช้ทิ้งผลของวันเก่าที่มาช้ากว่า
  // (กดสลับวันเร็วๆ แล้วผลวันเก่ามาทีหลัง จะทับรายการของวันใหม่ = กดใบผิดวันเข้าไปคิดเงิน)
  async function loadDate(d: string, req: number) {
    // ล้าง cancelled พร้อม docs (Codex P3) — ไม่งั้นระหว่างโหลดวันใหม่
    // แถบเตือน "ใบยกเลิก" ของวันเก่ายังค้างอยู่ = บอกให้ลบใบผิดวัน
    setDate(d); dateRef.current = d; setDocs([]); setCancelled([]); setMovedDate([]);
    try {
      // ส่ง branchId ด้วย — กฎ "เลขใบห้ามซ้ำ" เป็นต่อสาขา ถ้าไม่ส่งจะเช็คข้ามสาขาผิด
      const r = await api(`/api/jastran/trips?date=${d}&branchId=${encodeURIComponent(branchId)}${qs}`);
      if (req !== reqRef.current) return;
      setDocs(r.docs || []);
      setCancelled(r.cancelled || []);
      setMovedDate(r.movedDate || []);   // r50: ใบที่จัสทรานแค่เปลี่ยนวันที่ (ไม่ใช่ยกเลิก)
    } catch (e: any) {
      if (req !== reqRef.current) return;
      showToast('error', e.message); setDocs([]); setCancelled([]); setMovedDate([]);
    }
  }

  const pickDate = async (d: string) => {
    const req = ++reqRef.current;
    setLoading(true);
    try { await loadDate(d, req); }
    finally { if (req === reqRef.current) setLoading(false); }
  };

  // ⭐ "ดึงจากจัสทรานใหม่" — ฝากคำขอไว้ให้ agent มารับ แล้วรอจนข้อมูลใหม่มาถึง
  //
  // ทำไมต้องรอแบบเช็คเป็นระยะ: NAS สั่ง agent ในออฟฟิศตรง ๆ ไม่ได้ (agent ส่งออกทางเดียว)
  // จึงฝากธงไว้ แล้ว agent มาถามทุก 1 นาที -> กดปุ่มแล้วรอ ~1-2 นาที ไม่ใช่รอครบชั่วโมง
  //
  // เช็คว่า "ข้อมูลใหม่มาจริง" ด้วย receivedAt ที่เปลี่ยนไป ไม่ใช่แค่ตอบว่าสำเร็จ
  // (ถ้า agent ปิดอยู่ ธงจะค้าง -> ต้องบอกผู้ใช้ตามจริงว่าไม่มีอะไรเข้ามา)
  const pullTimer = useRef<any>(null);
  useEffect(() => () => { if (pullTimer.current) clearInterval(pullTimer.current); }, []);
  const requestPull = async () => {
    if (pulling) return;
    const before = days.map((d: any) => `${d.date}:${d.receivedAt || ''}`).join('|');
    setPulling(true);
    try {
      await api('/api/jastran/request-pull', 'POST', {});
      showToast('success', 'ส่งคำขอแล้ว — กำลังรอข้อมูลใหม่จากจัสทราน (ประมาณ 1-2 นาที)');
      const started = Date.now();
      pullTimer.current = setInterval(async () => {
        // หมดเวลา 4 นาที = agent น่าจะไม่ได้ทำงานอยู่ -> บอกตามจริง ไม่หลอกว่าสำเร็จ
        if (Date.now() - started > 240_000) {
          clearInterval(pullTimer.current); pullTimer.current = null; setPulling(false);
          showToast('error', 'ยังไม่มีข้อมูลใหม่เข้ามาใน 4 นาที — ตัวดึงข้อมูลในออฟฟิศอาจไม่ได้เปิดอยู่ ให้แจ้งผู้ดูแล');
          return;
        }
        try {
          const r = await api(`/api/jastran/available?branchId=${encodeURIComponent(branchId)}${qs}`);
          const after = (r.days || []).map((d: any) => `${d.date}:${d.receivedAt || ''}`).join('|');
          if (after && after !== before) {
            clearInterval(pullTimer.current); pullTimer.current = null; setPulling(false);
            showToast('success', 'ข้อมูลใหม่มาแล้ว');
            await refresh();
          }
        } catch { /* เน็ตสะดุดชั่วคราว -> รอบหน้าค่อยลองใหม่ */ }
      }, 10_000);
    } catch (e: any) {
      setPulling(false);
      showToast('error', e.message);
    }
  };

  const refresh = async () => {
    const req = ++reqRef.current;
    setLoading(true);
    try {
      const r = await api(`/api/jastran/available?branchId=${encodeURIComponent(branchId)}${qs}`);
      if (req !== reqRef.current) return;
      const list = r.days || [];
      setDays(list);
      // คงวันที่เลือกไว้ถ้ายังมีอยู่ ไม่งั้นเด้งไปวันล่าสุด
      const keep = list.some((x: any) => x.date === dateRef.current) ? dateRef.current : (list[0]?.date || '');
      if (keep) await loadDate(keep, req);
      else { setDocs([]); setCancelled([]); setMovedDate([]); setDate(''); dateRef.current = ''; }
    } catch (e: any) { if (req === reqRef.current) showToast('error', e.message); }
    finally { if (req === reqRef.current) setLoading(false); }
  };

  if (!cycle) return <EmptyHint text="กรุณาเลือกหรือเปิดรอบคำนวณก่อน" />;
  if (!branchId) return <EmptyHint text="กรุณาเลือกสาขาก่อน (มุมเมนูบน) เพื่อเริ่มทำงาน" />;

  // ---- ตั้งแต่จุดนี้ลงไป เหมือนหน้าคำนวณค่าเที่ยวทุกอย่าง ----
  // ⚠️ ReviewBoard เรียกตัวนี้ทุกครั้งที่คนแก้ข้อมูล (แก้ปลายทาง/จำนวน/กล่อง)
  //    ต้อง "คง" srcDocNo + delivery ของใบเดิมไว้ ไม่ใช่สร้าง pending ใหม่ทิ้งไป
  //    ไม่งั้นพอคนแก้อะไรสักอย่าง: กล่องเตือน "ส่งไม่ครบ" หายทั้งที่ยังส่งไม่ครบ
  //    และการติ๊ก "บันทึกแล้ว" ในตารางจะไม่ทำงาน
  const preview = async (extracted: ExtractedTripDocument, fileName: string) => {
    const p: TripDocument = await api('/api/trips/preview', 'POST', { cycleId: cycle.id, extracted, fileName, branchId });
    setPending((prev) => ({ ...(prev || {}), extracted, fileName, preview: p }));
  };

  // เลือกใบ -> เข้า flow เดิม (preview -> ตรวจ -> กดบันทึก) ไม่มีอะไรใหม่
  // 🔁 บวก "ค่าขนกลับ" จากหมายเหตุใบกระจายในจัสทราน (กติกาเจ้าของ 24 ก.ย.69: ค่าเที่ยว = ค่าขนส่ง + ค่าขนกลับในหมายเหตุ)
  //   ระบบไม่บวกเอง: แสดงหมายเหตุ + ตัวเลขที่อ่านได้ ให้คนยืนยัน/แก้ก่อน (ข้อความอิสระ อ่านผิดได้)
  //   ถ้าอ่านกำกวม หรือราคาต่อลังไม่ตรง "ครึ่งราคาชิ้น" ของปลายทาง -> เตือนแดง ให้กรอกยอดเอง
  const addReturnFee = async (d: any) => {
    const fee = d._returnFee; if (!fee) return;
    const half = fee.halfPiece != null ? `ครึ่งราคาชิ้นปลายทาง = ${money(fee.halfPiece)}/หน่วย ${fee.halfMatch ? '✅ ตรงกับหมายเหตุ' : '⚠️ ไม่ตรงกับหมายเหตุ (' + money(fee.unitPrice ?? 0) + ')'}` : '';
    const warn = fee.ambiguous ? '⚠️ ระบบอ่านยอดจากหมายเหตุไม่ชัด กรอกยอดที่ถูกต้องเอง' : (fee.halfPiece != null && !fee.halfMatch ? '⚠️ ราคาต่อลังไม่ตรงกฎครึ่งราคาชิ้น ตรวจก่อนยืนยัน' : '');
    const raw = window.prompt(`บวกค่าขนกลับให้ใบ ${d.documentNo} (${d.plateNo})\n\nหมายเหตุจากจัสทราน:\n${fee.text}\n${half ? '\n' + half : ''}${warn ? '\n' + warn : ''}\n\nยอดค่าขนกลับ (บาท):`, fee.amount != null ? String(fee.amount) : '');
    if (raw == null) return;
    const amount = Number(String(raw).replace(/,/g, ''));
    if (!(amount > 0)) return showToast('warning', 'ยอดค่าขนกลับต้องมากกว่า 0');
    const ok = await confirmAction({ title: 'ยืนยันบวกค่าขนกลับ?', text: `${d.documentNo} ${d.plateNo} +${money(amount)} บาท จะไปโผล่เป็น "รายได้เพิ่ม: ค่าขนกลับ" ของรถคันนี้ในงวดของใบ และรวมในรายงานต่อทะเบียน`, confirmText: 'บวกค่าขนกลับ' });
    if (!ok) return;
    try {
      const r = await api('/api/trips/return-fee', 'POST', { branchId, docNo: d._savedDocNo || d.documentNo, amount, note: fee.text }); // เลขที่บันทึกจริง (กรณีแก้เลขตอนตรวจ)
      showToast('success', `บวกค่าขนกลับ ${money(amount)} บาท ให้ ${d.documentNo} แล้ว (งวด ${r.cycleName})`);
      setDocs((prev) => prev.map((x: any) => (x.documentNo === d.documentNo ? { ...x, _returnFeeDone: true } : x)));
      reload();
    } catch (e: any) { showToast('error', e.message); }
  };
  // ใบที่มีค่าขนกลับในหมายเหตุแต่ยังไม่ได้บวก — ต้องเห็นเสมอแม้ติ๊ก "ซ่อนใบที่บันทึกแล้ว" (กันลืม = เงินขาด)
  //   หน้า "ทะเบียนไม่รู้จัก" = ดูอย่างเดียว ไม่คิดเงิน -> ไม่เตือน/ไม่มีปุ่มบวก (ป้ายยังโชว์ให้เห็นหมายเหตุ)
  const returnFeePending = (d: any) => !unknownPlate && !!d._returnFee && !d._returnFeeDone;

  const useDoc = async (d: any) => {
    // 🔒 กฎเหล็ก: ใบต้องส่งเสร็จอย่างน้อย 1 จุดถึงคิดค่าเที่ยวได้
    //    ด่านที่ 2 (ปุ่มถูกซ่อนไปแล้ว) กันเผลอเรียกจากทางอื่น = จ่ายก่อนงานเสร็จ
    //
    // ยกเว้นหน้า "ทะเบียนไม่รู้จัก" — หน้านั้นเปิดดูได้อย่างเดียว ไม่คิดเงินอยู่แล้ว
    //   กฎเหล็กคุมเรื่อง "คิดค่าเที่ยว" ไม่ใช่ "เปิดดู" -> ไม่ควรขวางการดูรายละเอียด
    //   ถ้าไม่ยกเว้น: ปุ่ม "👁 ดูอย่างเดียว" ขึ้นทุกแถวแต่กดแล้วไม่เปิด = ปุ่มโกหก
    //   (วัดจริง 3 ก.ย.69: 151 จาก 790 ใบในหน้านั้นยังไม่ส่งเสร็จสักจุด = 19% กดไม่ได้)
    //   ความปลอดภัยยังอยู่: ReviewBoard บล็อกบันทึกด้วย readOnly ทุกเส้นทาง
    if (!unknownPlate && notDelivered(d)) {
      showToast('warning', `ใบ ${d.documentNo || ''} ยังไม่ส่งเสร็จสักจุด — ยังคิดค่าเที่ยวไม่ได้ รอส่งของเสร็จก่อน`);
      return;
    }
    // ตัด field ที่ระบบใส่มาเพื่อแสดงผล (_alreadySaved/_delivered/...) ออกก่อน
    // ไม่งั้นจะถูกบันทึกติดไปในใบจริงตอนกดบันทึก
    const clean: any = { ...d };
    Object.keys(clean).forEach((k) => { if (k.startsWith('_')) delete clean[k]; });
    if (Array.isArray(clean.receipts)) {
      clean.receipts = clean.receipts.map((r: any) => {
        const c = { ...r };
        Object.keys(c).forEach((k) => { if (k.startsWith('_')) delete c[k]; });
        return c;
      });
    }
    // ⚠️ ต้องอ่าน 2 ค่านี้จาก d (ใบต้นทาง) ไม่ใช่ clean — เพราะ clean ถูกตัด _ ออกไปแล้ว
    //    srcDocNo: คนแก้เลขใบตอนตรวจได้ ถ้าใช้เลขที่แก้แล้วจะติ๊ก "บันทึกแล้ว" ผิดแถว
    //    delivery: ถ้าไม่ส่งต่อ หน้ายืนยัน (จุดที่ตัดสินใจเรื่องเงิน) จะไม่รู้เลยว่าส่งไม่ครบ
    const srcDocNo = (d.documentNo || '').trim();
    // ⚠️ ต้องอ่านจาก d ก่อน clean เพราะ _statusCode ถูกตัดทิ้งไปแล้วใน clean
    //    เก็บ "เลขใบรับที่ยังไม่ส่งเสร็จ" มาด้วย — เดิมบอกแค่ "4 จาก 5 จุด"
    //    คนต้องไปไล่หาเองว่าจุดไหน (ผู้ใช้ขอให้แสดงเลข B)
    const pendingRcp = (d.receipts || [])
      .filter((r: any) => Number(r?._statusCode) !== 9)
      .map((r: any) => ({
        no: String(r?.receiptNo || '').trim(),
        name: String(r?.receiverName || '').trim(),
        prov: String(r?.provinceRaw || '').trim(),
        st: Number(r?._statusCode),
      }))
      .filter((r: any) => r.no);
    const delivery = (typeof d._delivered === 'number' && typeof d._totalReceipts === 'number')
      ? { done: d._delivered, total: d._totalReceipts, pending: pendingRcp } : undefined;
    // 🔄 ใบที่บันทึกแล้วแต่จัสทรานแก้ -> เปิดด้วย "ใบเดิม + จำนวนใหม่จากจัสทราน" (คงปลายทาง/กล่องที่ทีมแก้ไว้)
    const drift = !unknownPlate && d._alreadySaved ? d._drift : null;
    let extracted: any = drift?.extracted || clean;
    const fileName = drift?.fileName || `จัสทราน ${date}`;
    const preview = (x: any) => api('/api/trips/preview', 'POST', { cycleId: drift?.cycleId || cycle.id, extracted: x, fileName, branchId });
    try {
      let p: TripDocument = await preview(extracted);
      // 📦 ผู้ส่งที่ต้องกรอกกล่อง (ซี.พี.คอนซูเมอร์): เติมจำนวนจากจัสทรานให้ก่อน ทีมแก้เป็นกล่องจริงได้เหมือนเดิม
      const filled = fillBoxFromJastran(extracted.receipts, p.receipts, drift?.retypeBox || []);
      if (filled) { extracted = { ...extracted, receipts: filled }; p = await preview(extracted); }
      setPending({ extracted, fileName, preview: p, srcDocNo, srcSig: d._sig, srcPlate: String(d.plateNo ?? ''), delivery });
    } catch (e: any) { showToast('error', e.message); }
  };

  const save = async (overwrite = false) => {
    if (!pending) return;
    try {
      const saved = await api('/api/trips', 'POST', { extracted: pending.extracted, fileName: pending.fileName, branchId, overwrite, jastranNo: pending.srcDocNo, jastranSig: pending.srcSig, jastranPlate: pending.srcPlate });
      const cy = saved?._cycle;
      const msg = saved?._overwritten ? `ทับใบเดิม + บันทึกเข้ารอบ "${cy?.name}" แล้ว`
        : saved?._cycleCreated ? `เปิดรอบ "${cy?.name}" อัตโนมัติ${saved._copiedOverrides ? ` (คัดลอกราคาเฉพาะรอบ ${saved._copiedOverrides} รายการ)` : ''} + บันทึกแล้ว` : `บันทึกเข้ารอบ "${cy?.name}" แล้ว`;
      // 🔁 server บวกค่าขนกลับจากหมายเหตุจัสทรานให้อัตโนมัติ -> บอกคนกดว่าบวกแล้วเท่าไร / หรือทำไมไม่บวก
      const rf = saved?._returnFee;
      if (rf?.added) showToast('success', `${msg} · บวกค่าขนกลับ ฿${money(rf.added)} ตามหมายเหตุจัสทรานให้อัตโนมัติ`);
      else if (rf?.skip && rf.skip !== 'บวกแล้ว') showToast('warning', `${msg} · ค่าขนกลับยังไม่ถูกบวก: ${rf.skip}`);
      else showToast('success', msg);
      // ⚠️ ต้องใช้เลขใบ "ตอนดึงมา" ไม่ใช่ pending.extracted.documentNo
      //    เพราะคนแก้เลขใบตอนตรวจได้ -> ถ้าใช้เลขที่แก้แล้ว จะไปติ๊กถูกผิดแถว
      //    (แถวที่บันทึกจริงยังโชว์ให้กดซ้ำ ส่วนแถวที่ยังไม่ทำกลับถูกซ่อน)
      const savedNo = (pending.srcDocNo || '').trim();
      setPending(null);
      // ทำเครื่องหมาย "บันทึกแล้ว" ในรายการทันที ไม่ต้องรอโหลดใหม่ -> กันกดซ้ำใบเดิม
      if (savedNo) setDocs((prev) => prev.map((x: any) => ((x.documentNo || '').trim() === savedNo ? { ...x, _alreadySaved: true, _drift: null } : x)));
      if (cy?.id && cy.id !== cycle?.id) gotoCycle(cy.id); // สลับไปรอบที่ใบนั้นเข้าจริง
      else reload();
    } catch (e: any) { showToast('error', e.message); }
  };

  const del = async (id: string) => {
    if (!(await confirmDelete('ใบกระจายนี้'))) return;
    await api(`/api/trips/${id}`, 'DELETE');
    reload();
  };

  const recalc = async () => {
    const ok = await confirmAction({
      title: 'คำนวณใหม่ทั้งรอบ?',
      text: 'ระบบจะคำนวณใบกระจายทุกใบในรอบนี้ใหม่ด้วย Master ราคา/เงื่อนไขปัจจุบัน ยอดที่บันทึกไว้อาจเปลี่ยน',
      confirmText: 'คำนวณใหม่',
    });
    if (!ok) return;
    await api(`/api/cycles/${cycle.id}/recalculate`, 'POST');
    showToast('success', 'คำนวณใหม่ทั้งรอบด้วย Master ปัจจุบันแล้ว');
    reload();
  };

  const exportExcel = async () => {
    if (!cycleTrips.length) { showToast('warning', 'ยังไม่มีข้อมูลในรอบนี้'); return; }
    await exportCycleToExcel(cycle, db.tripDocuments, db.fuelEntries, db.deductions, db.vehicles, db.rateMasters);
    showToast('success', 'Export Excel สำเร็จ');
  };

  const q = search.trim().toLowerCase();
  const visibleTrips = cycleTrips.filter((t: TripDocument) => {
    if (filter === 'divider' && !t.receipts.some((r) => r.hasAdjustment)) return false;
    if (filter === 'warning' && t.warnings.length === 0) return false;
    if (q) {
      const hay = [
        t.documentNo, t.plateNo, t.driverName, t.provinceRaw, t.districtRaw,
        ...t.receipts.map((r) => r.receiptNo),
        ...t.receipts.map((r) => r.receiverName),
        ...t.receipts.flatMap((r) => (r.items || []).map((it) => it.productName)),
      ].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalTrip = cycleTrips.reduce((s: number, t: TripDocument) => s + t.tripAmount, 0);
  const savedCount = docs.filter((d: any) => d._alreadySaved).length;
  // ใบที่จัสทรานแก้ทีหลัง ต้องเห็นเสมอ แม้ติ๊ก "ซ่อนใบที่บันทึกแล้ว"
  // (ไม่งั้นคนไม่มีทางรู้ว่ามีใบต้องอัปเดต = ยอดเงินผิดเงียบๆ)
  const shownDocs = onlyPending ? docs.filter((d: any) => !d._alreadySaved || d._drift || returnFeePending(d)) : docs;
  const driftDocs = docs.filter((d: any) => d._drift);
  const returnFeeDocs = docs.filter(returnFeePending);
  // "จำนวน 161 → 150 ชิ้น · ฿1,300 → ฿1,250" (จำนวนเท่าเดิม = สลับชื่อสินค้า/ใบรับ)
  const driftText = (x: any) => [
    // r52: จัสทรานเปลี่ยนรถ (ปรับเองได้ = รอบดึงถัดไปเปลี่ยนให้ ไม่ต้องกด)
    x.plateFrom ? `ทะเบียน ${x.plateFrom} → ${x.plateTo}${x.plateStatus === 'auto' ? ' (ค่าเที่ยวเท่าเดิม แต่ย้ายไปจ่ายคันใหม่ พร้อมรายได้/รายการหักที่ผูกเลขใบนี้ — ระบบเปลี่ยนให้ตอนดึงข้อมูลรอบถัดไป หรือกด ⚡ ปรับใบที่พร้อมทั้งหมด)' : ''}` : '',
    x.plateOnly ? '' : x.savedQty !== x.nowQty ? `จำนวน ${qtyFmt(x.savedQty)} → ${qtyFmt(x.nowQty)} ชิ้น` : `จำนวนรวมเท่าเดิม ${qtyFmt(x.nowQty)} ชิ้น แต่รายการข้างในเปลี่ยน`,
    x.added ? `เพิ่ม ${x.added} จุด` : '', x.removed ? `นำออก ${x.removed} จุด` : '',
    x.needBox ? 'ค่าเที่ยวใหม่รอจำนวนกล่อง' : x.oldAmount !== x.newAmount ? `ค่าเที่ยว ฿${money(x.oldAmount)} → ฿${money(x.newAmount)}` : 'ค่าเที่ยวไม่เปลี่ยน',
  ].filter(Boolean).join(' · ');
  // ปุ่มปรับทีเดียว: ขึ้นเฉพาะสาขาที่เปิดใช้แล้ว (ตั้งวันเริ่ม) และมีใบที่ต่างเพราะจำนวนล้วน ๆ
  const syncReady = branchId && !unknownPlate ? driftDocs.filter((d: any) => d._drift.scoped && d._drift.status === 'auto').length : 0;
  const syncAll = async () => {
    try {
      const pv = await api(`/api/jastran/sync-preview?branchId=${encodeURIComponent(branchId)}`, 'GET');
      const plateAuto = (pv.plates || []).filter((p: any) => p.status === 'auto').length;   // r52 ทะเบียนเปลี่ยน (ยอดเงินไม่เปลี่ยน)
      if (!pv.auto.count && !plateAuto) { showToast('warning', 'ไม่มีใบที่พร้อมปรับแล้ว'); return; }
      const ok = await confirmAction({
        title: `ปรับ ${pv.auto.count + plateAuto} ใบตามจัสทราน?`,
        text: `ทุกใบของสาขานี้ตั้งแต่ ${fmtD(pv.from)} ที่จำนวนไม่ตรงจัสทราน ${pv.auto.count} ใบ · ยอดค่าเที่ยวรวมเปลี่ยน ${pv.auto.delta >= 0 ? '+' : ''}${money(pv.auto.delta)} บาท${plateAuto ? ` · เปลี่ยนทะเบียนตามจัสทราน ${plateAuto} ใบ (ค่าเที่ยวเท่าเดิม แต่ย้ายไปจ่ายคันใหม่ พร้อมรายได้/รายการหักที่ผูกเลขใบ)` : ''} · อีก ${pv.review.count} ใบต้องตรวจเอง (ไม่แตะ)`,
        confirmText: 'ปรับตามจัสทราน',
      });
      if (!ok) return;
      const r = await api('/api/jastran/sync-apply', 'POST', { branchId });
      showToast('success', `ปรับแล้ว ${r.count} ใบ · ยอดรวมเปลี่ยน ${r.delta >= 0 ? '+' : ''}${money(r.delta)} บาท${r.plateCount ? ` · เปลี่ยนทะเบียน ${r.plateCount} ใบ` : ''}`);
      setDocs((prev) => prev.map((x: any) => (x._drift?.scoped && x._drift.status === 'auto' ? { ...x, _drift: null } : x)));
      reload();
    } catch (e: any) { showToast('error', e.message); }
  };
  // เวลาที่ข้อมูลของ "วันที่เลือกอยู่" ถูกดึงมาจากจัสทราน (ไม่เลือกวัน -> เอาวันล่าสุด)
  const dataAt = (days.find((d: any) => d.date === date) || days[0] || {}).receivedAt || '';

  // 🟠 ไฮไลท์ใบที่ปลายทาง "ไม่ใช่พื้นที่ของสาขานี้" — เห็นตั้งแต่ในรายการ ไม่ต้องกดเข้าไปตรวจ
  //
  // ทำไมใบพวกนี้หลุดเข้ามาได้: ตัวกรองฝั่ง server เช็คพื้นที่เฉพาะตอนทะเบียนอยู่ "หลายสาขา"
  // ถ้าทะเบียนเป็นของสาขาเดียว (owners.size === 1) จะปล่อยผ่านด้วยทะเบียนอย่างเดียว
  // -> รถของสาย3 ที่ถูกคีย์ปลายทางกำแพงเพชร (สาย3 ไม่วิ่ง) จึงโผล่มาในรายการ
  //
  // ใช้ suspectDupReceipts ตัวเดียวกับด่านบันทึก -> ไฮไลท์ตรงกับที่จะโดนบล็อกจริง
  // ไม่สร้างกฎที่ 2 ขึ้นมาใหม่ (ไม่งั้นไฮไลท์กับด่านบล็อกจะไม่ตรงกัน = คนสับสน)
  const listRates = (db.rateMasters as RateMaster[]).filter((r) => r.status === 'active' && r.branchId === branchId);
  const listProvinces = new Set<string>(listRates.filter((r) => r.provinceName).map((r) => String(r.provinceName).trim()));
  const listShorts = new Set<string>(listRates.filter((r) => r.provinceShort).map((r) => String(r.provinceShort).trim()));
  // เตือนเฉพาะตอนเลือกสาขาแล้ว — HQ ที่ไม่เลือกสาขาไม่มีพื้นที่ให้เทียบ (เตือนไปก็มั่ว)
  const offAreaDoc = (d: any): string[] => {
    // 🚫 หน้า "ทะเบียนไม่รู้จัก" ไม่เตือนนอกพื้นที่
    //    หน้านี้ทุกสาขาเห็นใบชุดเดียวกัน เพราะระบบยังชี้ขาดไม่ได้ว่าใบเป็นของสาขาไหน
    //    การเทียบกับพื้นที่ของ "สาขาที่เลือกอยู่" จึงไม่มีความหมาย -> ส้มขึ้นเกือบทั้งตาราง
    //    (เคสจริง 3 ก.ย.69: นครสวรรค์เปิดดู เห็นส้มทั้งแพร่/ลำพูน/พะเยา/ลำปาง/เชียงใหม่ ฯลฯ
    //     ซึ่งเป็นใบของสาขาอื่นที่ยังไม่รู้เจ้าของ ไม่ใช่บิลซ้ำ)
    //    เตือนมั่วบ่อย = คนเลิกสนใจสีส้ม แล้วเคสจริงจะถูกมองข้ามไปด้วย
    if (unknownPlate) return [];
    if (!branchId || !listProvinces.size) return [];
    // ตรวจ "ทุกจุดในใบ" ไม่ใช่แค่ปลายทางหัวใบ — บิลซ้ำมักแทรกมาเป็นจุดกลางใบ
    // ใบที่ไม่มี receipts (ข้อมูลย่อ) -> ใช้ปลายทางหัวใบแทน ไม่ให้ตกหล่น
    const rcps = (d?.receipts?.length ? d.receipts : [{ provinceRaw: d?.provinceRaw }]) as any[];
    const bad = suspectDupReceipts(
      // ส่ง items/ชื่อผู้ส่ง-ผู้รับ ไปด้วย — งาน "เก็บคืน" ปลายทางนอกพื้นที่ได้ ไม่ต้องไฮไลท์
      rcps.map((r: any) => ({
        provinceRaw: r?.provinceRaw || d?.provinceRaw, districtRaw: r?.districtRaw,
        totalQty: r?.totalQty, items: r?.items,
        senderName: r?.senderName, receiverName: r?.receiverName,
      })),
      listProvinces, listShorts,
      undefined,
      // เกณฑ์เดียวกับด่านบันทึก -> ไฮไลท์กับการบล็อกตรงกัน
      // ต้องกรองราคาตามกลุ่มของรถคันนี้ด้วย (เหมือน recomputeTrip) ไม่งั้นยกเว้นเกินจริง
      makeCollectBackCheck(
        listRates.filter((r) => !r.rateGroup || r.rateGroup === (
          (db.vehicles as Vehicle[]).find((v) => v.branchId === branchId && v.status === 'active' &&
            normPlate(v.plateNo) === normPlate(d?.plateNo || ''))?.rateGroup || ''
        )),
        {
          refDate: d?.documentDate || '',
          collectBackHalfPiece: !!(db.branches as Branch[]).find((b) => b.id === branchId)?.collectBackHalfPiece,
        })
    );
    return [...new Set(bad.map((r: any) => String(r.provinceRaw || '').trim()).filter(Boolean))];
  };

  return (
    <div className="flex flex-col gap-5">
      {/* action bar — เหมือนหน้าคำนวณค่าเที่ยว */}
      <div className="bg-white rounded-2xl border border-natural-border p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          <span className="font-bold text-brand-navy">{cycle.name}</span>
          <span className="text-natural-muted ml-2">{cycleTrips.length} ใบกระจาย · ค่าเที่ยวรวม ฿{money(totalTrip)}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={requestPull} disabled={pulling} title="สั่งให้ระบบไปดึงข้อมูลใหม่จากจัสทราน (ใช้เวลาประมาณ 1-2 นาที) — ใช้เมื่อเพิ่งกดปิดงานในจัสทราน"
            className="border border-brand-navy text-brand-navy rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1 disabled:opacity-50">
            <Database className={`w-3.5 h-3.5 ${pulling ? 'animate-pulse' : ''}`} />
            {pulling ? 'กำลังดึงจากจัสทราน…' : 'ดึงจากจัสทรานใหม่'}
          </button>
          <button onClick={refresh} disabled={loading} className="border border-natural-border rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1 disabled:opacity-50">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />โหลดใหม่
          </button>
          <button onClick={recalc} className="border border-natural-border rounded-full px-3 py-2 text-xs font-semibold flex items-center gap-1"><RefreshCw className="w-3.5 h-3.5" />Recalculate</button>
          <button onClick={exportExcel} className="bg-brand-red text-white rounded-full px-4 py-2 text-xs font-semibold flex items-center gap-1"><FileSpreadsheet className="w-4 h-4" />Export Excel</button>
        </div>
      </div>

      {/* แหล่งข้อมูล: จัสทราน — แทนที่กล่องลากวางไฟล์ของหน้าคำนวณค่าเที่ยว */}
      <div className="bg-white rounded-2xl border border-natural-border p-4">
        <div className="flex items-center gap-2 mb-3">
          <Database className="w-4 h-4 text-brand-navy" />
          <h3 className="font-bold text-sm text-brand-navy">{unknownPlate ? 'ใบที่ระบบแยกสาขาไม่ได้' : 'ใบกระจายจากจัสทราน'}</h3>
          <span className="text-[11px] text-natural-muted">
            {unknownPlate
              ? '— 👁 เปิดดูได้ แต่บันทึกไม่ได้ ไม่คิดค่าเที่ยว (รถไม่มีใน Master) · ทุกสาขาเห็นเหมือนกัน'
              : '— เลือกใบแล้วตรวจ/แก้ได้เหมือนนำเข้าไฟล์ปกติ ก่อนกดบันทึก'}
          </span>
          {/* เวลาข้อมูล — ให้คนรู้ว่าที่เห็นอยู่เก่าแค่ไหน
              เคสจริง 2 ก.ย.69: จัสทรานปิดงาน 15:49 แต่ไฟล์เป็นของ 15:05
              คนกด "โหลดใหม่" แล้วงงว่าทำไมไม่อัปเดต (ปุ่มนั้นอ่านไฟล์เดิมซ้ำ ไม่ได้ไปถามจัสทราน) */}
          {!!dataAt && (
            <span className="ml-auto text-[11px] text-natural-muted whitespace-nowrap" title={`ข้อมูลชุดนี้ดึงจากจัสทรานเมื่อ ${new Date(dataAt).toLocaleString('th-TH')}`}>
              ข้อมูล ณ {new Date(dataAt).toLocaleString('th-TH', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })} น.
            </span>
          )}
        </div>

        {days.length === 0 ? (
          <p className="text-sm text-natural-muted py-6 text-center">
            {loading ? 'กำลังโหลด...' : unknownPlate ? 'ไม่มีใบที่ทะเบียนไม่รู้จักในงวดนี้ (ดีแล้ว — ทะเบียนครบใน Master)' : 'ยังไม่มีใบของงวดนี้ — ตรวจว่า agent ส่งข้อมูลเข้ามาแล้วหรือยัง หรือลองเปลี่ยนงวด'}
          </p>
        ) : (
          <>
            <div className="flex gap-1.5 flex-wrap mb-3 items-center">
              {days.map((d) => (
                <button key={d.date} onClick={() => pickDate(d.date)}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${date === d.date ? 'bg-brand-navy text-white border-brand-navy' : 'border-natural-border text-natural-muted'}`}>
                  {d.date} <span className="opacity-70">({d.count})</span>
                </button>
              ))}
              {savedCount > 0 && (
                <label className="flex items-center gap-1 text-[11px] text-natural-muted ml-auto cursor-pointer">
                  <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} />
                  ซ่อนใบที่บันทึกแล้ว ({savedCount})
                </label>
              )}
            </div>

            {loading ? <p className="text-sm text-natural-muted py-6 text-center">กำลังโหลด...</p> : (
              <div className="max-h-[55vh] overflow-y-auto border border-natural-border rounded-xl">
                <table className="w-full text-xs">
                  <thead className="bg-natural-bg sticky top-0">
                    <tr className="text-left text-natural-muted">
                      <th className="py-2 px-2">เลขใบกระจาย</th>
                      <th className="py-2 px-2">ทะเบียน</th>
                      <th className="py-2 px-2">ปลายทาง</th>
                      <th className="py-2 px-2 text-right">จุดส่ง</th>
                      <th className="py-2 px-2"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownDocs.map((d: any, i: number) => {
                      const partial = d._delivered != null && d._totalReceipts != null && d._delivered < d._totalReceipts;
                      const offProv = offAreaDoc(d);
                      return (
                        // key ต้องไม่พึ่งค่าจากภายนอกอย่างเดียว (อาจซ้ำ/ว่าง -> React ใช้ node ผิดแถว)
                        <tr key={`${d.documentNo || 'no-doc'}-${i}`}
                          // ปลายทางนอกพื้นที่ = ส้มจาง (เตือนให้ตรวจ ไม่ใช่ห้ามดู)
                          // ใบที่ยังไม่ส่งเสร็จเป็นสีเทาอยู่แล้ว -> ให้ส้มชนะ เพราะเป็นเรื่องเงิน
                          className={`border-t border-natural-border ${
                            offProv.length ? 'bg-amber-50' : notDelivered(d) ? 'bg-natural-bg/60 text-natural-muted' : ''
                          }`}>
                          <td className="py-1.5 px-2 font-semibold text-brand-navy">{d.documentNo}</td>
                          <td className="py-1.5 px-2">{d.plateNo || <span className="text-amber-600">ไม่มี</span>}</td>
                          <td className="py-1.5 px-2">
                            {d.districtRaw} {d.provinceRaw}
                            {!!offProv.length && (
                              // บอกจังหวัดของ "จุดที่ผิด" ในป้ายเลย — ป้ายอยู่ข้างปลายทางหัวใบ (ซึ่งมักอยู่ในพื้นที่)
                              // คนจึงเข้าใจผิดว่าหัวใบโดนเตือน (เคสจริง 10 ก.ย.69: สาย3 "บางเลน นครปฐม" ขึ้นส้ม
                              // ทั้งที่จุดที่ผิดคือบิลนครสวรรค์/พิจิตรที่แทรกอยู่กลางใบ) — ไม่ต้องเอาเมาส์ชี้ถึงจะรู้
                              <span title={`มีจุดในใบอยู่ จ.${offProv.join(', จ.')} ซึ่งสาขานี้ไม่มีราคาใน Master = ไม่ได้วิ่งพื้นที่นี้ — ตรวจก่อนบันทึก (มักเกิดจากบิลซ้ำ)`}
                                className="ml-1.5 text-[10px] text-amber-700 font-semibold whitespace-nowrap">
                                🟠 นอกพื้นที่: {offProv.join(', ')}
                              </span>
                            )}
                            {/* 🔁 หมายเหตุจัสทรานบอกว่ามีค่าขนกลับ — โชว์ยอดที่อ่านได้ + สถานะบวกแล้ว/ยัง (ทั้งข้อความอยู่ใน title) */}
                            {d._returnFee && (
                              <span title={d._returnFee.text}
                                className={`ml-1.5 text-[10px] font-semibold whitespace-nowrap ${d._returnFeeDone ? 'text-emerald-700' : (d._returnFee.ambiguous || d._returnFee.halfMatch === false) ? 'text-rose-700' : 'text-amber-700'}`}>
                                🔁 ขนกลับ {d._returnFee.amount != null ? '฿' + money(d._returnFee.amount) : '(อ่านยอดไม่ได้)'}{d._returnFeeDone ? ' ✓ บวกแล้ว' : ''}
                                {!d._returnFeeDone && d._returnFee.halfMatch === false ? ' ⚠️ไม่ตรงครึ่งราคาชิ้น' : ''}
                              </span>
                            )}
                            {d.remark && !d._returnFee && <span title={d.remark} className="ml-1.5 text-[10px] text-natural-muted whitespace-nowrap">📝 มีหมายเหตุ</span>}
                          </td>
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">
                            {d._delivered != null
                              ? <span className={partial ? 'text-amber-700 font-semibold' : ''}>{d._delivered}/{d._totalReceipts}{partial ? ' ⚠️' : ''}</span>
                              : (d.receipts?.length ?? 0)}
                          </td>
                          <td className="py-1.5 px-2 text-right">
                            {/* 👁 หน้า "ทะเบียนไม่รู้จัก" = ดูอย่างเดียว ห้ามบันทึก
                                รถพวกนี้ไม่เกี่ยวกับการคิดค่าเที่ยว (ไม่มีใน Master รถ)
                                ถ้าปล่อยให้บันทึกได้ = คิดเงินให้รถที่ไม่ใช่ของเรา
                                และระบบยังชี้ขาดไม่ได้ว่าใบเป็นของสาขาไหน -> บันทึกเข้าสาขาที่เลือกอยู่ = ผิดสาขา */}
                            {unknownPlate
                              // กดเปิดดูรายละเอียดในใบได้ (จุดส่ง/สินค้า/ยอด) แต่บันทึกไม่ได้
                              // — ปุ่มบันทึกถูกปิดที่ ReviewBoard (readOnly) ไม่ใช่ที่นี่
                              ? <button onClick={() => useDoc(d)} title="เปิดดูรายละเอียดในใบ (บันทึกไม่ได้ — ระบบแยกสาขาของใบนี้ไม่ได้)"
                                  className="border border-natural-border text-natural-muted hover:text-brand-navy hover:border-brand-navy rounded-lg px-3 py-1 text-[11px] font-semibold whitespace-nowrap">👁 ดูอย่างเดียว</button>
                              : d._alreadySaved && d._drift?.status === 'closed'
                              ? <span title={d._drift.reason} className="text-[10px] text-amber-700 font-semibold whitespace-nowrap">🔒 รอบปิด (จัสทรานแก้)</span>
                              : d._alreadySaved && d._drift
                              // 🔄 จัสทรานแก้ใบนี้ทีหลัง -> ให้กดตรวจเพื่ออัปเดต (แล้วกด "ทับใบเดิม")
                              ? <button onClick={() => useDoc(d)} title={`จัสทรานแก้ใบนี้: ${driftText(d._drift)}`}
                                  className="bg-amber-600 hover:bg-amber-700 text-white rounded-lg px-3 py-1 text-[11px] font-semibold whitespace-nowrap">🔄 อัปเดตใบนี้</button>
                              : (d._alreadySaved || d._savedDocNo) && returnFeePending(d) && branchId
                              // 🔁 ใบบันทึกแล้วแต่ยังไม่ได้บวกค่าขนกลับตามหมายเหตุ -> ปุ่มบวก (คนยืนยันยอดก่อน)
                              //    ต้องเลือกสาขาอยู่ (HQ โหมดรวมทุกสาขาไม่มี branchId -> endpoint หาใบไม่เจอ) (Codex P2)
                              ? <button onClick={() => addReturnFee(d)} title={d._returnFee.text}
                                  className="bg-amber-600 hover:bg-amber-700 text-white rounded-lg px-3 py-1 text-[11px] font-semibold whitespace-nowrap">🔁 บวกค่าขนกลับ</button>
                              : d._alreadySaved
                              ? <span className="text-[10px] text-natural-muted">บันทึกแล้ว</span>
                              : notDelivered(d)
                              // 🔒 ยังไม่ส่งเสร็จสักจุด = ดูได้อย่างเดียว ห้ามคิดเงิน
                              //    (แสดงให้เห็นว่ามีใบนี้อยู่ ผู้ใช้จะได้ไม่นึกว่าข้อมูลหาย)
                              ? <span className="text-[10px] text-amber-700 font-semibold whitespace-nowrap">🚚 ยังไม่ส่งเสร็จ</span>
                              : <button onClick={() => useDoc(d)} className="bg-brand-navy text-white rounded-lg px-3 py-1 text-[11px] font-semibold">ตรวจใบนี้</button>}
                          </td>
                        </tr>
                      );
                    })}
                    {!shownDocs.length && (
                      <tr><td colSpan={5} className="py-6 text-center text-natural-muted">
                        {docs.length ? (unknownPlate ? 'ไม่มีใบที่ต้องดูในวันนี้' : 'ใบของวันนี้บันทึกครบแล้ว') : 'ไม่มีใบในวันนี้'}
                      </td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-[11px] text-natural-muted mt-2">
              ⚠️ = ส่งยังไม่ครบทุกจุด (บันทึกได้ ให้ตรวจก่อน) · 🚚 = ยังไม่ส่งเสร็จสักจุด (ดูได้อย่างเดียว) · 🔄 = บันทึกแล้วแต่จัสทรานแก้ทีหลัง (กดอัปเดต) · 🔁 = หมายเหตุจัสทรานระบุค่าขนกลับ (บันทึกใบก่อน แล้วกดบวก)
              {/* หน้าทะเบียนไม่รู้จักไม่เตือนนอกพื้นที่ -> ไม่ต้องอธิบายสีส้ม (ดูเหตุผลที่ offAreaDoc) */}
              {!unknownPlate && ' · 🟠 พื้นหลังส้ม = มีจุดในใบอยู่นอกพื้นที่สาขา ป้ายบอกจังหวัดของจุดนั้น (มักเป็นบิลซ้ำ — บันทึกไม่ได้จนกว่าจะแก้)'}
            </p>
            {/* 🔄 ใบที่บันทึกแล้ว แต่จัสทรานแก้ทีหลัง — ต้องกดอัปเดตเอง
                ระบบดึงใหม่ทุกชั่วโมงก็จริง แต่ไม่แก้ใบที่บันทึกแล้วให้อัตโนมัติ
                (ถ้าแก้เอง = ยอดเงินที่ตรวจแล้วเปลี่ยนเงียบๆ อันตรายกว่า) */}
            {/* 🚫 ใบที่จัสทรานยกเลิก/ย้ายงานออกหมด แต่ยังอยู่ในระบบ = เสี่ยงจ่ายซ้ำ
                ไม่ลบให้อัตโนมัติ เพราะบางใบย้ายไม่หมด ลบทั้งใบแล้วจุดที่เหลือจะหายไปด้วย */}
            {cancelled.length > 0 && (
              <div className="text-[11px] text-rose-900 bg-rose-50 border-2 border-rose-500 rounded-lg px-3 py-2 mt-2">
                <div className="font-bold text-xs mb-1">
                  🚫 มี {cancelled.length} ใบที่บันทึกไว้แล้ว แต่หายจากจัสทรานของวันนี้ — เสี่ยงจ่ายซ้ำ
                </div>
                <ul className="list-disc ml-5 space-y-0.5">
                  {cancelled.slice(0, 8).map((x) => (
                    <li key={x.documentNo}>
                      <b>{x.documentNo}</b> — {x.receipts} จุด · ฿{money(x.amount)}
                    </li>
                  ))}
                  {cancelled.length > 8 && <li>… อีก {cancelled.length - 8} ใบ</li>}
                </ul>
                <div className="mt-1 bg-white/70 rounded px-2 py-1.5 leading-relaxed">
                  <b>สาเหตุ:</b> จัสทรานยกเลิกใบนี้ หรือย้ายงานไปใบอื่นหมดแล้ว<br />
                  <b>ต้องทำ:</b> เปิดจัสทรานดูว่างานย้ายไปใบไหน · ถ้าใบใหม่คิดเงินแล้ว ให้ลบใบนี้ทิ้ง
                  ที่หน้า "คำนวณค่าเที่ยว"<br />
                  <span className="text-rose-700">⚠️ ตรวจให้ครบทุกจุดก่อนลบ — บางใบย้ายไม่หมด
                  ถ้าลบทั้งใบ จุดที่ยังไม่ย้ายจะไม่มีใครคิดเงินให้</span>
                </div>
              </div>
            )}
            {/* 📅 r50: ใบที่จัสทรานแค่ "เปลี่ยนวันที่ใบ" — ใบยังอยู่ครบ ไม่ใช่ยกเลิก
                เดิมใบพวกนี้ขึ้นกรอบแดง "เสี่ยงจ่ายซ้ำ ให้ลบ" -> ทีมตกใจ และถ้าลบ จุดในใบจะไม่มีใครได้เงิน
                (เคสจริง JB0326110500 14 ธ.ค.69: จัสทรานแก้วันที่ 5 -> 4 ธ.ค.)
                งวดเดียวกัน = แจ้งเฉย ๆ สีเทาฟ้า · ข้ามงวด = สีเหลือง ให้คนตรวจ (ยอดไปตกงวดผิด) */}
            {movedDate.length > 0 && (() => {
              const thD = (s: string) => {
                const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
                return m ? `${Number(m[3])} ${['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'][Number(m[2]) - 1]} ${Number(m[1]) + 543}` : (s || '—');
              };
              // เหลือง = ต้องตรวจ: ย้ายข้ามงวด หรือจัสทรานแก้ของในใบด้วย (จำนวนจุด/ชิ้นไม่ตรง)
              const cross = movedDate.filter((x) => x.crossCycle || x.changed);
              const same = movedDate.filter((x) => !x.crossCycle && !x.changed);
              return (
                <>
                  {same.length > 0 && (
                    <div className="text-[11px] text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 mt-2">
                      <div className="font-semibold text-xs mb-0.5">📅 จัสทรานเปลี่ยนวันที่ใบ {same.length} ใบ — ใบยังอยู่ครบ ไม่ต้องทำอะไร</div>
                      <ul className="list-disc ml-5 space-y-0.5">
                        {same.slice(0, 8).map((x) => (
                          <li key={x.documentNo}>
                            <b>{x.documentNo}</b> — ย้ายไปวันที่ {thD(x.toDate)} · {x.receipts} จุด · ฿{money(x.amount)} (งวดเดิม ยอดเงินไม่เปลี่ยน)
                          </li>
                        ))}
                        {same.length > 8 && <li>… อีก {same.length - 8} ใบ</li>}
                      </ul>
                      <div className="text-natural-muted mt-0.5">ห้ามลบใบเหล่านี้ · ดูใบได้ที่วันที่ใหม่ (ขึ้นว่า "บันทึกแล้ว")</div>
                    </div>
                  )}
                  {cross.length > 0 && (
                    <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-400 rounded-lg px-3 py-2 mt-2">
                      <div className="font-bold text-xs mb-0.5">📅 จัสทรานเปลี่ยนวันที่ใบ {cross.length} ใบ — ให้ตรวจ</div>
                      <ul className="list-disc ml-5 space-y-0.5">
                        {cross.slice(0, 8).map((x) => (
                          <li key={x.documentNo}>
                            <b>{x.documentNo}</b> — ระบบเราลงวันที่ {thD(x.fromDate)} · จัสทรานเป็น {thD(x.toDate)} · {x.receipts} จุด · ฿{money(x.amount)}
                            {x.crossCycle && <span className="text-rose-700 font-semibold"> · ข้ามงวด</span>}
                            {x.changed && <span className="text-rose-700 font-semibold"> · จัสทรานแก้ของในใบด้วย ({x.changed})</span>}
                          </li>
                        ))}
                        {cross.length > 8 && <li>… อีก {cross.length - 8} ใบ</li>}
                      </ul>
                      <div className="mt-0.5">ใบยังอยู่ในจัสทราน ไม่ใช่ยกเลิก (ห้ามลบ) · ข้ามงวด = ยอดเงินยังตกอยู่งวดเดิม ให้ถามทีมว่าวันที่ไหนถูก แล้วแจ้งผู้ดูแลระบบ · แก้ของในใบ = ไปที่วันที่ใหม่ แล้วกด "🔄 อัปเดตใบนี้"</div>
                    </div>
                  )}
                </>
              );
            })()}
            {driftDocs.length > 0 && (
              <div className="text-[11px] text-amber-900 bg-amber-50 border-2 border-amber-400 rounded-lg px-3 py-2 mt-2">
                <div className="font-bold text-xs mb-1">
                  🔄 มี {driftDocs.length} ใบที่บันทึกไปแล้ว แต่จัสทรานแก้ทีหลัง — ยอดค่าเที่ยวอาจไม่ตรง
                </div>
                <ul className="list-disc ml-5 space-y-0.5">
                  {driftDocs.slice(0, 8).map((d: any) => (
                    <li key={d.documentNo}>
                      <b>{d.documentNo}</b> — {driftText(d._drift)}
                      {d._drift.status !== 'auto' && d._drift.reason && <span className="text-rose-700 font-semibold"> · ต้องตรวจเอง: {d._drift.reason}</span>}
                    </li>
                  ))}
                  {driftDocs.length > 8 && <li>… อีก {driftDocs.length - 8} ใบ</li>}
                </ul>
                <div className="mt-1">
                  กด <b>🔄 อัปเดตใบนี้</b> ในตาราง → ตรวจข้อมูลใหม่ → กด <b>ทับใบเดิม</b> (ใบเก่าถูกลบ ยอดคิดใหม่ตามจัสทราน)
                </div>
                {syncReady > 0 && (
                  <button type="button" onClick={syncAll} className="mt-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg px-3 py-1.5 text-[11px] font-semibold">⚡ ปรับใบที่พร้อมทั้งหมดของสาขาตามจัสทราน</button>
                )}
              </div>
            )}
            {/* 🔁 ใบที่หมายเหตุจัสทรานระบุค่าขนกลับ แต่ยังไม่ได้บวก — เตือนค้างจนกว่าจะจัดการ (กันลืม = เงินขาด) */}
            {returnFeeDocs.length > 0 && (
              <div className="text-[11px] text-amber-900 bg-amber-50 border-2 border-amber-400 rounded-lg px-3 py-2 mt-2">
                <div className="font-bold text-xs mb-1">
                  🔁 มี {returnFeeDocs.length} ใบที่จัสทรานระบุ "ค่าขนกลับ" ในหมายเหตุ แต่ยังไม่ได้บวกเข้าค่าเที่ยว
                </div>
                <ul className="list-disc ml-5 space-y-0.5">
                  {returnFeeDocs.slice(0, 8).map((d: any) => (
                    <li key={d.documentNo}>
                      <b>{d.documentNo}</b> {d.plateNo} — {d._returnFee.text}
                      {d._returnFee.amount != null ? <span className="font-semibold"> → ฿{money(d._returnFee.amount)}</span> : <span className="text-rose-700 font-semibold"> → อ่านยอดไม่ได้ ต้องกรอกเอง</span>}
                      {d._returnFee.halfMatch === false ? <span className="text-rose-700 font-semibold"> (ราคาต่อลังไม่ตรงครึ่งราคาชิ้น {money(d._returnFee.halfPiece)})</span> : null}
                      {!d._alreadySaved && !d._savedDocNo ? <span className="text-natural-muted"> · ต้องบันทึกใบก่อน</span> : null}
                    </li>
                  ))}
                  {returnFeeDocs.length > 8 && <li>… อีก {returnFeeDocs.length - 8} ใบ</li>}
                </ul>
                <div className="mt-1">{branchId ? <>ใบที่บันทึกแล้ว กด <b>🔁 บวกค่าขนกลับ</b> ในตาราง → ตรวจยอด → ยืนยัน (ไปเป็น "รายได้เพิ่ม: ค่าขนกลับ" ของรถคันนั้น)</> : <>เลือกสาขาที่มุมบนขวาก่อน จึงจะกดบวกค่าขนกลับได้</>}</div>
              </div>
            )}
            {/* บอกให้ชัดว่าใบครบแล้ว แค่บางใบยังคิดเงินไม่ได้ — กันผู้ใช้เข้าใจผิดว่าข้อมูลหาย */}
            {docs.some(notDelivered) && (
              <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-300 rounded-lg px-3 py-2 mt-2">
                🚚 วันนี้มี <b>{docs.filter(notDelivered).length} ใบ</b> ที่รถยังส่งของไม่เสร็จสักจุด
                จึงยังคิดค่าเที่ยวไม่ได้ (แสดงไว้ให้เห็นว่าข้อมูลครบ ไม่ได้หาย)
                <div className="mt-0.5">เมื่อส่งของเสร็จแล้ว รันดึงข้อมูลจากจัสทรานอีกครั้ง ใบจะกดตรวจได้เอง</div>
              </div>
            )}
            {/* หน้านี้รับใบ 2 กรณี ต้องบอกวิธีแก้ให้ตรงกรณี ไม่งั้นแก้ผิดทางแล้วใบไม่ย้าย */}
            {unknownPlate && (
              <div className="text-[11px] text-natural-muted mt-1 leading-relaxed border-t border-natural-border pt-2">
                <b className="text-brand-navy">ทำไมใบมาอยู่ที่นี่ และแก้ยังไงให้ย้ายไปหน้าปกติ:</b>
                <div>· <b>ทะเบียนไม่มีใน Master รถ</b> (หรือใบไม่มีทะเบียน) → เพิ่มรถที่เมนู "รถ &amp; คนขับ"</div>
                <div>· <b>ทะเบียนซ้ำหลายสาขา</b> แล้วปลายทางไม่ตรงพื้นที่ของสาขาไหนเลย → ปิดรถของสาขาที่ไม่ได้ใช้แล้ว (เช่น รถย้ายสาขา) หรือเพิ่มราคาปลายทางนั้นให้สาขาที่วิ่งจริง</div>
                <div>· <b>รหัสสาขาต้นทางในเลขใบ (JB + 2 หลัก) ไม่ตรงกับสาขาเจ้าของรถ</b> เช่น JB13 = งาน EKP ไม่ใช่สาขาในระบบ → ไม่คิดค่าเที่ยว ไม่ต้องทำอะไร · ถ้าเป็นงานสาขาเราจริง (เช่น JB16 ของรถที่ลงไว้แค่เชียงใหม่) ให้ลงรถคันนั้นในสาขาเจ้าของรหัสด้วย</div>
                <div className="mt-1 text-amber-800"><b>หน้านี้เปิดดูรายละเอียดในใบได้ แต่บันทึกไม่ได้</b> — รถที่ไม่มีใน Master ถือว่าไม่เกี่ยวกับการคิดค่าเที่ยว ถ้าเป็นรถของเราให้เพิ่มก่อน แล้วใบจะย้ายไปหน้า "ดึงจากจัสทราน" ให้บันทึกได้ตามปกติ</div>
              </div>
            )}
          </>
        )}
      </div>

      {/* review — ตัวเดียวกับหน้าคำนวณค่าเที่ยว (หน้าทะเบียนไม่รู้จักส่ง readOnly = ดูได้ บันทึกไม่ได้) */}
      {pending && <ReviewBoard pending={pending} rateMasters={db.rateMasters} branches={db.branches} setPending={setPending} onPreview={preview} onSave={save} locked={cycle.status === 'closed'} existingTrips={db.tripDocuments} cycles={db.cycles} cycleId={cycle.id} branchId={branchId} delivery={pending.delivery} readOnly={unknownPlate} serviceAreaText={(db.branches as Branch[]).find((b) => b.id === branchId)?.serviceAreaText || ''} branchLabel={(db.branches as Branch[]).find((b) => b.id === branchId)?.name || ''} collectBackHalfPiece={!!(db.branches as Branch[]).find((b) => b.id === branchId)?.collectBackHalfPiece} rateGroup={(db.vehicles as Vehicle[]).find((v) => v.branchId === branchId && v.status === 'active' && normPlate(v.plateNo) === normPlate(pending?.extracted?.plateNo || ''))?.rateGroup || ''} />}

      {/* filter + search */}
      <div className="flex flex-wrap items-center gap-2">
        {([['all', 'ทั้งหมด'], ['divider', '🟧 เฉพาะมีตัวหาร'], ['warning', '⚠️ ต้องตรวจสอบ']] as const).map(([k, l]) => (
          <button key={k} onClick={() => setFilter(k)} className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${filter === k ? 'bg-brand-navy text-white border-brand-navy' : 'border-natural-border'}`}>{l}</button>
        ))}
        <div className="relative ml-auto">
          <Search className="w-4 h-4 text-natural-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="ค้นหา: เลขใบกระจาย / ทะเบียน / คนขับ / เลขใบรับ / ผู้รับ / ชื่อสินค้า"
            className="border border-natural-border rounded-full pl-8 pr-8 py-1.5 text-xs w-72 focus:outline-none focus:border-brand-navy"
          />
          {search && <button onClick={() => setSearch('')} title="ล้าง" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-natural-muted hover:text-rose-600 font-bold">×</button>}
        </div>
      </div>
      {q && <div className="text-xs text-natural-muted -mt-2">พบ {visibleTrips.length} ใบ จากทั้งหมด {cycleTrips.length} ใบ</div>}

      {/* saved trips */}
      {visibleTrips.length === 0 ? <EmptyHint text={q ? `ไม่พบใบกระจายที่ตรงกับ "${search}"` : 'ยังไม่มีใบกระจายในรอบนี้'} /> :
        visibleTrips.map((t: TripDocument) => <TripCard key={t.id} trip={t} onDelete={() => { void del(t.id); }} onUndoSync={() => { void undoJastranSync(t, api, reload, showToast); }} branchName={(db.branches as Branch[]).find((b) => b.id === branchId)?.name || ''} cycleName={cycle?.name || ''} />)}
    </div>
  );
}

// Review board — แก้ไข extracted + แสดงผล preview พร้อม badge
// ชื่อสถานะของจัสทราน (อ่านจากตาราง tb_status จริง 1 ก.ย.69)
// ใช้บอกคนตรวจว่า "จุดที่ยังไม่ส่งเสร็จ" ค้างอยู่ขั้นไหน จะได้ตัดสินใจถูก
// 9 = ส่งเสร็จ (จุดที่เป็น 9 ไม่ขึ้นในรายการนี้)
const JAS_STATUS: Record<number, string> = {
  [-1]: 'จอง', 0: 'เลือกสถานะ', 1: 'รอจัด', 2: 'บนรถ', 3: 'ยกเลิก', 4: 'ขนส่ง',
  5: 'รอกระจาย', 6: 'บนรถกระจายสินค้า', 7: 'กระจายสินค้า', 9: 'ส่งเสร็จ',
  10: 'ตีกลับ', 11: 'คืนต้นทาง',
};

function ReviewBoard({ pending, setPending, onPreview, onSave, existingTrips = [], cycles = [], cycleId, serviceAreaText = '', branchLabel = '', branchId = '', delivery, rateMasters = [], collectBackHalfPiece = false, rateGroup = '', readOnly = false, branches = [] }: any) {
  const ext: ExtractedTripDocument = pending.extracted;
  const prev: TripDocument = pending.preview;
  const needsBox = prev.receipts.some((r) => r.requiresManualBox && (r.manualBoxQty == null || r.manualBoxQty <= 0));

  // เลขใบทุกงวดของสาขา (เบา) — เช็คซ้ำข้ามงวดได้แม้ state โหลดใบแค่งวดเดียว (lazy load)
  const [docIndex, setDocIndex] = useState<{ documentNo: string; cycleId: string }[] | null>(null);
  useEffect(() => {
    let alive = true;
    authFetch(`${API_PREFIX}/api/doc-numbers${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ''}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((list) => { if (alive && Array.isArray(list)) setDocIndex(list); })
      .catch(() => { /* โหลดไม่ได้ -> fallback ใช้ existingTrips (งวดที่โหลด) + server 409 เป็นด่านสุดท้าย */ });
    return () => { alive = false; };
  }, [branchId, pending.fileName]); // refetch ต่อไฟล์ใหม่ -> เห็นเลขใบที่เพิ่งบันทึกไปด้วย (ไม่ stale)

  // 🔒 กฎเหล็ก: เลขใบกระจายห้ามซ้ำในสาขา (ทุกรอบ)
  // เช็คจาก docIndex (ทุกงวด) ก่อน; ถ้ายังโหลดไม่เสร็จ fallback existingTrips (งวดที่โหลด)
  const docNo = (ext.documentNo || '').trim();
  const dupFromIndex = docNo && docIndex ? docIndex.find((d) => (d.documentNo || '').trim() === docNo) : null;
  const dupFromLoaded = docNo ? (existingTrips as TripDocument[]).find((t) => (t.documentNo || '').trim() === docNo) : null;
  const dupTrip = dupFromIndex || dupFromLoaded;
  const dupCycleName = dupTrip ? ((cycles as BillingCycle[]).find((c) => c.id === dupTrip.cycleId)?.name || dupTrip.cycleId) : '';
  const isDup = !!dupTrip;

  // 📅 รอบที่ใบนี้จะเข้า (คำนวณจากวันที่ในใบ ฝั่ง server)
  const tgtCycle: string = (prev as any)._cycleName || '';
  const cycleClosed: boolean = !!(prev as any)._cycleClosed;
  const cycleNew: boolean = !!(prev as any)._cycleCreated;

  // 🔒 ด่านตรวจก่อนยืนยัน — ต้องแก้ให้ครบก่อนบันทึก
  const noVehicle = (prev.warnings || []).some((w) => /ไม่อยู่ใน Master รายชื่อรถ/.test(w));
  const noPrice = (prev.warnings || []).some((w) => /ไม่เจอ.*ราคา/.test(w));
  // ปลายทางไม่อยู่ในพื้นที่ของสาขา (ตรวจระดับจังหวัด/อำเภอ)
  // ปลายทางที่จับราคาได้ (เหมา/ชิ้น/เก็บคืน/Peat) = สาขาวิ่งจริง -> ถือว่าอยู่ในพื้นที่อัตโนมัติ
  // (ราคาเป็นแหล่งความจริงแหล่งเดียว ไม่ต้อง sync รายการพื้นที่ตามทุกครั้งที่เพิ่มราคา)
  const areas = parseServiceAreas(serviceAreaText);
  const hasRate = (r: TripReceipt) =>
    r.flatPrice != null || r.piecePrice != null || r.collectPrice != null || r.collectFlatPrice != null || r.peatPrice != null;
  const offArea = [...new Set(prev.receipts
    .filter((r) => (r.totalQty || 0) > 0 && !hasRate(r) && !inServiceArea(areas, r.provinceRaw, r.districtRaw))
    .map((r) => `${r.districtRaw ? 'อ.' + r.districtRaw + ' ' : ''}จ.${r.provinceRaw || '?'}`))];
  // 🔁 บิลซ้ำจากจัสทราน — จุดที่สาขาไม่มีราคาจังหวัดนั้นเลย = วิ่งจริงไม่ได้
  // (สาเหตุ: บิลสหพัฒน์ E ไม่ใส่ /69 -> จัสทรานไปดึงบิลเก่าคนละสาขามาผูก)
  // ต้องแก้ก่อนถึงบันทึกได้ เพราะถ้าปล่อยผ่าน = คิดเงินจากจุดที่ไม่ได้วิ่ง
  const myRates = (rateMasters as RateMaster[]).filter((r) => r.status === 'active' && r.branchId === branchId);
  const branchProvinces = new Set<string>(
    myRates.filter((r) => r.provinceName).map((r) => String(r.provinceName).trim())
  );
  // ตัวย่อจังหวัด (matchRate รับตัวย่อด้วย) -> ต้องส่งให้ตรงกับด่าน server ไม่งั้นเตือนผิด
  const branchShorts = new Set<string>(
    myRates.filter((r) => r.provinceShort).map((r) => String(r.provinceShort).trim())
  );
  const dupRcpIdx = new Set<number>();
  // ⚠️ ต้องใช้ปลายทาง "หลังแก้ปลายทาง" (prev.receipts) ไม่ใช่ค่าดิบใน ext.receipts
  //    prev.receipts[i].provinceRaw ผ่าน fallback + กฎแก้ปลายทางมาแล้ว (calc.ts ~401)
  //    ถ้าใช้ค่าดิบ จุดที่กฎแก้ปลายทางดึงกลับเข้าพื้นที่จะโดนเตือนผิด และไม่ตรงกับด่าน server
  const dupSuspects = suspectDupReceipts(
    ext.receipts.map((r, i) => ({
      ...r, _i: i,
      provinceRaw: prev.receipts[i]?.provinceRaw || r.provinceRaw || ext.provinceRaw,
      districtRaw: prev.receipts[i]?.districtRaw || (r as any).districtRaw,
      totalQty: prev.receipts[i]?.totalQty,
    })),
    branchProvinces,
    branchShorts,
    undefined,
    // ยกเว้นงานเก็บคืนที่ "มีราคารองรับจริง" — เกณฑ์เดียวกับ calc.ts และด่าน server
    // กรองตามกลุ่มราคาของรถคันนี้ด้วย (เหมือน recomputeTrip) ไม่งั้นยกเว้นเกินจริง
    makeCollectBackCheck(
      myRates.filter((r) => !r.rateGroup || r.rateGroup === rateGroup),
      { refDate: ext.documentDate || '', collectBackHalfPiece })
  );
  dupSuspects.forEach((r: any) => dupRcpIdx.add(r._i));

  const blockReasons: string[] = [];
  // 🏷 สาขาต้นทาง (JB+2 หลัก) ไม่ตรงสาขานี้ -> ห้ามคิดเงินที่นี่ (ด่านเดียวกับ server POST /api/trips)
  const originMsg = originBlockMessage(docNo, (branches as Branch[]).find((b) => b.id === branchId), branches as Branch[]);
  if (originMsg) blockReasons.push(originMsg);
  if (dupSuspects.length) {
    const where = [...new Set(dupSuspects.map((r: any) => `จ.${(r.provinceRaw || '?').trim()}`))].join(', ');
    blockReasons.push(`สงสัยบิลซ้ำจากจัสทราน ${dupSuspects.length} จุด (${where}) — สาขา${branchLabel ? ' ' + branchLabel : ''} ไม่มีราคาจังหวัดนี้ใน Master = วิ่งไม่ได้จริง ให้ลบจุดนั้นออกก่อน`);
  }
  if (offArea.length) blockReasons.push(`ปลายทางไม่อยู่ในพื้นที่ของสาขา${branchLabel ? ' ' + branchLabel : ''}: ${offArea.join(', ')} — ตรวจปลายทาง/แก้ปลายทาง หรือเพิ่มพื้นที่ในเมนูจัดการสาขา`);
  if (cycleClosed) blockReasons.push('รอบถูกปิด — ให้ HQ เปิดรอบก่อน');
  if (isDup) blockReasons.push(`เลขใบกระจายซ้ำ (มีอยู่แล้วใน ${dupCycleName})`);
  if (needsBox) blockReasons.push('ยังไม่กรอกจำนวนกล่อง (ผู้ส่งส่งเป็นชิ้น)');
  if (noVehicle) blockReasons.push('ไม่มีทะเบียนรถนี้ใน Master — เพิ่มรถที่เมนู "รถ & คนขับ" ก่อน');
  // 🔒 แถวราคาชื่อเดียวกันราคาไม่เท่ากัน -> รอ admin เลือกก่อน (server บล็อกอีกชั้น)
  for (const w of (prev.warnings || []).filter(isConflictWarning)) blockReasons.push(w);
  if (noPrice) blockReasons.push('ไม่เจอราคาขนส่งของปลายทาง — เพิ่มราคาใน Master / แก้ปลายทางให้ตรง');
  // 👁 เปิดจากหน้า "ทะเบียนไม่รู้จัก" = ดูได้ แต่บันทึกไม่ได้ (รถไม่เกี่ยวกับการคิดค่าเที่ยว)
  //
  // ⚠️ ต้องบล็อกที่นี่ ไม่ใช่พึ่ง noVehicle (Codex P2 — ผมเกือบพลาด):
  //    หน้านั้นรับใบ 2 กรณี แต่ noVehicle จับได้แค่กรณีเดียว
  //      1) ทะเบียนไม่มีใน Master        -> noVehicle จับได้
  //      2) ทะเบียนอยู่หลายสาขา แต่พื้นที่ไม่ตรงสาขาไหนเลย -> ทะเบียน "มี" ใน Master
  //         จึงไม่มี warning = ไม่ถูกบล็อก (ตอนนี้ยังไม่มีทะเบียนซ้ำสาขา 0 รายการ แต่เกิดได้)
  //    และถ้าผู้ใช้ "แก้ทะเบียน" ในหน้าตรวจให้เป็นรถที่รู้จัก noVehicle จะหายไปทันที
  //    -> บันทึกได้ ทั้งที่หน้าเขียนว่าบันทึกไม่ได้ = หน้าจอโกหก
  //    บล็อกด้วย readOnly จึงครอบคลุมทุกเส้นทาง ไม่ขึ้นกับข้อมูลในใบ
  // ใบที่มาหน้านี้เพราะรหัสต้นทางไม่ตรง (รถอยู่ใน Master แล้ว) -> ข้อความรหัสต้นทางบอกเหตุแล้ว ไม่ต้องบอกว่า "รถไม่มีใน Master" (ผิดความจริง)
  //   ยังบล็อกอยู่เพราะ originMsg อยู่ใน blockReasons แล้ว
  if (readOnly && !originMsg) blockReasons.push('ใบนี้เปิดจากหน้า "ทะเบียนไม่รู้จัก" — ดูได้อย่างเดียว บันทึกไม่ได้ (ระบบแยกไม่ได้ว่าเป็นของสาขาไหน: รถไม่มีใน Master หรือรหัสสาขาต้นทาง JB+2 หลักไม่ตรงสาขาเจ้าของรถ) ถ้าเป็นงานของเราให้ลงรถที่เมนู "รถ & คนขับ" ของสาขาเจ้าของรหัสก่อน แล้วใบจะย้ายไปหน้า "ดึงจากจัสทราน"');
  // isDup แก้ได้ด้วย "ทับใบเดิม" (แยกจาก block อื่นที่ต้องแก้ข้อมูล) — block อื่นยังต้องแก้ก่อน
  const hardBlockReasons = blockReasons.filter((r) => !r.startsWith('เลขใบกระจายซ้ำ'));
  const blocked = hardBlockReasons.length > 0;
  const trySave = () => {
    if (blocked) { alertBox('🔒 บันทึกไม่ได้ — ต้องแก้ให้ครบก่อน', hardBlockReasons.map((r, i) => `${i + 1}. ${r}`).join('\n'), 'error'); return; }
    if (isDup) return; // มีปุ่มทับใบเดิมแยก (กันบันทึกซ้ำเงียบ)
    onSave();
  };
  // ทับใบเดิม (ต้องผ่าน hard block อื่นก่อน + ยืนยัน)
  const tryOverwrite = () => {
    if (blocked) { alertBox('🔒 ต้องแก้ให้ครบก่อน', hardBlockReasons.map((r, i) => `${i + 1}. ${r}`).join('\n'), 'error'); return; }
    if (!window.confirm(`ทับใบเดิม ${docNo}?\nใบเดิมในรอบ "${dupCycleName}" จะถูกลบ แล้วบันทึกใบนี้แทน (ยอดค่าเที่ยวจะเปลี่ยนตามข้อมูลใหม่)`)) return;
    onSave(true);
  };

  const update = (patch: Partial<ExtractedTripDocument>) => onPreview({ ...ext, ...patch }, pending.fileName);
  const updReceipt = (ri: number, patch: any) => {
    const receipts = ext.receipts.map((r, i) => i === ri ? { ...r, ...patch } : r);
    onPreview({ ...ext, receipts }, pending.fileName);
  };
  const updItem = (ri: number, ii: number, patch: any) => {
    const receipts = ext.receipts.map((r, i) => i === ri ? { ...r, items: r.items.map((it, j) => j === ii ? { ...it, ...patch } : it) } : r);
    onPreview({ ...ext, receipts }, pending.fileName);
  };

  return (
    <div className="bg-white rounded-2xl border border-natural-border p-5 flex flex-col gap-4">
      <div className="flex items-center justify-between border-b border-natural-border pb-2 gap-2">
        <h3 className="font-bold text-sm text-brand-navy truncate">ขั้นตอนตรวจสอบก่อนยืนยัน — {pending.fileName}</h3>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={() => setPending(null)} className="text-xs text-natural-muted hover:text-rose-600 font-semibold border border-natural-border rounded-full px-3 py-1.5">ยกเลิก</button>
          <button onClick={trySave} title={blockReasons.join(' · ')} className={`${blocked ? 'bg-natural-muted' : 'bg-brand-red'} text-white rounded-full px-4 py-1.5 text-xs font-bold flex items-center gap-1.5`}><Save className="w-3.5 h-3.5" />ยืนยันบันทึก</button>
        </div>
      </div>
      {blocked && (
        <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs text-rose-800">
          <div className="font-bold mb-0.5">🔒 บันทึกไม่ได้ — ต้องแก้ให้ครบก่อน:</div>
          <ul className="list-disc ml-5">{blockReasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
        </div>
      )}

      {/* 🔁 สงสัยบิลซ้ำจากจัสทราน — บล็อก ต้องลบจุดออกก่อน
          เหตุ: บิลสหพัฒน์เลข E ต้องคีย์พร้อมปี (เช่น E048130/69) ถ้าลืมใส่ "/69"
          จัสทรานจะไปจับบิลเก่าปีก่อนที่เลขตรงกันมาผูกให้ -> จุดของสาขาอื่นหลุดเข้ามา */}
      {dupSuspects.length > 0 && (
        <div className="rounded-xl bg-rose-50 border-2 border-rose-500 px-3 py-2.5 text-xs text-rose-900 space-y-1.5">
          <div className="flex gap-1.5 font-bold text-sm">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <span>🔁 สงสัยบิลซ้ำจากจัสทราน — พบ {dupSuspects.length} จุดที่สาขา{branchLabel ? ' ' + branchLabel : ''} วิ่งไม่ได้จริง</span>
          </div>
          <ul className="list-disc ml-6 font-semibold">
            {dupSuspects.map((r: any, i: number) => (
              <li key={i}>
                จุดที่ {r._i + 1} · <b>{r.receiptNo || '(ไม่มีเลขใบรับ)'}</b> → จ.{(r.provinceRaw || '?').trim()}
                {r.districtRaw ? ` อ.${r.districtRaw}` : ''} · {String(r.receiverName || '').slice(0, 30)}
              </li>
            ))}
          </ul>
          <div className="bg-white/70 rounded-lg px-2 py-1.5 leading-relaxed">
            <b>สาเหตุ:</b> บิลสหพัฒน์เลขขึ้นต้น <b>E</b> ต้องคีย์พร้อมปี เช่น <b>E048130/69</b> —
            ถ้าลืมใส่ <b>/69</b> จัสทรานจะไปดึง<b>บิลเก่าปีก่อน</b>ที่เลขตรงกันมาผูกแทน
            จุดส่งของสาขาอื่นจึงหลุดเข้ามาในใบนี้<br />
            <b>ต้องทำ:</b> กด 🗑 <b>ลบจุดนี้</b> ที่การ์ดจุดสีแดงด้านล่าง แล้วจึงบันทึกได้ ·
            ถ้ามั่นใจว่าสาขาวิ่งจริง ให้ผู้ดูแลเพิ่มราคาจังหวัดนี้ใน Master ก่อน
          </div>
        </div>
      )}

      {/* 🚚 สถานะส่งจากจัสทราน — เตือนไม่บล็อก
          ใบส่งไม่ครบทุกจุดยังคิดค่าเที่ยวได้จริง (JB0226014505 ส่ง 6/7 แต่คีย์เงินไปแล้ว)
          ถ้าบล็อก = จ่ายขาด -> จึงแค่ทำให้คนเห็นชัดตอนกดยืนยัน แล้วให้คนตัดสิน */}
      {delivery && delivery.done < delivery.total && (
        <div className="rounded-xl bg-amber-50 border-2 border-amber-400 px-3 py-2 text-xs text-amber-900 space-y-1.5">
          <div className="flex gap-1.5 font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              จัสทรานแจ้งว่าใบนี้ <b>ส่งเสร็จ {delivery.done} จาก {delivery.total} จุด</b> (ยังไม่ครบ) —
              ตรวจว่าจุดที่ยังไม่ส่งควรคิดค่าเที่ยวรอบนี้ไหม ถ้ายังไม่ควร ให้กดยกเลิกแล้วรอส่งครบก่อน
            </span>
          </div>
          {/* บอกไปเลยว่า "จุดไหน" — เดิมบอกแค่จำนวน คนต้องไปไล่หาเองในตารางข้างล่าง */}
          {delivery.pending?.length > 0 && (
            <div className="bg-white/70 rounded-lg px-2 py-1.5">
              <div className="font-bold mb-0.5">จุดที่ยังไม่ส่งเสร็จ:</div>
              <ul className="list-disc ml-5 space-y-0.5">
                {delivery.pending.slice(0, 12).map((r: any, i: number) => (
                  <li key={i}>
                    <b>{r.no}</b>
                    {r.name ? ` · ${r.name.slice(0, 32)}` : ''}
                    {r.prov ? ` · จ.${r.prov}` : ''}
                    <span className="text-amber-700"> ({JAS_STATUS[r.st] || `สถานะ ${r.st}`})</span>
                  </li>
                ))}
                {delivery.pending.length > 12 && <li>… อีก {delivery.pending.length - 12} จุด</li>}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* 📅 รอบที่ใบนี้จะเข้า (อัตโนมัติจากวันที่ในใบ) */}
      {tgtCycle && (() => {
        // เตือนวันที่ผิดปกติ: ห่างจากวันนี้เกิน 45 วัน มักเป็นพิมพ์เดือน/ปีผิดในไฟล์ -> ใบเข้าผิดรอบเงียบๆ
        // (เคสจริง: ใบน้ำมัน 3242 พิมพ์ 17/6 แทน 17/7 -> ยอดรอบขาด 1,000) — เตือนไม่บล็อก (คีย์ย้อนหลังได้จริง)
        const dd = new Date(ext.documentDate + 'T00:00:00');
        const diffDays = isNaN(dd.getTime()) ? 0 : Math.abs((Date.now() - dd.getTime()) / 86400000);
        const dateSuspicious = diffDays > 45;
        return (
          <div className={`rounded-xl p-3 text-xs flex items-center gap-1.5 font-semibold border flex-wrap ${cycleClosed ? 'bg-rose-50 border-rose-400 text-rose-800' : dateSuspicious ? 'bg-amber-50 border-amber-400 text-amber-900' : 'bg-[#EAF2F8] border-brand-navy/30 text-brand-navy'}`}>
            <Calendar className="w-4 h-4 shrink-0" />
            ใบนี้จะเข้ารอบ: <b>{tgtCycle}</b> (ตามวันที่ {ext.documentDate})
            {cycleNew && <span className="bg-emerald-600 text-white rounded-full px-2 py-0.5">เปิดรอบใหม่อัตโนมัติ</span>}
            {cycleClosed && <span className="ml-1">⚠️ รอบนี้ถูกปิดอยู่ — บันทึกไม่ได้ (ให้ HQ เปิดรอบก่อน)</span>}
            {dateSuspicious && !cycleClosed && <span className="ml-1">⚠️ วันที่ห่างจากวันนี้ {Math.round(diffDays)} วัน — ตรวจว่าพิมพ์เดือน/ปีถูกไหม (ถ้าผิด ใบจะเข้าผิดรอบ)</span>}
          </div>
        );
      })()}

      {/* warnings */}
      {(prev.warnings || []).length > 0 && (
        <div className="bg-[#FCE4D6] border border-amber-200 rounded-xl p-3 text-xs text-[#9C0006] flex flex-col gap-1">
          {(prev.warnings || []).map((w: string, i: number) => <div key={i} className="flex gap-1.5"><AlertTriangle className="w-4 h-4 shrink-0" />{w}</div>)}
        </div>
      )}

      {/* 🔒 เตือนเลขใบกระจายซ้ำ + ปุ่มทับใบเดิม */}
      {isDup && (
        <div className="bg-rose-50 border-2 border-rose-400 rounded-xl p-3 text-xs text-rose-800 space-y-2">
          <div className="flex gap-1.5 font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>เลขใบกระจาย <b>{docNo}</b> ซ้ำ — มีอยู่แล้ว{dupTrip.cycleId === cycleId ? 'ในรอบนี้' : `ในรอบ "${dupCycleName}"`} · ถ้าไฟล์นี้แก้ไข/พิมพ์ใหม่ กด "ทับใบเดิม" (ใบเก่าจะถูกลบ ยอดเปลี่ยนตามข้อมูลใหม่)</span>
          </div>
          <button onClick={tryOverwrite} disabled={blocked}
            className="bg-rose-600 hover:bg-rose-700 text-white rounded-lg px-4 py-1.5 text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed">
            🔄 ทับใบเดิม {blocked ? '(แก้ข้อผิดพลาดอื่นให้ครบก่อน)' : ''}
          </button>
        </div>
      )}

      {/* header fields */}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-3 text-xs">
        <Field label="เลขที่ใบกระจาย" value={ext.documentNo} onChange={(v) => update({ documentNo: v })} />
        <Field label="วันที่ออก" type="date" value={ext.documentDate} onChange={(v) => update({ documentDate: v })} />
        <Field label="ทะเบียนรถ" value={ext.plateNo} onChange={(v) => update({ plateNo: v })} />
        <Field label="จังหวัด (ค่าเริ่มต้น)" value={ext.provinceRaw} onChange={(v) => update({ provinceRaw: v })} />
        <Field label="อำเภอ (ค่าเริ่มต้น)" value={ext.districtRaw} onChange={(v) => update({ districtRaw: v })} />
      </div>

      {/* แถบเลือกราคาขนส่ง — จุดสำคัญ ทำให้เด่นชัด */}
      <div className={`rounded-2xl border-2 p-3.5 flex flex-col sm:flex-row sm:items-center gap-3 ${
        prev.rateType === 'piece' ? 'border-[#C65911] bg-[#FFF2CC]' : prev.rateType === 'flat' ? 'border-brand-navy bg-[#EAF2F8]' : 'border-rose-400 bg-rose-50'}`}>
        <div className="flex items-center gap-2.5 shrink-0">
          <div className={`rounded-xl p-2 text-white ${prev.rateType === 'piece' ? 'bg-[#C65911]' : prev.rateType === 'flat' ? 'bg-brand-navy' : 'bg-rose-500'}`}>
            <Coins className="w-5 h-5" />
          </div>
          <div>
            <div className="font-bold text-sm text-natural-text flex items-center gap-1.5">เลือกราคาขนส่ง <span className="text-rose-600 text-xs">*สำคัญ</span></div>
            <div className="text-[11px] text-natural-muted">ทั้งใบใช้แบบเดียวกัน — เลือกผิดราคาจะเพี้ยน</div>
          </div>
        </div>
        {((prev.breakdown?.peat || 0) > 0 || (prev.breakdown?.collect || 0) > 0) && (prev.breakdown?.normal || 0) === 0 ? (
          <span className="sm:ml-auto font-bold text-emerald-700 flex items-center gap-1.5 text-sm">🟢 คิดตามสินค้าพิเศษ — ไม่ใช้เหมา/ชิ้น</span>
        ) : prev.rateOptions.flat != null || prev.rateOptions.piece != null ? (
          <div className="flex items-center gap-2.5 sm:ml-auto w-full sm:w-auto">
            <select aria-label="เลือกราคาขนส่ง" value={ext.rateChoice || prev.rateType || ''}
              onChange={(e) => update({ rateChoice: e.target.value as any })}
              className="flex-1 sm:flex-none border-2 border-natural-border bg-white rounded-xl px-3 py-2.5 text-base font-bold text-brand-navy focus:border-brand-navy outline-none cursor-pointer shadow-xs">
              {prev.rateOptions.flat != null && <option value="flat">🔵 เหมา ฿{money(prev.rateOptions.flat)} {prev.wholeDocFlat ? '(เหมาทั้งเที่ยว)' : '(สูงสุด)'}</option>}
              {prev.rateOptions.piece != null && <option value="piece">🟠 ชิ้น รวมทุกจุด ฿{money(prev.rateOptions.piece)}</option>}
            </select>
            <span className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-bold text-white ${prev.rateType === 'piece' ? 'bg-[#C65911]' : 'bg-brand-navy'}`}>
              {prev.rateType === 'piece' ? 'คิดแบบ ชิ้น' : 'คิดแบบ เหมา'}
            </span>
          </div>
        ) : (
          <span className="sm:ml-auto font-bold text-[#9C0006] flex items-center gap-1.5"><AlertTriangle className="w-4 h-4" />— ไม่เจอราคาขนส่ง —</span>
        )}
      </div>

      {/* 💰 ยอดรวมทั้งใบ (รวมเก็บคืน/Peat) — เด่นชัด */}
      <div className="rounded-xl bg-brand-navy text-white px-4 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="text-base font-bold">💰 ยอดรวมทั้งใบ: ฿{money(prev.tripAmount)}</span>
        <span className="text-[11px] opacity-90">
          งานปกติ ฿{money(prev.breakdown?.normal || 0)}
          {(prev.breakdown?.collect || 0) > 0 && <> + 🔄 เก็บคืน ฿{money(prev.breakdown.collect)}</>}
          {(prev.breakdown?.peat || 0) > 0 && <> + 🌱 Peat ฿{money(prev.breakdown.peat)}</>}
          {(prev.breakdown?.addon || 0) > 0 && <> + 📌 ค่าเหมาเพิ่มตายตัว ฿{money(prev.breakdown.addon)}</>}
        </span>
      </div>

      {/* 📝 โน้ตท้ายใบ (เช่น "วิ่งย่อยไม่เกิน 13 จุด") — ใช้จับราคาแบบมีเงื่อนไข */}
      {(prev.docNote || (ext as any).docNote) && (
        <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-3 py-1.5 text-xs font-semibold flex items-center gap-1.5">
          📝 โน้ตท้ายใบ: {prev.docNote || (ext as any).docNote}
        </div>
      )}

      <datalist id="units">
        {['กล่อง', 'หีบ', 'ลัง', 'ชิ้น', 'แพ็ค', 'ถุง', 'โหล'].map((u) => <option key={u} value={u} />)}
      </datalist>

      {/* receipts */}
      {ext.receipts.map((r, ri) => {
        const pr = prev.receipts[ri];
        const isDupRcp = dupRcpIdx.has(ri);
        return (
          <div key={ri} className={`rounded-xl border p-3 ${isDupRcp ? 'bg-rose-50 border-2 border-rose-500' : pr?.destCorrected ? 'bg-violet-50 border-l-4 border-l-violet-500 border-natural-border' : pr?.requiresManualBox ? 'bg-sky-50 border-l-4 border-l-sky-500 border-natural-border' : pr?.hasAdjustment ? 'bg-[#FFF2CC] border-l-4 border-l-[#C65911] border-natural-border' : 'border-natural-border'}`}>
            {isDupRcp && (
              <div className="mb-2 bg-rose-100 border border-rose-400 text-rose-900 rounded-lg px-2 py-1.5 text-[11px] font-bold flex flex-wrap items-center gap-2">
                <span className="flex items-center gap-1">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  🔁 สงสัยบิลซ้ำจากจัสทราน — สาขานี้ไม่มีราคา จ.{(r.provinceRaw || ext.provinceRaw || '?').trim()} จึงวิ่งไม่ได้จริง
                </span>
                <button type="button"
                  onClick={() => {
                    if (!window.confirm(`ลบจุดที่ ${ri + 1} (${r.receiptNo || 'ไม่มีเลขใบรับ'} → จ.${(r.provinceRaw || ext.provinceRaw || '?').trim()}) ออกจากใบนี้?\n\nจุดนี้เป็นบิลซ้ำจากจัสทราน ไม่ใช่งานที่สาขาวิ่งจริง — ลบแล้วยอดค่าเที่ยวจะคำนวณใหม่`)) return;
                    update({ receipts: ext.receipts.filter((_, j) => j !== ri) });
                  }}
                  className="ml-auto bg-rose-600 hover:bg-rose-700 text-white rounded-lg px-3 py-1 flex items-center gap-1">
                  <Trash2 className="w-3.5 h-3.5" />ลบจุดนี้
                </button>
              </div>
            )}
            {pr?.destCorrected && (
              <div className="mb-2 text-[11px] bg-violet-100 border border-violet-300 text-violet-800 rounded-lg px-2 py-1 font-semibold">
                📍 แก้ปลายทาง: {pr.origDistrict} จ.{pr.origProvince} → <b>อ.{pr.districtRaw} จ.{pr.provinceRaw}</b> (คิดราคาตามปลายทางจริง · คีย์ "{pr.destFixKeyword}")
              </div>
            )}
            {pr?.destNote && !pr?.destCorrected && (
              <div className="mb-2 text-[11px] bg-amber-50 border border-amber-300 text-amber-800 rounded-lg px-2 py-1 font-semibold">
                ⚠️ พบโน้ต <b>{pr.destNote}</b> — อาจส่งคนละปลายทาง ตรวจสอบ/ตั้งกฎที่เมนู "แก้ปลายทาง 📍" หรือแก้จังหวัด/อำเภอด้านล่างเอง
              </div>
            )}
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2 text-xs mb-2">
              <Field label="เลขใบรับสินค้า" value={r.receiptNo} onChange={(v) => updReceipt(ri, { receiptNo: v })} />
              <Field label="ผู้รับสินค้า" value={r.receiverName} onChange={(v) => updReceipt(ri, { receiverName: v })} />
              <Field label="ผู้ส่งสินค้า" value={r.senderName} onChange={(v) => updReceipt(ri, { senderName: v })} />
              <Field label="จังหวัดปลายทาง" value={r.provinceRaw || ''} onChange={(v) => updReceipt(ri, { provinceRaw: v })} />
              <Field label="อำเภอปลายทาง" value={r.districtRaw || ''} onChange={(v) => updReceipt(ri, { districtRaw: v })} />
              <div className="flex flex-col justify-end text-[11px]">
                <span className="text-natural-muted text-[10px] font-bold uppercase">ราคา/ค่าเที่ยวจุดนี้</span>
                <span className="font-semibold text-brand-navy">
                  {(pr?.collectQty > 0)
                    ? <span className="text-emerald-700">🔄 เก็บคืน ฿{money(pr.collectPrice || 0)} × {qtyFmt(pr.collectQty)} = ฿{money((pr.collectPrice || 0) * pr.collectQty)}{pr.collectFlatPrice != null ? ` · เหมา ฿${money(pr.collectFlatPrice)}` : ''}</span>
                    : (pr?.peatQty > 0)
                    ? <span className="text-emerald-700">🌱 Peat ฿{money(pr.peatPrice || 0)} × {qtyFmt(pr.peatQty)} = ฿{money((pr.peatPrice || 0) * pr.peatQty)}</span>
                    : prev.rateType === 'piece'
                    ? (pr?.piecePrice != null ? `ชิ้น ฿${money(pr.piecePrice)} × ${qtyFmt(pr.billingQty)} = ฿${money(pr.receiptAmount)}` : (pr?.normalQty > 0 ? '⚠️ ไม่เจอราคาชิ้น' : '—'))
                    : prev.wholeDocFlat
                    ? <span className="text-violet-700">🏷️ คิดเป็นราคาเหมาเที่ยว (ดูยอดรวม)</span>
                    : (pr?.flatPrice != null ? `เหมา ฿${money(pr.flatPrice)}` : (pr?.normalQty > 0 ? '⚠️ ไม่เจอราคาเหมา' : '—'))}
                </span>
              </div>
            </div>
            <table className="w-full text-xs">
              <thead><tr className="text-natural-muted text-left"><th className="py-1">รายการสินค้า</th><th className="w-16 text-center">จำนวน</th><th className="w-20 text-center">หน่วย</th><th className="w-10"></th></tr></thead>
              <tbody>
                {r.items.map((it, ii) => {
                  const unspecified = isUnspecifiedName(it.productName);
                  const adj = (pr?.adjustments || []).find((a: any) => (a.items || [a.productName]).includes(it.productName));
                  const skip = !adj && (pr?.divisorSkipped || []).find((s: any) => s.productName === it.productName);
                  const single = adj && (adj.items?.length ?? 1) === 1;
                  return (
                  <tr key={ii} title={adj ? `หาร ${adj.divisor}: ${adj.note}` : skip ? `เข้ากฎ÷${skip.divisor} แต่รวม ${skip.groupTotal} < ${skip.divisor} — ไม่หาร` : unspecified ? 'ชื่อสินค้ายังไม่ระบุ — นับเข้ายอดตามเอกสาร' : ''}
                    className={adj ? 'bg-[#FFE0B2] outline outline-1 outline-[#C65911]' : skip ? 'bg-[#FFF2CC] outline outline-1 outline-dashed outline-[#C65911]' : ''}>
                    <td className="py-0.5">
                      <div className="flex items-center gap-1">
                        {adj && <span className="shrink-0 text-[10px] font-extrabold bg-[#C65911] text-white rounded px-1.5 py-0.5">÷{adj.divisor}</span>}
                        {skip && <span className="shrink-0 text-[10px] font-bold bg-white text-[#C65911] border border-[#C65911] rounded px-1.5 py-0.5" title={`รวม ${skip.groupTotal} < ${skip.divisor}`}>÷{skip.divisor}·ไม่ถึง</span>}
                        <input value={it.productName} aria-label="ชื่อสินค้า" onChange={(e) => updItem(ri, ii, { productName: e.target.value })} className={`w-full border-b border-dashed border-natural-border bg-transparent p-1 ${adj ? 'text-[#7a3a00] font-bold' : skip ? 'text-[#9a5a10] font-semibold' : unspecified ? 'text-amber-700' : ''}`} placeholder="ชื่อสินค้า" />
                        {unspecified && <span className="shrink-0 text-[9px] font-bold bg-amber-50 text-amber-700 border border-amber-300 rounded px-1 py-0.5">ระบุชื่อ?</span>}
                      </div>
                    </td>
                    <td><input type="number" aria-label="จำนวนสินค้า" value={it.quantity || ''} onChange={(e) => updItem(ri, ii, { quantity: +e.target.value || 0 })} className={`w-full text-center border-b border-dashed border-natural-border bg-transparent p-1 font-bold ${adj ? 'text-[#7a3a00]' : ''}`} /></td>
                    <td className="text-center">{single
                      ? <span className="text-[11px] font-bold text-[#C65911]">→ {adj.convertedQty}</span>
                      : adj ? <span className="text-[10px] font-semibold text-[#C65911]">(รวมหาร)</span>
                      : <input list="units" aria-label="หน่วยนับ" value={it.unit || ''} onChange={(e) => updItem(ri, ii, { unit: e.target.value })} placeholder="หน่วย" className="w-full text-center border-b border-dashed border-natural-border bg-transparent p-1 text-natural-muted" />}</td>
                    <td className="text-center"><button type="button" aria-label="ลบรายการสินค้า" title="ลบรายการสินค้า" onClick={() => updReceipt(ri, { items: r.items.filter((_, j) => j !== ii) })} className="text-natural-muted hover:text-rose-600"><Trash2 className="w-3.5 h-3.5" /></button></td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
            <button onClick={() => updReceipt(ri, { items: [...r.items, { productName: '', quantity: 0 }] })} className="text-brand-navy text-xs font-semibold mt-1 flex items-center gap-1"><Plus className="w-3 h-3" />เพิ่มสินค้า</button>
            {(pr?.hasAdjustment || pr?.divisorSkipped?.length > 0) && (
              <div className="mt-2 text-[11px] font-semibold flex flex-wrap gap-2">
                {(pr.adjustments || []).map((a: any, i: number) => <span key={i} className="text-[#C65911] bg-white border border-[#C65911]/40 rounded-full px-2 py-0.5">🟧÷{a.divisor} {a.productName}: {a.note}</span>)}
                {(pr.divisorSkipped || []).length > 0 && (() => { const s = pr.divisorSkipped[0]; const tot = s.groupTotal; return <span className="text-[#9a5a10] bg-amber-50 border border-[#C65911]/40 rounded-full px-2 py-0.5">⚠️ เข้ากฎ÷{s.divisor} แต่รวม {tot} {'<'} {s.divisor} — ไม่หาร (เก็บตามจริง)</span>; })()}
              </div>
            )}
            {pr?.requiresManualBox && (
              <div className="mt-2 bg-sky-100 border border-sky-300 rounded-lg p-2 flex flex-wrap items-center gap-2 text-xs">
                <span className="font-bold text-sky-800">📦 ผู้ส่งนี้ส่งเป็นชิ้น (อ่านได้ {pr.totalQty} ชิ้น) — จำนวนกล่อง:</span>
                <input type="number" aria-label="จำนวนกล่อง (บังคับ)" placeholder="จำนวนกล่อง"
                  value={r.manualBoxQty ?? ''} onChange={(e) => updReceipt(ri, { manualBoxQty: e.target.value === '' ? undefined : +e.target.value })}
                  className={`border rounded-lg px-2 py-1 w-24 font-bold ${(r.manualBoxQty ?? 0) > 0 ? 'border-sky-400 text-sky-800' : 'border-rose-400 bg-rose-50'}`} />
                {!((r.manualBoxQty ?? 0) > 0) && <span className="text-rose-600 font-semibold">* บังคับกรอกก่อนบันทึก</span>}
                {String(pending.fileName || '').startsWith('จัสทราน ') && qtyOf(r.items) > 0 && (
                  r.manualBoxQty === qtyOf(r.items)
                    ? <span className="text-sky-800">ดึงจากจัสทราน {qtyFmt(qtyOf(r.items))} ชิ้น — ถ้าของจริงเป็นกล่อง แก้เป็นจำนวนกล่องได้เลย</span>
                    : <button type="button" onClick={() => updReceipt(ri, { manualBoxQty: qtyOf(r.items) })} className="border border-sky-400 text-sky-800 bg-white rounded-lg px-2 py-1 font-semibold">ใช้จำนวนจัสทราน ({qtyFmt(qtyOf(r.items))})</button>
                )}
              </div>
            )}
            <div className="mt-2 text-xs font-semibold flex flex-wrap gap-4">
              <span>จำนวนจริง: <b>{qtyFmt(pr?.totalQty)}</b>{pr?.requiresManualBox ? ' ชิ้น' : ''}</span>
              <span className="text-[#C00000]">คิดค่าเที่ยว: <b>{qtyFmt(pr?.billingQty)}</b>{pr?.requiresManualBox ? ' กล่อง' : ''}</span>
              {pr?.collectQty > 0 && <span className="text-emerald-700">🔄 เก็บคืน: <b>{qtyFmt(pr.collectQty)} × {money(pr.collectPrice || 0)} = ฿{money((pr.collectPrice || 0) * pr.collectQty)}</b>{pr.collectFlatPrice != null ? <> · เหมา <b>฿{money(pr.collectFlatPrice)}</b> (เก็บคืนอย่างเดียวเลือกสูงกว่า)</> : ''}</span>}
              {pr?.peatQty > 0 && <span className="text-emerald-700">🌱 Peat: <b>{qtyFmt(pr.peatQty)} × {money(pr.peatPrice || 0)} = ฿{money((pr.peatPrice || 0) * pr.peatQty)}</b></span>}
            </div>
          </div>
        );
      })}
      <button onClick={() => update({ receipts: [...ext.receipts, { receiptNo: '', receiverName: '', senderName: '', items: [{ productName: '', quantity: 0 }] }] })}
        className="text-brand-navy text-xs font-semibold flex items-center gap-1"><Plus className="w-3.5 h-3.5" />เพิ่มใบรับสินค้า</button>

      {/* totals + save */}
      <div className="flex items-center justify-between border-t border-natural-border pt-3">
        <div className="text-sm font-bold text-brand-navy">ค่าเที่ยวรวม: ฿{money(prev.tripAmount)} <span className="text-natural-muted font-normal">(คิด {qtyFmt(prev.billingQty)}/{qtyFmt(prev.totalQty)} ลัง)</span>
          {prev.breakdown && ((prev.breakdown.collect || 0) > 0 || (prev.breakdown.peat || 0) > 0) && (
            <span className="block text-[11px] text-natural-muted font-normal mt-0.5">
              งานปกติ ฿{money(prev.breakdown.normal)}
              {(prev.breakdown.peat || 0) > 0 && <> + Peat mass ฿{money(prev.breakdown.peat)}</>}
              {(prev.breakdown.collect || 0) > 0 && <> + เก็บคืน ฿{money(prev.breakdown.collect)}</>}
            </span>
          )}
          {blocked && <span className="block text-rose-600 text-xs font-semibold mt-0.5">🔒 บันทึกไม่ได้ — {blockReasons.length} ปัญหา (กดปุ่มเพื่อดูรายละเอียด)</span>}
        </div>
        <button onClick={trySave} title={blockReasons.join(' · ')} className={`${blocked ? 'bg-natural-muted' : 'bg-brand-red'} text-white rounded-full px-5 py-2 text-sm font-semibold flex items-center gap-1.5`}><Save className="w-4 h-4" />ยืนยันบันทึก</button>
      </div>
    </div>
  );
}

// ---- พิมพ์/บันทึก PDF ใบกระจาย รูปแบบ "สรุปการจัดส่ง" ของ NEOSIAM (เป๊ะตามต้นฉบับ) ----
const _esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[c]);
const _fmtPD = (s: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? `${+m[3]}/${+m[2]}/${m[1]}` : (s || ''); };

// สร้าง HTML 1 ใบ (1 หน้า A4) — รูปแบบ "สรุปการจัดส่ง" (ตารางมีเส้นกรอบ, 1 ใบรับ=1 แถว)
// ---- หมายเหตุพิมพ์มือต่อใบกระจาย (TripNote) ----
// เวลาไทย "9/10/69 14:20" — คำนวณเองไม่พึ่ง timezone ของเครื่อง (ใบพิมพ์/รายงานต้องตรงกันทุกเครื่อง)
function fmtNoteAt(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 7 * 3600e3);
  if (isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()}/${d.getUTCMonth() + 1}/${String((d.getUTCFullYear() + 543) % 100).padStart(2, '0')} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
// หมายเหตุที่ยังใช้อยู่ของใบหนึ่ง (เลขใบ trim ตรงตัว + สาขาเดียวกัน) เรียงเก่า -> ใหม่
function notesOfTrip(notes: TripNote[] | undefined, t: { branchId?: string; documentNo?: string }): TripNote[] {
  const dn = (t.documentNo || '').trim();
  if (!dn) return [];
  return (notes || []).filter((n) => !n.cancelledAt && n.documentNo === dn && (!t.branchId || n.branchId === t.branchId))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}
// ใบพิมพ์ถูกเรียกจากหลายที่ (การ์ดใบ/รายงานต่อทะเบียน/พิมพ์ทั้งสาขา) ที่ไม่ได้ถือ db ทุกจุด
// -> App อัปเดตตัวแปรนี้ทุกครั้งที่ db เปลี่ยน ทุกเส้นทางพิมพ์จึงได้หมายเหตุชุดล่าสุดเหมือนกัน
let PRINT_NOTES: TripNote[] = [];

function tripDocSection(trip: TripDocument): string {
  const myNotes = notesOfTrip(PRINT_NOTES, trip);
  const notesHtml = myNotes.length
    ? `<div style="margin-top:6px;border:1px solid #999;padding:4px 6px;font-size:11px"><b>หมายเหตุ (พิมพ์มือ)</b>${myNotes.map((n) => `<div>• ${_esc(n.text)} — <i>${_esc(n.by)} ${fmtNoteAt(n.at)}</i></div>`).join('')}</div>`
    : '';
  const t = new Date(); const pad = (n: number) => String(n).padStart(2, '0');
  const printDate = `${t.getDate()}/${t.getMonth() + 1}/${t.getFullYear()}  ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
  const groups = new Map<string, { prov: string; dist: string; receipts: TripReceipt[] }>();
  for (const r of trip.receipts || []) {
    const key = (r.provinceRaw || '') + '|' + (r.districtRaw || '');
    if (!groups.has(key)) groups.set(key, { prov: r.provinceRaw || '', dist: r.districtRaw || '', receipts: [] });
    groups.get(key)!.receipts.push(r);
  }
  let no = 0, grandQty = 0, body = '';
  for (const g of groups.values()) {
    body += `<tr><td></td><td><b>จังหวัด : ${_esc(g.prov)}</b></td><td><b>อำเภอ : ${_esc(g.dist)}</b></td><td></td><td></td><td></td><td></td></tr>`;
    for (const r of g.receipts) {
      no++;
      const items = (r.items || []).length ? r.items : [{ productName: '', quantity: r.totalQty, unit: '' } as any];
      const qtyLines = items.map((it: any) => qtyFmt(it.quantity)).join('<br>');
      const unitLines = items.map((it: any) => _esc(it.unit || '')).join('<br>');
      const prodLines = items.map((it: any) => {
        const isDiv = (r.adjustments || []).some((a) => (a.items || [a.productName]).includes(it.productName)) || (r.divisorSkipped || []).some((s) => s.productName === it.productName);
        return `<span style="${isDiv ? 'background:#FFE0B2;padding:0 2px' : ''}">${_esc(it.productName)}</span>`;
      }).join('<br>');
      items.forEach((it: any) => { grandQty += it.quantity || 0; });
      body += `<tr>
        <td style="text-align:center">${no}</td>
        <td>${_esc(r.receiverName)}</td>
        <td>${_esc(r.senderName)}</td>
        <td style="text-align:center">${qtyLines}</td>
        <td style="text-align:center">${unitLines}</td>
        <td>${prodLines}</td>
        <td>${_esc(r.receiptNo)}</td>
      </tr>`;
    }
  }
  return `<div class="doc">
    <div class="hdr"><span class="co">บริษัท นีโอสยาม โลจิสติกส์แอนด์ทรานสปอร์ต จำกัด</span><span class="ver">v 1.00</span></div>
    <div class="title">สรุปการจัดส่ง</div>
    <div class="row"><span class="lbl">ใบกระจายเลขที่</span> &nbsp; ${_esc(trip.documentNo)} &nbsp;&nbsp;&nbsp;&nbsp; <span class="lbl">วันที่ออก</span> &nbsp; ${_fmtPD(trip.documentDate)}</div>
    <div class="row2"><span><span class="lbl">ทะเบียนรถ</span> &nbsp; ${_esc(trip.plateNo)}${trip.driverName ? ' (' + _esc(trip.driverName) + ')' : ''}</span><span><span class="lbl">วันที่พิมพ์</span> &nbsp; ${printDate}</span></div>
    <table class="grid"><thead><tr>
      <th style="width:32px">ลำดับ</th><th style="width:20%">ผู้รับสินค้า</th><th style="width:20%">ผู้ส่งสินค้า</th><th style="width:48px">จำนวน</th><th style="width:42px">หน่วย</th><th style="width:22%">รายการ</th><th>เลขที่ใบรับสินค้า</th>
    </tr></thead><tbody>${body}</tbody></table>
    ${notesHtml}
    <div class="footer">
      <div class="signbox"><div class="signline"></div>ผู้ออกเอกสาร</div>
      <div class="totals"><div><span class="lbl">ยอดรวมสินค้า</span> &nbsp; <b>${qtyFmt(grandQty)}</b> &nbsp; ชิ้น</div><div class="lbl" style="margin-top:3px">X - ยังไม่บันทึกส่งเสร็จ</div></div>
      <div class="signbox"><div class="signline"></div>พนักงานขับ</div>
    </div>
    <div class="ft">FM-OP01-05 REV.00</div>
  </div>`;
}

const PRINT_STYLE = `@page{size:A4;margin:14mm}
  *{font-family:Tahoma,"TH Sarabun New","Sarabun",sans-serif;box-sizing:border-box}
  body{color:#000;font-size:13px;margin:0}
  .doc{page-break-after:always}
  .doc:last-child{page-break-after:auto}
  .hdr{overflow:hidden}
  .co{font-weight:bold;font-size:13px;float:left}
  .ver{font-size:11px;float:right}
  .title{text-align:center;font-weight:bold;font-size:20px;margin:6px 0 10px;clear:both}
  .row{font-size:13px;margin:2px 0}
  .row2{display:flex;justify-content:space-between;font-size:13px;margin:2px 0 8px}
  .lbl{font-weight:bold}
  table.grid{width:100%;border-collapse:collapse}
  table.grid th,table.grid td{border:1px solid #000;padding:3px 5px;font-size:11px;vertical-align:top}
  table.grid th{font-weight:bold;text-align:center}
  .footer{display:flex;justify-content:space-between;align-items:flex-end;margin-top:14px}
  .signbox{border:1px solid #000;width:210px;text-align:center;padding:6px;font-size:13px}
  .signline{border-top:1px dotted #000;margin:26px 14px 4px}
  .totals{text-align:center;font-size:13px}
  .totals b{font-size:15px}
  .ft{text-align:right;font-size:11px;margin-top:12px}`;

function openPrint(title: string, inner: string) {
  const html = `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>${_esc(title)}</title><style>${PRINT_STYLE}</style></head><body onload="window.print()">${inner}</body></html>`;
  const w = window.open('', '_blank', 'width=900,height=1000');
  if (!w) { alert('เบราว์เซอร์บล็อกหน้าต่างพิมพ์ — อนุญาต popup แล้วลองใหม่'); return; }
  w.document.write(html); w.document.close();
}

function printTripDocument(trip: TripDocument, _b?: string, _c?: string) { openPrint(trip.documentNo, tripDocSection(trip)); }
function printTripDocuments(trips: TripDocument[], title: string) {
  if (!trips.length) { alert('ไม่มีใบกระจายให้พิมพ์'); return; }
  openPrint(title, trips.map(tripDocSection).join(''));
}

// ย้อนใบที่ถูกปรับตามจัสทราน กลับเป็นจำนวนก่อนปรับ (แล้วหยุดปรับอัตโนมัติใบนี้)
async function undoJastranSync(t: TripDocument, api: any, reload: () => void, showToast: any) {
  const ok = await confirmAction({
    title: `ย้อนใบ ${t.documentNo} กลับก่อนปรับ?`,
    text: 'จำนวนสินค้าและค่าเที่ยวจะกลับเป็นชุดก่อนปรับตามจัสทราน และระบบจะไม่ปรับใบนี้ให้เองอีก จนกว่าจะกด "อัปเดตใบนี้" ที่หน้าดึงจากจัสทราน',
    confirmText: 'ย้อนกลับ',
  });
  if (!ok) return;
  try { const r = await api(`/api/trips/${t.id}/sync-undo`, 'POST', {}); showToast('success', `ย้อนกลับแล้ว ค่าเที่ยว ฿${money(r.amount)}`); reload(); }
  catch (e: any) { showToast('error', e.message); }
}

const TripCard: React.FC<{ trip: TripDocument; onDelete: () => void; onUndoSync?: () => void; branchName?: string; cycleName?: string }> = ({ trip, onDelete, onUndoSync, branchName = '', cycleName = '' }) => {
  const sync = trip.syncLog?.[trip.syncLog.length - 1];
  const hasDiv = trip.receipts.some((r) => r.hasAdjustment);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const totalItems = trip.receipts.reduce((s, r) => s + (r.items || []).length, 0);
  const allOpen = trip.receipts.every((r) => open[r.id]);
  const toggleAll = () => setOpen(allOpen ? {} : Object.fromEntries(trip.receipts.map((r) => [r.id, true])));
  return (
    <div className={`bg-white rounded-2xl border p-4 ${trip.warnings.length ? 'border-l-4 border-l-[#9C0006]' : hasDiv ? 'border-l-4 border-l-[#C65911]' : 'border-natural-border'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-bold text-brand-navy text-sm">{trip.documentNo}</span>
          <span className="text-natural-muted text-xs ml-2">{trip.documentDate} · {trip.plateNo} {trip.driverName && `(${trip.driverName})`} · {trip.rateType === 'flat' ? 'เหมา' : 'ชิ้น'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={toggleAll} className="text-[11px] border border-natural-border rounded-full px-2.5 py-1 text-brand-navy hover:bg-natural-secondary font-semibold">{allOpen ? '▾ ย่อสินค้า' : `▸ ดูสินค้า (${totalItems})`}</button>
          <button type="button" onClick={() => printTripDocument(trip, branchName, cycleName)} title="พิมพ์ / บันทึก PDF (A4)" className="text-[11px] border border-natural-border rounded-full px-2.5 py-1 text-brand-navy hover:bg-natural-secondary font-semibold">🖨️ พิมพ์/PDF</button>
          <span className="text-sm font-bold text-[#C00000]">฿{money(trip.tripAmount)}</span>
          <button type="button" aria-label="ลบใบกระจาย" title="ลบใบกระจาย" onClick={onDelete} className="text-natural-muted hover:text-rose-600"><Trash2 className="w-4 h-4" /></button>
        </div>
      </div>
      {trip.warnings.length > 0 && <div className="mt-1 text-[11px] text-[#9C0006]">⚠️ {trip.warnings.join(' · ')}</div>}
      {sync && (
        <div className="mt-1 text-[11px] text-sky-900 bg-sky-50 border border-sky-200 rounded-lg px-2 py-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span title={(trip.syncLog || []).map((l) => l.fromPlate ? `${fmtNoteAt(l.at)} ${l.note} (${l.by})` : `${fmtNoteAt(l.at)} ${l.note || 'ปรับตามจัสทราน'} ${l.fromQty}→${l.toQty} ชิ้น ฿${l.fromAmount}→฿${l.toAmount} (${l.by})`).join('\n')}>
            {sync.fromPlate
              // r52: เปลี่ยนทะเบียนตามจัสทราน (จำนวน/ยอดเงินเท่าเดิม)
              ? <>🚚 {sync.note} · ค่าเที่ยว ฿{money(sync.toAmount)} เท่าเดิม (ย้ายไปจ่ายคันใหม่)</>
              : <>🔄 {sync.note || 'ปรับตามจัสทราน'}: {qtyFmt(sync.fromQty)} → {qtyFmt(sync.toQty)} ชิ้น · ฿{money(sync.fromAmount)} → ฿{money(sync.toAmount)}</>}
            {' '}<span className="text-natural-muted">({sync.by} {fmtNoteAt(sync.at)})</span>
          </span>
          {trip.syncHold && <b className="text-amber-700">⏸ หยุดปรับอัตโนมัติใบนี้</b>}
          {onUndoSync && trip.syncPrev && <button type="button" onClick={onUndoSync} className="border border-sky-400 text-sky-800 bg-white rounded-full px-2 py-0.5 font-semibold">↩ ย้อนกลับ</button>}
        </div>
      )}
      <div className="mt-2 overflow-x-auto">
        <table className="w-full text-xs min-w-[620px]">
          <thead><tr className="text-natural-muted text-left border-b border-natural-border"><th className="py-1">ใบรับสินค้า</th><th>ผู้รับ</th><th>ปลายทาง</th><th className="text-center w-16">จำนวนจริง</th><th className="text-center w-16">คิดค่าเที่ยว</th><th className="text-right w-20">ค่าเที่ยวจุด</th><th className="text-center w-14">รายการ</th></tr></thead>
          <tbody>
            {trip.receipts.map((r) => {
              const o = !!open[r.id]; const nItems = (r.items || []).length;
              const isCollect = (r.collectQty || 0) > 0;        // เก็บสินค้าคืน
              const isPeat = (r.peatQty || 0) > 0;              // Peat mass
              const collectAmt = isCollect && r.collectPrice != null ? r.collectQty * r.collectPrice : 0;
              const addon = (trip.addonByDest || []).find((a) => (a.prov || '') === (r.provinceRaw || '') && (a.dist || '') === (r.districtRaw || '')); // เหมาบวกเพิ่มตายตัว (ท่าสองยาง +700)
              return (
                <Fragment key={r.id}>
                  <tr onClick={() => setOpen({ ...open, [r.id]: !o })} className={`cursor-pointer ${isCollect ? 'bg-emerald-50' : isPeat ? 'bg-teal-50' : addon ? 'bg-amber-50' : r.hasAdjustment ? 'bg-[#FFF2CC]' : ''} hover:bg-natural-secondary/50`}>
                    <td className="py-1">{isCollect && <span className="text-emerald-700 font-bold">🔄 </span>}{isPeat && <span className="text-teal-700 font-bold">🌱 </span>}{addon && <span className="text-amber-700 font-bold">📌 </span>}{r.hasAdjustment && r.adjustments?.[0] && <span className="text-[#C65911] font-bold">🟧÷{r.adjustments[0].divisor} </span>}{r.receiptNo}</td>
                    <td>{r.receiverName}{isCollect && <span className="text-emerald-700 font-semibold"> · เก็บสินค้าคืน</span>}{isPeat && <span className="text-teal-700 font-semibold"> · Peat</span>}{addon && <span className="text-amber-700 font-semibold"> · เหมาเพิ่มตายตัว</span>}</td>
                    <td>{r.districtRaw} {r.provinceRaw}</td>
                    <td className="text-center">{qtyFmt(r.totalQty)}</td>
                    <td className="text-center font-bold text-[#C00000]" title={(r.adjustments || []).map((a) => a.note).join(' | ')}>{qtyFmt(r.billingQty)}</td>
                    <td className="text-right">{isCollect ? <span className="text-emerald-700 font-semibold whitespace-nowrap">🔄 {qtyFmt(r.collectQty)}×{money(r.collectPrice || 0)}=฿{money(collectAmt)}</span> : (addon && r.receiptAmount === 0 && r.flatPrice == null) ? <span className="text-amber-700 font-semibold whitespace-nowrap">📌 +฿{money(addon.amount)}</span> : (trip.rateType === 'piece' ? money(r.receiptAmount) : (r.flatPrice != null ? money(r.flatPrice) : '-'))}</td>
                    <td className="text-center text-brand-navy font-semibold whitespace-nowrap">{o ? '▾' : '▸'} {nItems}</td>
                  </tr>
                  {o && (
                    <tr className="bg-natural-secondary/30">
                      <td colSpan={7} className="px-3 py-1.5">
                        {nItems === 0 ? <span className="text-natural-muted">— ไม่มีรายการสินค้า —</span> : (
                          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-0.5">
                            {(r.items || []).map((it, k) => {
                              const adj = (r.adjustments || []).find((a) => (a.items || [a.productName]).includes(it.productName));
                              const skip = !adj && (r.divisorSkipped || []).find((s) => s.productName === it.productName);
                              return (
                                <div key={k} className={`flex justify-between gap-2 items-center rounded px-1 ${adj ? 'bg-[#FFE0B2]' : skip ? 'bg-[#FFF2CC]' : ''}`}>
                                  <span className="truncate flex items-center gap-1 min-w-0">
                                    {adj && <span className="shrink-0 text-[9px] font-extrabold bg-[#C65911] text-white rounded px-1">÷{adj.divisor}</span>}
                                    {skip && <span className="shrink-0 text-[9px] font-bold text-[#C65911] border border-[#C65911] rounded px-1" title={`เข้ากฎ÷${skip.divisor} แต่รวมไม่ถึง`}>÷{skip.divisor}</span>}
                                    <span className={`truncate ${adj || skip ? 'text-[#7a3a00] font-semibold' : ''}`}>{it.productName || '(ไม่ระบุชื่อ)'}</span>
                                  </span>
                                  <span className="font-semibold whitespace-nowrap">{qtyFmt(it.quantity)} {it.unit || ''}</span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ===========================================================================
// Tab: ค่าน้ำมัน & รายการหัก
// ===========================================================================
const ALL_BRANCH_HINT = 'อยู่โหมดภาพรวมทุกสาขา — เลือกสาขาที่มุมบนขวาเพื่อจัดการข้อมูล';

// ---------------------------------------------------------------------------
// สัญญาผ่อนหัก (admin/HQ เท่านั้น) — ตั้งครั้งเดียว ระบบสร้างแถว "รายการหัก" ให้เองทุกรอบจนครบ
// ข้อมูลไม่อยู่ใน /api/state (สาขาไม่ควรเห็นยอดคงเหลือ) -> โหลดแยกจาก /api/loan-plans
// ---------------------------------------------------------------------------
function LoanPlanPanel({ db, cycle, api, branchId, reload, showToast }: any) {
  const [plans, setPlans] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [open, setOpen] = useState<string>(''); // สัญญาที่กางรายละเอียดอยู่
  const branchVehicles = (db.vehicles as Vehicle[])
    .filter((v) => v.branchId === branchId && v.status === 'active')
    .sort((a, b) => a.plateNo.localeCompare(b.plateNo, 'th'));
  const openCycles = (db.cycles as BillingCycle[]).filter((c) => c.status === 'open').sort((a, b) => b.startDate.localeCompare(a.startDate));
  const [form, setForm] = useState({ plateNo: '', driverName: '', total: 0, perCycle: 0, startCycleId: cycle?.id || '', note: '' });
  useEffect(() => { setForm((f) => ({ ...f, plateNo: '', driverName: '', startCycleId: cycle?.id || f.startCycleId })); }, [branchId, cycle?.id]);

  const load = async () => {
    if (!branchId) { setPlans([]); return; }
    setLoading(true);
    try { const r = await api(`/api/loan-plans?branchId=${encodeURIComponent(branchId)}`, 'GET'); setPlans(r.plans || []); }
    catch (e: any) { showToast('error', e.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, [branchId, db.deductions?.length, db.cycles?.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickPlate = (plateNo: string) => {
    const v = branchVehicles.find((x) => x.plateNo === plateNo);
    setForm({ ...form, plateNo, driverName: v?.driverName || '' });
  };
  const create = async () => {
    if (!form.plateNo) return showToast('warning', 'เลือกทะเบียนก่อน');
    if (!(form.total > 0) || !(form.perCycle > 0)) return showToast('warning', 'กรอกยอดรวมและหักงวดละให้ครบ');
    if (form.perCycle > form.total) return showToast('warning', 'หักงวดละต้องไม่เกินยอดรวม');
    if (!form.note.trim()) return showToast('warning', 'ระบุเหตุผลที่ยืมในช่องหมายเหตุ เช่น ซ่อมรถ เปลี่ยนยาง');
    const n = Math.ceil(form.total / form.perCycle);
    const sc = openCycles.find((c) => c.id === form.startCycleId);
    const ok = await confirmAction({
      title: 'ตั้งสัญญาผ่อนหัก?',
      text: `${form.plateNo} ${form.driverName} ยืม ${money(form.total)} บาท หักงวดละ ${money(form.perCycle)} บาท = ${n} งวด เริ่ม "${sc?.name || '-'}" ระบบจะสร้างรายการหักให้เองทุกรอบจนครบ`,
      confirmText: 'ตั้งสัญญา',
    });
    if (!ok) return;
    try {
      const r = await api('/api/loan-plans', 'POST', { branchId, ...form });
      showToast('success', `ตั้งสัญญาแล้ว — สร้างรายการหักในรอบที่เปิดอยู่ ${r.createdRows} รายการ`);
      setForm({ plateNo: '', driverName: '', total: 0, perCycle: 0, startCycleId: cycle?.id || '', note: '' });
      await load(); reload();
    } catch (e: any) { showToast('error', e.message); }
  };
  const skip = async (p: any, row: any) => {
    const un = row.skipped;
    let reason = '';
    if (!un) {
      const ok = await confirmAction({ title: `พักงวด "${row.cycleName}"?`, text: `${p.plateNo} ${p.driverName} จะไม่ถูกหักในรอบนี้ และเลื่อนไปหักรอบถัดไปจนครบ`, confirmText: 'พักงวด', danger: true });
      if (!ok) return;
      reason = (window.prompt('เหตุผลที่พักงวด (ไม่บังคับ)', '') || '').trim() || 'แอดมินสั่งพักงวด';
    }
    try { await api(`/api/loan-plans/${p.id}/skip`, 'POST', { cycleId: row.cycleId, unskip: un, reason }); showToast('success', un ? 'ยกเลิกพักงวดแล้ว' : 'พักงวดแล้ว'); await load(); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const movePlate = async (p: any, plateNo: string) => {
    if (!plateNo || plateNo === p.plateNo) return;
    const ok = await confirmAction({ title: 'ย้ายทะเบียน?', text: `ย้ายสัญญาของ ${p.driverName} จาก ${p.plateNo} ไป ${plateNo} — รายการหักในรอบที่ยังเปิดอยู่จะย้ายตาม รอบที่ปิดแล้วคงเดิม`, confirmText: 'ย้าย' });
    if (!ok) return;
    try { await api(`/api/loan-plans/${p.id}`, 'PUT', { plateNo }); showToast('success', 'ย้ายทะเบียนแล้ว'); await load(); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const closeEarly = async (p: any) => {
    const raw = window.prompt(`ปิดสัญญาก่อนกำหนดของ ${p.driverName}\nคงเหลือในระบบ ${money(p.stats.remaining)} บาท\nกรอกยอดที่จ่ายคืนนอกระบบ (บาท):`, String(p.stats.remaining));
    if (raw == null) return;
    const paidOutside = Number(raw);
    if (!(paidOutside >= 0)) return showToast('warning', 'ยอดไม่ถูกต้อง');
    const ok = await confirmAction({ title: 'ยืนยันปิดสัญญาก่อนกำหนด?', text: `จ่ายคืนนอกระบบ ${money(paidOutside)} บาท — รายการหักในรอบที่ยังเปิดอยู่จะถูกลบ รอบที่ปิดแล้วคงเดิม`, confirmText: 'ปิดสัญญา', danger: true });
    if (!ok) return;
    try { await api(`/api/loan-plans/${p.id}/close`, 'POST', { paidOutside, reason: 'ปิดก่อนกำหนด (จ่ายคืนนอกระบบ)' }); showToast('success', 'ปิดสัญญาแล้ว'); await load(); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const del = async (p: any) => {
    if (!(await confirmDelete(`สัญญาของ ${p.driverName} (${p.plateNo}) — ลบได้เฉพาะที่ยังไม่เคยหักจริง`))) return;
    try { await api(`/api/loan-plans/${p.id}`, 'DELETE'); showToast('success', 'ลบสัญญาแล้ว'); await load(); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };

  const shown = plans.filter((p) => showClosed || p.status === 'active');
  return (
    <Section title="สัญญาผ่อนหัก (ยืมเงิน หักอัตโนมัติทุกงวด) — เฉพาะผู้ดูแล/สำนักงานใหญ่" icon={Coins}>
      <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1 mb-3">
        ตั้งครั้งเดียว ระบบสร้าง "รายการหัก" ให้เองทุกครั้งที่เปิดรอบใหม่จนครบยอด · รอบที่รถไม่มีเที่ยววิ่ง ระบบพักงวดให้ตอนปิดรอบ แล้วเลื่อนไปหักรอบถัดไป · สาขาเห็นแค่แถวหัก ไม่เห็นยอดคงเหลือ
      </p>
      {!branchId ? <p className="text-sm text-natural-muted">{ALL_BRANCH_HINT}</p> : (<>
        <div className="flex flex-wrap gap-2 mb-3">
          <select aria-label="ทะเบียนรถ (สัญญา)" value={form.plateNo} onChange={(e) => pickPlate(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-40">
            <option value="">— เลือกทะเบียน —</option>
            {branchVehicles.map((v) => <option key={v.id} value={v.plateNo}>{v.plateNo}{v.driverName ? ` · ${v.driverName}` : ''}</option>)}
          </select>
          <input aria-label="ชื่อคนขับ" placeholder="ชื่อคนขับ" value={form.driverName} onChange={(e) => setForm({ ...form, driverName: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-44" />
          <input type="number" aria-label="ยอดรวมที่ยืม" placeholder="ยอดรวม" value={form.total || ''} onChange={(e) => setForm({ ...form, total: +e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-28" />
          <input type="number" aria-label="หักงวดละ" placeholder="หักงวดละ" value={form.perCycle || ''} onChange={(e) => setForm({ ...form, perCycle: +e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-28" />
          <select aria-label="รอบที่เริ่มหัก" value={form.startCycleId} onChange={(e) => setForm({ ...form, startCycleId: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm">
            <option value="">— เริ่มหักรอบ —</option>
            {openCycles.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <input aria-label="เหตุผลที่ยืม (บังคับ)" placeholder="เหตุผลที่ยืม* เช่น เปลี่ยนยาง" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} className={`border rounded-lg px-2 py-1.5 text-sm w-52 ${form.note.trim() ? 'border-natural-border' : 'border-amber-400'}`} />
          <button onClick={create} className="bg-brand-navy text-white rounded-lg px-3 text-sm font-semibold">ตั้งสัญญา</button>
          {form.total > 0 && form.perCycle > 0 && form.perCycle <= form.total && <span className="text-xs text-natural-muted self-center">= {Math.ceil(form.total / form.perCycle)} งวด</span>}
        </div>
        <div className="flex items-center gap-3 mb-2 text-xs">
          <label className="flex items-center gap-1 cursor-pointer"><input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />แสดงสัญญาที่ปิดแล้ว</label>
          <button type="button" onClick={load} className="text-brand-navy underline">โหลดใหม่</button>
          {loading && <span className="text-natural-muted">กำลังโหลด...</span>}
        </div>
        {!shown.length ? <p className="text-sm text-natural-muted">ยังไม่มีสัญญา</p> : (
          <div className="overflow-x-auto rounded-xl border border-natural-border">
            <table className="w-full text-xs min-w-[900px]">
              <thead><tr className="bg-brand-navy text-white text-left">
                {['ทะเบียน', 'คนขับ', 'ยอดรวม', 'งวดละ', 'หักแล้ว', 'คงเหลือ', 'เหลืออีก', 'งวดถัดไป', 'สถานะ', ''].map((h) => <th key={h} className="py-2 px-2 font-semibold">{h}</th>)}
              </tr></thead>
              <tbody>
                {shown.map((p) => { const s = p.stats; const isOpen = open === p.id; return (
                  <Fragment key={p.id}>
                    <tr className={`border-t border-natural-border ${p.status === 'closed' ? 'text-natural-muted bg-natural-bg/60' : 'bg-white'}`}>
                      <td className="py-1.5 px-2 font-semibold text-brand-navy">{p.plateNo}</td>
                      <td className="py-1.5 px-2">{p.driverName}</td>
                      <td className="py-1.5 px-2 text-right">{money(p.total)}</td>
                      <td className="py-1.5 px-2 text-right">{money(p.perCycle)}</td>
                      <td className="py-1.5 px-2 text-right">{s.paidCount}/{s.installmentsTotal} งวด · {money(s.paid)}</td>
                      <td className="py-1.5 px-2 text-right font-semibold">{money(s.remaining)}</td>
                      <td className="py-1.5 px-2 text-right">{s.installmentsLeft} งวด</td>
                      <td className="py-1.5 px-2">{s.nextCycleName || '-'}</td>
                      <td className="py-1.5 px-2">{p.status === 'active' ? <span className="text-emerald-700 font-semibold">กำลังหัก</span> : <span title={p.closedReason}>{p.closedEarly ? 'ปิดก่อนกำหนด' : 'ครบแล้ว'}</span>}</td>
                      <td className="py-1.5 px-2 whitespace-nowrap">
                        <button type="button" onClick={() => setOpen(isOpen ? '' : p.id)} className="text-brand-navy underline mr-2">{isOpen ? 'ซ่อน' : 'รายละเอียด'}</button>
                        {p.status === 'active' && <button type="button" onClick={() => closeEarly(p)} className="text-amber-700 underline mr-2">ปิดก่อนกำหนด</button>}
                        {!s.rows.some((r: any) => r.cycleStatus === 'closed' && !r.skipped) && <button type="button" onClick={() => del(p)} className="text-rose-600 underline">ลบ</button>}
                      </td>
                    </tr>
                    {isOpen && <tr className="border-t border-natural-border bg-amber-50/40"><td colSpan={10} className="px-3 py-2">
                      <div className="flex flex-wrap gap-4 text-xs">
                        <div className="min-w-[320px]">
                          <div className="font-semibold text-brand-navy mb-1">รายการหักตามรอบ</div>
                          {!s.rows.length ? <div className="text-natural-muted">ยังไม่มีแถว (รอบเริ่ม "{p.startCycleName}" ยังไม่ถูกเปิด)</div> : s.rows.map((r: any) => (
                            <div key={r.id} className="flex items-center gap-2 py-0.5">
                              <span className="w-40">{r.cycleName}</span>
                              <span className="w-16 text-right">{r.skipped ? '0.00' : money(r.amount)}</span>
                              <span className={r.skipped ? 'text-amber-700' : 'text-natural-muted'}>{r.skipped ? `พักงวด — ${r.skipReason}` : `งวด ${r.installmentNo}/${s.installmentsTotal}`}{r.cycleStatus === 'closed' ? ' · รอบปิดแล้ว' : ''}{r.plateNo !== p.plateNo ? ` · ทะเบียน ${r.plateNo}` : ''}</span>
                              {r.cycleStatus === 'open' && p.status === 'active' && <button type="button" onClick={() => skip(p, r)} className="text-brand-navy underline">{r.skipped ? 'ยกเลิกพัก' : 'พักงวดนี้'}</button>}
                            </div>
                          ))}
                        </div>
                        <div className="min-w-[260px]">
                          <div className="font-semibold text-brand-navy mb-1">ย้ายทะเบียน (คนขับย้ายคัน)</div>
                          {p.status === 'active' ? (
                            <select aria-label="ย้ายทะเบียน" value={p.plateNo} onChange={(e) => movePlate(p, e.target.value)} className="border border-natural-border rounded-lg px-2 py-1 text-xs">
                              {branchVehicles.map((v) => <option key={v.id} value={v.plateNo}>{v.plateNo}{v.driverName ? ` · ${v.driverName}` : ''}</option>)}
                            </select>
                          ) : <span className="text-natural-muted">สัญญาปิดแล้ว</span>}
                          {p.note && <div className="mt-2 text-natural-muted">หมายเหตุ: {p.note}</div>}
                          {p.paidOutside != null && p.closedEarly && <div className="mt-1 text-natural-muted">จ่ายคืนนอกระบบ {money(p.paidOutside)} บาท</div>}
                        </div>
                        <div className="min-w-[280px]">
                          <div className="font-semibold text-brand-navy mb-1">ประวัติ</div>
                          {(p.history || []).slice().reverse().map((h: any, i: number) => (
                            <div key={i} className="text-natural-muted py-0.5">{String(h.at).slice(0, 16).replace('T', ' ')} · {h.by} · <span className="text-brand-navy">{h.action}</span>{h.detail ? ` — ${h.detail}` : ''}</div>
                          ))}
                        </div>
                      </div>
                    </td></tr>}
                  </Fragment>
                ); })}
              </tbody>
            </table>
          </div>
        )}
      </>)}
    </Section>
  );
}

function FuelDeductionTab({ db, cycle, api, branchId, reload, showToast, isAdminHQ = false }: any) {
  const cats: MoneyCategory[] = db.moneyCategories || [];
  const incomeCats = cats.filter((c) => c.kind === 'income' && c.status === 'active');
  // รถของ "สาขานี้" เท่านั้น — ใช้เป็นตัวเลือกในช่องทะเบียน (ไม่ให้พิมพ์เอง)
  //
  // ทำไมต้องเป็น dropdown ไม่ใช่ช่องพิมพ์ + datalist:
  //   datalist แค่ "แนะนำ" แต่พิมพ์อะไรก็ได้ -> คนพิมพ์เลขท้ายอย่างเดียว ("1349" แทน "ผต-1349")
  //   ผลคือ summarizeByVehicle มองเป็นรถคนละคัน -> แตกเป็นแถวแยกในรายงานต่อทะเบียน
  //   เคสจริง 4 ก.ย.69 (สาย3 งวด ส.ค.16-31): 3 รายการ "1349"/"4375"/"6698"
  //   กลายเป็น 3 แถวผี รายได้ 0 ไม่มีคนขับ และหัก 1% ถูกคิดแยกจากรถคันจริง
  //   เลือกจากรายการ = พิมพ์ผิดไม่ได้เลย = แก้ที่ต้นเหตุ ไม่ใช่ตามแก้ทีหลัง
  const branchVehicles = (db.vehicles as Vehicle[])
    .filter((v) => v.branchId === branchId && v.status === 'active')
    .sort((a, b) => a.plateNo.localeCompare(b.plateNo, 'th'));
  const dedCats = cats.filter((c) => c.kind === 'deduction' && c.status === 'active');

  const fuel = db.fuelEntries.filter((f: FuelEntry) => cycle && f.cycleId === cycle.id);
  const allDed = db.deductions.filter((d: DeductionEntry) => cycle && d.cycleId === cycle.id);
  const ded = allDed.filter((d: DeductionEntry) => d.kind === 'deduction');
  const incomes = allDed.filter((d: DeductionEntry) => d.kind === 'income');

  const [fForm, setFForm] = useState({ plateNo: '', refNo: '', date: cycle?.startDate || '', amount: 0 });
  const [dForm, setDForm] = useState({ plateNo: '', categoryId: '', amount: 0, docNo: '' });
  const [bForm, setBForm] = useState({ plateNo: '', categoryId: '', amount: 0, docNo: '', imageFile: '' });

  // 🔄 สลับสาขา -> ล้างช่องทะเบียนทั้ง 3 ฟอร์ม (Codex P2)
  //
  // component นี้ไม่ remount ตอนเปลี่ยนสาขา (ไม่มี key) ค่าใน state จึงค้างอยู่
  // พอ <select> กรองเหลือแต่รถของสาขาใหม่ ค่าเก่าจะ "มองไม่เห็นบนหน้าจอ แต่ยังส่งได้"
  //   -> กดเพิ่ม = บันทึกทะเบียนของสาขาเก่า + branchId ของสาขาใหม่ = เงินไปผิดสาขา
  // (ก่อนเปลี่ยนเป็น select ไม่มีปัญหานี้ เพราะ datalist แสดงรถทุกสาขา)
  //
  // ล้างเฉพาะ "ทะเบียน" ไม่ล้างจำนวนเงิน/วันที่/เลขใบ — ไม่งั้นพิมพ์ค้างไว้แล้วหายหมด
  // กระทบเฉพาะ HQ/admin ที่สลับสาขาได้ (สาขาปกติ branchId ล็อกตามบัญชี)
  useEffect(() => {
    setFForm((f) => (f.plateNo ? { ...f, plateNo: '' } : f));
    setDForm((f) => (f.plateNo ? { ...f, plateNo: '' } : f));
    setBForm((f) => (f.plateNo ? { ...f, plateNo: '' } : f));
  }, [branchId]);
  const [imgBusy, setImgBusy] = useState(false);
  // แนบรูป: ย่อในเบราว์เซอร์ -> อัปโหลดขึ้น NAS -> เก็บชื่อไฟล์ใน bForm
  const onPickIncomeImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; if (!f) return;
    setImgBusy(true);
    try {
      const dataUrl = await resizeImageToDataUrl(f);
      const r = await api('/api/upload-image', 'POST', { imageBase64: dataUrl });
      setBForm((b) => ({ ...b, imageFile: r.filename }));
      showToast('success', 'แนบรูปแล้ว');
    } catch { showToast('error', 'อัปโหลดรูปไม่สำเร็จ'); }
    finally { setImgBusy(false); e.target.value = ''; }
  };
  const fuelFileRef = useRef<HTMLInputElement>(null);
  const [impFuel, setImpFuel] = useState(false);
  const [fPlate, setFPlate] = useState('');
  // ---- จิ้มใบ Caltex (เจ้าของเคาะ 23 ก.ย.69): ระบบเสนอใบเติมจริงของวัน/ยอดนั้น ไม่ต้องพิมพ์เลข ----
  type CxCand = { txnKey: string; refNo: string; station: string; at: string; amount: number; cardLast6: string; plate: string; sameDay: boolean; linkedTo: string };
  const [cxList, setCxList] = useState<CxCand[] | null>(null);   // null = ยังไม่ค้น
  const [cxBusy, setCxBusy] = useState(false);
  const [cxPick, setCxPick] = useState<CxCand | null>(null);
  const [cxOff, setCxOff] = useState('');                          // ข้อความเมื่อระบบยังไม่ได้ตั้งค่า (503)
  const findCaltex = async () => {
    if (!fForm.date || !fForm.amount) return showToast('warning', 'ใส่วันที่และจำนวนเงินก่อน แล้วค่อยค้นใบ Caltex');
    setCxBusy(true); setCxPick(null);
    try {
      const list = await api(`/api/fuel/caltex-candidates?date=${fForm.date}&amount=${fForm.amount}`, 'GET');
      setCxList(list); setCxOff('');
      if (!list.length) showToast('info', `ไม่พบใบ Caltex ยอด ${money(fForm.amount)} บาท วันที่ ${fForm.date} (±1 วัน) — อาจไม่ได้เติมผ่านบัตร หรือข้อมูลยังไม่เข้า NAS`);
    } catch (e: any) {
      setCxList(null);
      // 503 = ยังไม่ตั้ง token ⇒ ซ่อนฟีเจอร์ ไม่ใช่ error ของคนใช้
      if (/KPI_FUEL_LINK_TOKEN/.test(e.message)) setCxOff(e.message); else showToast('error', e.message);
    } finally { setCxBusy(false); }
  };
  const cxLabel = (c: CxCand) => `${c.at.slice(11, 16)} น. · ${c.station} · ${money(c.amount)} บาท · ${c.plate ? `บัตรของ ${c.plate}` : `บัตร …${c.cardLast6}`}`;
  // สัญญาณรูดบัตรผิด: บัตรที่รูดผูกกับรถอีกคัน (ไม่ใช่ VIP ประจำปั๊ม และไม่ใช่คันที่กำลังหัก)
  const cxMismatch = (c: CxCand | null) => !!c && !!c.plate && !/^VIP/i.test(c.plate) && normPlate(c.plate) !== normPlate(fForm.plateNo || '');

  if (!cycle) return <EmptyHint text="กรุณาเลือกรอบก่อน" />;
  if (!branchId) return <EmptyHint text={ALL_BRANCH_HINT} />;

  const branchName = (db.branches as Branch[]).find((b) => b.id === branchId)?.name || '';
  // ด่านที่ 2: ทะเบียนต้องเป็นรถของสาขานี้จริง — กันค่าค้างจากสาขาเก่าหลุดไปบันทึก
  // (useEffect ล้างให้แล้ว แต่ด่านนี้กันกรณีที่ state ถูกตั้งจากทางอื่น)
  const plateOk = (p: string) => !!p && branchVehicles.some((v) => v.plateNo === p);
  const WRONG_BRANCH = 'ทะเบียนนี้ไม่ใช่รถของสาขาที่เลือกอยู่ — กรุณาเลือกทะเบียนใหม่';

  const addFuel = async () => {
    if (!fForm.plateNo || !fForm.amount) return showToast('warning', 'กรอกทะเบียนและจำนวนเงิน');
    if (!plateOk(fForm.plateNo)) return showToast('warning', WRONG_BRANCH);
    // เตือนถ้าวันที่ไม่อยู่ในรอบที่เลือก — ค่าน้ำมันจะถูกใส่ "รอบที่เลือก" ไม่ใช่รอบตามวันที่ (กันเผลอบันทึกผิดรอบ)
    if (fForm.date && cycle.startDate && cycle.endDate && (fForm.date < cycle.startDate || fForm.date > cycle.endDate)) {
      const correct = (db.cycles as BillingCycle[]).find((c) => c.startDate && c.endDate && fForm.date >= c.startDate && fForm.date <= c.endDate);
      const hint = correct ? `<br><br>💡 วันที่นี้ตรงกับรอบ "<b>${correct.name}</b>" — แนะนำให้สลับไปเลือกรอบนั้นก่อนเพิ่ม` : '';
      const ok = await confirmAction({
        title: '⚠️ วันที่ไม่ตรงกับรอบที่เลือก',
        html: `วันที่ <b>${fForm.date}</b> ไม่อยู่ในรอบ "<b>${cycle.name}</b>" (${cycle.startDate} ถึง ${cycle.endDate})<br><br>ถ้าเพิ่มต่อ ค่าน้ำมันนี้จะถูกบันทึกในรอบ "<b>${cycle.name}</b>"${hint}`,
        confirmText: 'เพิ่มต่อ', danger: true,
      });
      if (!ok) return;
    }
    // server ปฏิเสธ (เช่น เลขใบสั่งเติมซ้ำ 409) ต้องบอกคนกด — เดิมเงียบ ปุ่มเหมือนไม่ทำงาน
    // (เคสจริง 19 ก.ย.69 กำแพงเพชร: 46737 ถูกใช้กับ บว-1406 ไปแล้ว ทีมกดเพิ่ม บว-9334 ไม่ได้และไม่รู้ว่าทำไม)
    // server บอกเองว่าเลขนั้นใช้กับรถคันไหน/วันไหน/งวดไหน (client เห็นแค่งวดที่เลือก หาข้ามงวดเองไม่ได้)
    // ใบ Caltex ที่จิ้มไว้ต้องยอดตรงกับที่กรอก (กันเปลี่ยนยอดหลังจิ้มแล้วลืมค้นใหม่)
    if (cxPick && Math.abs(cxPick.amount - fForm.amount) > 1) return showToast('warning', `ใบ Caltex ที่จิ้มไว้ยอด ${money(cxPick.amount)} บาท ไม่ตรงกับที่กรอก ${money(fForm.amount)} — กดค้นใบ Caltex ใหม่`);
    const cx = cxPick ? { caltexTxnKey: cxPick.txnKey, caltexRefNo: cxPick.refNo, caltexCard: cxPick.cardLast6, caltexPlate: cxPick.plate, caltexStation: cxPick.station, caltexAt: cxPick.at, caltexAmount: cxPick.amount } : {};
    try {
      await api('/api/fuel', 'POST', { ...fForm, ...cx, cycleId: cycle.id, branchId });
    } catch (e: any) {
      return showToast('error', e.message);
    }
    showToast('success', cxPick ? `เพิ่มค่าน้ำมันแล้ว · ผูกใบ Caltex ${cxPick.refNo}` : 'เพิ่มค่าน้ำมันแล้ว');
    setFForm({ plateNo: '', refNo: '', date: cycle.startDate, amount: 0 }); setCxPick(null); setCxList(null); reload();
  };
  const dlFuelTemplate = () => {
    const vs = (db.vehicles as Vehicle[]).filter((v) => v.status === 'active').map((v) => ({ plateNo: v.plateNo, driverName: v.driverName }));
    downloadFuelTemplate(branchName, vs);
  };
  const onImportFuel = async (files: FileList) => {
    const file = files[0];
    if (!file) return;
    if (!/\.xlsx?$/i.test(file.name)) return showToast('error', 'รองรับเฉพาะไฟล์ Excel (.xls/.xlsx)');
    const b64 = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve((r.result as string).split(',')[1]); r.readAsDataURL(file); });
    setImpFuel(true);
    try {
      const res = await api('/api/import-fuel', 'POST', { branchId, fileBase64: b64 });
      showToast(res.created ? 'success' : 'warning', `นำเข้าค่าน้ำมัน — บันทึก ${res.created} รายการ`);
      // รายงานแบบมีสี/ระดับ (server ใหม่ส่ง report) — ถ้าไม่มี (server เก่า) ใช้ข้อความล้วนแบบเดิม
      if (res.report?.length) reportBox('สรุปการนำเข้าค่าน้ำมัน', res.report);
      else if (res.summary?.length) alertBox('สรุปการนำเข้าค่าน้ำมัน', res.summary.join('\n'));
      reload();
    } catch (e: any) { showToast('error', e.message); }
    finally { setImpFuel(false); if (fuelFileRef.current) fuelFileRef.current.value = ''; }
  };
  const addEntry = async (plateNo: string, categoryId: string, amount: number, kind: 'income' | 'deduction', docNo: string, reset: () => void, imageFile?: string) => {
    const cat = cats.find((c) => c.id === categoryId) || (kind === 'income' ? incomeCats[0] : dedCats[0]);
    if (!plateNo || !amount || !cat) return showToast('warning', 'กรอกทะเบียน/จำนวนเงิน และเลือกประเภท');
    if (!plateOk(plateNo)) return showToast('warning', WRONG_BRANCH);
    // ล้าง docNo: ตัดอักขระแปลกปลอม (ไทยหลง/เว้นวรรค) + ตัวใหญ่ ให้ตรงกับใบกระจาย
    const cleanDoc = docNo.replace(/[^A-Za-z0-9/-]/g, '').toUpperCase().trim();
    await api('/api/deductions', 'POST', { plateNo, categoryId: cat.id, kind, label: cat.name, amount, docNo: cleanDoc, cycleId: cycle.id, branchId, imageFile: imageFile || undefined });
    reset(); reload();
  };

  // กรองรายทะเบียน (ใช้ร่วมทั้ง 3 ตาราง)
  const allPlates: string[] = [...new Set([...fuel, ...incomes, ...ded].map((x: any) => x.plateNo).filter(Boolean) as string[])].sort();
  const byPlate = (list: any[]): any[] => fPlate ? list.filter((x) => normPlate(x.plateNo) === normPlate(fPlate)) : list;
  // ค่าน้ำมัน: เรียงตามวันที่ (เก่า -> ใหม่) ให้ดูง่าย
  const fuelF = [...byPlate(fuel)].sort((a: FuelEntry, b: FuelEntry) => (a.date || '').localeCompare(b.date || ''));
  const incomesF = byPlate(incomes), dedF = byPlate(ded);
  const fuelSum = fuelF.reduce((s: number, f: FuelEntry) => s + f.amount, 0);

  return (
    <div className="flex flex-col gap-4">
      {/* ตัวกรองรายทะเบียน (ใช้ร่วมทุกตาราง) */}
      <div className="bg-white rounded-2xl border border-natural-border p-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold text-brand-navy flex items-center gap-1"><Filter className="w-4 h-4" />กรองทะเบียน:</span>
        <select aria-label="กรองทะเบียนรถ" value={fPlate} onChange={(e) => setFPlate(e.target.value)} className="border border-natural-border rounded-full px-3 py-1.5 text-sm font-semibold text-brand-navy">
          <option value="">🚚 ทุกทะเบียน ({allPlates.length})</option>
          {allPlates.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        {fPlate && <>
          <span className="text-natural-muted">ค่าน้ำมัน {fuelF.length} รายการ · รวม ฿{money(fuelSum)}</span>
          <button type="button" onClick={() => setFPlate('')} className="text-xs text-natural-muted hover:text-rose-600 font-semibold underline ml-auto">ล้างตัวกรอง</button>
        </>}
      </div>

      {/* สัญญาผ่อนหัก — admin/HQ เท่านั้น (สาขาเห็นแค่แถวหักในตาราง "รายการหัก" ด้านล่าง) */}
      {isAdminHQ && <LoanPlanPanel db={db} cycle={cycle} api={api} branchId={branchId} reload={reload} showToast={showToast} />}

    <div className="grid md:grid-cols-2 gap-5">
      <Section title="ค่าน้ำมัน (แยกตามทะเบียน)" icon={Fuel}>
        {/* นำเข้า/เทมเพลตค่าน้ำมันจาก Excel */}
        <div className="flex flex-wrap items-center gap-2 mb-3 bg-emerald-50 border border-emerald-200 rounded-xl p-2">
          <span className="text-xs font-semibold text-emerald-800">📥 นำเข้า Excel:</span>
          <button type="button" onClick={dlFuelTemplate} className="bg-white border border-emerald-400 text-emerald-700 rounded-lg px-2.5 py-1 text-xs font-semibold flex items-center gap-1"><FileSpreadsheet className="w-3.5 h-3.5" />เทมเพลต (แยก sheet ต่อทะเบียน)</button>
          <input ref={fuelFileRef} type="file" aria-label="นำเข้าค่าน้ำมัน Excel" accept=".xls,.xlsx" className="hidden" onChange={(e) => e.target.files && onImportFuel(e.target.files)} />
          <button type="button" disabled={impFuel} onClick={() => fuelFileRef.current?.click()} className="bg-emerald-600 disabled:bg-natural-muted text-white rounded-lg px-2.5 py-1 text-xs font-semibold flex items-center gap-1"><UploadCloud className="w-3.5 h-3.5" />{impFuel ? 'กำลังนำเข้า...' : 'นำเข้าค่าน้ำมัน'}</button>
        </div>
        <div className="flex flex-wrap gap-2 mb-3">
          <select aria-label="ทะเบียนรถ" value={fForm.plateNo} onChange={(e) => setFForm({ ...fForm, plateNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-40">
            <option value="">— เลือกทะเบียน —</option>
            {branchVehicles.map((v) => <option key={v.id} value={v.plateNo}>{v.plateNo}{v.driverName ? ` · ${v.driverName}` : ''}</option>)}
          </select>
          <input aria-label="เลขใบสั่งเติม" placeholder="เลขใบสั่งเติม" value={fForm.refNo} onChange={(e) => setFForm({ ...fForm, refNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-32" />
          {/* เปลี่ยนวันที่/ยอด = ใบ Caltex ที่ค้น/จิ้มไว้ใช้ไม่ได้แล้ว ต้องล้าง (Codex P2: ไม่งั้นบันทึกใบของวันเก่าติดไปกับวันใหม่) */}
          <input type="date" aria-label="วันที่เติมน้ำมัน" value={fForm.date} onChange={(e) => { setFForm({ ...fForm, date: e.target.value }); setCxPick(null); setCxList(null); }} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm" />
          <input type="number" aria-label="จำนวนเงินค่าน้ำมัน" placeholder="จำนวนเงิน" value={fForm.amount || ''} onChange={(e) => { setFForm({ ...fForm, amount: +e.target.value }); setCxPick(null); setCxList(null); }} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-28" />
          {!cxOff ? (
            <button type="button" onClick={findCaltex} disabled={cxBusy} title="ดึงใบเติมจริงจากบัตร Caltex ของวัน/ยอดนี้มาให้เลือก — ไม่ต้องพิมพ์เลขอ้างอิง"
              className="bg-white border border-sky-400 text-sky-700 disabled:opacity-50 rounded-lg px-2.5 py-1.5 text-sm font-semibold">
              {cxBusy ? 'กำลังค้น…' : '🔍 ค้นใบ Caltex'}
            </button>
          ) : (
            // ⚠️ ห้ามหายเงียบ (CFC เจอ 23 ก.ย.69: กดแล้วปุ่มหายไปเฉยๆ ไม่รู้ว่าทำไม) — บอกเหตุผลตรงที่ปุ่มเคยอยู่
            <span className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1 max-w-md" title={cxOff}>
              ⚠️ ค้นใบ Caltex ยังใช้ไม่ได้: {cxOff}
            </span>
          )}
          <button onClick={addFuel} className="bg-brand-red text-white rounded-lg px-3 text-sm font-semibold">เพิ่ม</button>
        </div>
        {/* รายการใบ Caltex ให้จิ้ม — โชว์หลังกดค้น · จิ้มแล้วขึ้นสรุป + เตือนทันทีถ้าบัตรเป็นของรถอีกคัน */}
        {cxList && !cxPick && (
          <div className="mb-3 border border-sky-200 bg-sky-50 rounded-xl p-2 text-sm">
            <div className="flex items-center justify-between mb-1">
              <span className="font-semibold text-sky-900">ใบ Caltex ยอด {money(fForm.amount)} บาท วันที่ {fForm.date} (±1 วัน) — {cxList.length} ใบ</span>
              <button type="button" onClick={() => setCxList(null)} className="text-xs text-natural-muted underline">ปิด</button>
            </div>
            {cxList.length === 0 && <div className="text-natural-muted text-xs">ไม่พบ — บันทึกแบบไม่ผูกได้ตามปกติ</div>}
            <div className="flex flex-col gap-1 max-h-48 overflow-auto">
              {cxList.map((c) => (
                <button key={c.txnKey} type="button" disabled={!!c.linkedTo} onClick={() => setCxPick(c)}
                  className={`text-left rounded-lg px-2 py-1 border ${c.linkedTo ? 'border-natural-border bg-natural-bg text-natural-muted cursor-not-allowed' : c.sameDay ? 'border-sky-300 bg-white hover:bg-sky-100' : 'border-amber-300 bg-amber-50 hover:bg-amber-100'}`}>
                  <span className="font-mono text-xs mr-2">ref {c.refNo}</span>
                  {!c.sameDay && <span className="text-xs text-amber-800 mr-1">[{c.at.slice(0, 10)}]</span>}
                  {cxLabel(c)}
                  {c.linkedTo && <span className="text-xs ml-2">— ผูกแล้วกับ {c.linkedTo}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
        {cxPick && (
          <div className={`mb-3 rounded-xl p-2 text-sm border ${cxMismatch(cxPick) ? 'border-rose-300 bg-rose-50' : 'border-emerald-300 bg-emerald-50'}`}>
            <div className="flex items-center justify-between">
              <span><b>ผูกใบ Caltex ref {cxPick.refNo}</b> · {cxLabel(cxPick)}</span>
              <button type="button" onClick={() => setCxPick(null)} className="text-xs text-natural-muted underline">เอาออก</button>
            </div>
            {cxMismatch(cxPick) && (
              <div className="text-rose-800 text-xs mt-1">
                🚩 บัตรที่รูดเป็นของ <b>{cxPick.plate}</b> แต่กำลังหักจาก <b>{fForm.plateNo}</b> — ถ้าถูกต้องให้บันทึกได้ (ระบบจะจำไว้ว่ารูดบัตรผิดคัน) ถ้าไม่ใช่ให้กด "เอาออก" แล้วเลือกใบอื่น
              </div>
            )}
          </div>
        )}
        <SimpleTable rows={fuelF.map((f: FuelEntry) => [f.plateNo, f.refNo, f.date, money(f.amount), f.caltexRefNo ? `${f.caltexRefNo}${f.caltexPlate && !/^VIP/i.test(f.caltexPlate) && normPlate(f.caltexPlate) !== normPlate(f.plateNo) ? ` 🚩${f.caltexPlate}` : ''}` : '—'])} cols={['ทะเบียน', 'ใบสั่งเติม', 'วันที่', 'จำนวน', 'ใบ Caltex']}
          footer={[`รวม ${fuelF.length} รายการ`, '', '', `฿${money(fuelSum)}`, '']}
          onDelete={async (i: number) => { await api(`/api/fuel/${fuelF[i].id}`, 'DELETE'); reload(); }} />
      </Section>

      {/* รายได้เพิ่ม (income) — dropdown ดึงจาก Master ประเภท */}
      <Section title="รายได้เพิ่ม (+)" icon={Plus}>
        <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2 py-1 mb-3">เงินที่บวกรวมกับค่าเที่ยววิ่ง เช่น ค่าอัพเดทบิล</p>
        <div className="flex flex-wrap gap-2 mb-3">
          <select aria-label="ทะเบียนรถ" value={bForm.plateNo} onChange={(e) => setBForm({ ...bForm, plateNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-40">
            <option value="">— เลือกทะเบียน —</option>
            {branchVehicles.map((v) => <option key={v.id} value={v.plateNo}>{v.plateNo}{v.driverName ? ` · ${v.driverName}` : ''}</option>)}
          </select>
          <select aria-label="ประเภทรายได้เพิ่ม" value={bForm.categoryId} onChange={(e) => setBForm({ ...bForm, categoryId: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm">
            {incomeCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <input type="number" aria-label="จำนวนเงินรายได้เพิ่ม" placeholder="จำนวนเงิน" value={bForm.amount || ''} onChange={(e) => setBForm({ ...bForm, amount: +e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-28" />
          <input aria-label="ใบกระจายเลขที่" placeholder="ใบกระจายเลขที่" value={bForm.docNo} onChange={(e) => setBForm({ ...bForm, docNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-36" />
          <label className={`border rounded-lg px-2 py-1.5 text-sm cursor-pointer flex items-center gap-1 whitespace-nowrap ${bForm.imageFile ? 'bg-emerald-50 border-emerald-400 text-emerald-700' : 'border-natural-border text-natural-muted'}`} title="แนบรูป (ย่อขนาดอัตโนมัติ)">
            📷 {imgBusy ? 'กำลังอัป...' : (bForm.imageFile ? 'เปลี่ยนรูป' : 'แนบรูป')}
            <input type="file" accept="image/*" aria-label="แนบรูปรายได้เพิ่ม" className="hidden" onChange={onPickIncomeImage} />
          </label>
          {bForm.imageFile && <a href={imgUrl(bForm.imageFile)} target="_blank" rel="noreferrer"><img src={imgUrl(bForm.imageFile)} alt="แนบ" className="w-8 h-8 object-cover rounded border" /></a>}
          <button onClick={() => addEntry(bForm.plateNo, bForm.categoryId, bForm.amount, 'income', bForm.docNo, () => setBForm({ plateNo: '', categoryId: '', amount: 0, docNo: '', imageFile: '' }), bForm.imageFile)} className="bg-emerald-600 text-white rounded-lg px-3 text-sm font-semibold">เพิ่ม</button>
        </div>
        <SimpleTable rows={incomesF.map((d: DeductionEntry) => [d.plateNo, d.label, d.docNo || '-', `+${money(d.amount)}`, d.imageFile ? <a href={imgUrl(d.imageFile)} target="_blank" rel="noreferrer"><img src={imgUrl(d.imageFile)} alt="รูป" className="w-9 h-9 object-cover rounded border" /></a> : '—'])} cols={['ทะเบียน', 'รายการ', 'ใบกระจาย', 'จำนวนเพิ่ม', 'รูป']}
          onDelete={async (i: number) => { await api(`/api/deductions/${incomesF[i].id}`, 'DELETE'); reload(); }} />
      </Section>

      {/* รายการหัก (deduction) */}
      <Section title="รายการหัก (−)" icon={Receipt}>
        <div className="flex flex-wrap gap-2 mb-3">
          <select aria-label="ทะเบียนรถ" value={dForm.plateNo} onChange={(e) => setDForm({ ...dForm, plateNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-40">
            <option value="">— เลือกทะเบียน —</option>
            {branchVehicles.map((v) => <option key={v.id} value={v.plateNo}>{v.plateNo}{v.driverName ? ` · ${v.driverName}` : ''}</option>)}
          </select>
          <select aria-label="ประเภทรายการหัก" value={dForm.categoryId} onChange={(e) => setDForm({ ...dForm, categoryId: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm">
            {dedCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <input type="number" aria-label="จำนวนเงินรายการหัก" placeholder="จำนวนเงิน" value={dForm.amount || ''} onChange={(e) => setDForm({ ...dForm, amount: +e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-28" />
          <input aria-label="ใบกระจายเลขที่" placeholder="ใบกระจายเลขที่" value={dForm.docNo} onChange={(e) => setDForm({ ...dForm, docNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-36" />
          <button onClick={() => addEntry(dForm.plateNo, dForm.categoryId, dForm.amount, 'deduction', dForm.docNo, () => setDForm({ plateNo: '', categoryId: '', amount: 0, docNo: '' }))} className="bg-brand-red text-white rounded-lg px-3 text-sm font-semibold">เพิ่ม</button>
        </div>
        {/* แถวจากสัญญาผ่อนหัก: บอกให้รู้ว่าเป็นอัตโนมัติ + งวดที่เท่าไร (ลบตรงนี้ไม่ได้ server ตอบ 409 พร้อมเหตุผล) */}
        <SimpleTable rows={dedF.map((d: DeductionEntry) => [d.plateNo,
          // "ยืมเงิน 🔁 งวด 1/4 · เปลี่ยนยาง" — เหตุผลที่ยืมมาจากหมายเหตุสัญญา (ต่อท้าย note หลัง " — ")
          d.planId ? <span title={d.note || ''}>{d.label} <span className={`text-[10px] font-semibold ${d.skipped ? 'text-amber-700' : 'text-brand-navy'}`}>🔁 {d.skipped ? 'พักงวดนี้' : ((d.note || '').match(/งวด\s*\d+\/\d+/) || [''])[0]}{(d.note || '').includes(' — ') ? ` · ${(d.note || '').split(' — ').slice(1).join(' — ')}` : ''}</span></span> : d.label,
          d.docNo || '-', money(d.amount)])} cols={['ทะเบียน', 'รายการ', 'ใบกระจาย', 'จำนวน']}
          onDelete={async (i: number) => { try { await api(`/api/deductions/${dedF[i].id}`, 'DELETE'); reload(); } catch (e: any) { showToast('error', e.message); } }} />
      </Section>

      {/* จัดการประเภท — เพิ่มชื่อใน dropdown ได้เองโดยไม่ต้องแก้โค้ด */}
      <CategoryManager cats={cats} api={api} branchId={branchId} reload={reload} showToast={showToast} />

      {/* datalist "plates" ถูกเลิกใช้แล้ว — ทั้ง 3 ฟอร์ม (น้ำมัน/รายได้เพิ่ม/รายการหัก)
          เปลี่ยนเป็น <select> ที่มีแต่รถของสาขานี้ เพื่อกันพิมพ์ทะเบียนผิด (ดู branchVehicles) */}
    </div>
    </div>
  );
}

// จัดการ Master ประเภทรายได้เพิ่ม / รายการหัก (เติม dropdown)
function CategoryManager({ cats, api, branchId, reload, showToast }: any) {
  const [form, setForm] = useState<{ name: string; kind: 'income' | 'deduction' }>({ name: '', kind: 'deduction' });
  const add = async () => {
    if (!form.name.trim()) return showToast('warning', 'กรอกชื่อประเภท');
    await api('/api/money-categories', 'POST', { name: form.name.trim(), kind: form.kind, status: 'active', builtin: false, branchId });
    setForm({ name: '', kind: 'deduction' }); reload(); showToast('success', 'เพิ่มประเภทแล้ว — ใช้ใน dropdown ได้เลย');
  };
  const del = async (c: MoneyCategory) => {
    if (c.builtin) return showToast('warning', 'ประเภทของระบบ ลบไม่ได้ (ปิดใช้งานแทนได้)');
    await api(`/api/money-categories/${c.id}`, 'DELETE'); reload();
  };
  return (
    <Section title="จัดการประเภท (รายได้เพิ่ม / รายการหัก)" icon={Tag}>
      <p className="text-xs text-natural-muted mb-3">เพิ่มประเภทใหม่ที่นี่ แล้วชื่อจะไปโผล่ใน dropdown ของ "รายได้เพิ่ม" หรือ "รายการหัก" อัตโนมัติ</p>
      <div className="flex flex-wrap gap-2 mb-3">
        <input aria-label="ชื่อประเภท" placeholder="ชื่อประเภท เช่น ค่าปรับ" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-40" />
        <select aria-label="ทิศทาง" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as any })} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm">
          <option value="deduction">รายการหัก (−)</option>
          <option value="income">รายได้เพิ่ม (+)</option>
        </select>
        <button onClick={add} className="bg-brand-red text-white rounded-lg px-3 text-sm font-semibold">เพิ่มประเภท</button>
      </div>
      <SimpleTable cols={['ชื่อประเภท', 'ทิศทาง', 'ระบบ']}
        rows={cats.map((c: MoneyCategory) => [c.name, c.kind === 'income' ? 'รายได้เพิ่ม (+)' : 'หักออก (−)', c.builtin ? '✓' : ''])}
        onDelete={async (i: number) => { await del(cats[i]); }} />
    </Section>
  );
}

// ===========================================================================
// Tab: Dashboard (สรุปรับสุทธิต่อทะเบียน)
// ===========================================================================
function DashboardTab({ db, cycle, branchId, isHQ }: any) {
  if (!cycle) return <EmptyHint text="กรุณาเลือกรอบก่อน" />;

  // โหมด HQ ภาพรวมทุกสาขา (เลือก "ทุกสาขา")
  if (isHQ && !branchId) return <HQDashboard db={db} cycle={cycle} />;

  const sums = summarizeByVehicle(cycle.id, db.tripDocuments, db.fuelEntries, db.deductions, db.vehicles);
  const g = sums.reduce((a, s) => ({ trip: a.trip + s.totalTripAmount, fuel: a.fuel + s.fuelTotal, net: a.net + s.netReceive }), { trip: 0, fuel: 0, net: 0 });

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-4">
        <Stat label="รายได้ค่าเที่ยวรวม" value={`฿${money(g.trip)}`} />
        <Stat label="ค่าน้ำมันรวม" value={`฿${money(g.fuel)}`} />
        <Stat label="รับสุทธิรวม" value={`฿${money(g.net)}`} highlight />
      </div>
      <div className="bg-white rounded-2xl border border-natural-border overflow-x-auto">
        <table className="w-full text-xs min-w-[800px]">
          <thead className="bg-brand-navy text-white"><tr>
            {['ทะเบียน', 'คนขับ', 'รายได้', 'หัก 1%', 'ค่าน้ำมัน', '+ รายได้เพิ่ม', 'รวมรายการหัก', 'รับสุทธิ'].map((h) => <th key={h} className={`p-2 font-semibold ${h === 'ทะเบียน' || h === 'คนขับ' ? 'text-left' : 'text-right'}`}>{h}</th>)}
          </tr></thead>
          <tbody>
            {sums.map((s, i) => (
              <tr key={s.plateNo} className={i % 2 ? 'bg-[#F9FAFC]' : ''}>
                <td className="p-2 font-semibold">{s.plateNo}</td>
                <td className="p-2">{s.driverName}</td>
                <td className="p-2 text-right">{money(s.totalTripAmount)}</td>
                <td className="p-2 text-right text-rose-700">{money(s.deduction1Percent)}</td>
                <td className="p-2 text-right text-rose-700">{money(s.fuelTotal)}</td>
                <td className="p-2 text-right text-emerald-700">{money(s.incomeAdd)}</td>
                <td className="p-2 text-right text-rose-700">{money(s.deductionTotal)}</td>
                <td className="p-2 text-right font-bold text-[#C00000]">{money(s.netReceive)}</td>
              </tr>
            ))}
            {sums.length === 0 && <tr><td colSpan={8} className="p-6 text-center text-natural-muted">ยังไม่มีข้อมูล</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ===========================================================================
// Dashboard รวมทุกสาขา (HQ) — เทียบยอดระหว่างสาขา
// ===========================================================================
function HQDashboard({ db, cycle }: any) {
  const branches = (db.branches as Branch[]).filter((b) => !b.isHQ && b.status === 'active');
  const rows = branches.map((b) => {
    const trips = db.tripDocuments.filter((t: TripDocument) => t.cycleId === cycle.id && t.branchId === b.id);
    const sums = summarizeByVehicle(
      cycle.id,
      db.tripDocuments.filter((t: TripDocument) => t.branchId === b.id),
      db.fuelEntries.filter((f: FuelEntry) => f.branchId === b.id),
      db.deductions.filter((d: DeductionEntry) => d.branchId === b.id),
      db.vehicles.filter((v: Vehicle) => v.branchId === b.id),
    );
    return {
      branch: b,
      docs: trips.length,
      trucks: sums.length,
      trip: sums.reduce((a, s) => a + s.totalTripAmount, 0),
      fuel: sums.reduce((a, s) => a + s.fuelTotal, 0),
      income: sums.reduce((a, s) => a + s.incomeAdd, 0),
      deduct: sums.reduce((a, s) => a + s.deductionTotal + s.deduction1Percent, 0),
      net: sums.reduce((a, s) => a + s.netReceive, 0),
    };
  });
  const g = rows.reduce((a, r) => ({
    docs: a.docs + r.docs, trip: a.trip + r.trip, fuel: a.fuel + r.fuel, net: a.net + r.net,
  }), { docs: 0, trip: 0, fuel: 0, net: 0 });
  const maxTrip = Math.max(1, ...rows.map((r) => r.trip));

  return (
    <div className="flex flex-col gap-4">
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-2 text-sm font-semibold text-emerald-800 flex flex-wrap items-center gap-2">
        <Building2 className="w-4 h-4" /> ภาพรวมทุกสาขา · {cycle.name}
        <button type="button" onClick={() => exportBranchSummary(cycle.name, rows.map((r) => ({ branchName: r.branch.name, docs: r.docs, trucks: r.trucks, trip: r.trip, fuel: r.fuel, income: r.income, deduct: r.deduct, net: r.net })))}
          className="ml-auto bg-brand-red hover:bg-brand-red-hover text-white rounded-full px-3.5 py-1.5 text-xs font-bold flex items-center gap-1.5"><FileSpreadsheet className="w-3.5 h-3.5" />Export Excel</button>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Stat label="ใบกระจายรวม" value={`${g.docs}`} />
        <Stat label="ค่าเที่ยวรวมทุกสาขา" value={`฿${money(g.trip)}`} />
        <Stat label="ค่าน้ำมันรวม" value={`฿${money(g.fuel)}`} />
        <Stat label="รับสุทธิรวม" value={`฿${money(g.net)}`} highlight />
      </div>

      <div className="bg-white rounded-2xl border border-natural-border overflow-x-auto">
        <table className="w-full text-xs min-w-[760px]">
          <thead className="bg-brand-navy text-white"><tr>
            {['สาขา', 'ใบกระจาย', 'รถ', 'ค่าเที่ยว', 'ค่าน้ำมัน', '+รายได้เพิ่ม', 'รวมหัก', 'รับสุทธิ', 'สัดส่วน'].map((h) => <th key={h} className={`p-2 font-semibold ${h === 'สาขา' || h === 'สัดส่วน' ? 'text-left' : 'text-right'}`}>{h}</th>)}
          </tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.branch.id} className={i % 2 ? 'bg-[#F9FAFC]' : ''}>
                <td className="p-2 font-semibold text-brand-navy">{r.branch.name}</td>
                <td className="p-2 text-right">{r.docs}</td>
                <td className="p-2 text-right">{r.trucks}</td>
                <td className="p-2 text-right">{money(r.trip)}</td>
                <td className="p-2 text-right text-rose-700">{money(r.fuel)}</td>
                <td className="p-2 text-right text-emerald-700">{money(r.income)}</td>
                <td className="p-2 text-right text-rose-700">{money(r.deduct)}</td>
                <td className="p-2 text-right font-bold text-[#C00000]">{money(r.net)}</td>
                <td className="p-2 w-40">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 bg-natural-bg rounded-full h-2 overflow-hidden"><div className="bg-brand-navy h-2 rounded-full" style={{ width: `${maxTrip > 0 ? (r.trip / maxTrip) * 100 : 0}%` }} /></div>
                    <span className="text-[11px] font-bold text-brand-navy w-9 text-right">{g.trip > 0 ? Math.round((r.trip / g.trip) * 100) : 0}%</span>
                  </div>
                </td>
              </tr>
            ))}
            <tr className="border-t-2 border-brand-navy font-bold bg-[#FFF2CC]">
              <td className="p-2">รวมทุกสาขา</td>
              <td className="p-2 text-right">{g.docs}</td>
              <td className="p-2"></td>
              <td className="p-2 text-right">{money(g.trip)}</td>
              <td className="p-2 text-right">{money(g.fuel)}</td>
              <td className="p-2"></td>
              <td className="p-2"></td>
              <td className="p-2 text-right text-[#C00000]">{money(g.net)}</td>
              <td className="p-2 text-right text-[11px] font-bold text-brand-navy">100%</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-natural-muted">💡 "สัดส่วน" = ส่วนแบ่ง<b>ค่าเที่ยว</b>ของแต่ละสาขา (% ของค่าเที่ยวรวมทุกสาขา) · แถบยาว = สาขาที่ค่าเที่ยวมากสุด · เลือกสาขาที่มุมบนเพื่อดู/แก้ไขรายละเอียด</p>
    </div>
  );
}

// ===========================================================================
// Tab: วิเคราะห์รายได้ พขร (Driver KPI) — เฉพาะ HQ · มีรหัสเปิดแยก
// ===========================================================================
const KPI_PW = '2468';
const KPI_DEFAULT_ITEMS = [
  { label: 'เงินเดือน', amount: 15000 }, { label: 'ค่าผ่อนรถ', amount: 7000 },
  { label: 'ค่าเช่าบ้าน', amount: 2500 }, { label: 'ค่าดูแลครอบครัว', amount: 5000 },
];
const KPI_DEFAULT = { boxPerDay: 350, daysPerMonth: 25, items: KPI_DEFAULT_ITEMS, pw: KPI_PW };
function DriverKpiTab({ db, cycle }: any) {
  const [unlocked, setUnlocked] = useState(false);
  const [pwInput, setPwInput] = useState('');
  const [pwErr, setPwErr] = useState(false);
  const [cfg, setCfg] = useState<any>(() => {
    try {
      const s = JSON.parse(localStorage.getItem('kpiCfg') || '{}');
      const base: any = { ...KPI_DEFAULT, ...s };
      if (!Array.isArray(base.items)) {
        // migrate รูปแบบเก่า (salary/carPayment/rent/family) -> items[]
        base.items = (s.salary || s.carPayment || s.rent || s.family)
          ? [{ label: 'เงินเดือน', amount: s.salary || 0 }, { label: 'ค่าผ่อนรถ', amount: s.carPayment || 0 }, { label: 'ค่าเช่าบ้าน', amount: s.rent || 0 }, { label: 'ค่าดูแลครอบครัว', amount: s.family || 0 }]
          : KPI_DEFAULT_ITEMS.map((x) => ({ ...x }));
      }
      return base;
    } catch { return { ...KPI_DEFAULT, items: KPI_DEFAULT_ITEMS.map((x) => ({ ...x })) }; }
  });
  useEffect(() => { localStorage.setItem('kpiCfg', JSON.stringify(cfg)); }, [cfg]);
  const [openBranch, setOpenBranch] = useState<Record<string, boolean>>({});
  const [incomeMode, setIncomeMode] = useState<'net' | 'gross'>('net');

  if (!cycle) return <EmptyHint text="กรุณาเลือกรอบก่อน" />;

  if (!unlocked) {
    const tryUnlock = () => { if (pwInput === (cfg.pw || KPI_PW)) { setUnlocked(true); setPwErr(false); } else setPwErr(true); };
    return (
      <div className="max-w-sm mx-auto mt-10 bg-white rounded-2xl border border-natural-border shadow-lg p-8 flex flex-col items-center">
        <div className="w-14 h-14 bg-brand-red text-white rounded-2xl flex items-center justify-center mb-3"><Lock className="w-7 h-7" /></div>
        <h2 className="font-bold text-brand-navy">วิเคราะห์รายได้ พขร</h2>
        <p className="text-xs text-natural-muted mb-4">หน้านี้เป็นความลับ — ใส่รหัสเพื่อเปิด</p>
        <input type="password" value={pwInput} autoFocus onChange={(e) => { setPwInput(e.target.value); setPwErr(false); }}
          onKeyDown={(e) => e.key === 'Enter' && tryUnlock()} placeholder="รหัสผ่าน" aria-label="รหัสผ่าน"
          className={`w-full border rounded-lg px-3 py-2 text-sm mb-2 outline-none ${pwErr ? 'border-rose-400 bg-rose-50' : 'border-natural-border focus:border-brand-navy'}`} />
        {pwErr && <p className="text-xs text-rose-600 mb-2 self-start">รหัสไม่ถูกต้อง</p>}
        <button type="button" onClick={tryUnlock} className="w-full bg-brand-red text-white rounded-lg py-2.5 text-sm font-bold">เปิดดู</button>
      </div>
    );
  }

  const bx = (n: number) => Math.round(n).toLocaleString('th-TH');
  const items: { label: string; amount: number }[] = cfg.items || [];
  const setItem = (i: number, patch: any) => setCfg({ ...cfg, items: items.map((it, j) => (j === i ? { ...it, ...patch } : it)) });
  const addItem = () => setCfg({ ...cfg, items: [...items, { label: 'รายการใหม่', amount: 0 }] });
  const delItem = (i: number) => setCfg({ ...cfg, items: items.filter((_, j) => j !== i) });
  const boxesPerMonth = Math.max(1, cfg.boxPerDay * cfg.daysPerMonth);
  const totalExpense = items.reduce((a, it) => a + (+it.amount || 0), 0);
  const targetPerBox = totalExpense / boxesPerMonth;
  const targetPerCycle = totalExpense / 2;
  const targetBoxCycle = boxesPerMonth / 2;

  const branches = (db.branches as Branch[]).filter((b) => !b.isHQ && b.status === 'active');
  const drivers: any[] = [];
  const tripCountBy = new Map<string, number>();
  for (const b of branches) {
    const bTrips = db.tripDocuments.filter((t: TripDocument) => t.cycleId === cycle.id && t.branchId === b.id);
    if (!bTrips.length) continue;
    tripCountBy.set(b.name, bTrips.length);
    const sums = summarizeByVehicle(cycle.id,
      db.tripDocuments.filter((t: TripDocument) => t.branchId === b.id),
      db.fuelEntries.filter((f: FuelEntry) => f.branchId === b.id),
      db.deductions.filter((d: DeductionEntry) => d.branchId === b.id),
      db.vehicles.filter((v: Vehicle) => v.branchId === b.id));
    for (const s of sums) {
      const boxes = bTrips.filter((t: TripDocument) => normPlate(t.plateNo) === normPlate(s.plateNo)).reduce((a: number, t: TripDocument) => a + (t.totalQty || 0), 0);
      if (boxes <= 0 && s.totalTripAmount <= 0) continue;
      drivers.push({ plate: s.plateNo, driver: s.driverName, branch: b.name, boxes, net: s.netReceive, trip: s.totalTripAmount });
    }
  }
  drivers.sort((a, b) => b.net - a.net);

  const byBranch = new Map<string, { branch: string; boxes: number; trip: number; net: number; nDrivers: number; nHit: number }>();
  for (const d of drivers) {
    const g = byBranch.get(d.branch) || { branch: d.branch, boxes: 0, trip: 0, net: 0, nDrivers: 0, nHit: 0 };
    g.boxes += d.boxes; g.trip += d.trip; g.net += d.net; g.nDrivers++; if (d.boxes >= targetBoxCycle) g.nHit++;
    byBranch.set(d.branch, g);
  }
  const branchRows = [...byBranch.values()].map((g) => {
    const nTrips = tripCountBy.get(g.branch) || 0;
    const income = incomeMode === 'net' ? g.net : g.trip;
    return { ...g, nTrips, income, perBox: g.boxes > 0 ? income / g.boxes : 0, boxPerTrip: nTrips > 0 ? g.boxes / nTrips : 0, boxPerDriver: g.nDrivers > 0 ? g.boxes / g.nDrivers : 0, pctHit: g.nDrivers > 0 ? g.nHit / g.nDrivers * 100 : 0 };
  }).filter((g) => g.boxes > 0).sort((a, b) => a.perBox - b.perBox);

  // จัดกลุ่มคนรถตามสาขา (สำหรับตารางย่อ/ขยาย) เรียงตาม %ถึงเป้า มาก->น้อย
  const driverGroups = (() => {
    const m = new Map<string, { branch: string; list: any[]; boxes: number; net: number; gross: number }>();
    for (const d of drivers) {
      const g = m.get(d.branch) || { branch: d.branch, list: [], boxes: 0, net: 0, gross: 0 };
      g.list.push(d); g.boxes += d.boxes; g.net += d.net; g.gross += d.trip;
      m.set(d.branch, g);
    }
    return [...m.values()].map((g) => {
      const tgt = g.list.length * targetBoxCycle;
      return { ...g, pct: tgt > 0 ? g.boxes / tgt * 100 : 0, nHit: g.list.filter((d) => d.boxes >= targetBoxCycle).length };
    }).sort((a, b) => b.pct - a.pct);
  })();
  const expandAll = () => setOpenBranch(Object.fromEntries(driverGroups.map((g) => [g.branch, true])));
  const collapseAll = () => setOpenBranch({});

  const statusOf = (boxes: number) => {
    const p = boxes / Math.max(1, targetBoxCycle);
    return p >= 1 ? { t: '🟢 ถึงเป้า', c: 'text-emerald-700' } : p >= 0.8 ? { t: '🟡 ใกล้เป้า', c: 'text-amber-600' } : { t: '🔴 ต่ำกว่าเป้า', c: 'text-rose-600' };
  };
  const numIn = (v: number, set: (n: number) => void) => (<input type="number" aria-label="ตั้งค่า" value={v || ''} onChange={(e) => set(+e.target.value || 0)} className="w-24 border border-natural-border rounded px-2 py-1 text-sm text-right" />);

  const doExport = () => exportDriverKpi(cycle.name, { totalExpense, boxesPerMonth, targetPerBox, targetPerCycle, targetBoxCycle, items }, drivers, branchRows);

  // ตาราง KPI สาขา (ใช้ซ้ำ 2 แบบ: เรียงค่ากระจายต่ำสุด / เรียงอัดงานเก่งสุด)
  const renderKpiTable = (title: string, sorted: typeof branchRows, metric: 'cost' | 'pack') => (
    <div className="bg-white rounded-2xl border border-natural-border overflow-x-auto">
      <div className="px-4 pt-3 font-bold text-brand-navy text-sm">{title}</div>
      <table className="w-full text-xs min-w-[920px] mt-2">
        <thead className="bg-brand-navy text-white"><tr>
          {['อันดับ', 'สาขา', 'กล่องรวม', 'เที่ยว', 'กล่อง/เที่ยว', 'กล่อง/คนรถ', incomeMode === 'net' ? 'รับสุทธิรวม' : 'ค่าเที่ยวรวม', 'ค่ากระจาย บาท/กล่อง', '%ถึงเป้า'].map((h, i) => <th key={i} className={`p-2 font-semibold ${i <= 1 ? 'text-left' : 'text-right'} ${(metric === 'pack' && i === 4) || (metric === 'cost' && i === 7) ? 'bg-brand-red/30' : ''}`}>{h}</th>)}
        </tr></thead>
        <tbody>
          {sorted.map((g, i) => (<tr key={g.branch} className={i % 2 ? 'bg-natural-secondary/40' : ''}>
            <td className="p-2 font-bold">{i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : i + 1}</td>
            <td className="p-2 font-semibold text-brand-navy">{g.branch}</td>
            <td className="p-2 text-right">{bx(g.boxes)}</td><td className="p-2 text-right">{bx(g.nTrips)}</td>
            <td className={`p-2 text-right font-semibold ${metric === 'pack' ? `bg-amber-50 ${i === 0 ? 'text-emerald-700 font-bold' : ''}` : ''}`}>{bx(g.boxPerTrip)}</td>
            <td className="p-2 text-right font-semibold">{bx(g.boxPerDriver)}</td>
            <td className="p-2 text-right">{money(g.income)}</td>
            <td className={`p-2 text-right font-bold ${metric === 'cost' ? `bg-amber-50 ${i === 0 ? 'text-emerald-700' : ''}` : ''}`}>฿{money(g.perBox)}</td>
            <td className={`p-2 text-right font-semibold ${g.pctHit >= 100 ? 'text-emerald-700' : g.pctHit >= 50 ? 'text-amber-600' : 'text-rose-600'}`}>{g.pctHit.toFixed(0)}% <span className="text-natural-muted font-normal">({g.nHit}/{g.nDrivers})</span></td>
          </tr>))}
          {sorted.length === 0 && <tr><td colSpan={9} className="p-6 text-center text-natural-muted">ยังไม่มีข้อมูล (เลือก "ทุกสาขา" ที่มุมบนเพื่อเทียบทุกสาขา)</td></tr>}
        </tbody>
      </table>
    </div>
  );
  const costRanked = branchRows; // เรียงค่ากระจายต่ำ->สูงอยู่แล้ว
  const packRanked = [...branchRows].sort((a, b) => b.boxPerTrip - a.boxPerTrip);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <button type="button" onClick={doExport} disabled={!drivers.length}
          className="flex items-center gap-2 bg-brand-red hover:bg-brand-red-hover disabled:opacity-40 text-white rounded-lg px-4 py-2 text-sm font-bold">
          <FileSpreadsheet className="w-4 h-4" /> Export Excel
        </button>
      </div>
      <Section title="ตั้งค่าฐานรายได้ (ปรับเองได้ · บันทึกอัตโนมัติ)" icon={TrendingUp}>
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs mb-4">
          <label className="flex items-center justify-between gap-2">กล่อง/วัน {numIn(cfg.boxPerDay, (n) => setCfg({ ...cfg, boxPerDay: n }))}</label>
          <label className="flex items-center justify-between gap-2">วันทำงาน/เดือน {numIn(cfg.daysPerMonth, (n) => setCfg({ ...cfg, daysPerMonth: n }))}</label>
          <div className="flex items-center justify-between gap-2 font-semibold text-brand-navy">กล่อง/เดือน <span>{bx(boxesPerMonth)}</span></div>
        </div>
        <div className="border border-natural-border rounded-xl p-3 bg-natural-secondary/30">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-brand-navy">รายการค่าใช้จ่าย/เดือน (เป้ารายได้คนรถ)</span>
            <button type="button" onClick={addItem} className="flex items-center gap-1 bg-brand-navy text-white rounded-lg px-2.5 py-1 text-xs font-semibold"><Plus className="w-3 h-3" /> เพิ่มรายการ</button>
          </div>
          <div className="flex flex-col gap-2">
            {items.map((it, i) => (
              <div key={i} className="flex items-center gap-2">
                <input type="text" aria-label="ชื่อรายการ" value={it.label} onChange={(e) => setItem(i, { label: e.target.value })}
                  className="flex-1 border border-natural-border rounded px-2 py-1 text-sm" placeholder="ชื่อรายการ เช่น ค่าโทรศัพท์" />
                <input type="number" aria-label="จำนวนเงิน" value={it.amount || ''} onChange={(e) => setItem(i, { amount: +e.target.value || 0 })}
                  className="w-28 border border-natural-border rounded px-2 py-1 text-sm text-right" placeholder="บาท" />
                <button type="button" onClick={() => delItem(i)} className="text-rose-500 hover:text-rose-700 p-1" aria-label="ลบรายการ"><Trash2 className="w-4 h-4" /></button>
              </div>
            ))}
            {items.length === 0 && <p className="text-xs text-natural-muted py-2 text-center">ยังไม่มีรายการ — กด "เพิ่มรายการ"</p>}
          </div>
          <div className="flex items-center justify-end gap-2 mt-2 pt-2 border-t border-natural-border text-sm font-bold text-brand-navy">
            รวมรายจ่าย/เดือน <span className="text-brand-red">฿{money(totalExpense)}</span>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">
          <Stat label="รายจ่ายเป้า/เดือน" value={`฿${money(totalExpense)}`} />
          <Stat label="เป้า บาท/กล่อง" value={`฿${money(targetPerBox)}`} highlight />
          <Stat label="เป้ารายรับ/รอบ" value={`฿${money(targetPerCycle)}`} />
          <Stat label="เป้ากล่อง/รอบ" value={bx(targetBoxCycle)} />
        </div>
      </Section>

      <div className="bg-white rounded-2xl border border-natural-border overflow-x-auto">
        <div className="px-4 pt-3 flex items-center justify-between flex-wrap gap-2">
          <span className="font-bold text-brand-navy text-sm">👤 รายได้ต่อคนรถ (จัดกลุ่มตามสาขา) · {cycle.name}</span>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex rounded-lg border border-natural-border overflow-hidden text-xs">
              <button type="button" onClick={() => setIncomeMode('net')} className={`px-2.5 py-1 ${incomeMode === 'net' ? 'bg-brand-navy text-white font-semibold' : 'hover:bg-natural-secondary'}`}>รับสุทธิ</button>
              <button type="button" onClick={() => setIncomeMode('gross')} className={`px-2.5 py-1 border-l border-natural-border ${incomeMode === 'gross' ? 'bg-brand-navy text-white font-semibold' : 'hover:bg-natural-secondary'}`}>ค่าเที่ยว (ก่อนหัก)</button>
            </div>
            <button type="button" onClick={expandAll} className="text-xs border border-natural-border rounded-lg px-2.5 py-1 hover:bg-natural-secondary">ขยายทั้งหมด</button>
            <button type="button" onClick={collapseAll} className="text-xs border border-natural-border rounded-lg px-2.5 py-1 hover:bg-natural-secondary">ย่อทั้งหมด</button>
          </div>
        </div>
        <table className="w-full text-xs min-w-[760px] mt-2">
          <thead className="bg-brand-navy text-white"><tr>
            {['ทะเบียน', 'คนขับ', 'กล่องวิ่ง', '%เป้า', incomeMode === 'net' ? 'รับสุทธิ' : 'ค่าเที่ยว (ก่อนหัก)', 'บาท/กล่อง', 'สถานะ'].map((h, i) => <th key={i} className={`p-2 font-semibold ${i <= 1 ? 'text-left' : 'text-right'}`}>{h}</th>)}
          </tr></thead>
          <tbody>
            {driverGroups.map((g) => {
              const open = !!openBranch[g.branch];
              const gc = g.pct >= 100 ? 'text-emerald-700' : g.pct >= 80 ? 'text-amber-600' : 'text-rose-600';
              const gIncome = incomeMode === 'net' ? g.net : g.gross;
              return (
                <Fragment key={g.branch}>
                  <tr onClick={() => setOpenBranch({ ...openBranch, [g.branch]: !open })} className="cursor-pointer bg-brand-navy/5 hover:bg-brand-navy/10 font-bold text-brand-navy border-t border-natural-border">
                    <td className="p-2" colSpan={2}>{open ? '▾' : '▸'} 🏢 {g.branch} <span className="text-natural-muted font-normal">· {g.list.length} คน</span></td>
                    <td className="p-2 text-right">{bx(g.boxes)}</td>
                    <td className={`p-2 text-right ${gc}`}>{g.pct.toFixed(0)}%</td>
                    <td className="p-2 text-right">{money(gIncome)}</td>
                    <td className="p-2 text-right">{money(g.boxes > 0 ? gIncome / g.boxes : 0)}</td>
                    <td className={`p-2 text-right ${gc}`}>{g.nHit}/{g.list.length} ถึงเป้า</td>
                  </tr>
                  {open && g.list.map((d: any, i: number) => {
                    const st = statusOf(d.boxes); const pct = d.boxes / Math.max(1, targetBoxCycle) * 100;
                    const income = incomeMode === 'net' ? d.net : d.trip; const perBox = d.boxes > 0 ? income / d.boxes : 0;
                    return (<tr key={d.plate + i} className={i % 2 ? 'bg-natural-secondary/40' : ''}>
                      <td className="p-2 pl-6 font-semibold text-brand-navy">{d.plate}</td><td className="p-2">{d.driver}</td>
                      <td className="p-2 text-right">{bx(d.boxes)}</td><td className={`p-2 text-right font-semibold ${st.c}`}>{pct.toFixed(0)}%</td>
                      <td className="p-2 text-right font-bold">{money(income)}</td><td className="p-2 text-right">{money(perBox)}</td>
                      <td className={`p-2 text-right font-semibold ${st.c}`}>{st.t}</td>
                    </tr>);
                  })}
                </Fragment>
              );
            })}
            {driverGroups.length === 0 && <tr><td colSpan={7} className="p-6 text-center text-natural-muted">ยังไม่มีข้อมูลในรอบนี้</td></tr>}
          </tbody>
        </table>
      </div>

      {renderKpiTable('🏆 KPI สาขา — ค่ากระจาย บาท/กล่อง ต่ำสุด (ต้นทุนถูกสุด)', costRanked, 'cost')}
      {renderKpiTable('💪 KPI สาขา — อัดงานเก่งสุด (กล่อง/เที่ยว มากสุด)', packRanked, 'pack')}
      <p className="text-[11px] text-natural-muted">🔒 ความลับ (เฉพาะ HQ + รหัส) · 💡 ตาราง 1 เรียง <b>ค่ากระจาย/กล่อง ต่ำสุด</b> (ต้นทุนถูก) · ตาราง 2 เรียง <b>กล่อง/เที่ยว มากสุด</b> (อัดงานหนาแน่น) — คนละมุม อาจคนละสาขาชนะ · รหัสเริ่มต้น 2468 (เปลี่ยนได้ในโค้ด KPI_PW)</p>
    </div>
  );
}

// ===========================================================================
// Tab: พื้นที่ต้นทุนสูง — ต่อสาขา -> จังหวัด เรียงตาม บาท/กล่อง
// ===========================================================================
function computeCostAreas(db: any, cycle: BillingCycle, branches: Branch[]) {
  return branches.map((b) => {
    const trips = db.tripDocuments.filter((t: TripDocument) => t.cycleId === cycle.id && t.branchId === b.id);
    type Agg = { boxes: number; cost: number; docs: Set<string> };
    const provMap = new Map<string, Agg & { prov: string; dists: Map<string, Agg & { dist: string }> }>();
    const add = (prov: string, dist: string, boxes: number, cost: number, docId: string) => {
      const g = provMap.get(prov) || { prov, boxes: 0, cost: 0, docs: new Set<string>(), dists: new Map() };
      g.boxes += boxes; g.cost += cost; g.docs.add(docId);
      const dg = g.dists.get(dist) || { dist, boxes: 0, cost: 0, docs: new Set<string>() };
      dg.boxes += boxes; dg.cost += cost; dg.docs.add(docId); g.dists.set(dist, dg);
      provMap.set(prov, g);
    };
    // จุดหลักของใบ = อำเภอ/จังหวัดที่กล่อง "งานปกติ" มากสุด (กันที่อยู่ สนญ. ของเก็บคืน/ปลายทางแปลก)
    const pickPrimary = (list: any[]) => {
      const m = new Map<string, number>();
      for (const r of list) { const k = ((r.provinceRaw || '').trim()) + '|' + ((r.districtRaw || '').trim()); m.set(k, (m.get(k) || 0) + (r.totalQty || 0)); }
      let pk = '|', mx = -1;
      for (const [k, q] of m) if (q > mx) { mx = q; pk = k; }
      const [p, d] = pk.split('|');
      return { prov: p.trim() || '(ไม่ระบุจังหวัด)', dist: d.trim() || '(ไม่ระบุอำเภอ)' };
    };
    for (const t of trips) {
      const recs = t.receipts || [];
      const normalRecs = recs.filter((r: any) => (r.collectQty || 0) === 0 && (r.peatQty || 0) === 0);
      const primary = pickPrimary(normalRecs.length ? normalRecs : recs);
      if (t.rateType === 'piece') {
        // ราคาชิ้น: งานปกติคิดต่อใบรับ · เก็บคืน/Peat (ส่งคืน สนญ.) -> ยกไปจุดหลักของใบ
        for (const r of recs) {
          const isReturn = (r.collectQty || 0) > 0 || (r.peatQty || 0) > 0;
          const prov = isReturn ? primary.prov : ((r.provinceRaw || '').trim() || '(ไม่ระบุจังหวัด)');
          const dist = isReturn ? primary.dist : ((r.districtRaw || '').trim() || '(ไม่ระบุอำเภอ)');
          add(prov, dist, r.totalQty || 0, r.receiptAmount || 0, t.id);
        }
      } else {
        // ราคาเหมา: ยกค่าเที่ยว+กล่องทั้งใบไปจุดหลัก
        const boxes = recs.reduce((a: number, r: any) => a + (r.totalQty || 0), 0);
        add(primary.prov, primary.dist, boxes, t.tripAmount, t.id);
      }
    }
    const provs = [...provMap.values()].map((g) => ({
      prov: g.prov, boxes: g.boxes, cost: g.cost, docs: g.docs.size, perBox: g.boxes > 0 ? g.cost / g.boxes : 0,
      dists: [...g.dists.values()].map((d) => ({ dist: d.dist, boxes: d.boxes, cost: d.cost, docs: d.docs.size, perBox: d.boxes > 0 ? d.cost / d.boxes : 0 })).sort((a, b) => b.perBox - a.perBox),
    })).filter((g) => g.boxes > 0 || g.cost > 0).sort((a, b) => b.perBox - a.perBox);
    const total = provs.reduce((a, p) => a + p.cost, 0);
    return { branch: b.name, branchId: b.id, provs, total };
  }).filter((d) => d.provs.length > 0).sort((a, b) => b.total - a.total);
}

function CostAreaTab({ db, cycle, branchId, showToast }: any) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [openProv, setOpenProv] = useState<Record<string, boolean>>({});
  const [thrStr, setThrStr] = useState('');
  if (!cycle) return <EmptyHint text="กรุณาเลือกรอบก่อน" />;
  const bx = (n: number) => Math.round(n).toLocaleString('th-TH');
  const thr = +thrStr || 0;
  const branches = (db.branches as Branch[]).filter((b) => !b.isHQ && b.status === 'active' && (!branchId || b.id === branchId));
  const data = computeCostAreas(db, cycle, branches);
  // กรองเฉพาะจังหวัดที่ บาท/กล่อง >= เกณฑ์
  const fdata = data.map((d) => ({ ...d, fprovs: thr > 0 ? d.provs.filter((p) => p.perBox >= thr) : d.provs })).filter((d) => d.fprovs.length > 0);
  const expandAll = () => setOpen(Object.fromEntries(fdata.map((d) => [d.branchId, true])));
  const collapseAll = () => { setOpen({}); setOpenProv({}); };
  const doExport = async () => {
    if (!fdata.length) return showToast('warning', 'ยังไม่มีข้อมูลในรอบนี้');
    try { await exportCostAreas(cycle.name, fdata.map((d) => ({ branch: d.branch, total: d.total, provs: d.fprovs })), thr); showToast('success', 'Export สำเร็จ — ดาวน์โหลดแล้ว'); }
    catch (e: any) { showToast('error', e.message); }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="bg-white rounded-2xl border border-natural-border p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm"><span className="font-bold text-brand-navy">พื้นที่ต้นทุนสูง</span> <span className="text-natural-muted ml-2">รอบ {cycle.name} · เรียงปลายทางตาม บาท/กล่อง มาก→น้อย</span></div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1 border border-natural-border rounded-lg px-2 py-1 text-xs">
            <span className="text-natural-muted">บาท/กล่อง ≥</span>
            <input type="number" aria-label="เกณฑ์ บาท/กล่อง" value={thrStr} onChange={(e) => setThrStr(e.target.value)} placeholder="ทั้งหมด" className="w-16 text-right outline-none" />
            {thr > 0 && <button type="button" onClick={() => setThrStr('')} className="text-rose-500 font-bold px-1" title="ล้างตัวกรอง">✕</button>}
          </div>
          <button type="button" onClick={expandAll} className="text-xs border border-natural-border rounded-lg px-2.5 py-1.5 hover:bg-natural-secondary">ขยายทั้งหมด</button>
          <button type="button" onClick={collapseAll} className="text-xs border border-natural-border rounded-lg px-2.5 py-1.5 hover:bg-natural-secondary">ย่อทั้งหมด</button>
          <button type="button" onClick={doExport} className="bg-brand-red hover:bg-brand-red-hover text-white rounded-lg px-4 py-2 text-sm font-bold flex items-center gap-1.5"><FileSpreadsheet className="w-4 h-4" />Export Excel</button>
        </div>
      </div>

      {fdata.length === 0 ? <EmptyHint text={thr > 0 ? `ไม่มีจังหวัดที่ บาท/กล่อง ≥ ${thr}` : 'ยังไม่มีข้อมูลในรอบนี้'} /> : fdata.map((d) => {
        const o = !!open[d.branchId];
        return (
          <div key={d.branchId} className="bg-white rounded-2xl border border-natural-border overflow-hidden">
            <button type="button" onClick={() => setOpen({ ...open, [d.branchId]: !o })} className="w-full flex items-center justify-between px-4 py-3 hover:bg-brand-navy/5 text-left">
              <span className="font-bold text-brand-navy">{o ? '▾' : '▸'} 🏢 {d.branch}</span>
              <span className="text-xs text-natural-muted">ต้นทุนรวม <b className="text-brand-navy">฿{money(d.total)}</b> · {d.fprovs.length}{thr > 0 ? `/${d.provs.length}` : ''} จังหวัด</span>
            </button>
            {o && (
              <div className="overflow-x-auto border-t border-natural-border">
                <table className="w-full text-xs min-w-[620px]">
                  <thead className="bg-brand-navy text-white"><tr>
                    {['ปลายทาง', 'กล่อง', 'จำนวนใบ', 'ค่าขนส่งรวม', 'บาท/กล่อง'].map((h, i) => <th key={h} className={`p-2 font-semibold ${i === 0 ? 'text-left' : 'text-right'}`}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {d.fprovs.map((p, i) => {
                      const hi = i === 0, lo = i === d.fprovs.length - 1 && d.fprovs.length > 1;
                      const pc = hi ? 'text-rose-600' : lo ? 'text-emerald-700' : '';
                      const pk = d.branchId + '|' + p.prov, po = !!openProv[pk];
                      return (
                        <Fragment key={p.prov}>
                          <tr onClick={() => setOpenProv({ ...openProv, [pk]: !po })} className={`cursor-pointer hover:bg-brand-navy/5 ${i % 2 ? 'bg-natural-secondary/40' : ''}`}>
                            <td className="p-2 font-semibold text-brand-navy">{po ? '▾' : '▸'} จ.{p.prov} <span className="text-natural-muted font-normal">({p.dists.length} อ.)</span></td>
                            <td className="p-2 text-right">{bx(p.boxes)}</td><td className="p-2 text-right">{p.docs}</td>
                            <td className="p-2 text-right">{money(p.cost)}</td>
                            <td className={`p-2 text-right font-bold ${pc}`}>฿{money(p.perBox)} {hi ? '🔴' : lo ? '🟢' : ''}</td>
                          </tr>
                          {po && p.dists.map((dd, k) => {
                            const dhi = k === 0, dlo = k === p.dists.length - 1 && p.dists.length > 1;
                            return (<tr key={dd.dist} className="bg-natural-secondary/20 text-natural-dark-muted">
                              <td className="p-2 pl-7">↳ อ.{dd.dist}</td>
                              <td className="p-2 text-right">{bx(dd.boxes)}</td><td className="p-2 text-right">{dd.docs}</td>
                              <td className="p-2 text-right">{money(dd.cost)}</td>
                              <td className={`p-2 text-right font-semibold ${dhi ? 'text-rose-600' : dlo ? 'text-emerald-700' : ''}`}>฿{money(dd.perBox)}</td>
                            </tr>);
                          })}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })}
      <p className="text-[11px] text-natural-muted">💡 "ต้นทุน" = ค่าเที่ยวที่จ่ายส่งพื้นที่นั้น (ราคาชิ้น=ตามใบรับ · ราคาเหมา=เฉลี่ยตามสัดส่วนกล่อง) · กดแถวจังหวัดเพื่อดูรายอำเภอ · 🔴 แพงสุด/กล่อง 🟢 ถูกสุด/กล่อง</p>
    </div>
  );
}

// ===========================================================================
// Tab: แก้ปลายทาง — คีย์เวิร์ด -> จังหวัด/อำเภอจริง (ใบกระจายระบุผิด)
// ===========================================================================
function DestFixTab({ db, api, branchId, reload, showToast }: any) {
  const [form, setForm] = useState({ keyword: '', province: '', district: '', note: '' });
  if (!branchId) return <EmptyHint text={ALL_BRANCH_HINT} />;
  const list = (db.destinationOverrides || []).filter((d: DestinationOverride) => d.branchId === branchId);
  const inputCls = 'border border-natural-border rounded-lg px-2 py-1.5 text-sm';
  const add = async () => {
    if (!form.keyword.trim() || !form.province.trim()) return showToast('warning', 'กรอกคีย์เวิร์ดและจังหวัดจริง');
    await api('/api/destination-overrides', 'POST', { branchId, keyword: form.keyword.trim(), province: form.province.trim(), district: form.district.trim(), note: form.note.trim(), status: 'active' });
    showToast('success', 'เพิ่มแล้ว'); setForm({ keyword: '', province: '', district: '', note: '' }); reload();
  };
  return (
    <div className="flex flex-col gap-4">
      <Section title="แก้ปลายทาง (ใบกระจายระบุจังหวัด/อำเภอผิด)" icon={MapPin}>
        <p className="text-xs text-natural-dark-muted bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3 leading-relaxed">
          กรณีใบกระจายระบุปลายทางผิด เช่น เขียน <b>อุตรดิตถ์</b> แต่จริงๆ ส่ง <b>พิษณุโลก</b> — ตั้งคีย์เวิร์ด (เช่น <b>เจ๊ไพร</b>) ที่อยู่ใน<b>ชื่อผู้รับ</b> · <b>ชื่อผู้ส่ง</b> (งานเก็บคืน) · หรือ <b>บรรทัดโน้ต *...*</b> ระบบจะคิดราคาตาม<b>ปลายทางจริง</b>ให้อัตโนมัติ + ติดป้าย 📍 ทั้งในระบบและ Excel
        </p>
        <div className="flex flex-wrap gap-2 mb-3">
          <input value={form.keyword} onChange={(e) => setForm({ ...form, keyword: e.target.value })} placeholder="คีย์เวิร์ด เช่น เจ๊ไพร" aria-label="คีย์เวิร์ด" className={inputCls + ' w-44'} />
          <input value={form.province} onChange={(e) => setForm({ ...form, province: e.target.value })} placeholder="จังหวัดจริง เช่น พิษณุโลก" aria-label="จังหวัดจริง" className={inputCls + ' w-40'} />
          <input value={form.district} onChange={(e) => setForm({ ...form, district: e.target.value })} placeholder="อำเภอจริง เช่น เมือง" aria-label="อำเภอจริง" className={inputCls + ' w-36'} />
          <input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="หมายเหตุ (ถ้ามี)" aria-label="หมายเหตุ" className={inputCls + ' w-40'} />
          <button type="button" onClick={add} className="bg-brand-red hover:bg-brand-red-hover text-white rounded-lg px-4 py-1.5 text-sm font-bold">เพิ่ม</button>
        </div>
        <SimpleTable cols={['คีย์เวิร์ด', 'จังหวัดจริง', 'อำเภอจริง', 'หมายเหตุ']}
          rows={list.map((d: DestinationOverride) => [d.keyword, d.province, d.district, d.note || ''])}
          onDelete={async (i: number) => { await api(`/api/destination-overrides/${list[i].id}`, 'DELETE'); reload(); }} />
      </Section>
    </div>
  );
}

// ===========================================================================
// Tab: รายงานต่อทะเบียน (Export Excel)
// ===========================================================================
const fmtD = (s: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? `${+m[3]}/${+m[2]}/${m[1]}` : (s || ''); };

function ReportsTab({ db, cycle, branchId, showToast, api, reload }: any) {
  // 📝 หมายเหตุพิมพ์มือต่อใบ: บังคับชื่อผู้ใส่ · แก้ไม่ได้ ยกเลิกได้ (ต้องใส่ชื่อ) · ไม่กระทบเงิน · งวดปิดก็ใส่ได้
  const tripNotes: TripNote[] = db.tripNotes || [];
  const addNote = async (t: TripDocument) => {
    const v = await promptNote({ title: `เพิ่มหมายเหตุ ใบ ${t.documentNo}`, subtitle: `${t.plateNo} · ${t.documentDate}` });
    if (!v) return;
    try { await api('/api/trip-notes', 'POST', { branchId: t.branchId, documentNo: t.documentNo, text: v.text, by: v.by }); showToast('success', 'บันทึกหมายเหตุแล้ว'); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const cancelNote = async (n: TripNote) => {
    const v = await promptNote({ title: 'ยกเลิกหมายเหตุนี้?', subtitle: `"${n.text}" — ${n.by} ${fmtNoteAt(n.at)}`, withText: false, confirmText: 'ยกเลิกหมายเหตุ', danger: true });
    if (!v) return;
    try { await api(`/api/trip-notes/${n.id}/cancel`, 'POST', { by: v.by }); showToast('success', 'ยกเลิกหมายเหตุแล้ว'); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const [selPlate, setSelPlate] = useState('');
  if (!branchId) return <EmptyHint text={ALL_BRANCH_HINT} />;
  if (!cycle) return <EmptyHint text="กรุณาเลือกรอบก่อน" />;
  const branchName = (db.branches as Branch[]).find((b) => b.id === branchId)?.name || '';
  const cycleTrips = db.tripDocuments.filter((t: TripDocument) => t.cycleId === cycle.id);
  const sums = summarizeByVehicle(cycle.id, db.tripDocuments, db.fuelEntries, db.deductions, db.vehicles);
  const shownSums = selPlate ? sums.filter((s: any) => s.plateNo === selPlate) : sums;
  const exp = async () => {
    if (!cycleTrips.length) return showToast('warning', 'ยังไม่มีใบกระจายในรอบนี้');
    try {
      // เลขบัญชีสำหรับชีต "ใบปะ" ต้องล็อกอิน — ดึงไม่ได้ก็ยัง export ส่วนอื่นได้ แต่ต้องบอก ไม่หายเงียบ
      let bank: BankAccount[] | null = null; let bankErr = '';
      try { bank = (await api(`/api/bank-accounts?branchId=${encodeURIComponent(branchId)}`, 'GET')).accounts || []; }
      catch (e: any) { bankErr = e.message || 'ดึงเลขบัญชีไม่สำเร็จ'; }
      const br = (db.branches as Branch[]).find((b) => b.id === branchId);
      await exportPerVehicleReport(cycle, branchName, db.tripDocuments, db.fuelEntries, db.deductions, db.vehicles, `${API_PREFIX}/api/uploads/`, db.tripNotes || [], {
        splitZoneText: br?.splitZoneText, logoUrl: `${API_PREFIX}/logo-neosiam.png`, bankAccounts: bank, branchId,
      });
      if (bankErr) showToast('warning', `Export แล้ว แต่ไม่มีชีต "ใบปะ" — ${bankErr}`);
      else showToast('success', 'Export สำเร็จ — ดาวน์โหลดแล้ว');
    }
    catch (e: any) { showToast('error', e.message); }
  };
  const TH = ({ children, r }: any) => <th className={`px-2 py-1.5 font-semibold ${r ? 'text-right' : 'text-left'}`}>{children}</th>;
  const TD = ({ children, r, b }: any) => <td className={`px-2 py-1 ${r ? 'text-right' : 'text-left'} ${b ? 'font-bold' : ''}`}>{children}</td>;

  return (
    <div className="flex flex-col gap-4">
      {/* action */}
      <div className="bg-white rounded-2xl border border-natural-border p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm"><span className="font-bold text-brand-navy">รายงานต่อทะเบียน</span> <span className="text-natural-muted ml-2">รอบ {cycle.name} · สาขา {branchName} · {sums.length} ทะเบียน</span></div>
        <div className="flex items-center gap-2 ml-auto">
          <label className="text-xs text-natural-muted font-semibold">เลือกทะเบียน:</label>
          <select aria-label="เลือกทะเบียนรถ" value={selPlate} onChange={(e) => setSelPlate(e.target.value)} className="border border-natural-border rounded-full px-3 py-1.5 text-xs focus:outline-none focus:border-brand-navy">
            <option value="">🚚 ทุกคัน ({sums.length})</option>
            {sums.map((s: any) => <option key={s.plateNo} value={s.plateNo}>{s.plateNo} — {s.driverName}</option>)}
          </select>
          <button type="button" onClick={() => printTripDocuments([...cycleTrips].sort((a: TripDocument, b: TripDocument) => (a.plateNo || '').localeCompare(b.plateNo || '') || (a.documentDate || '').localeCompare(b.documentDate || '') || (a.documentNo || '').localeCompare(b.documentNo || '')), `ใบกระจายทั้งสาขา ${branchName}`)} disabled={!cycleTrips.length} className="bg-brand-navy disabled:opacity-40 text-white rounded-full px-4 py-2 text-xs font-semibold flex items-center gap-1.5">🖨️ พิมพ์ทุกคันทั้งสาขา ({cycleTrips.length})</button>
          <button onClick={exp} className="bg-emerald-600 text-white rounded-full px-4 py-2 text-xs font-semibold flex items-center gap-1.5"><FileSpreadsheet className="w-4 h-4" />Export Excel (.xlsx)</button>
        </div>
      </div>

      {sums.length === 0 ? <EmptyHint text="ยังไม่มีข้อมูลในรอบนี้" /> : (<>
        {/* สรุปรวม */}
        <div className="bg-white rounded-2xl border border-natural-border overflow-x-auto">
          <div className="px-4 pt-3 font-bold text-brand-navy text-sm">📊 สรุปรวมต่อทะเบียน</div>
          <table className="w-full text-xs min-w-[760px] mt-2">
            <thead className="bg-brand-navy text-white"><tr><TH>ทะเบียน</TH><TH>คนขับ</TH><TH r>รายได้</TH><TH r>หัก 1%</TH><TH r>ค่าน้ำมัน</TH><TH r>+รายได้เพิ่ม</TH><TH r>รวมหัก</TH><TH r>รับสุทธิ</TH></tr></thead>
            <tbody>
              {sums.map((s: any, i: number) => (
                <tr key={s.plateNo} onClick={() => setSelPlate(selPlate === s.plateNo ? '' : s.plateNo)} className={`cursor-pointer ${selPlate === s.plateNo ? 'bg-[#FFF2CC] ring-1 ring-brand-navy' : i % 2 ? 'bg-[#F9FAFC]' : ''} hover:bg-[#EAF2F8]`}>
                  <TD b>{s.plateNo}</TD><TD>{s.driverName}</TD><TD r>{money(s.totalTripAmount)}</TD><TD r>{money(s.deduction1Percent)}</TD><TD r>{money(s.fuelTotal)}</TD><TD r>{money(s.incomeAdd)}</TD><TD r>{money(s.deductionTotal)}</TD>
                  <td className="px-2 py-1 text-right font-bold text-[#C00000]">{money(s.netReceive)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* รายละเอียดต่อทะเบียน */}
        {shownSums.map((s: any) => {
          const np = normPlate(s.plateNo);
          const vTrips = cycleTrips.filter((t: TripDocument) => normPlate(t.plateNo) === np).sort((a: TripDocument, b: TripDocument) => (a.documentDate || '').localeCompare(b.documentDate || '') || (a.documentNo || '').localeCompare(b.documentNo || ''));
          const vFuel = db.fuelEntries.filter((f: FuelEntry) => f.cycleId === cycle.id && normPlate(f.plateNo) === np).sort((a: FuelEntry, b: FuelEntry) => (a.date || '').localeCompare(b.date || ''));
          const vIncome = db.deductions.filter((d: DeductionEntry) => d.cycleId === cycle.id && d.kind === 'income' && normPlate(d.plateNo) === np);
          const vDeduct = db.deductions.filter((d: DeductionEntry) => d.cycleId === cycle.id && d.kind === 'deduction' && normPlate(d.plateNo) === np);
          const byLabel = (list: DeductionEntry[]): { label: string; amount: number }[] => Object.values(list.reduce((m: any, d: DeductionEntry) => {
            const k = d.label || 'รายการ'; (m[k] = m[k] || { label: k, amount: 0 }).amount += d.amount; return m;
          }, {}));
          const inDocInc = byLabel(vIncome.filter((d: DeductionEntry) => normDoc(d.docNo || '')));
          const perCycleInc = byLabel(vIncome.filter((d: DeductionEntry) => !normDoc(d.docNo || '')));
          const dedLines = s.lines.filter((l: any) => l.kind === 'deduction');
          return (
            <div key={s.plateNo} className="bg-white rounded-2xl border border-natural-border p-4">
              <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
                <div className="font-bold text-brand-navy">🚚 {s.plateNo} <span className="text-natural-muted font-normal text-sm">· {s.driverName}</span></div>
                <button type="button" onClick={() => printTripDocuments(vTrips, `ใบกระจาย ${s.plateNo}`)} disabled={!vTrips.length}
                  className="text-xs border border-brand-navy text-brand-navy rounded-full px-3 py-1.5 font-semibold hover:bg-brand-navy hover:text-white disabled:opacity-40 whitespace-nowrap">🖨️ พิมพ์ใบกระจายทั้งหมด ({vTrips.length} ใบ)</button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-[720px]">
                  <thead className="bg-brand-navy text-white"><tr><TH>วันที่</TH><TH>ปลายทาง</TH><TH>เลขใบกระจาย</TH><TH r>จำนวน</TH><TH>แบบ</TH><TH r>ราคา</TH><TH r>เป็นเงิน</TH><TH r>พิเศษ</TH><TH r>รวม</TH><TH>หมายเหตุ</TH></tr></thead>
                  <tbody>
                    {vTrips.flatMap((t: TripDocument) => {
                      const docInc = vIncome.filter((d: DeductionEntry) => normDoc(d.docNo || '') && normDoc(d.docNo || '') === normDoc(t.documentNo || ''));
                      const docDed = vDeduct.filter((d: DeductionEntry) => normDoc(d.docNo || '') && normDoc(d.docNo || '') === normDoc(t.documentNo || ''));
                      const extra = docInc.reduce((a: number, d: DeductionEntry) => a + d.amount, 0);
                      return tripSubRows(t).map((sub, i) => {
                        const rowExtra = sub.first ? extra : 0;
                        const parts: React.ReactNode[] = [];
                        if (sub.hasDiv) parts.push(<span className="text-[#C65911] font-semibold">มีหาร</span>);
                        // จำนวนในรายงาน = ที่ใช้คิดเงิน (หลังกล่อง/หาร) -> บอกยอดชิ้นจริงตามจัสทรานไว้ด้วย กันเข้าใจว่าไม่ตรง
                        if (sub.first && Math.abs((t.totalQty || 0) - (t.billingQty || 0)) > 0.005) parts.push(<span className="text-natural-muted">จำนวนจริง {qtyFmt(t.totalQty)} ชิ้น</span>);
                        if (sub.first) {
                          if ((t.breakdown?.collect || 0) > 0) parts.push(<span className="text-emerald-700 font-semibold">🔄 เก็บคืน ฿{money(t.breakdown.collect)}</span>);
                          if ((t.breakdown?.peat || 0) > 0) parts.push(<span className="text-teal-700 font-semibold">🌱 Peat ฿{money(t.breakdown.peat)}</span>);
                          if ((t.breakdown?.addon || 0) > 0) parts.push(<span className="text-amber-700 font-semibold">📌 เหมาเพิ่ม ฿{money(t.breakdown.addon)}{(t.addonByDest || []).length ? ` (${(t.addonByDest || []).map((a) => a.dist || a.prov).filter(Boolean).join(', ')})` : ''}</span>);
                          docInc.forEach((d: DeductionEntry) => parts.push(<span className="text-emerald-700 font-semibold" title={d.note || ''}>➕{d.label} ฿{money(d.amount)}{d.imageFile && <a href={imgUrl(d.imageFile)} target="_blank" rel="noreferrer" className="ml-1"><img src={imgUrl(d.imageFile)} alt="รูป" className="inline w-6 h-6 object-cover rounded border align-middle" /></a>}</span>));
                          docDed.forEach((d: DeductionEntry) => parts.push(<span className="text-rose-600 font-semibold">➖{d.label} ฿{money(d.amount)}</span>));
                          // 📝 หมายเหตุพิมพ์มือ (คนละสีกับหมายเหตุของระบบ) + ปุ่มยกเลิก · ปุ่มเพิ่มอยู่ท้ายสุด
                          notesOfTrip(tripNotes, t).forEach((n) => parts.push(
                            <span className="text-indigo-700" title={`ใส่โดย ${n.by} · ${fmtNoteAt(n.at)} · บัญชี ${n.account}`}>📝 {n.text} <span className="text-natural-muted">— {n.by} {fmtNoteAt(n.at)}</span>
                              <button type="button" aria-label="ยกเลิกหมายเหตุ" title="ยกเลิกหมายเหตุนี้ (ต้องใส่ชื่อ)" onClick={() => cancelNote(n)} className="ml-1 text-natural-muted hover:text-rose-600">✕</button></span>));
                          parts.push(<button type="button" onClick={() => addNote(t)} title="เพิ่มหมายเหตุพิมพ์มือ (ต้องใส่ชื่อผู้ใส่)" className="text-[11px] text-natural-muted hover:text-indigo-700 underline decoration-dotted whitespace-nowrap">✎ เพิ่มหมายเหตุ</button>);
                        }
                        return (
                          <tr key={t.id + '-' + i} className={(t.breakdown?.collect || 0) > 0 && sub.first ? 'bg-emerald-50' : (t.breakdown?.addon || 0) > 0 && sub.first ? 'bg-amber-50' : sub.hasDiv ? 'bg-[#FFF2CC]' : ''}>
                            <TD>{fmtD(sub.date)}</TD><TD>{sub.dest}</TD><TD>{sub.docNo}</TD>
                            <TD r>{qtyFmt(sub.qty)}</TD><TD>{sub.rateType === 'piece' ? 'ชิ้น' : sub.rateType === 'flat' ? 'เหมา' : '-'}</TD>
                            <TD r>{sub.price != null ? money(sub.price) : (sub.rateType === 'piece' ? <span className="text-natural-muted">หลายราคา</span> : '-')}</TD><TD r>{money(sub.amount)}</TD><TD r>{rowExtra ? money(rowExtra) : '-'}</TD>
                            <td className="px-2 py-1 text-right font-bold text-brand-navy">{money(sub.amount + rowExtra)}</td>
                            <TD>{parts.map((p, j) => <span key={j}>{j > 0 && <span className="text-natural-muted"> · </span>}{p}</span>)}</TD>
                          </tr>
                        );
                      });
                    })}
                    {vTrips.length === 0 && <tr><td colSpan={10} className="px-2 py-3 text-center text-natural-muted">ไม่มีใบกระจาย</td></tr>}
                  </tbody>
                </table>
              </div>
              {/* สรุปย่อ + น้ำมัน */}
              <div className="grid md:grid-cols-2 gap-4 mt-3">
                <div className="text-xs">
                  <div className="font-semibold text-brand-navy mb-1">สรุป</div>
                  <div className="flex justify-between"><span>รายได้ค่าเที่ยว</span><b>{money(s.totalTripAmount)}</b></div>
                  {inDocInc.map((l) => <div key={l.label} className="flex justify-between text-emerald-700"><span>+ {l.label} (ในใบ)</span><span>+{money(l.amount)}</span></div>)}
                  {/* ⚠️ รายได้เพิ่มที่ใส่เลขใบกระจาย แต่เลขนั้นไม่ตรงกับใบไหนของรถคันนี้ในงวดนี้ -> ไม่โผล่ในช่องหมายเหตุของแถวใดเลย
                      เคสจริง 24 ก.ย.69: ค่าขนกลับ 750.75 ของ 1ฒก-2155 พิมพ์เลขใบ JB0226015122 แทน JB0226015102 */}
                  {/* เทียบแบบเดียวกับที่ตารางด้านบนใช้แสดงในช่องหมายเหตุ (normDoc) = เตือนเฉพาะรายการที่ 'ไม่โผล่ในแถวไหนเลย' (Codex P3) */}
                  {vIncome.filter((d: DeductionEntry) => normDoc(d.docNo || '') && !vTrips.some((t: TripDocument) => normDoc(t.documentNo || '') === normDoc(d.docNo || ''))).map((d: DeductionEntry) => (
                    <div key={d.id} className="text-[11px] text-rose-700 font-semibold">⚠️ {d.label} ฿{money(d.amount)} ใส่เลขใบ {d.docNo} ซึ่งไม่ตรงกับใบไหนของรถคันนี้ในงวดนี้ — ตรวจเลขใบในหน้ารายได้เพิ่ม</div>
                  ))}
                  {perCycleInc.map((l) => <div key={l.label} className="flex justify-between text-emerald-700"><span>+ {l.label}</span><span>+{money(l.amount)}</span></div>)}
                  <div className="flex justify-between text-rose-700"><span>หัก 1%</span><span>-{money(s.deduction1Percent)}</span></div>
                  <div className="flex justify-between text-rose-700"><span>หักค่าน้ำมัน</span><span>-{money(s.fuelTotal)}</span></div>
                  {dedLines.map((ln: any) => <div key={ln.categoryId} className="flex justify-between text-rose-700"><span>หัก {ln.label}</span><span>-{money(ln.amount)}</span></div>)}
                  <div className="flex justify-between border-t border-natural-border mt-1 pt-1 font-bold text-[#C00000]"><span>รวมรับสุทธิ</span><span>{money(s.netReceive)}</span></div>
                </div>
                <div className="text-xs">
                  <div className="font-semibold text-brand-navy mb-1">ใบสั่งเติมน้ำมัน</div>
                  {vFuel.length === 0 ? <div className="text-natural-muted">ไม่มี</div> : (
                    <table className="w-full">
                      <thead className="text-natural-muted border-b border-natural-border"><tr><th className="text-left py-0.5">วัน/เดือน/ปี</th><th className="text-left">เลขใบสั่ง</th><th className="text-right">จำนวนเงิน</th></tr></thead>
                      <tbody>
                        {vFuel.map((f: FuelEntry) => <tr key={f.id}><td className="py-0.5">{fmtD(f.date)}</td><td>{f.refNo}</td><td className="text-right">{money(f.amount)}</td></tr>)}
                        <tr className="border-t border-natural-border font-bold"><td colSpan={2} className="text-right pr-2">ผลรวม</td><td className="text-right">{money(vFuel.reduce((a: number, f: FuelEntry) => a + f.amount, 0))}</td></tr>
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </>)}
    </div>
  );
}

// ===========================================================================
// Tab: Master ราคาขนส่ง
// ===========================================================================
function RatesTab({ db, api, branchId, cycle, reload, showToast, canEdit = false }: any) {
  const blank = { destinationName: '', provinceName: '', provinceShort: '', districtName: '', priceType: 'flat', price: 0, pieceThreshold: '', productCategory: 'normal', minQty: '', maxQty: '', receiverKeyword: '', senderKeyword: '', productKeyword: '', rateGroup: '', effectiveFrom: '2020-01-01', effectiveTo: null, status: 'active' };
  const [form, setForm] = useState<any>(blank);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<'base' | 'cycle'>('base');
  const [adv, setAdv] = useState(false);
  const [filterGroup, setFilterGroup] = useState('__all__');
  const [fProv, setFProv] = useState('');
  const [fDist, setFDist] = useState('');
  const [fCat, setFCat] = useState('');
  const [fType, setFType] = useState('');
  const [editId, setEditId] = useState<string | null>(null);
  const rateFileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [batch, setBatch] = useState(false);
  const [pending, setPending] = useState<Record<string, { price?: number; pieceThreshold?: number | null }>>({});
  const [resetKey, setResetKey] = useState(0);
  // ค่าล่าสุดที่ "บันทึกสำเร็จ/กำลังบันทึก" ของแต่ละช่อง — ใช้กัน onBlur ยิงซ้ำตอน React ทำลาย input
  // (พอบันทึกเสร็จ reload() ทำให้ค่าเปลี่ยน -> key เปลี่ยน -> unmount -> onBlur ยิงด้วยค่าเก่าใน DOM
  //  แล้วเขียนทับกลับเป็นค่าเดิม เจอจริง: ราชบุรี วัดเพลง 7.25<->8.25 สลับ 6 ครั้งใน 1 ชม.)
  const lastSaved = useRef<Map<string, number | null>>(new Map());
  const [showExpired, setShowExpired] = useState(false); // false = แสดงเฉพาะราคาที่ใช้ได้ในรอบที่เลือก (ซ่อนราคาที่หมดอายุ)
  // ผล rate-impact หลังแก้ราคา (แถบเตือนใบที่กระทบ) — ต้องอยู่ก่อน early return (React hook order)
  const [impact, setImpact] = useState<any>(null);
  const [impactBusy, setImpactBusy] = useState(false);
  const [fixBusy, setFixBusy] = useState(false); // กำลังเลือกราคาที่ชนกัน / คัดลอกราคาที่ขาด
  // สลับรอบ/สาขา -> เคลียร์แถบ + bump token (กัน response ที่ค้างท่อกลับมา set แถบของรอบเก่า)
  const impactReqRef = useRef(0);
  useEffect(() => { impactReqRef.current++; setImpact(null); }, [cycle?.id, branchId]);
  // นำเข้าราคาแบบผสาน: ตรวจก่อน (dryRun) -> โชว์ว่าอะไร ใหม่/อัปเดต/เท่าเดิม -> ให้ยืนยันแล้วค่อยเขียนจริง
  const onImportRates = async (files: FileList) => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    // อยู่แท็บไหน = นำเข้าที่นั่น: "ราคาเฉพาะรอบ" -> ลงรอบที่เลือก · "ราคาหลัก" -> ลง Master
    const importCycleId = mode === 'cycle' ? cycle?.id : undefined;
    if (mode === 'cycle' && !importCycleId) return showToast('warning', 'ยังไม่ได้เลือกรอบ');
    const file = files[0];
    if (!file) return;
    if (!/\.xlsx?$/i.test(file.name)) return showToast('error', 'รองรับเฉพาะไฟล์ Excel (.xls/.xlsx)');
    const b64 = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve((r.result as string).split(',')[1]); r.readAsDataURL(file); });
    const clearFile = () => { if (rateFileRef.current) rateFileRef.current.value = ''; };
    setImporting(true);
    let prev: any;
    let nameFixes: Record<string, string> = {};
    try {
      // แท็บ "ราคาเฉพาะรอบ" -> ส่ง cycleId ไปด้วย = นำเข้าลงราคาเฉพาะรอบนั้น ไม่แตะ Master
      // (ราคาจากส่วนกลางเปลี่ยนทุกครึ่งเดือนตามน้ำมัน — ถ้าเขียน Master จะกระทบทุกงวดย้อนหลัง)
      prev = await api('/api/import-rates?dryRun=1', 'POST', { branchId, fileBase64: b64, cycleId: importCycleId });
      // ชื่ออำเภอน่าจะสะกดผิด -> ต้องเลือกชื่อที่ถูกก่อน แล้วเทียบราคาใหม่ด้วยชื่อที่แก้แล้ว
      while (prev.nameIssues?.length) {
        const picked = await pickDistrictNames(prev.nameIssues);
        if (!picked) { setImporting(false); clearFile(); return; }
        nameFixes = { ...nameFixes, ...picked };
        prev = await api('/api/import-rates?dryRun=1', 'POST', { branchId, fileBase64: b64, cycleId: importCycleId, nameFixes });
      }
    } catch (e: any) { setImporting(false); clearFile(); return showToast('error', e.message); }
    setImporting(false);
    if (prev.conflictInFileCount) {
      clearFile();
      return alertBox('นำเข้าไม่ได้ — ในไฟล์มีราคาชนกัน', [
        `ปลายทางเดียวกันแต่ราคาไม่เท่ากัน ${prev.conflictInFileCount} คู่ แก้ไฟล์ให้เหลือราคาเดียวแล้วนำเข้าใหม่:`,
        ...prev.conflictInFile.slice(0, 15).map((x: string) => `• ${x}`),
      ].join('\n'), 'error');
    }

    const money = (n: any) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 2 });
    // โหมดรอบ: ถึงราคาจะ "เท่าเดิม" ก็ยังต้องนำเข้า เพื่อ "ล็อก" ราคาไว้กับรอบนั้น
    //   (ไม่งั้นรอบนี้ยังลอยตาม Master — วันหลังแก้ Master แล้ว Recalculate ยอดจะเปลี่ยนย้อนหลัง)
    if (!prev.createdCount && !prev.updatedCount && !importCycleId) {
      clearFile();
      return alertBox('ไม่มีอะไรต้องเปลี่ยน', [
        `ราคาในไฟล์ตรงกับระบบ ${prev.sameCount} รายการ`,
        // ต้องบอกแถวที่ถูกข้ามเสมอ -> เดิมทีมเห็น "ไม่มีอะไรต้องเปลี่ยน" ทั้งที่ราคาไม่อัปเดต (เหตุจริง เชียงราย 6 ธ.ค.69)
        ...(prev.blockedByFutureCount ? [`⚠️ ข้าม ${prev.blockedByFutureCount} แถว: มีราคาตั้งล่วงหน้าไว้แล้ว — แก้ในหน้า Master โดยตรง`, ...(prev.blockedByFuture || []).slice(0, 10).map((x: string) => `   • ${x}`)] : []),
        ...(prev.missingCount ? [`มีในระบบแต่ไม่มีในไฟล์ ${prev.missingCount} รายการ — คงไว้ตามเดิม`] : []),
        ...(prev.unknownNames || []).map((x: string) => `⚠️ ${x}`),
        ...((prev.unknownNameCount ?? 0) > (prev.unknownNames?.length ?? 0) ? [`⚠️ ...และชื่อที่ไม่เคยพบอีก ${prev.unknownNameCount - prev.unknownNames.length} รายการ`] : []),
        ...(prev.nearDuplicates || []).map((x: string) => `⚠️ ${x}`),
        ...((prev.nearDuplicateCount ?? 0) > (prev.nearDuplicates?.length ?? 0) ? [`⚠️ ...และแถวซ้อนอีก ${prev.nearDuplicateCount - prev.nearDuplicates.length} รายการ`] : []),
      ].join('\n'));
    }
    // แสดงตัวอย่างรายการที่จะเปลี่ยน ให้เห็นราคาเก่า -> ใหม่ ก่อนตัดสินใจ
    const esc = (t: any) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
    const rows = (items: any[], total: number, cap: number, fmt: (x: any) => string) =>
      [...items.slice(0, cap).map(fmt), ...(total > cap ? [`<div style="color:#64748b">...และอีก ${total - cap} รายการ</div>`] : [])].join('');
    const html = [
      `<div style="text-align:left;font-size:13px;line-height:1.7">`,
      // บอกให้ชัดว่าเขียนลงที่ไหน — คนละผลลัพธ์กันมาก (รอบเดียว vs ทุกรอบ)
      importCycleId
        ? `<div style="background:#ECFDF5;border:1px solid #6EE7B7;border-radius:8px;padding:6px 10px;margin-bottom:8px">🔑 ลง <b>ราคาเฉพาะรอบ "${esc(cycle?.name || '')}"</b> — ราคาเดิมของรอบก่อนหน้าไม่เปลี่ยน<div style="color:#047857;font-size:12px">รอบถัดไปที่เปิดใหม่จะสืบทอดราคานี้ไปเอง จนกว่าจะนำเข้าไฟล์ใหม่${prev.cappedCount ? ` (ยกเว้น ${prev.cappedCount} รายการที่มีราคาตั้งล่วงหน้าไว้ — ดูกรอบเหลืองด้านล่าง)` : ''}${prev.createdCount ? ` · ปลายทางใหม่ ${prev.createdCount} รายการจะถูกเพิ่มเข้าราคาหลักด้วย โดยเริ่มมีผล ${esc(cycle?.startDate || '')}` : ''}</div></div>`
        : `<div style="background:#FEF3C7;border:1px solid #FCD34D;border-radius:8px;padding:6px 10px;margin-bottom:8px">⚠️ ลง <b>ราคาหลัก (ทุกรอบ)</b> — มีผลกับทุกงวดที่ไม่มีราคาเฉพาะรอบ<div style="color:#92400E;font-size:12px">ถ้าต้องการให้มีผลเฉพาะงวดเดียว ให้กดแท็บ "ราคาเฉพาะรอบ" ก่อนนำเข้า</div></div>`,
      // ด่านเตือนชื่ออำเภอ (16 ต.ค.69: "ตะพานพิน" สะกดผิด + แถว "เมืองX" ซ้อน "เมือง" ทำใบค้างราคาเก่า) — แสดงก่อนให้กดยืนยัน
      (prev.unknownNames?.length || prev.nearDuplicates?.length)
        ? `<div style="background:#FEF2F2;border:1px solid #FCA5A5;border-radius:8px;padding:6px 10px;margin-bottom:8px">` +
          `<b style="color:#B91C1C">⚠️ ตรวจชื่ออำเภอก่อนนำเข้า</b>` +
          (prev.unknownNames?.length ? `<div style="margin-top:4px"><b>ไม่เคยพบในใบจริง (อาจสะกดผิด — ใบจริงจะไม่ได้ราคานี้) ${prev.unknownNameCount ?? prev.unknownNames.length}</b></div>` +
            rows(prev.unknownNames, prev.unknownNameCount ?? prev.unknownNames.length, 10, (x: any) => `<div>• ${esc(x)}</div>`) : '') +
          (prev.nearDuplicates?.length ? `<div style="margin-top:4px"><b>ซ้อนกับแถวเดิมที่ชื่อเขียนต่างกันเล็กน้อย (ระบบอาจหยิบแถวเก่า) ${prev.nearDuplicateCount ?? prev.nearDuplicates.length}</b></div>` +
            rows(prev.nearDuplicates, prev.nearDuplicateCount ?? prev.nearDuplicates.length, 10, (x: any) => `<div>• ${esc(x)}</div>`) : '') +
          `<div style="color:#991B1B;font-size:12px;margin-top:4px">แก้ชื่อในไฟล์ให้ตรงกับใบจัสทราน หรือปิดแถวเก่าในหน้า Master ก่อน แล้วค่อยนำเข้า</div></div>`
        : '',
      // แถวที่ถูกข้าม — ต้องเห็นก่อนกดยืนยัน (เดิมเห็นแค่ตอนนำเข้าเสร็จ / ไม่เห็นเลยในโหมดรอบ)
      prev.blockedByFutureCount
        ? `<div style="background:#FEF2F2;border:1px solid #FCA5A5;border-radius:8px;padding:6px 10px;margin-bottom:8px">` +
          `<b style="color:#B91C1C">⚠️ ข้าม ${prev.blockedByFutureCount} แถว — แถวเหล่านี้จะไม่ถูกอัปเดต</b>` +
          (prev.blockedByFutureCount ? `<div style="margin-top:4px"><b>มีราคาตั้งล่วงหน้าไว้แล้ว ${prev.blockedByFutureCount}</b></div>` +
            rows(prev.blockedByFuture || [], prev.blockedByFutureCount, 10, (x: any) => `<div>• ${esc(x)}</div>`) : '') +
          `<div style="color:#991B1B;font-size:12px;margin-top:4px">แก้ในหน้า Master (ปิดหรือลบแถวที่ซ้ำ) แล้วนำเข้าใหม่</div></div>`
        : '',
      prev.cappedCount
        ? `<div style="background:#FEF3C7;border:1px solid #FCD34D;border-radius:8px;padding:6px 10px;margin-bottom:8px">` +
          `<b style="color:#92400E">📅 ${prev.cappedCount} รายการมีราคาตั้งล่วงหน้าไว้แล้ว</b>` +
          `<div style="color:#92400E;font-size:12px">ราคาใหม่จากไฟล์จะใช้ถึงวันก่อนราคาที่ตั้งไว้เริ่ม หลังจากนั้นระบบใช้ราคาที่ตั้งล่วงหน้า</div>` +
          rows(prev.capped || [], prev.cappedCount, 10, (x: any) => `<div>• ${esc(x)}</div>`) + `</div>`
        : '',
      `<div><b>🆕 เพิ่มใหม่ ${prev.createdCount}</b> · <b>🔄 อัปเดตราคา ${prev.updatedCount}</b> ·${importCycleId ? `<b>🔒 ล็อกราคาเดิมไว้กับรอบ ${prev.sameCount}</b>` : `⏸️ เท่าเดิม ${prev.sameCount}`}</div>`,
      prev.missingCount ? `<div style="color:#64748b">ℹ️ มีในระบบแต่ไม่มีในไฟล์ ${prev.missingCount} รายการ — คงไว้ตามเดิม (ไม่ลบ)</div>` : '',
      prev.updated?.length ? `<div style="margin-top:10px"><b>🔄 ราคาที่จะเปลี่ยน</b></div>` +
        rows(prev.updated, prev.updatedCount, 15, (u: any) => {
          const pr = Number(u.oldPrice) !== Number(u.newPrice)
            ? `<span style="color:#dc2626">${money(u.oldPrice)}</span> → <b style="color:#059669">${money(u.newPrice)}</b>` : `${money(u.newPrice)}`;
          const th = (u.oldThreshold ?? null) !== (u.newThreshold ?? null)
            ? ` <span style="color:#64748b">· จุดตัด ${u.oldThreshold ?? '-'} → ${u.newThreshold ?? '-'}</span>` : '';
          return `<div>${esc(u.label)} ${pr}${th}</div>`;
        }) : '',
      prev.created?.length ? `<div style="margin-top:10px"><b>🆕 ราคาที่จะเพิ่ม</b></div>` +
        rows(prev.created, prev.createdCount, 10, (c: any) => `<div>${esc(c.label)} <b>${money(c.price)}</b>${c.effectiveTo ? ` <span style="color:#92400E">· ใช้ถึง ${esc(c.effectiveTo)}</span>` : ''}</div>`) : '',
      `</div>`,
    ].join('');
    const ok = await confirmAction({
      title: importCycleId ? `ยืนยันนำเข้าราคาเฉพาะรอบ "${cycle?.name || ''}"` : 'ยืนยันนำเข้าราคาหลัก (ทุกรอบ)',
      html,
      // โหมดรอบล็อกราคาทั้งไฟล์ (รวมที่เท่าเดิม) จึงนับ sameCount ด้วย
      confirmText: `นำเข้า (${prev.createdCount + prev.updatedCount + (importCycleId ? prev.sameCount : 0)} รายการ)`,
    });
    if (!ok) { clearFile(); return; }

    setImporting(true);
    try {
      const res = await api('/api/import-rates', 'POST', { branchId, fileBase64: b64, cycleId: importCycleId, nameFixes });
      showToast('success', (res.cycleMode ? `นำเข้าราคารอบ "${res.cycleName}" สำเร็จ — ` : 'นำเข้าสำเร็จ — ') +
        `เพิ่มใหม่ ${res.createdCount} · อัปเดต ${res.updatedCount} · เท่าเดิม ${res.sameCount}`);
      if (res.summary?.length) alertBox('สรุปการนำเข้าราคา', res.summary.join('\n'));
      reload();
      // 🔒 กฎเหล็ก (เจ้าของกำหนด 9 ก.ย.69): แก้ราคาของรอบไหน ใบในรอบนั้นต้องอัปเดตตาม
      //    ไม่งั้น Dashboard/รายงานต่อทะเบียน โชว์ยอดเก่า -> จ่ายเงินผิด
      // เดิมการแก้ทีละช่องเรียก checkImpact อยู่แล้ว แต่ "นำเข้าไฟล์" ไม่เรียก = ช่องโหว่ใหญ่สุด
      //    เพราะนำเข้าทีเดียวเปลี่ยนหลายสิบราคา กระทบใบเยอะกว่าแก้ทีละช่องมาก
      // เจอจริง: ส.ค.1-15 เชียงใหม่ 102/280 ใบ ราคาในใบ != ราคาปัจจุบัน (ต้อง recalc ทีหลัง -1,349 บาท)
      void checkImpact(res.changedRateIds || []);
    } catch (e: any) { showToast('error', e.message); }
    finally { setImporting(false); clearFile(); }
  };
  const add = async () => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    if (!form.provinceName || !form.price) return showToast('warning', 'กรอกจังหวัดและราคา');
    // Peat mass คิดชิ้นเสมอ · บวกเพิ่มตายตัว = เหมา · เก็บคืน/งานปกติ เลือกเหมา/ชิ้นได้ (เก็บคืนเหมา = ใช้เมื่อเก็บคืนอย่างเดียว)
    const priceType = form.productCategory === 'peat_mass' ? 'piece' : form.productCategory === 'fixed_addon' ? 'flat' : form.priceType;
    const payload: any = {
      ...form, branchId, priceType,
      pieceThreshold: form.pieceThreshold ? +form.pieceThreshold : null,
      minQty: form.minQty ? +form.minQty : null,
      maxQty: form.maxQty ? +form.maxQty : null,
      receiverKeyword: form.receiverKeyword?.trim() || '',
      senderKeyword: form.senderKeyword?.trim() || '',
      productKeyword: form.productKeyword?.trim() || '',
      rateGroup: form.rateGroup?.trim() || '',
    };
    // บันทึก — ถ้า server สงสัยว่าชื่ออำเภอสะกดผิด ให้เลือกชื่อที่ถูกแล้วส่งใหม่ · คืน false = ยังไม่ได้บันทึก
    const send = async (url: string, method: string): Promise<boolean> => {
      for (;;) {
        try { await api(url, method, payload); return true; }
        catch (e: any) {
          const issue = e.data?.nameIssue;
          if (!issue) { showToast('error', e.message); return false; }
          const picked = await pickDistrictNames([issue]);
          if (!picked) return false;
          const good = picked[issue.key];
          if (!good) { payload.confirmName = true; continue; }
          const swap = (d: string) => d.split('+').map((p) => (cleanDistrict(p) === issue.name ? good : p.trim())).join('+');
          const typed = String(payload.districtName).split('+').map((p: string) => p.trim()).find((p: string) => cleanDistrict(p) === issue.name);
          payload.districtName = swap(String(payload.districtName));
          if (typed) payload.destinationName = String(payload.destinationName || '').replace(typed, good);
        }
      }
    };
    if (editId) {
      // จังหวัดเดิมของ rate (ก่อนแก้) — ถ้าฟอร์มเปลี่ยนจังหวัด ใบจังหวัดเดิมต้องถูกตรวจด้วย
      const prevRate = (db.rateMasters as RateMaster[]).find((x) => x.id === editId);
      const prevProv = prevRate?.provinceName && prevRate.provinceName !== payload.provinceName ? [prevRate.provinceName] : [];
      // rate เดิมเป็นแบบ keyword/หมวดพิเศษ (ไม่ผูกจังหวัด) -> ให้ server ตรวจทั้งรอบ (ค่าเดิม client เห็น server ไม่เห็น)
      const wasKeywordBased = !!prevRate && ((prevRate.productCategory || 'normal') !== 'normal' ||
        !!prevRate.receiverKeyword || !!prevRate.senderKeyword || !!prevRate.productKeyword);
      if (!(await send(`/api/rate-masters/${editId}`, 'PUT'))) return;
      showToast('success', 'บันทึกการแก้ไขแล้ว');
      void checkImpact([editId], prevProv, wasKeywordBased); // แก้ผ่านฟอร์มก็เปลี่ยนราคา/เงื่อนไขได้ -> เช็คใบที่กระทบเหมือน saveCell (Codex P2)
    } else {
      if (!(await send('/api/rate-masters', 'POST'))) return;
      showToast('success', 'เพิ่มราคาแล้ว');
    }
    setForm(blank); setEditId(null); reload();
  };
  const startEdit = async (r: RateMaster) => {
    if (!(await confirmPassword('แก้ไขราคา'))) return;
    setForm({
      destinationName: r.destinationName || '', provinceName: r.provinceName || '', provinceShort: r.provinceShort || '',
      districtName: r.districtName || '', priceType: r.priceType, price: r.price, pieceThreshold: r.pieceThreshold ?? '',
      productCategory: r.productCategory || 'normal', minQty: r.minQty ?? '', maxQty: r.maxQty ?? '',
      receiverKeyword: r.receiverKeyword || '', senderKeyword: r.senderKeyword || '', productKeyword: r.productKeyword || '',
      rateGroup: r.rateGroup || '', effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo, status: r.status,
    });
    setEditId(r.id); setAdv(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const cancelEdit = () => { setForm(blank); setEditId(null); };
  const updateGroup = async (r: RateMaster, g: string) => {
    try { await api(`/api/rate-masters/${r.id}`, 'PUT', { rateGroup: g }); showToast('success', 'เปลี่ยนกลุ่มแล้ว'); reload(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const branchGroups: string[] = ((db.branches as Branch[]).find((b) => b.id === branchId)?.rateGroups || []).map((g) => g.name);
  const catLabel = (c?: string) => c === 'collect_back' ? 'เก็บคืน' : c === 'peat_mass' ? 'Peat mass' : c === 'fixed_addon' ? 'บวกเพิ่มตายตัว' : 'งานปกติ';
  if (!branchId) return <EmptyHint text={ALL_BRANCH_HINT} />;

  // กรองเฉพาะสาขาที่กำลังทำงานอยู่เสมอ — ปกติ server กรองมาให้แล้ว (/api/state?branchId=)
  // แต่ถ้า state ถูกโหลดตอนยังไม่เลือกสาขา (เช่น HQ สลับสาขาแล้ว state เก่ายังค้าง)
  // จะได้ราคาปนทุกสาขา -> หน้า Master โชว์จังหวัดของสาขาอื่น (เคสจริง: สาย3 เห็นภาคเหนือ)
  const allRates: RateMaster[] = (db.rateMasters as RateMaster[]).filter((r) => r.branchId === branchId);
  const nm = (s: string) => (s || '').toLowerCase().replace(/\s+/g, '');
  // ราคาที่ "ใช้ได้ในรอบที่เลือก" (ช่วง effectiveFrom/To ทับกับรอบ) — ซ่อนราคาที่หมดอายุ/คนละช่วง เว้นแต่กด "รวมที่หมดอายุ"
  const effForCycle = (r: RateMaster) => !cycle || ((!r.effectiveFrom || r.effectiveFrom <= cycle.endDate) && (!r.effectiveTo || r.effectiveTo >= cycle.startDate));
  const rates = allRates.filter((r) => {
    if (!showExpired && !effForCycle(r)) return false;
    if (filterGroup !== '__all__' && (r.rateGroup || '') !== (filterGroup === '__none__' ? '' : filterGroup)) return false;
    if (fProv && !nm(r.provinceName).includes(nm(fProv))) return false;
    if (fDist && !nm(r.districtName).includes(nm(fDist)) && !nm(r.destinationName).includes(nm(fDist))) return false;
    if (fCat && (r.productCategory || 'normal') !== fCat) return false;
    if (fType && r.priceType !== fType) return false;
    return true;
  });
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allChecked = rates.length > 0 && rates.every((r) => sel.has(r.id));
  const toggleAll = () => setSel(allChecked ? new Set() : new Set(rates.map((r) => r.id)));
  const delOne = async (r: RateMaster) => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    if (!(await confirmDelete(`ราคา ${r.destinationName || r.provinceName}`))) return;
    await api(`/api/rate-masters/${r.id}`, 'DELETE'); reload();
  };
  const bulkDel = async () => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    if (!sel.size) return;
    if (!(await confirmDelete(`ราคา ${sel.size} รายการที่เลือก`))) return;
    await api('/api/rate-masters/bulk-delete', 'POST', { ids: [...sel] });
    showToast('success', `ลบ ${sel.size} รายการแล้ว`);
    setSel(new Set()); reload();
  };

  // ---- ราคาเฉพาะรอบ ----
  const cycleMode = mode === 'cycle' && cycle;
  // กุญแจต้องผูก "โหมด+รอบ" ด้วย — ไม่งั้นบันทึกราคาในรอบหนึ่งแล้วสลับไปอีกรอบ
  // พอกรอกเลขเดิมจะถูกมองว่าเป็นการยิงซ้ำ แล้วไม่บันทึกเงียบๆ (Codex P2)
  const cellKeyOf = (id: string, field: 'price' | 'pieceThreshold') =>
    `${cycleMode ? `c:${cycle?.id || ''}` : 'b'}|${id}:${field}`;
  const ovFor = (r: RateMaster): RateOverride | null =>
    (db.rateOverrides || []).find((o: RateOverride) => o.cycleId === cycle?.id && o.rateMasterId === r.id) || null;
  const effPrice = (r: RateMaster) => { const o = cycleMode ? ovFor(r) : null; return o ? o.price : r.price; };
  const effTh = (r: RateMaster) => { const o = cycleMode ? ovFor(r) : null; return o ? (o.pieceThreshold ?? null) : (r.pieceThreshold ?? null); };
  // บันทึกช่อง: โหมดหลัก -> แก้ราคาหลัก; โหมดเฉพาะรอบ -> upsert override (เก็บราคา+จุดตัดคู่กัน)
  const saveCell = async (r: RateMaster, field: 'price' | 'pieceThreshold', value: number | null) => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    const cellKey = cellKeyOf(r.id, field);
    lastSaved.current.set(cellKey, value); // จำไว้ว่าช่องนี้เพิ่งบันทึกค่าอะไรไป (ใช้กัน onBlur ซ้ำตอน unmount)
    try {
      if (cycleMode) {
        const price = field === 'price' ? (value as number) : effPrice(r);
        const pieceThreshold = field === 'pieceThreshold' ? value : effTh(r);
        await api('/api/rate-overrides/upsert', 'POST', { branchId, cycleId: cycle.id, rateMasterId: r.id, price, pieceThreshold });
        showToast('success', `บันทึกราคาเฉพาะรอบ ${cycle.name}`);
      } else {
        await api(`/api/rate-masters/${r.id}`, 'PUT', { [field]: value });
        showToast('success', 'บันทึกราคาหลักแล้ว');
      }
      reload();
      void checkImpact([r.id]); // ราคาเปลี่ยน -> เช็คว่ากระทบใบที่บันทึกแล้วในรอบนี้ไหม
    } catch (e: any) {
      lastSaved.current.delete(cellKey); // บันทึกไม่สำเร็จ -> ให้ลองใหม่ได้
      showToast('error', e.message);
    }
  };
  const removeOverride = async (r: RateMaster) => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    const o = ovFor(r); if (!o) return;
    await api(`/api/rate-overrides/${o.id}`, 'DELETE');
    // ล้างค่าที่จำไว้ของแถวนี้ ไม่งั้นถ้าผู้ใช้ตั้งราคาเดิมซ้ำอีกครั้งจะถูกมองว่าเป็นการยิงซ้ำแล้วไม่บันทึก
    lastSaved.current.delete(cellKeyOf(r.id, 'price'));
    lastSaved.current.delete(cellKeyOf(r.id, 'pieceThreshold'));
    showToast('success', 'กลับไปใช้ราคาหลักแล้ว'); reload();
    void checkImpact([r.id]); // ลบ override = ราคากลับเป็นหลัก -> ใบที่คิดด้วย override อาจต้องอัปเดต
  };

  // ---- โหมดแก้หลายช่อง (batch) ----
  const pendingCount = Object.keys(pending).length;
  const markPending = (r: RateMaster, field: 'price' | 'pieceThreshold', value: number | null) =>
    !canEdit ? showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)') :
    setPending((p) => ({ ...p, [r.id]: { ...p[r.id], [field]: value } }));
  const clearBatch = () => { setPending({}); lastSaved.current.clear(); setResetKey((k) => k + 1); };
  const saveAll = async () => {
    if (!canEdit) return showToast('warning', 'แก้ราคาได้เฉพาะบัญชีผู้ดูแลราคา (admin)');
    const ids = Object.keys(pending);
    if (!ids.length) return;
    try {
      // บันทึกเป็นชุดครั้งเดียว (แทนการยิงทีละรายการ) -> เขียน DB รอบเดียว ไม่ทำ server ฟรีล่ม
      if (cycleMode) {
        const items = ids.map((id) => {
          const r = (db.rateMasters as RateMaster[]).find((x) => x.id === id);
          if (!r) return null;
          const ch = pending[id];
          return { branchId, cycleId: cycle.id, rateMasterId: id, price: ch.price ?? effPrice(r), pieceThreshold: ch.pieceThreshold !== undefined ? ch.pieceThreshold : effTh(r) };
        }).filter(Boolean);
        await api('/api/rate-overrides/bulk-upsert', 'POST', { items });
      } else {
        const updates = ids.map((id) => {
          const ch = pending[id];
          const u: any = { id };
          if (ch.price !== undefined) u.price = ch.price;
          if (ch.pieceThreshold !== undefined) u.pieceThreshold = ch.pieceThreshold;
          return u;
        });
        await api('/api/rate-masters/bulk-update', 'POST', { updates });
      }
      showToast('success', `บันทึก ${ids.length} ช่อง${cycleMode ? ` (เฉพาะรอบ ${cycle.name})` : ''} แล้ว`);
      setPending({}); reload();
      void checkImpact(ids);
    } catch (e: any) { showToast('error', e.message); }
  };

  // ---- ตรวจใบที่กระทบหลังแก้ราคา แล้ว "อัปเดตอัตโนมัติทันที" ----
  //
  // 🔒 กฎเหล็ก (เจ้าของกำหนด 9 ก.ย.69): แก้ราคาของรอบไหน ใบในรอบนั้นต้องอัปเดตตามทุกครั้ง
  //    Dashboard / รายงานต่อทะเบียน ต้องตรงกับราคาล่าสุดเสมอ — คนดูรายงานเพื่อจ่ายเงินจริง
  // เดิมแค่ขึ้นแถบเตือนให้กดเอง -> ถ้าคนกด "ไว้ก่อน" ใบค้างราคาเก่าเงียบๆ = จ่ายผิด
  //    เจอจริง: ส.ค.1-15 เชียงใหม่ 102/280 ใบ ค้างราคาเก่า (ต้อง recalc ทีหลัง -1,349 บาท)
  //
  // ⚠️ เจ้าของเลือก "อัตโนมัติล้วน" หลังรับทราบความเสี่ยงแล้ว (พิมพ์ราคาผิด = ใบเปลี่ยนทันที)
  //    จึงต้องรายงานผลทุกครั้งว่าแก้กี่ใบ ยอดเปลี่ยนเท่าไร ให้เห็นทันทีถ้าผิดปกติ
  const checkImpact = async (rateMasterIds: string[], extraProvinces: string[] = [], broad = false) => {
    if (!cycle || cycle.status === 'closed' || !rateMasterIds.length) return;
    const token = ++impactReqRef.current; // ทิ้ง response ที่กลับมาช้าหลังสลับรอบ/สาขา (Codex P2)
    // จำรอบ+สาขา ณ ตอนเช็ค — ใช้ตอน apply ด้วย กันผู้ใช้สลับหน้าจอระหว่างรอแล้วอัปเดตผิดที่
    const atCycleId = cycle.id;
    const atBranchId = branchId;
    try {
      const r = await api(`/api/cycles/${atCycleId}/rate-impact`, 'POST', { rateMasterIds, branchId: atBranchId, extraProvinces, broad });
      if (token !== impactReqRef.current) return; // สลับหน้าจอไปแล้ว — ผลนี้เก่า ไม่ใช้
      if (!r?.affected?.length) { setImpact(null); return; }

      // ---- อัปเดตทันที ไม่ต้องถาม ----
      const docNos = r.affected.map((a: any) => (a.docNo || '').trim()).filter(Boolean);
      const skipped = r.affected.length - docNos.length;
      if (!docNos.length) {
        // ใบไม่มีเลข -> recalc แบบระบุใบไม่ได้ (ส่งค่าว่าง server จะคิดทั้งรอบ = อันตราย)
        if (token !== impactReqRef.current) return;   // มีคำขอใหม่กว่าแล้ว อย่าทับ
        setImpact({ ...r, _branchId: atBranchId });
        showToast('error', 'มีใบที่กระทบแต่ไม่มีเลขใบกระจาย — อัปเดตอัตโนมัติไม่ได้ ต้องแก้เอง');
        return;
      }
      setImpactBusy(true);
      try {
        const res = await api(`/api/cycles/${atCycleId}/recalculate`, 'POST', { docNos, branchId: atBranchId });
        const sign = r.totalDelta > 0 ? '+' : '';
        showToast('success', `อัปเดตอัตโนมัติ ${res.count} ใบ · ยอดรอบเปลี่ยน ${sign}${money(r.totalDelta)} บาท`);
        if (skipped > 0) showToast('warning', `ข้าม ${skipped} ใบที่ไม่มีเลขใบกระจาย (ต้องแก้เอง)`);
        // ⚠️ เช็ค token ซ้ำหลัง recalculate (Codex P2) — ระหว่างรอ อาจมีการแก้ราคาครั้งใหม่เข้ามา
        //   ถ้าครั้งใหม่ล้มเหลวแล้วตั้งแถบเตือนไว้ ครั้งเก่าที่สำเร็จต้องไม่ล้างแถบนั้นทิ้ง
        //   ไม่งั้นใบของครั้งใหม่ค้างราคาเก่าโดยไม่มีใครเห็น = ยอดผิดเงียบๆ
        if (token !== impactReqRef.current) return;
        setImpact(null);
        reload();
      } catch (e: any) {
        // อัปเดตไม่สำเร็จ -> คงแถบเตือนไว้ให้กดเอง (ห้ามเงียบ เพราะยอดยังไม่ตรง)
        // แต่ถ้ามีคำขอใหม่กว่าแล้ว อย่าทับผลของคำขอนั้น
        if (token !== impactReqRef.current) return;
        setImpact({ ...r, _branchId: atBranchId });
        showToast('error', `อัปเดตอัตโนมัติไม่สำเร็จ: ${e.message} — กดปุ่มในแถบเตือนเพื่อลองใหม่`);
      } finally { setImpactBusy(false); }
    } catch { /* เช็คไม่ได้ไม่ถือว่าพัง — ผู้ใช้ยัง recalculate เองได้ */ }
  };
  const applyImpact = async () => {
    if (!impact?.affected?.length) return;
    // กรองใบไม่มีเลขออก (ส่งค่าว่างไป server จะกลายเป็น recalc ทั้งรอบ — อันตราย)
    const docNos = impact.affected.map((a: any) => (a.docNo || '').trim()).filter(Boolean);
    const skipped = impact.affected.length - docNos.length;
    if (!docNos.length) { showToast('error', 'ใบที่กระทบไม่มีเลขใบกระจาย — แก้ผ่าน Recalculate ทั้งรอบ (dry-run ก่อน) แทน'); return; }
    if (skipped > 0) showToast('warning', `ข้าม ${skipped} ใบที่ไม่มีเลขใบกระจาย (ต้องแก้เอง)`);
    // ไม่ถามยืนยัน — ปุ่มนี้ใช้เฉพาะตอนอัปเดตอัตโนมัติล้มเหลว ผู้ใช้กดเองอยู่แล้ว = ยืนยันแล้ว
    // (เจ้าของกำหนด "อัตโนมัติล้วน" 9 ก.ย.69) · ยอดที่จะเปลี่ยนแสดงอยู่บนแถบเตือนแล้ว
    setImpactBusy(true);
    try {
      // ใช้รอบ+สาขาจากตอนที่เช็ค (ไม่ใช่ค่าปัจจุบัน) — กันสลับหน้าจอแล้ว apply ผิดที่
      const r = await api(`/api/cycles/${impact.cycleId}/recalculate`, 'POST', { docNos, branchId: impact._branchId });
      showToast('success', `อัปเดต ${r.count} ใบตามราคาใหม่แล้ว`);
      setImpact(null); reload();
    } catch (e: any) { showToast('error', e.message); }
    finally { setImpactBusy(false); }
  };

  // 🔒 r51: ราคาชนกัน (ชื่อเดียวกันราคาไม่เท่ากัน) + ราคาเฉพาะรอบหาย — คิดจากราคาที่งวดนี้ใช้จริงเสมอ ไม่ว่าเปิดแท็บไหน
  const cycleOv: RateOverride[] = cycle ? (db.rateOverrides || []).filter((o: RateOverride) => o.cycleId === cycle.id && o.branchId === branchId) : [];
  const conflicts = cycle ? findRateConflicts(allRates, new Map(cycleOv.map((o) => [o.rateMasterId, o])), cycle.startDate, cycle.endDate) : [];
  const lost = missingCyclePrices(db.cycles, db.rateOverrides || [], db.rateMasters, branchId, cycle, thaiToday());
  const canFix = canEdit && cycle && cycle.status !== 'closed';
  const saveForCycle = async (items: { rateMasterId: string; price: number; pieceThreshold: number | null }[], done: string) => {
    setFixBusy(true);
    try {
      await api('/api/rate-overrides/bulk-upsert', 'POST', { items: items.map((x) => ({ ...x, branchId, cycleId: cycle.id })) });
      showToast('success', done);
      reload();
      void checkImpact(items.map((x) => x.rateMasterId)); // กฎเหล็ก: ราคาเปลี่ยน ใบของงวดต้องตาม
    } catch (e: any) { showToast('error', e.message); }
    finally { setFixBusy(false); }
  };
  const pickConflict = async (c: RateConflict, row: RateConflict['rows'][number]) => {
    if (!(await confirmAction({
      title: `ใช้ราคา ${money(row.price)} ?`,
      text: `${c.label} — ตั้งให้ทั้ง ${c.rows.length} แถวเท่ากัน เฉพาะรอบ "${cycle.name}" · ใบในรอบนี้ที่ใช้ราคานี้จะคำนวณใหม่ทันที`,
      confirmText: `ใช้ ${money(row.price)}`,
    }))) return;
    await saveForCycle(c.rows.map((r) => ({ rateMasterId: r.id, price: row.price, pieceThreshold: row.threshold })), `ตั้งราคา ${c.label} = ${money(row.price)} แล้ว`);
  };
  const copyLost = async () => {
    if (!lost || !(await confirmAction({
      title: `คัดลอกราคาที่ขาด ${lost.missing.length} รายการ?`,
      text: `จาก "${lost.prevName}" มาที่ "${cycle.name}" — รายการที่ตั้งไว้แล้วในรอบนี้ไม่ถูกทับ · ใบที่บันทึกไปแล้วจะคำนวณใหม่ทันที`,
      confirmText: 'คัดลอก',
    }))) return;
    await saveForCycle(lost.missing.map((o) => ({ rateMasterId: o.rateMasterId, price: o.price, pieceThreshold: o.pieceThreshold ?? null })), `คัดลอกราคา ${lost.missing.length} รายการแล้ว`);
  };

  return (
    <Section title="Master ราคาขนส่ง" icon={Tag}>
      {lost && (
        <div className="bg-rose-50 border-2 border-rose-500 rounded-xl p-3 mb-3 text-xs text-rose-900 space-y-2">
          <div className="font-bold flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            ราคาเฉพาะรอบหายไป {lost.missing.length} จาก {lost.prevCount} รายการ (เทียบ "{lost.prevName}") — ตอนนี้ใช้ราคาหลักแทน
          </div>
          {canFix && (
            <button type="button" disabled={fixBusy} onClick={() => { void copyLost(); }} className="bg-rose-600 hover:bg-rose-700 text-white rounded-lg px-4 py-1.5 font-bold disabled:opacity-50">
              คัดลอกที่ขาด {lost.missing.length} รายการ
            </button>
          )}
        </div>
      )}
      {conflicts.length > 0 && (
        <div className="bg-rose-50 border-2 border-rose-500 rounded-xl p-3 mb-3 text-xs text-rose-900 space-y-2">
          <div className="font-bold flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            ราคาชนกัน {conflicts.length} ปลายทาง ในรอบ {cycle.name} — ชื่อเดียวกันแต่ราคาไม่เท่ากัน
          </div>
          <div>ใบที่ไปปลายทางเหล่านี้จะบันทึกไม่ได้ จนกว่าจะเลือกราคาที่ถูก{canFix ? (conflicts.some((c) => !c.masterOnly) ? ' (กดที่ราคา)' : '') : canEdit ? '' : ' — แจ้งผู้ดูแลราคา (admin)'}</div>
          <div className="max-h-64 overflow-y-auto divide-y divide-rose-200">
            {conflicts.map((c) => (
              <div key={c.key} className="py-1.5 flex flex-wrap items-center gap-2">
                <span className="font-semibold min-w-[200px]">{c.label}</span>
                {c.rows.map((r) => (
                  <button key={r.id} type="button" disabled={!canFix || fixBusy || c.masterOnly} onClick={() => { void pickConflict(c, r); }}
                    className="bg-white border border-rose-400 rounded-lg px-2.5 py-1 enabled:hover:bg-rose-100 disabled:cursor-default">
                    <b>{money(r.price)}</b>{r.threshold != null ? ` (จุดตัด ${r.threshold})` : ''} <span className="text-slate-500">แถว "{r.name}" เริ่ม {r.from || '-'}</span>
                  </button>
                ))}
                {c.masterOnly && <span className="w-full">หมวดนี้ใช้ราคาหลักทุกรอบ — {canEdit ? 'กดแท็บ "ราคาหลัก" แล้วแก้ 2 แถวนี้ให้ราคาเท่ากัน' : 'แจ้งผู้ดูแลราคา (admin) ให้แก้ 2 แถวนี้ให้เท่ากัน'}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
      {/* 🚨 แถบนี้ขึ้นเฉพาะตอน "อัปเดตอัตโนมัติไม่สำเร็จ" — ปกติระบบอัปเดตให้เองเงียบๆ แล้วแจ้งผลเป็น toast
          ยอดยังไม่ตรงกับราคาล่าสุด = รายงาน/Dashboard ผิดอยู่ จึงต้องแดงและไม่มีปุ่มปิดทิ้ง */}
      {impact && (
        <div className="bg-rose-50 border-2 border-rose-500 rounded-xl p-3 mb-3 text-xs text-rose-900 space-y-2">
          <div className="font-bold flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            ⚠️ ยอดยังไม่อัปเดต {impact.affected.length} ใบ ในรอบ {impact.cycleName}
            (ยอดรวมจะเปลี่ยน {impact.totalDelta > 0 ? '+' : ''}{money(impact.totalDelta)} บาท)
          </div>
          <div className="font-semibold">
            รายงานต่อทะเบียนและ Dashboard ยังแสดงยอดเก่าอยู่ — ต้องกดอัปเดตให้เสร็จ
          </div>
          <div className="max-h-32 overflow-y-auto space-y-0.5">
            {impact.affected.map((a: any) => (
              <div key={a.docNo}>• {a.docNo} ({a.plate}): ฿{money(a.old)} → ฿{money(a.new)} ({a.delta > 0 ? '+' : ''}{money(a.delta)})</div>
            ))}
          </div>
          <div className="flex gap-2">
            <button onClick={() => { void applyImpact(); }} disabled={impactBusy}
              className="bg-rose-600 hover:bg-rose-700 text-white rounded-lg px-4 py-1.5 font-bold disabled:opacity-50">
              {impactBusy ? 'กำลังอัปเดต...' : `อัปเดต ${impact.affected.length} ใบตามราคาใหม่`}
            </button>
          </div>
        </div>
      )}
      {/* สิทธิ์แก้ราคา: เฉพาะบัญชีผู้ดูแลราคา (admin) — คนอื่นดูได้อย่างเดียว (server บังคับอีกชั้น) */}
      {!canEdit && (
        <div className="bg-slate-100 border border-slate-300 rounded-xl p-3 mb-3 text-xs text-slate-700 flex items-center gap-2 font-semibold">
          <Lock className="w-4 h-4 shrink-0" />
          โหมดดูอย่างเดียว — การแก้ไข/นำเข้าราคา ทำได้เฉพาะบัญชีผู้ดูแลราคา (admin)
        </div>
      )}
      {/* นำเข้า/เทมเพลตราคาจาก Excel */}
      <div className="flex flex-wrap items-center gap-2 mb-3 bg-emerald-50 border border-emerald-200 rounded-xl p-2.5">
        <span className="text-xs font-semibold text-emerald-800">📥 นำเข้าราคาทั้งสาขาจาก Excel:</span>
        <button type="button" onClick={() => downloadRateTemplate()} className="bg-white border border-emerald-400 text-emerald-700 rounded-lg px-3 py-1.5 text-xs font-semibold flex items-center gap-1"><FileSpreadsheet className="w-3.5 h-3.5" />ดาวน์โหลดเทมเพลต</button>
        <input ref={rateFileRef} type="file" aria-label="นำเข้าราคา Excel" accept=".xls,.xlsx" className="hidden" onChange={(e) => e.target.files && onImportRates(e.target.files)} />
        <button type="button" disabled={importing || !branchId || !canEdit} title={canEdit ? '' : 'เฉพาะบัญชีผู้ดูแลราคา (admin)'} onClick={() => rateFileRef.current?.click()} className="bg-emerald-600 disabled:bg-natural-muted text-white rounded-lg px-3 py-1.5 text-xs font-semibold flex items-center gap-1"><UploadCloud className="w-3.5 h-3.5" />{importing ? 'กำลังนำเข้า...' : 'นำเข้าราคา (.xlsx)'}</button>
        <button type="button" disabled={!canEdit || !allRates.length}
          title={!canEdit ? 'เฉพาะบัญชีผู้ดูแลราคา (admin)' : cycleMode ? `ดาวน์โหลด "ราคาเฉพาะรอบ ${cycle?.name}" ตามที่จอแสดง (รูปแบบเดียวกับไฟล์นำเข้า)` : 'ดาวน์โหลดราคาหลักเป็น Excel รูปแบบเดียวกับไฟล์นำเข้า'}
          // ส่งออกตาม "โหมดที่เปิดอยู่" — โหมดเฉพาะรอบต้องได้ราคาเฉพาะรอบ ไม่ใช่ราคาหลัก (ดูเหตุผลที่ exportRatesToExcel)
          onClick={() => exportRatesToExcel(
            db.branches.find((b) => b.id === branchId)?.name || 'สาขา', allRates,
            cycleMode ? {
              name: cycle!.name, startDate: cycle!.startDate, endDate: cycle!.endDate,
              overrides: new Map((db.rateOverrides || [])
                .filter((o: RateOverride) => o.cycleId === cycle!.id && o.branchId === branchId)
                .map((o: RateOverride) => [o.rateMasterId, { price: Number(o.price), pieceThreshold: o.pieceThreshold ?? null }])),
            } : undefined,
          )}
          className="bg-white border border-emerald-400 disabled:opacity-40 text-emerald-700 rounded-lg px-3 py-1.5 text-xs font-semibold flex items-center gap-1"><FileSpreadsheet className="w-3.5 h-3.5" />{cycleMode ? 'ส่งออกราคาเฉพาะรอบ' : 'ส่งออกราคาหลัก'} ({allRates.length})</button>
        <span className="text-[11px] text-emerald-700/80">เหมาต่ออำเภอ + ชิ้นต่อจังหวัด/อำเภอ · ระบบเทียบ max ให้อัตโนมัติ</span>
      </div>

      {/* สวิตช์ ราคาหลัก / ราคาเฉพาะรอบ */}
      <div className="flex flex-wrap items-center gap-2 mb-3 text-xs">
        <button onClick={() => setMode('base')} className={`px-3 py-1.5 rounded-full font-semibold border ${mode === 'base' ? 'bg-brand-navy text-white border-brand-navy' : 'border-natural-border text-natural-muted'}`}>ราคาหลัก (ทุกรอบ)</button>
        <button onClick={() => setMode('cycle')} disabled={!cycle} className={`px-3 py-1.5 rounded-full font-semibold border disabled:opacity-40 ${mode === 'cycle' ? 'bg-amber-500 text-white border-amber-500' : 'border-natural-border text-natural-muted'}`}>
          🏷️ ราคาเฉพาะรอบ{cycle ? `: ${cycle.name}` : ' (เลือกรอบก่อน)'}
        </button>
        {cycleMode && <span className="text-amber-700">แก้ราคา/จุดตัด = ทับเฉพาะรอบนี้ · รอบอื่นใช้ราคาหลัก</span>}
        <button type="button" onClick={() => { if (batch && pendingCount) clearBatch(); setBatch(!batch); }}
          className={`px-3 py-1.5 rounded-full font-semibold border ${batch ? 'bg-violet-600 text-white border-violet-600' : 'border-natural-border text-natural-muted'}`}>
          ✏️ แก้หลายช่อง{batch ? ' (เปิด)' : ''}
        </button>
        {batch && (
          <span className="flex items-center gap-2">
            <button type="button" onClick={saveAll} disabled={!pendingCount}
              className="bg-emerald-600 disabled:opacity-40 text-white rounded-full px-4 py-1.5 font-bold flex items-center gap-1"><Save className="w-3.5 h-3.5" />บันทึกทั้งหมด ({pendingCount})</button>
            {pendingCount > 0 && <button type="button" onClick={clearBatch} className="text-rose-600 underline">ยกเลิก</button>}
          </span>
        )}
        {branchGroups.length > 0 && (
          <label className="flex items-center gap-1 text-xs text-natural-muted ml-auto">
            กรองกลุ่ม:
            <select aria-label="กรองกลุ่มราคา" value={filterGroup} onChange={(e) => setFilterGroup(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1 text-xs font-semibold text-brand-navy">
              <option value="__all__">ทุกกลุ่ม</option>
              {branchGroups.map((g) => <option key={g} value={g}>{g}</option>)}
              <option value="__none__">— ไม่ระบุกลุ่ม (ใช้ร่วม) —</option>
            </select>
          </label>
        )}
      </div>

      {/* ตัวกรองตารางราคา */}
      <div className="flex flex-wrap items-center gap-2 mb-3 text-xs bg-natural-secondary/60 border border-natural-border rounded-lg p-2">
        <span className="text-natural-muted font-semibold flex items-center gap-1"><Filter className="w-3.5 h-3.5" />กรอง:</span>
        <input aria-label="กรองจังหวัด" placeholder="จังหวัด" value={fProv} onChange={(e) => setFProv(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1 w-28" />
        <input aria-label="กรองอำเภอ/ปลายทาง" placeholder="อำเภอ / ปลายทาง" value={fDist} onChange={(e) => setFDist(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1 w-36" />
        <select aria-label="กรองหมวด" value={fCat} onChange={(e) => setFCat(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1">
          <option value="">ทุกหมวด</option>
          <option value="normal">งานปกติ</option>
          <option value="collect_back">เก็บคืน</option>
          <option value="peat_mass">Peat mass</option>
          <option value="fixed_addon">บวกเพิ่มตายตัว</option>
        </select>
        <select aria-label="กรองประเภท" value={fType} onChange={(e) => setFType(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1">
          <option value="">ทุกประเภท</option>
          <option value="flat">เหมา</option>
          <option value="piece">ชิ้น</option>
        </select>
        {(fProv || fDist || fCat || fType) && (
          <button type="button" onClick={() => { setFProv(''); setFDist(''); setFCat(''); setFType(''); }} className="text-natural-muted hover:text-rose-600 font-semibold underline">ล้างตัวกรอง</button>
        )}
        <button type="button" onClick={() => setShowExpired((v) => !v)} title="สลับแสดงเฉพาะราคาที่ใช้ในรอบนี้ / รวมราคาที่หมดอายุด้วย"
          className={`ml-auto px-2.5 py-1 rounded-full font-semibold border ${showExpired ? 'bg-amber-500 text-white border-amber-500' : 'border-natural-border text-natural-muted'}`}>
          {showExpired ? '⏱ รวมราคาหมดอายุ' : `✅ เฉพาะรอบ ${cycle?.name || 'นี้'}`}
        </button>
        <span className="text-natural-muted">{rates.length}/{allRates.length} รายการ</span>
      </div>

      <div className="flex flex-wrap gap-2 mb-3 text-sm items-center">
        <input aria-label="ปลายทาง" placeholder="ปลายทาง" value={form.destinationName} onChange={(e) => setForm({ ...form, destinationName: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-32" />
        <input aria-label="จังหวัด" placeholder="จังหวัด" value={form.provinceName} onChange={(e) => setForm({ ...form, provinceName: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-28" />
        <input aria-label="อำเภอ" placeholder="อำเภอ" value={form.districtName} onChange={(e) => setForm({ ...form, districtName: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-24" />
        <select aria-label="ประเภทสินค้า" value={form.productCategory} onChange={(e) => setForm({ ...form, productCategory: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5">
          <option value="normal">งานปกติ</option><option value="collect_back">เก็บคืน</option><option value="peat_mass">Peat mass</option><option value="fixed_addon">บวกเพิ่มตายตัว (+700)</option>
        </select>
        <select aria-label="ประเภทราคา" value={form.priceType} onChange={(e) => setForm({ ...form, priceType: e.target.value })} disabled={form.productCategory === 'peat_mass' || form.productCategory === 'fixed_addon'} className="border border-natural-border rounded-lg px-2 py-1.5 disabled:opacity-50">
          <option value="flat">ราคาเหมา</option><option value="piece">ราคาชิ้น</option>
        </select>
        <input type="number" aria-label="ราคา" placeholder="ราคา" value={form.price || ''} onChange={(e) => setForm({ ...form, price: +e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-24" />
        <input type="number" aria-label="จุดตัดชิ้น" placeholder="จุดตัดชิ้น" title="≤จุดตัด=เหมา, >จุดตัด=ชิ้น (เว้นว่าง=ไม่ใช้)" value={form.pieceThreshold} onChange={(e) => setForm({ ...form, pieceThreshold: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-24" />
        <button onClick={add} className={`${editId ? 'bg-amber-600' : 'bg-brand-navy'} text-white rounded-lg px-3 py-1.5 font-semibold`}>{editId ? '✎ บันทึกแก้ไข' : 'เพิ่ม'}</button>
        {editId && <button onClick={cancelEdit} className="border border-natural-border rounded-lg px-3 py-1.5 text-sm font-semibold">ยกเลิก</button>}
        <button onClick={() => setAdv(!adv)} className="text-xs text-brand-navy font-semibold underline">{adv ? 'ซ่อน' : 'เงื่อนไขพิเศษ'}</button>
        {sel.size > 0 && (
          <button onClick={bulkDel} className="bg-red-600 text-white rounded-lg px-3 py-1.5 font-semibold flex items-center gap-1 ml-auto">
            <Trash2 className="w-4 h-4" />ลบที่เลือก ({sel.size})
          </button>
        )}
      </div>
      {adv && (
        <div className="flex flex-wrap gap-2 mb-3 text-sm items-center bg-amber-50 border border-amber-200 rounded-lg p-2">
          <span className="text-[11px] text-amber-800 font-semibold">เงื่อนไขพิเศษ (เว้นว่าง=ไม่ใช้):</span>
          {branchGroups.length > 0 ? (
            <select aria-label="กลุ่มราคา" value={form.rateGroup} onChange={(e) => setForm({ ...form, rateGroup: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5">
              <option value="">ทุกกลุ่ม</option>
              {branchGroups.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
          ) : (
            <input aria-label="กลุ่มราคา" placeholder="กลุ่มราคา" value={form.rateGroup} onChange={(e) => setForm({ ...form, rateGroup: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-24" />
          )}
          <input aria-label="ผู้รับ" placeholder="เฉพาะผู้รับ" value={form.receiverKeyword} onChange={(e) => setForm({ ...form, receiverKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-28" />
          <input aria-label="ผู้ส่ง" placeholder="เฉพาะผู้ส่ง" value={form.senderKeyword} onChange={(e) => setForm({ ...form, senderKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-28" />
          <input aria-label="สินค้า" placeholder="เฉพาะสินค้า" value={form.productKeyword} onChange={(e) => setForm({ ...form, productKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-28" />
          <input type="number" aria-label="กล่องต่ำสุด" placeholder="กล่อง≥" value={form.minQty} onChange={(e) => setForm({ ...form, minQty: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-20" />
          <input type="number" aria-label="กล่องสูงสุด" placeholder="กล่อง≤" value={form.maxQty} onChange={(e) => setForm({ ...form, maxQty: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-20" />
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-natural-muted text-left border-b border-natural-border">
              <th className="w-8 py-1.5 px-1"><input type="checkbox" aria-label="เลือกทั้งหมด" checked={allChecked} onChange={toggleAll} /></th>
              {branchGroups.length > 0 && <th className="py-1.5 px-1">กลุ่ม</th>}
              {['ปลายทาง', 'จังหวัด', 'อำเภอ', 'หมวด', 'ประเภท', 'ราคา', 'จุดตัดชิ้น', 'เริ่มใช้'].map((c) => <th key={c} className="py-1.5 px-1">{c}</th>)}
              <th className="w-8"></th>
            </tr>
          </thead>
          <tbody>
            {rates.map((r) => (
              <tr key={r.id} className={`border-b border-natural-border/60 ${sel.has(r.id) ? 'bg-red-50' : ''}`}>
                <td className="py-1.5 px-1"><input type="checkbox" aria-label={`เลือก ${r.destinationName}`} checked={sel.has(r.id)} onChange={() => toggle(r.id)} /></td>
                {branchGroups.length > 0 && (
                  <td className="py-1.5 px-1">
                    <select aria-label={`กลุ่ม ${r.destinationName}`} value={r.rateGroup || ''} onChange={(e) => updateGroup(r, e.target.value)}
                      className="border border-natural-border rounded px-1 py-0.5 text-xs font-semibold text-brand-navy">
                      <option value="">ใช้ร่วม</option>
                      {branchGroups.map((g) => <option key={g} value={g}>{g}</option>)}
                    </select>
                  </td>
                )}
                <td className="py-1.5 px-1 font-semibold text-brand-navy">{r.destinationName}</td>
                <td className="py-1.5 px-1">{r.provinceName}</td>
                <td className="py-1.5 px-1">{r.districtName}</td>
                <td className="py-1.5 px-1">{(r.productCategory && r.productCategory !== 'normal') ? <span className="text-amber-700 font-semibold">{catLabel(r.productCategory)}</span> : <span className="text-natural-muted">ปกติ</span>}</td>
                <td className="py-1.5 px-1">{r.priceType === 'flat' ? 'เหมา' : 'ชิ้น'}</td>
                <td className="py-1.5 px-1">
                  {/* แสดงทศนิยม 2 ตำแหน่งเสมอ (เจ้าของสั่ง 9 ก.ย.69) — เดิม 7.5 กับ 3100 แสดงไม่เท่ากัน อ่านเทียบยาก
                      ใช้ toFixed(2) แค่ตอน "แสดง" เท่านั้น · ค่าที่บันทึกยังเป็นตัวเลขเดิม (+e.target.value)
                      step="0.01" ให้กรอกทศนิยมได้ ไม่ถูกเบราว์เซอร์ปัดเป็นจำนวนเต็ม */}
                  <input type="number" step="0.01" key={`p-${r.id}-${cycleMode ? 'c' : 'b'}-${effPrice(r)}-${resetKey}`} defaultValue={Number(effPrice(r)).toFixed(2)} aria-label={`ราคา ${r.destinationName}`}
                    onBlur={(e) => { const v = +e.target.value; if (v === lastSaved.current.get(cellKeyOf(r.id, 'price'))) return; if (v !== effPrice(r)) { batch ? markPending(r, 'price', v) : saveCell(r, 'price', v); } }}
                    className={`w-24 border rounded px-1 py-0.5 text-xs text-right outline-none ${pending[r.id]?.price !== undefined ? 'border-violet-500 bg-violet-50 ring-1 ring-violet-300' : cycleMode && ovFor(r) ? 'border-amber-400 bg-amber-50' : 'border-natural-border'} focus:border-brand-navy`} />
                  {pending[r.id]?.price !== undefined ? <span className="text-[9px] text-violet-700 ml-0.5 font-bold">รอบันทึก</span> : cycleMode && ovFor(r) && <span className="text-[9px] text-amber-700 ml-0.5">เฉพาะรอบ</span>}
                </td>
                <td className="py-1.5 px-1">
                  <input type="number" key={`t-${r.id}-${cycleMode ? 'c' : 'b'}-${effTh(r) ?? ''}-${resetKey}`} defaultValue={effTh(r) ?? ''} placeholder="-" aria-label={`จุดตัด ${r.destinationName}`}
                    onBlur={(e) => { const raw = e.target.value.trim(); const v = raw === '' ? null : +raw; if (v === lastSaved.current.get(cellKeyOf(r.id, 'pieceThreshold'))) return; if (v !== effTh(r)) { batch ? markPending(r, 'pieceThreshold', v) : saveCell(r, 'pieceThreshold', v); } }}
                    className={`w-16 border rounded px-1 py-0.5 text-xs text-right outline-none ${pending[r.id]?.pieceThreshold !== undefined ? 'border-violet-500 bg-violet-50 ring-1 ring-violet-300' : cycleMode && ovFor(r) ? 'border-amber-400 bg-amber-50' : 'border-natural-border'} focus:border-brand-navy`} />
                </td>
                <td className="py-1.5 px-1">{r.effectiveFrom}</td>
                <td className="py-1.5 px-1 whitespace-nowrap">
                  {cycleMode && ovFor(r) && <button type="button" title="กลับไปใช้ราคาหลัก" onClick={() => removeOverride(r)} className="text-amber-600 hover:text-amber-800 mr-1"><RefreshCw className="w-3.5 h-3.5 inline" /></button>}
                  <button type="button" title="แก้ไข (ใส่รหัส)" onClick={() => startEdit(r)} className="text-brand-navy hover:text-amber-700 font-semibold mr-2">✎</button>
                  <button type="button" title="ลบ" onClick={() => delOne(r)} className="text-red-400 hover:text-red-600"><Trash2 className="w-3.5 h-3.5 inline" /></button>
                </td>
              </tr>
            ))}
            {rates.length === 0 && <tr><td colSpan={branchGroups.length > 0 ? 11 : 10} className="py-6 text-center text-natural-muted">ไม่มีราคา (ลองเปลี่ยนตัวกรองกลุ่ม)</td></tr>}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

// ===========================================================================
// Tab: เงื่อนไขตัวหาร + กลุ่มผู้รับ
// ===========================================================================
function RulesTab({ db, api, branchId, reload, showToast }: any) {
  const blank = { ruleName: '', senderKeyword: 'ซีโน', receiverKeyword: '', provinceKeyword: '', receiverGroupId: db.receiverGroups[0]?.id || '', productKeyword: '', productSizeKeyword: '', divisor: 3, roundingMethod: 'half_up', applyLevel: 'receipt', status: 'active', effectiveFrom: '2020-01-01', effectiveTo: null };
  const [form, setForm] = useState<any>(blank);
  const [editId, setEditId] = useState<string | null>(null);
  const [fSender, setFSender] = useState('');
  const [fGroup, setFGroup] = useState('');
  const [newRecv, setNewRecv] = useState('');
  const [newSend, setNewSend] = useState('');
  const add = async () => {
    if (!form.productKeyword) return showToast('warning', 'กรอกชื่อสินค้า');
    if (editId) {
      await api(`/api/conversion-rules/${editId}`, 'PUT', { ...form, ruleName: form.ruleName || `${form.productKeyword} หาร ${form.divisor}` });
      showToast('success', 'บันทึกการแก้ไขแล้ว');
    } else {
      await api('/api/conversion-rules', 'POST', { ...form, branchId, ruleName: form.ruleName || `${form.productKeyword} หาร ${form.divisor}` });
      showToast('success', 'เพิ่มกฎแล้ว');
    }
    setForm(blank); setEditId(null); reload();
  };
  const startEdit = async (r: ProductConversionRule) => {
    if (!(await confirmPassword('แก้ไขกฎตัวหาร'))) return;
    setForm({ ruleName: r.ruleName, senderKeyword: r.senderKeyword, receiverKeyword: r.receiverKeyword || '', provinceKeyword: r.provinceKeyword || '', receiverGroupId: r.receiverGroupId, productKeyword: r.productKeyword, productSizeKeyword: r.productSizeKeyword, divisor: r.divisor, roundingMethod: r.roundingMethod, applyLevel: r.applyLevel, status: r.status, effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo });
    setEditId(r.id);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const cancelEdit = () => { setForm(blank); setEditId(null); };
  const norm = (s: string) => (s || '').toLowerCase().replace(/\s+/g, '');
  const filteredRules: ProductConversionRule[] = db.conversionRules.filter((r: ProductConversionRule) =>
    (!fSender || norm(r.senderKeyword).includes(norm(fSender))) &&
    (!fGroup || r.receiverGroupId === fGroup)
  );
  // ค่าที่เคยใช้ (สำหรับ datalist combobox)
  const uniq = (arr: string[]) => [...new Set(arr.filter(Boolean))];
  const senderOpts = uniq(db.conversionRules.map((r: ProductConversionRule) => r.senderKeyword));
  const receiverOpts = uniq(db.conversionRules.map((r: ProductConversionRule) => r.receiverKeyword || ''));
  const productOpts = uniq(db.conversionRules.map((r: ProductConversionRule) => r.productKeyword));
  const sizeOpts = uniq(db.conversionRules.map((r: ProductConversionRule) => r.productSizeKeyword));
  // รายชื่อ "ที่หาร 3" รวมจากทุกกฎ — เพิ่ม/ลบที่นี่ sync เข้าทุกกฎ
  const splitKw = (s: string) => (s || '').split('|').map((x) => x.trim()).filter(Boolean);
  const allReceivers: string[] = [...new Set(db.conversionRules.flatMap((r: ProductConversionRule) => splitKw(r.receiverKeyword || '')))] as string[];
  const allSenders: string[] = [...new Set(db.conversionRules.flatMap((r: ProductConversionRule) => splitKw(r.senderKeyword || '')))] as string[];
  const syncName = async (field: 'receiverKeyword' | 'senderKeyword', name: string, op: 'add' | 'remove') => {
    const nm = name.trim();
    if (!nm) return;
    if (!db.conversionRules.length) return showToast('warning', 'ยังไม่มีกฎตัวหาร — เพิ่มกฎอย่างน้อย 1 ข้อก่อน');
    for (const r of db.conversionRules as ProductConversionRule[]) {
      const cur = splitKw((r as any)[field] || '');
      const has = cur.includes(nm);
      if (op === 'add' && !has) await api(`/api/conversion-rules/${r.id}`, 'PUT', { [field]: [...cur, nm].join('|') });
      if (op === 'remove' && has) await api(`/api/conversion-rules/${r.id}`, 'PUT', { [field]: cur.filter((x) => x !== nm).join('|') });
    }
    reload();
  };
  if (!branchId) return <EmptyHint text={ALL_BRANCH_HINT} />;
  return (
    <div className="flex flex-col gap-5">
      {/* 📋 รายชื่อที่หาร 3 (ใช้ร่วมทุกกฎ) */}
      <Section title="รายชื่อผู้รับ / ผู้ส่ง ที่หาร 3 (จดจำไว้ใช้ทุกกฎ)" icon={Filter}>
        <p className="text-xs text-natural-muted mb-3">เพิ่ม/ลบชื่อที่นี่ที่เดียว ระบบจะบันทึกเข้า <b>ทุกกฎตัวหาร</b> อัตโนมัติ ({db.conversionRules.length} กฎ) — ทำให้หาร 3 แม่นยำ ไม่ต้องไปแก้ทีละกฎ</p>
        <div className="grid md:grid-cols-2 gap-4">
          {/* ผู้รับ */}
          <div className="bg-natural-bg rounded-xl p-3">
            <div className="font-bold text-sm text-brand-navy mb-2">👤 ผู้รับที่หาร 3 ({allReceivers.length})</div>
            <div className="flex flex-wrap gap-1.5 mb-2 min-h-[28px]">
              {allReceivers.length === 0 && <span className="text-xs text-natural-muted">ยังไม่มี — ว่าง = หารทุกผู้รับ</span>}
              {allReceivers.map((n) => (
                <span key={n} className="inline-flex items-center gap-1 bg-white border border-brand-navy/30 rounded-full pl-2.5 pr-1 py-0.5 text-xs">
                  {n}
                  <button type="button" title="ลบ" onClick={() => syncName('receiverKeyword', n, 'remove')} className="text-natural-muted hover:text-rose-600 font-bold w-4">×</button>
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <input value={newRecv} onChange={(e) => setNewRecv(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { syncName('receiverKeyword', newRecv, 'add'); setNewRecv(''); } }} placeholder="พิมพ์ชื่อผู้รับ เช่น รำพึงรีสอร์ท" className="flex-1 border border-natural-border rounded-lg px-2 py-1.5 text-sm" />
              <button onClick={() => { syncName('receiverKeyword', newRecv, 'add'); setNewRecv(''); }} className="bg-brand-red text-white rounded-lg px-3 text-sm font-semibold">เพิ่ม</button>
            </div>
          </div>
          {/* ผู้ส่ง */}
          <div className="bg-natural-bg rounded-xl p-3">
            <div className="font-bold text-sm text-brand-navy mb-2">🚚 ผู้ส่งที่หาร 3 ({allSenders.length})</div>
            <div className="flex flex-wrap gap-1.5 mb-2 min-h-[28px]">
              {allSenders.length === 0 && <span className="text-xs text-natural-muted">ยังไม่มี</span>}
              {allSenders.map((n) => (
                <span key={n} className="inline-flex items-center gap-1 bg-white border border-brand-navy/30 rounded-full pl-2.5 pr-1 py-0.5 text-xs">
                  {n}
                  <button type="button" title="ลบ" onClick={() => syncName('senderKeyword', n, 'remove')} className="text-natural-muted hover:text-rose-600 font-bold w-4">×</button>
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <input value={newSend} onChange={(e) => setNewSend(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { syncName('senderKeyword', newSend, 'add'); setNewSend(''); } }} placeholder="พิมพ์ชื่อผู้ส่ง เช่น ซีโน" className="flex-1 border border-natural-border rounded-lg px-2 py-1.5 text-sm" />
              <button onClick={() => { syncName('senderKeyword', newSend, 'add'); setNewSend(''); }} className="bg-brand-red text-white rounded-lg px-3 text-sm font-semibold">เพิ่ม</button>
            </div>
          </div>
        </div>
        <p className="text-[11px] text-natural-muted mt-2">💡 ชื่อเฉพาะราย ใส่ชื่อให้ครบ (เช่น "รำพึงรีสอร์ท" ไม่ใช่ "รำพึง") · ชื่อแบรนด์ครอบทุกสาขาใส่คำแบรนด์ได้ (เช่น "ไทยลอตเต้")</p>
      </Section>

      <Section title="เงื่อนไขแปลงจำนวนสินค้า (ตัวหาร)" icon={Filter}>
        <p className="text-xs text-natural-muted mb-3">ต้องตรงทุกข้อ: ผู้ส่งเข้าคำ + (ผู้รับเข้าคำ ถ้าระบุ) + กลุ่มผู้รับตรง + ชื่อสินค้า + ขนาด → หารตามตัวหาร (คำนวณแยกตามเลขใบรับสินค้า)<br /><span className="text-brand-navy">💡 ช่อง "สินค้า" และ "ผู้รับ" ใส่หลายคำคั่นด้วย <b>|</b> ได้ เช่น <b>ยูบี|ยูปี</b> · ช่องผู้รับเว้นว่าง = ทุกผู้รับ</span></p>
        <div className="flex flex-wrap gap-2 mb-3 text-sm">
          <input list="rule-senders" aria-label="ผู้ส่ง (keyword)" placeholder="ผู้ส่ง (พิมพ์ใหม่ได้)" value={form.senderKeyword} onChange={(e) => setForm({ ...form, senderKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-32" />
          <input list="rule-receivers" aria-label="ผู้รับ (keyword)" placeholder="ผู้รับ (ว่าง=ทุกคน)" value={form.receiverKeyword} onChange={(e) => setForm({ ...form, receiverKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-36" />
          <select aria-label="กลุ่มผู้รับสินค้า" value={form.receiverGroupId} onChange={(e) => setForm({ ...form, receiverGroupId: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5">
            {db.receiverGroups.map((g: ReceiverGroup) => <option key={g.id} value={g.id}>{g.groupName}</option>)}
          </select>
          <input list="rule-products" aria-label="ชื่อสินค้า" placeholder="สินค้า (พิมพ์ใหม่ได้)" value={form.productKeyword} onChange={(e) => setForm({ ...form, productKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-32" />
          <input list="rule-sizes" aria-label="ขนาดสินค้า" placeholder="ขนาด เช่น 14 กรัม" value={form.productSizeKeyword} onChange={(e) => setForm({ ...form, productSizeKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-28" />
          <input aria-label="จังหวัด (keyword)" placeholder="จังหวัด (ว่าง=ทุกจังหวัด)" title="ใส่ชื่อจังหวัดปลายทาง เช่น นครปฐม เพื่อหารเฉพาะจังหวัดนั้น (ว่าง=ทุกจังหวัด, หลายคำคั่น |)" value={form.provinceKeyword} onChange={(e) => setForm({ ...form, provinceKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-36" />
          <input type="number" aria-label="ตัวหาร" placeholder="ตัวหาร" value={form.divisor} onChange={(e) => setForm({ ...form, divisor: +e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-20" />
          <label className="flex items-center gap-1 text-xs text-natural-muted">เริ่มใช้<input type="date" aria-label="วันเริ่มใช้กฎ" value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5" /></label>
          <button onClick={add} className={`${editId ? 'bg-amber-600' : 'bg-brand-navy'} text-white rounded-lg px-3 font-semibold`}>{editId ? '✎ บันทึกแก้ไข' : 'เพิ่ม'}</button>
          {editId && <button onClick={cancelEdit} className="border border-natural-border rounded-lg px-3 font-semibold">ยกเลิก</button>}
          <datalist id="rule-senders">{senderOpts.map((s) => <option key={s} value={s} />)}</datalist>
          <datalist id="rule-receivers">{receiverOpts.map((s) => <option key={s} value={s} />)}</datalist>
          <datalist id="rule-products">{productOpts.map((s) => <option key={s} value={s} />)}</datalist>
          <datalist id="rule-sizes">{sizeOpts.map((s) => <option key={s} value={s} />)}</datalist>
        </div>

        {/* ตัวกรอง: ผู้ส่ง / กลุ่มผู้รับ */}
        <div className="flex flex-wrap items-center gap-2 mb-2 text-sm bg-natural-secondary/60 border border-natural-border rounded-lg p-2">
          <span className="text-natural-muted font-semibold flex items-center gap-1"><Filter className="w-3.5 h-3.5" />กรอง:</span>
          <input aria-label="กรองผู้ส่ง" placeholder="ค้นหาผู้ส่ง" value={fSender} onChange={(e) => setFSender(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1 w-32" />
          <select aria-label="กรองกลุ่มผู้รับ" value={fGroup} onChange={(e) => setFGroup(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1">
            <option value="">ทุกกลุ่มผู้รับ</option>
            {db.receiverGroups.map((g: ReceiverGroup) => <option key={g.id} value={g.id}>{g.groupName}</option>)}
          </select>
          {(fSender || fGroup) && (
            <button onClick={() => { setFSender(''); setFGroup(''); }} className="text-xs text-natural-muted hover:text-rose-600 font-semibold underline">ล้างตัวกรอง</button>
          )}
          <span className="text-xs text-natural-muted ml-auto">{filteredRules.length}/{db.conversionRules.length} กฎ</span>
        </div>

        <SimpleTable cols={['ผู้ส่ง', 'ผู้รับ', 'จังหวัด', 'กลุ่มผู้รับ', 'สินค้า', 'ขนาด', 'หาร', 'ปัดเศษ', 'เริ่มใช้']}
          rows={filteredRules.map((r: ProductConversionRule) => [r.senderKeyword, r.receiverKeyword || 'ทุกผู้รับ', r.provinceKeyword || 'ทุกจังหวัด', db.receiverGroups.find((g: ReceiverGroup) => g.id === r.receiverGroupId)?.groupName || '-', r.productKeyword, r.productSizeKeyword, `÷${r.divisor}`, r.roundingMethod === 'half_up' ? '.5 ปัดขึ้น' : r.roundingMethod, r.effectiveFrom || '-'])}
          onEdit={(i: number) => startEdit(filteredRules[i])}
          onDelete={async (i: number) => { await api(`/api/conversion-rules/${filteredRules[i].id}`, 'DELETE'); reload(); }} />
      </Section>
      <GroupManager db={db} api={api} branchId={branchId} reload={reload} showToast={showToast} />
      <ManualBoxSenderManager db={db} api={api} branchId={branchId} reload={reload} showToast={showToast} />
    </div>
  );
}

// จัดการผู้ส่งที่ส่งเป็นชิ้น (ต้องกรอกจำนวนกล่องเอง)
function ManualBoxSenderManager({ db, api, branchId, reload, showToast }: any) {
  const [form, setForm] = useState({ senderKeyword: '', note: '' });
  const add = async () => {
    if (!form.senderKeyword.trim()) return showToast('warning', 'กรอกคำในชื่อผู้ส่ง');
    await api('/api/manual-box-senders', 'POST', { senderKeyword: form.senderKeyword.trim(), note: form.note.trim(), status: 'active', branchId });
    setForm({ senderKeyword: '', note: '' }); reload(); showToast('success', 'เพิ่มแล้ว');
  };
  return (
    <Section title="ผู้ส่งที่ส่งเป็นชิ้น (ต้องกรอกจำนวนกล่องเอง)" icon={Filter}>
      <p className="text-xs text-natural-muted mb-3">เมื่อใบรับสินค้ามีผู้ส่งตรงคำที่ระบุ ระบบจะบังคับให้กรอก "จำนวนกล่อง" ในหน้า Review (ใช้แทนจำนวนชิ้นที่อ่านได้) — บันทึกไม่ได้จนกว่าจะกรอก</p>
      <div className="flex flex-wrap gap-2 mb-3 text-sm">
        <input aria-label="คำในชื่อผู้ส่ง" placeholder="คำในชื่อผู้ส่ง เช่น คอนซูเมอร์" value={form.senderKeyword} onChange={(e) => setForm({ ...form, senderKeyword: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-48" />
        <input aria-label="หมายเหตุ" placeholder="หมายเหตุ (ถ้ามี)" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-48" />
        <button onClick={add} className="bg-brand-red text-white rounded-lg px-3 font-semibold">เพิ่ม</button>
      </div>
      <SimpleTable cols={['คำในชื่อผู้ส่ง', 'หมายเหตุ']}
        rows={db.manualBoxSenders.map((s: ManualBoxSender) => [s.senderKeyword, s.note || ''])}
        onDelete={async (i: number) => { await api(`/api/manual-box-senders/${db.manualBoxSenders[i].id}`, 'DELETE'); reload(); }} />
    </Section>
  );
}

// จัดการกลุ่มผู้รับสินค้า + ชื่อพ้อง (alias) — เพิ่ม "ชื่อผู้รับใหม่" ได้เอง
function GroupManager({ db, api, branchId, reload, showToast }: any) {
  const [newGroup, setNewGroup] = useState('');
  const [aliasInputs, setAliasInputs] = useState<Record<string, string>>({});

  const addGroup = async () => {
    if (!newGroup.trim()) return showToast('warning', 'กรอกชื่อกลุ่ม');
    await api('/api/receiver-groups', 'POST', { groupName: newGroup.trim(), status: 'active', branchId });
    setNewGroup(''); reload(); showToast('success', 'เพิ่มกลุ่มแล้ว — ใช้ใน dropdown ได้เลย');
  };
  const delGroup = async (g: ReceiverGroup) => {
    if (!(await confirmDelete(g.groupName))) return;
    await api(`/api/receiver-groups/${g.id}`, 'DELETE'); reload();
  };
  const addAlias = async (groupId: string) => {
    const name = (aliasInputs[groupId] || '').trim();
    if (!name) return showToast('warning', 'กรอกชื่อพ้อง (ชื่อผู้รับที่ปรากฏใน PDF)');
    await api('/api/receiver-aliases', 'POST', { receiverGroupId: groupId, aliasName: name, status: 'active', branchId });
    setAliasInputs({ ...aliasInputs, [groupId]: '' }); reload();
  };
  const delAlias = async (a: ReceiverGroupAlias) => {
    if (!(await confirmDelete(a.aliasName))) return;
    await api(`/api/receiver-aliases/${a.id}`, 'DELETE'); reload();
  };

  return (
    <Section title="กลุ่มผู้รับสินค้า & ชื่อพ้อง (alias)" icon={Tag}>
      <p className="text-xs text-natural-muted mb-3">"ชื่อพ้อง" คือชื่อผู้รับที่ปรากฏจริงใน PDF (เช่น แม็คโคร, MK, CP AXTRA) — ระบบใช้จับว่าใบรับนั้นอยู่กลุ่มไหน · เพิ่มกลุ่มใหม่ที่นี่แล้วจะไปโผล่ใน dropdown "กลุ่มผู้รับ" อัตโนมัติ</p>

      {/* เพิ่มกลุ่มใหม่ */}
      <div className="flex flex-wrap gap-2 mb-4">
        <input aria-label="ชื่อกลุ่มผู้รับใหม่" placeholder="ชื่อกลุ่มใหม่ เช่น โลตัส" value={newGroup} onChange={(e) => setNewGroup(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1.5 text-sm w-44" />
        <button onClick={addGroup} className="bg-brand-red text-white rounded-lg px-3 text-sm font-semibold">+ เพิ่มกลุ่ม</button>
      </div>

      <div className="flex flex-col gap-3">
        {db.receiverGroups.map((g: ReceiverGroup) => (
          <div key={g.id} className="border border-natural-border rounded-xl p-3">
            <div className="flex items-center justify-between mb-2">
              <span className="font-semibold text-sm text-brand-navy">{g.groupName}</span>
              <button type="button" aria-label="ลบกลุ่ม" title="ลบกลุ่ม" onClick={() => delGroup(g)} className="text-natural-muted hover:text-rose-600"><Trash2 className="w-3.5 h-3.5" /></button>
            </div>
            <div className="flex flex-wrap gap-1.5 items-center mb-2">
              {db.receiverGroupAliases.filter((a: ReceiverGroupAlias) => a.receiverGroupId === g.id).map((a: ReceiverGroupAlias) => (
                <span key={a.id} className="bg-natural-secondary border border-natural-border rounded-full pl-2 pr-1 py-0.5 text-xs flex items-center gap-1">
                  {a.aliasName}
                  <button type="button" aria-label={`ลบ ${a.aliasName}`} title="ลบชื่อพ้อง" onClick={() => delAlias(a)} className="text-natural-muted hover:text-rose-600">×</button>
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <input aria-label={`เพิ่มชื่อพ้องให้ ${g.groupName}`} placeholder="+ ชื่อผู้รับใหม่ในกลุ่มนี้" value={aliasInputs[g.id] || ''}
                onChange={(e) => setAliasInputs({ ...aliasInputs, [g.id]: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Enter') addAlias(g.id); }}
                className="border border-natural-border rounded-lg px-2 py-1 text-xs w-52" />
              <button onClick={() => addAlias(g.id)} className="border border-natural-border rounded-lg px-2.5 py-1 text-xs font-semibold">เพิ่มชื่อพ้อง</button>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

// ===========================================================================
// Tab: รถ & คนขับ
// ===========================================================================
// ===========================================================================
// Tab: บันทึกการแก้ไข (HQ) — MVP: ประวัติการเปลี่ยนราคาต่อสาขา (จาก rateMasterHistory)
// ===========================================================================
function ActivityTab({ db }: any) {
  const [fBranch, setFBranch] = useState('');
  const [fKind, setFKind] = useState<'' | 'cycle' | 'base'>(''); // '' = ทั้งหมด · cycle = ราคาเฉพาะรอบ · base = ราคาหลัก
  const rateById = new Map((db.rateMasters as RateMaster[]).map((r) => [r.id, r] as [string, RateMaster]));
  const branchName = (id?: string) => (db.branches as Branch[]).find((b) => b.id === id)?.name || id || '—';
  const entries = ((db.rateMasterHistory || []) as any[]).map((h) => {
    const r = rateById.get(h.rateMasterId);
    // ประวัติราคาเฉพาะรอบเก็บ branchId ไว้ในตัวเอง (ราคาหลักอ่านจาก rateMaster)
    // -> ราคาที่ถูกลบไปแล้วยังกรองสาขาได้
    const bId = h.branchId || r?.branchId || '';
    return {
      ...h,
      branchId: bId,
      branchName: branchName(bId),
      dest: r ? `${r.districtName || ''} ${r.provinceName || ''}`.trim() : '(ราคาถูกลบแล้ว)',
      rateGroup: r?.rateGroup || '',
      priceType: r?.priceType,
      isCycle: !!h.cycleId,
    };
  }).sort((a, b) => String(b.changedAt || '').localeCompare(String(a.changedAt || '')));
  const shown = entries.filter((e: any) =>
    (!fBranch || e.branchId === fBranch) &&
    (!fKind || (fKind === 'cycle' ? e.isCycle : !e.isCycle)));
  const branches = (db.branches as Branch[]).filter((b) => !b.isHQ);
  const nCycle = entries.filter((e: any) => e.isCycle).length;
  const fmtDT = (s: string) => { const d = new Date(s); return isNaN(d.getTime()) ? (s || '—') : `${d.toLocaleDateString('th-TH')} ${d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}`; };

  return (
    <div className="flex flex-col gap-4">
      <Section title="บันทึกการแก้ไขราคา (ต่อสาขา)" icon={History}>
        <div className="flex flex-wrap items-center gap-2 mb-3 text-sm">
          <span className="text-natural-muted font-semibold">กรองสาขา:</span>
          <select aria-label="กรองสาขา" value={fBranch} onChange={(e) => setFBranch(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1.5">
            <option value="">ทุกสาขา</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <span className="text-natural-muted font-semibold ml-2">ประเภท:</span>
          <select aria-label="กรองประเภทราคา" value={fKind} onChange={(e) => setFKind(e.target.value as any)} className="border border-natural-border rounded-lg px-2 py-1.5">
            <option value="">ทั้งหมด</option>
            <option value="cycle">🔑 ราคาเฉพาะรอบ ({nCycle})</option>
            <option value="base">ราคาหลัก ({entries.length - nCycle})</option>
          </select>
          <span className="text-xs text-natural-muted ml-auto">{shown.length} รายการ</span>
        </div>
        <p className="text-[11px] text-natural-dark-muted bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
          แสดง “การเปลี่ยนราคา” ทั้งราคาหลักและราคาเฉพาะรอบ (ล่าสุดอยู่บนสุด) — แถวที่มีชื่องวด = ราคาเฉพาะรอบ ซึ่งเป็นราคาที่คิดเงินจริงของงวดนั้น · การเพิ่ม/ลบราคา ยังไม่บันทึกในเวอร์ชันนี้
        </p>
        {shown.length === 0 ? (
          <EmptyHint text="ยังไม่มีประวัติการเปลี่ยนราคา" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs min-w-[820px]">
              <thead><tr className="text-natural-muted text-left border-b border-natural-border">
                <th className="py-1.5 px-1">เวลา</th><th className="px-1">สาขา</th><th className="px-1">งวด</th><th className="px-1">ปลายทาง</th><th className="px-1">แบบ</th><th className="px-1 text-right">เดิม</th><th className="px-1 text-right">ใหม่</th><th className="px-1">เปลี่ยน</th><th className="px-1">โดย/เหตุผล</th>
              </tr></thead>
              <tbody>
                {shown.slice(0, 300).map((e, i) => {
                  const up = e.newPrice > e.oldPrice; const diff = Math.abs(e.newPrice - e.oldPrice);
                  return (
                    <tr key={e.id || i} className={`border-b border-natural-border/60 hover:bg-natural-secondary/40 ${e.isCycle ? 'bg-amber-50/60' : ''}`}>
                      <td className="py-1.5 px-1 whitespace-nowrap text-natural-muted">{fmtDT(e.changedAt)}</td>
                      <td className="px-1 font-semibold text-brand-navy whitespace-nowrap">{e.branchName}</td>
                      <td className="px-1 whitespace-nowrap">
                        {e.isCycle
                          ? <span className="text-amber-700 font-semibold">🔑 {e.cycleName || 'เฉพาะรอบ'}</span>
                          : <span className="text-natural-muted">ราคาหลัก</span>}
                      </td>
                      <td className="px-1">{e.dest}{e.rateGroup ? <span className="text-natural-muted"> · {e.rateGroup}</span> : ''}</td>
                      <td className="px-1">{e.priceType === 'flat' ? 'เหมา' : e.priceType === 'piece' ? 'ชิ้น' : '-'}</td>
                      <td className="px-1 text-right">{money(e.oldPrice)}</td>
                      <td className="px-1 text-right font-bold">{money(e.newPrice)}</td>
                      <td className={`px-1 font-semibold whitespace-nowrap ${up ? 'text-rose-600' : 'text-emerald-600'}`}>{up ? '▲' : '▼'} {money(diff)}</td>
                      <td className="px-1 text-natural-muted">{e.changedBy}{e.changeReason ? ` · ${e.changeReason}` : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {shown.length > 300 && <p className="text-[11px] text-natural-muted mt-2">แสดง 300 รายการล่าสุด (จากทั้งหมด {shown.length})</p>}
          </div>
        )}
      </Section>
    </div>
  );
}

function VehiclesTab({ db, api, branchId, reload, showToast }: any) {
  const blankV = { plateNo: '', driverName: '', vehicleType: '6 ล้อ', rateGroup: '', status: 'active' };
  const [form, setForm] = useState<any>(blankV);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [editId, setEditId] = useState<string | null>(null);
  const branchGroups: string[] = ((db.branches as Branch[]).find((b) => b.id === branchId)?.rateGroups || []).map((g) => g.name);
  const add = async () => {
    if (!form.plateNo) return showToast('warning', 'กรอกทะเบียน');
    if (editId) { await api(`/api/vehicles/${editId}`, 'PUT', form); alertBox('บันทึกการแก้ไขแล้ว ✅', `รถ ${form.plateNo}${form.driverName ? ' · ' + form.driverName : ''}`, 'success'); }
    else { await api('/api/vehicles', 'POST', { ...form, branchId }); alertBox('เพิ่มรถแล้ว ✅', `รถ ${form.plateNo}${form.driverName ? ' · ' + form.driverName : ''}`, 'success'); }
    setForm(blankV); setEditId(null); reload();
  };
  const startEdit = async (v: Vehicle) => {
    if (!(await confirmPassword('แก้ไขรถ'))) return;
    setForm({ plateNo: v.plateNo, driverName: v.driverName, vehicleType: v.vehicleType, rateGroup: v.rateGroup || '', status: v.status });
    setEditId(v.id);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const cancelEdit = () => { setForm(blankV); setEditId(null); };
  // ----- เลขบัญชีคนขับ (ใบปะ) — ดึงแยกจาก state ต้องล็อกอิน · แก้ได้เฉพาะ HQ/admin (server ตัดสิน) -----
  const [bank, setBank] = useState<{ branchId: string; accounts: BankAccount[]; canEdit: boolean; error: string }>({ branchId: '', accounts: [], canEdit: false, error: '' });
  const bankReq = useRef(0);
  const loadBank = async () => {
    const my = ++bankReq.current; // สลับสาขาเร็ว ๆ -> คำตอบเก่าห้ามทับสาขาใหม่
    if (!branchId) return;
    try {
      const r = await api(`/api/bank-accounts?branchId=${encodeURIComponent(branchId)}`, 'GET');
      if (my === bankReq.current) setBank({ branchId, accounts: r.accounts || [], canEdit: !!r.canEdit, error: '' });
    } catch (e: any) { if (my === bankReq.current) setBank({ branchId, accounts: [], canEdit: false, error: e.message }); }
  };
  useEffect(() => { loadBank(); }, [branchId]);
  const bankOk = bank.branchId === branchId;
  const bankOf = (v: Vehicle) => (bankOk ? bank.accounts.find((a) => normPlate(a.plateNo) === normPlate(v.plateNo)) : undefined);
  const canEditBank = bankOk && bank.canEdit;
  const editBank = async (v: Vehicle) => {
    const cur = bankOf(v);
    const r = await promptBank({
      title: `เลขบัญชี ${v.plateNo}`, subtitle: `คนขับ ${v.driverName || '-'}`, accountNo: cur?.accountNo ? fmtAccountNo(cur.accountNo) : '', note: cur?.note || '',
      validate: (s) => { if (!s.trim()) return cur?.accountNo ? '' : 'ใส่เลขบัญชี'; const c = checkAccountNo(s); return c.ok === false ? c.error : ''; },
      history: (cur?.history || []).slice().reverse().slice(0, 10).map((h) => `${fmtNoteAt(h.at)} · ${h.by} (${h.account}) · ${h.oldAccountNo ? fmtAccountNo(h.oldAccountNo) : 'ว่าง'} → ${h.newAccountNo ? fmtAccountNo(h.newAccountNo) : 'ลบ'}`),
    });
    if (!r) return;
    if (!r.accountNo.trim() && !(await confirmAction({ title: `ลบเลขบัญชีของ ${v.plateNo}?`, text: 'ใบปะจะแสดงคันนี้ในกลุ่ม "ยังไม่โอน" (ประวัติเลขเดิมยังอยู่)', confirmText: 'ลบเลขบัญชี', danger: true }))) return;
    try { await api('/api/bank-accounts', 'PUT', { branchId, plateNo: v.plateNo, seenDriver: v.driverName || '', seenAccount: cur?.accountNo || '', ...r }); showToast('success', `บันทึกเลขบัญชี ${v.plateNo} แล้ว`); loadBank(); }
    catch (e: any) { showToast('error', e.message); }
  };
  const bankFile = useRef<HTMLInputElement>(null);
  const importBank = async (file?: File) => {
    if (bankFile.current) bankFile.current.value = '';
    if (!file) return;
    const b64 = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve((r.result as string).split(',')[1]); r.readAsDataURL(file); });
    try {
      const pv = await api('/api/bank-accounts/import', 'POST', { branchId, fileBase64: b64, dryRun: true });
      const rows: BankImportRow[] = pv.rows;
      const by = (st: string) => rows.filter((r) => r.status === st);
      const line = (r: BankImportRow) => `${r.plate} · ${r.systemDriver || r.driver} · ${r.status === 'changed' && r.oldAccount !== r.digits ? `${fmtAccountNo(r.oldAccount)} → ` : ''}${fmtAccountNo(r.digits)}${r.newNote ? ` · ${r.newNote}` : ''}`;
      const todo = [...by('new'), ...by('changed')];
      const warn = rows.filter((r) => r.status !== 'error' && r.warnings.length);
      await reportBox(`ตรวจไฟล์ก่อนบันทึก — ${file.name}`, [
        ...(pv.blocked ? [{ level: 'error' as const, title: pv.blocked }] : []),
        ...(!pv.blocked && pv.skippedSheets?.length ? [{ level: 'info' as const, title: `ข้าม ${pv.skippedSheets.length} ชีตที่ทะเบียนส่วนใหญ่ไม่อยู่ในสาขานี้ (สาขาอื่นให้เลือกสาขานั้นแล้วนำเข้าไฟล์เดิมซ้ำ)`, items: pv.skippedSheets }] : []),
        ...(by('error').length ? [{ level: 'error' as const, title: 'อ่านไม่ผ่าน (จะไม่บันทึกแถวนี้)', items: by('error').map((r) => `${r.sheet} แถว ${r.row} · ${r.plate} · ${r.error}`) }] : []),
        ...(warn.length ? [{ level: 'warn' as const, title: 'บันทึกได้ แต่ควรตรวจ', items: warn.map((r) => `${r.plate} · ${r.warnings.join(' · ')}${r.status === 'same' ? ' (มีในระบบแล้ว ไม่บันทึกซ้ำ)' : ''}`) }] : []),
        ...(by('changed').length ? [{ level: 'warn' as const, title: 'เปลี่ยนจากของเดิม', items: by('changed').map(line) }] : []),
        ...(by('new').length ? [{ level: 'info' as const, title: 'เพิ่มใหม่', items: by('new').map(line) }] : []),
        ...(by('same').length ? [{ level: 'ok' as const, title: 'ตรงกับในระบบอยู่แล้ว', items: by('same').map((r) => r.plate) }] : []),
      ]);
      if (pv.blocked || !todo.length) return;
      const r = await promptNote({ title: `บันทึกเลขบัญชี ${todo.length} คัน?`, subtitle: `สาขา ${(db.branches as Branch[]).find((b) => b.id === branchId)?.name || ''}${by('error').length ? ` · ข้ามแถวที่อ่านไม่ผ่าน ${by('error').length} แถว` : ''}`, withText: false, confirmText: 'บันทึก', byLabel: 'ชื่อผู้นำเข้า', hint: 'ระบบบันทึกชื่อ วันเวลา และเลขบัญชีเดิมไว้ในประวัติ' });
      if (!r) return;
      const done = await api('/api/bank-accounts/import', 'POST', { branchId, fileBase64: b64, dryRun: false, by: r.by, expect: pv.expect });
      showToast('success', `บันทึกเลขบัญชีแล้ว ${done.saved} คัน`); loadBank();
    } catch (e: any) { alertBox('นำเข้าเลขบัญชีไม่สำเร็จ', e.message, 'error'); }
  };
  const setGroup = async (v: Vehicle, g: string) => { await api(`/api/vehicles/${v.id}`, 'PUT', { rateGroup: g }); showToast('success', `${v.plateNo}: ${g || 'ไม่ระบุกลุ่ม'}`); reload(); };
  if (!branchId) return <EmptyHint text={ALL_BRANCH_HINT} />;

  const vehicles: Vehicle[] = db.vehicles;
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allChecked = vehicles.length > 0 && vehicles.every((v) => sel.has(v.id));
  const toggleAll = () => setSel(allChecked ? new Set() : new Set(vehicles.map((v) => v.id)));
  const delOne = async (v: Vehicle) => {
    if (!(await confirmDelete(`รถ ${v.plateNo}`))) return;
    await api(`/api/vehicles/${v.id}`, 'DELETE'); reload();
  };
  const bulkDel = async () => {
    if (!sel.size) return;
    if (!(await confirmDelete(`รถ ${sel.size} คันที่เลือก`))) return;
    await api('/api/vehicles/bulk-delete', 'POST', { ids: [...sel] });
    showToast('success', `ลบ ${sel.size} รายการแล้ว`);
    setSel(new Set()); reload();
  };

  return (
    <Section title="Master รถร่วม & คนขับ" icon={Truck}>
      <div className="flex flex-wrap gap-2 mb-3 text-sm items-center">
        <input aria-label="ทะเบียนรถ" placeholder="ทะเบียน" value={form.plateNo} onChange={(e) => setForm({ ...form, plateNo: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-28" />
        <input aria-label="ชื่อคนขับ" placeholder="คนขับ" value={form.driverName} onChange={(e) => setForm({ ...form, driverName: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-36" />
        <input aria-label="ประเภทรถ" placeholder="ประเภทรถ" value={form.vehicleType} onChange={(e) => setForm({ ...form, vehicleType: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5 w-24" />
        {branchGroups.length > 0 && (
          <select aria-label="กลุ่มราคา" value={form.rateGroup} onChange={(e) => setForm({ ...form, rateGroup: e.target.value })} className="border border-natural-border rounded-lg px-2 py-1.5">
            <option value="">กลุ่มราคา?</option>
            {branchGroups.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
        )}
        <button onClick={add} className={`${editId ? 'bg-amber-600' : 'bg-brand-navy'} text-white rounded-lg px-3 py-1.5 font-semibold`}>{editId ? '✎ บันทึกแก้ไข' : 'เพิ่ม'}</button>
        {editId && <button onClick={cancelEdit} className="border border-natural-border rounded-lg px-3 py-1.5 font-semibold">ยกเลิก</button>}
        {sel.size > 0 && (
          <button onClick={bulkDel} className="bg-red-600 text-white rounded-lg px-3 py-1.5 font-semibold flex items-center gap-1 ml-auto">
            <Trash2 className="w-4 h-4" />ลบที่เลือก ({sel.size})
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <span className="text-natural-muted">🏦 เลขบัญชี (ใบปะ): {bankOk && !bank.error ? `มีแล้ว ${vehicles.filter((v) => bankOf(v)?.accountNo).length}/${vehicles.length} คัน` : bank.error || 'กำลังโหลด…'}</span>
        {canEditBank && (<>
          <input ref={bankFile} type="file" accept=".xls,.xlsx" aria-label="ไฟล์ใบปะ" className="hidden" onChange={(e) => importBank(e.target.files?.[0])} />
          <button type="button" onClick={() => bankFile.current?.click()} className="border border-emerald-500 text-emerald-700 rounded-lg px-2.5 py-1 font-semibold flex items-center gap-1"><UploadCloud className="w-3.5 h-3.5" />นำเข้าเลขบัญชีจากไฟล์ใบปะ</button>
        </>)}
        {bankOk && !bank.error && !bank.canEdit && <span className="text-natural-muted">· แก้ได้เฉพาะ HQ/admin</span>}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-natural-muted text-left border-b border-natural-border">
              <th className="w-8 py-1.5 px-1"><input type="checkbox" aria-label="เลือกทั้งหมด" checked={allChecked} onChange={toggleAll} /></th>
              <th className="py-1.5 px-1">ทะเบียน</th><th className="py-1.5 px-1">คนขับ</th><th className="py-1.5 px-1">เลขบัญชี</th><th className="py-1.5 px-1">ประเภท</th>{branchGroups.length > 0 && <th className="py-1.5 px-1">กลุ่มราคา</th>}<th className="w-8"></th>
            </tr>
          </thead>
          <tbody>
            {vehicles.map((v) => (
              <tr key={v.id} className={`border-b border-natural-border/60 ${sel.has(v.id) ? 'bg-red-50' : ''}`}>
                <td className="py-1.5 px-1"><input type="checkbox" aria-label={`เลือก ${v.plateNo}`} checked={sel.has(v.id)} onChange={() => toggle(v.id)} /></td>
                <td className="py-1.5 px-1 font-semibold text-brand-navy">{v.plateNo}</td>
                <td className="py-1.5 px-1">{v.driverName}</td>
                <td className="py-1.5 px-1 whitespace-nowrap">{(() => {
                  const a = bankOf(v);
                  const moved = !!a?.accountNo && normDriver(a.driverName) !== normDriver(v.driverName);
                  return (<>
                    {a?.accountNo ? <span className="font-mono">{fmtAccountNo(a.accountNo)}</span> : <span className="text-natural-muted">—</span>}
                    {a?.note && <span className="text-natural-muted ml-1" title={a.note}>📝</span>}
                    {moved && <span className="text-rose-600 font-semibold ml-1" title={`ผูกเลขไว้กับ "${a!.driverName || '-'}" ใบปะจะยังไม่โอนคันนี้จนกว่า HQ/admin จะกดแก้เลขบัญชีแล้วบันทึกยืนยัน`}>⚠ คนขับเปลี่ยน</span>}
                    {canEditBank && <button type="button" title="แก้เลขบัญชี" onClick={() => editBank(v)} className="text-brand-navy hover:text-amber-700 font-semibold ml-1.5">✎</button>}
                  </>);
                })()}</td>
                <td className="py-1.5 px-1">{v.vehicleType}</td>
                {branchGroups.length > 0 && (
                  <td className="py-1.5 px-1">
                    <select aria-label={`กลุ่ม ${v.plateNo}`} value={v.rateGroup || ''} onChange={(e) => setGroup(v, e.target.value)} className="border border-natural-border rounded px-1 py-0.5 text-xs">
                      <option value="">—</option>
                      {branchGroups.map((g) => <option key={g} value={g}>{g}</option>)}
                    </select>
                  </td>
                )}
                <td className="py-1.5 px-1 whitespace-nowrap">
                  <button type="button" title="แก้ไข (ใส่รหัส)" onClick={() => startEdit(v)} className="text-brand-navy hover:text-amber-700 font-semibold mr-2">✎</button>
                  <button type="button" title="ลบ" onClick={() => delOne(v)} className="text-red-400 hover:text-red-600"><Trash2 className="w-3.5 h-3.5 inline" /></button>
                </td>
              </tr>
            ))}
            {vehicles.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-natural-muted">ยังไม่มีรถในสาขานี้</td></tr>}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

// ===========================================================================
// Shared small components
// ===========================================================================
function Field({ label, value, onChange, type = 'text' }: { label: string; value: string; onChange: (v: string) => void; type?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-natural-muted text-[10px] font-bold uppercase">{label}</span>
      <input type={type} value={value} aria-label={label} onChange={(e) => onChange(e.target.value)} className="border border-natural-border rounded-lg px-2 py-1.5 focus:border-brand-navy outline-none" />
    </div>
  );
}
function Section({ title, icon: Icon, children }: any) {
  return (
    <div className="bg-white rounded-2xl border border-natural-border p-5">
      <h3 className="font-bold text-sm text-brand-navy flex items-center gap-1.5 mb-3"><Icon className="w-4 h-4" />{title}</h3>
      {children}
    </div>
  );
}
function Stat({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className={`relative rounded-2xl border p-4 overflow-hidden shadow-xs ${highlight ? 'bg-white border-brand-red/30' : 'bg-white border-natural-border'}`}>
      <span className={`absolute left-0 top-0 bottom-0 w-1 ${highlight ? 'bg-brand-red' : 'bg-brand-navy'}`} />
      <div className="text-[10px] uppercase font-bold tracking-wide text-natural-muted pl-1">{label}</div>
      <div className={`text-2xl font-extrabold mt-1 pl-1 ${highlight ? 'text-brand-red' : 'text-brand-navy'}`}>{value}</div>
    </div>
  );
}
function SimpleTable({ cols, rows, onDelete, onEdit, footer }: { cols: string[]; rows: any[][]; onDelete?: (i: number) => void; onEdit?: (i: number) => void; footer?: any[] }) {
  const hasAction = !!(onDelete || onEdit);
  return (
    <div className="overflow-x-auto rounded-xl border border-natural-border">
      <table className="w-full text-xs">
        <thead><tr className="bg-brand-navy text-white text-left">{cols.map((c) => <th key={c} className="py-2 px-2 font-semibold">{c}</th>)}{hasAction && <th className="w-16"></th>}</tr></thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className={`border-t border-natural-border ${i % 2 ? 'bg-natural-secondary/40' : 'bg-white'}`}>
              {row.map((cell, j) => <td key={j} className="py-1.5 px-1">{cell}</td>)}
              {hasAction && <td className="text-center whitespace-nowrap">
                {onEdit && <button type="button" aria-label="แก้ไขรายการ" title="แก้ไข (ใส่รหัส)" onClick={() => onEdit(i)} className="text-brand-navy hover:text-amber-700 font-semibold mr-2">✎</button>}
                {onDelete && <button type="button" aria-label="ลบรายการ" title="ลบรายการ" onClick={async () => { if (await confirmDelete()) onDelete(i); }} className="text-natural-muted hover:text-rose-600"><Trash2 className="w-3.5 h-3.5 inline" /></button>}
              </td>}
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={cols.length + 1} className="py-4 text-center text-natural-muted">ยังไม่มีข้อมูล</td></tr>}
        </tbody>
        {footer && rows.length > 0 && (
          <tfoot><tr className="border-t-2 border-brand-navy bg-brand-navy/5 font-bold text-brand-navy">
            {footer.map((cell, j) => <td key={j} className="py-2 px-2">{cell}</td>)}
            {hasAction && <td></td>}
          </tr></tfoot>
        )}
      </table>
    </div>
  );
}
function EmptyHint({ text }: { text: string }) {
  return <div className="bg-white rounded-2xl border border-natural-border p-10 text-center text-natural-muted text-sm">{text}</div>;
}
