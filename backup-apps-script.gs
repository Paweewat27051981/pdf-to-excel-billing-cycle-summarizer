// ============================================================
// NEOSIAM — Auto Backup to Google Drive + Sheets (ฟรี)
// สำรองข้อมูลจากแอปทุกวัน: ไฟล์ JSON -> Google Drive (1 โฟลเดอร์ต่อวัน แยกไฟล์ต่องวด)
//                        + สรุป 1 แถว -> ชีต "สำรอง-log" ในไฟล์นี้
// วิธีติดตั้ง (ครั้งเดียว):
//   1) สร้าง Google Sheet ใหม่ -> เมนู ส่วนขยาย (Extensions) > Apps Script -> วางโค้ดนี้ทั้งหมด -> บันทึก
//   2) ตั้งค่าโปรเจ็กต์ (รูปเฟือง) > พร็อพเพอร์ตีของสคริปต์ > เพิ่ม AGENT_TOKEN (ค่าจาก TRIP_TOKEN ในเครื่องที่รัน agent)
//   3) เลือกฟังก์ชัน setupDailyTrigger แล้วกด เรียกใช้ (Run) -> กดอนุญาต (Authorize)
//      = ตั้งเวลาสำรองทุกวันตี 1 + สำรองครั้งแรกทันที
// ============================================================
// ทำไมแยกไฟล์ต่องวด (7 ธ.ค.69): ข้อมูลทั้งก้อนใหญ่เกิน 50MB แล้ว (snapshot ก.ย.69 = 55MB)
//   Apps Script ดึง/เขียนก้อนเดียวขนาดนั้นไม่ได้ -> ดึง "ข้อมูลหลัก" 1 ครั้ง + "ใบ/น้ำมัน/รายการหัก" ทีละงวด
// สิ่งที่ "ไม่อยู่" ในสำรองนี้ (server ไม่ส่งออกทาง /api/state โดยตั้งใจ): เลขบัญชีคนขับ, สัญญาผ่อนหัก,
//   หมายเหตุพิมพ์มือ, รหัสผ่านสาขา

const API_URL   = 'https://neosiam.dscloud.biz:8444/neosiam/api/state';  // NAS (ตัวหลัก)
const FOLDER    = 'NEOSIAM-Backup';   // ชื่อโฟลเดอร์ใน Google Drive (สร้างให้อัตโนมัติ)
const LOG_SHEET = 'สำรอง-log';         // ชื่อชีตบันทึกการสำรอง
const KEEP      = 30;                  // เก็บสำรองล่าสุดกี่วัน (เก่ากว่านี้ย้ายเข้าถังขยะ Drive กันเปลือง)
const HOUR      = 1;                   // สำรองตอนกี่โมง (0-23) — ตี 1
const NO_CYCLE  = '__backup-master-only__'; // รหัสงวดที่ไม่มีจริง -> server ส่งข้อมูลหลักโดยไม่มีใบ/น้ำมัน/รายการหัก

// ---------- ฟังก์ชันหลัก: รันทุกวันโดย trigger ----------
function backupNow() {
  // กันรันซ้อน (กด Run เองระหว่าง trigger ตี 1 กำลังทำ) — อีกรอบกำลังทำอยู่ = ข้ามรอบนี้
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { logRow_([stamp_('yyyy-MM-dd HH:mm'), 'ข้าม: มีอีกรอบกำลังสำรองอยู่']); return; }
  try { backupRun_(); } finally { lock.releaseLock(); }
}

function backupRun_() {
  const when  = stamp_('yyyy-MM-dd HH:mm');
  const stamp = stamp_('yyyy-MM-dd_HH-mm');
  const deadline = Date.now() + 4 * 60 * 1000; // Apps Script ตัดที่ 6 นาที -> เผื่อ 2 นาทีให้เขียนไฟล์/บันทึกผล
  let day = null, root = null, res = null;
  try {
    root = getFolder_(FOLDER);
    // ตั้งชื่อ "ไม่ครบ-" ไว้ก่อน แล้วค่อยเปลี่ยนเป็น "backup-" ตอนสำรองครบ
    //   (ถ้าโดนตัดกลางทาง เช่นเกินเวลา 6 นาที โฟลเดอร์จะยังชื่อ "ไม่ครบ-" ไม่ถูกนับเป็นสำรองที่ใช้ได้)
    day = root.createFolder('ไม่ครบ-backup-' + stamp);

    // 1) ข้อมูลหลัก (สาขา รอบ รถ ราคา ฯลฯ) — ไม่มีใบ/น้ำมัน/รายการหัก
    const master = fetchState_(NO_CYCLE, deadline);
    delete master.tripDocuments; delete master.fuelEntries; delete master.deductions; delete master._tripsCycleId;
    let bytes = saveJson_(day, '000-ข้อมูลหลัก.json', master);

    // 2) ใบกระจาย + น้ำมัน + รายการหัก ทีละงวด (1 ไฟล์ต่องวด)
    //    หมายเหตุ: ใบที่ cycleId ไม่ตรงกับงวดไหนเลยจะไม่ถูกสำรอง — ตรวจ snapshot ก.ย.69 แล้ว = 0 รายการ
    const cycles = master.cycles || [];
    let trips = 0, totalTrip = 0;
    cycles.forEach((c, i) => {
      const s = fetchState_(c.id, deadline, ' (ทำได้ ' + i + '/' + cycles.length + ' งวด)');
      if (s._tripsCycleId !== c.id) throw new Error('server ตอบงวดไม่ตรง (' + c.name + ')');
      const part = { cycle: c, tripDocuments: s.tripDocuments || [], fuelEntries: s.fuelEntries || [], deductions: s.deductions || [] };
      trips += part.tripDocuments.length;
      totalTrip += part.tripDocuments.reduce((sum, t) => sum + (Number(t.tripAmount) || 0), 0);
      const name = String(i + 1).padStart(3, '0') + '-งวด-' + String(c.name || c.id).replace(/[\\/:*?"<>|]/g, '-') + '.json';
      bytes += saveJson_(day, name, part);
    });

    // 3) ครบแล้ว -> เปลี่ยนชื่อเป็นสำรองที่ใช้ได้
    day.setName('backup-' + stamp);
    res = [when, 'สำเร็จ', cycles.length, trips, (master.vehicles || []).length, (master.rateMasters || []).length,
           Math.round(bytes / 1024 / 1024 * 10) / 10 + ' MB', Math.round(totalTrip), day.getName(),
           Math.round((Date.now() - (deadline - 4 * 60 * 1000)) / 1000) + ' วิ'];
  } catch (e) {
    // โฟลเดอร์ยังชื่อ "ไม่ครบ-" -> ไม่นับเป็นสำรองที่ใช้ได้ (ถูกลบทิ้งตอนรอบสำเร็จถัดไป)
    try { logRow_([when, 'ล้มเหลว: ' + String(e.message || e), '', '', '', '', '', '', day ? day.getName() : '']); } catch (e2) { /* แจ้งข้อผิดพลาดเดิม */ }
    throw e; // ให้ Apps Script แจ้งอีเมลว่ารันไม่ผ่านด้วย
  }
  // 4) สำรองวันนี้ครบแล้ว "ค่อย" ลบของเก่า (ถ้ารอบนี้พังกลางทาง ของเก่าที่ดียังอยู่ครบ)
  //    ลบไม่สำเร็จ ≠ สำรองไม่สำเร็จ -> บันทึกเป็นหมายเหตุ ไม่เปลี่ยนผลเป็น "ล้มเหลว"
  try { pruneOld_(root, KEEP); } catch (e) { res[1] = 'สำเร็จ (ลบสำรองเก่าไม่ได้: ' + String(e.message || e) + ')'; }
  logRow_(res);
}

function stamp_(fmt) { return Utilities.formatDate(new Date(), 'Asia/Bangkok', fmt); }

// ---------- ดึงข้อมูลจากแอป (retry เผื่อ server กำลัง restart) ----------
// r46 (6 ธ.ค.69): /api/state ต้องล็อกอินแล้ว -> สคริปต์นี้แนบ token ของ agent จัสทราน (header x-agent-token)
//   ห้ามเขียน token ลงโค้ด — เก็บใน Project Settings > Script Properties ชื่อ AGENT_TOKEN
//   (server ยอมรับ token นี้เฉพาะ "อ่าน state" เท่านั้น แก้ข้อมูลไม่ได้)
// ลองได้ 3 ครั้ง ห่าง 10 วิ แต่ไม่เริ่มครั้งใหม่ถ้าเลยเวลา deadline (กันโดน Apps Script ตัดที่ 6 นาทีโดยไม่มีบันทึก)
function fetchState_(cycleId, deadline, progress) {
  const token = PropertiesService.getScriptProperties().getProperty('AGENT_TOKEN') || '';
  if (!token) throw new Error('ยังไม่ได้ตั้ง Script Property ชื่อ AGENT_TOKEN');
  const url = API_URL + '?tripsCycleId=' + encodeURIComponent(cycleId);
  let last = '';
  for (let i = 0; i < 3; i++) {
    if (Date.now() > deadline) throw new Error('ใช้เวลาเกิน 4 นาที' + (progress || '') + (last ? ' — ' + last : ''));
    let code = 0;
    try {
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { 'x-agent-token': token } });
      code = res.getResponseCode();
      if (code === 200) return JSON.parse(res.getContentText());
      last = 'HTTP ' + code;
    } catch (e) {
      last = String(e.message || e);
    }
    if (code === 401) throw new Error('token ไม่ถูกต้อง (401) — ตรวจ Script Property AGENT_TOKEN'); // ลองซ้ำไปก็ไม่ผ่าน
    if (i < 2 && Date.now() + 10000 < deadline) Utilities.sleep(10000);
  }
  throw new Error('ดึงข้อมูลไม่สำเร็จ (' + last + ')' + (progress || ''));
}

// เขียน JSON 1 ไฟล์ คืนขนาดไฟล์จริงบน Drive (byte)
function saveJson_(folder, name, obj) {
  return folder.createFile(name, JSON.stringify(obj), 'application/json').getSize();
}

function getFolder_(name) {
  const it = DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : DriveApp.createFolder(name);
}

// เก็บเฉพาะ keep โฟลเดอร์สำรองที่ "ครบ" ล่าสุด; โฟลเดอร์ "ไม่ครบ-" ที่เก่ากว่า 15 นาทีลบทิ้ง
//   (ย้ายเข้าถังขยะ Drive กู้คืนได้ 30 วัน; 15 นาที = กันลบโฟลเดอร์ของรอบที่ยังเขียนอยู่ แม้ lock จะกันไว้แล้วชั้นหนึ่ง)
function pruneOld_(root, keep) {
  const good = [];
  const it = root.getFolders();
  while (it.hasNext()) {
    const f = it.next();
    const n = f.getName();
    if (n.indexOf('backup-') === 0) good.push(f);
    else if (n.indexOf('ไม่ครบ-backup-') === 0 && Date.now() - f.getDateCreated() > 15 * 60 * 1000) f.setTrashed(true);
  }
  good.sort((a, b) => b.getDateCreated() - a.getDateCreated());
  good.slice(keep).forEach((f) => f.setTrashed(true));
}

const LOG_HEADER = ['เวลาสำรอง', 'ผล', 'จำนวนงวด', 'จำนวนใบกระจาย', 'จำนวนรถ', 'จำนวนราคา', 'ขนาดรวม', 'รวมค่าเที่ยว(บาท)', 'โฟลเดอร์', 'ใช้เวลา'];

function logRow_(row) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(LOG_SHEET);
  // ชีตจากสคริปต์รุ่นเก่า (หัวตาราง 7 คอลัมน์คนละลำดับ) -> เปลี่ยนชื่อเก็บไว้ แล้วเริ่มชีตใหม่ ไม่ให้ตัวเลขลงผิดหัว
  if (sh && sh.getRange(1, 2).getValue() !== LOG_HEADER[1]) {
    sh.setName(LOG_SHEET + '-รุ่นเก่า-' + stamp_('yyyyMMdd-HHmm'));
    sh = null;
  }
  if (!sh) {
    sh = ss.insertSheet(LOG_SHEET);
    sh.appendRow(LOG_HEADER);
    sh.getRange('1:1').setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  sh.appendRow(row);
}

// ---------- ตั้งเวลาให้รันอัตโนมัติทุกวัน (กด Run ฟังก์ชันนี้ครั้งเดียวตอนติดตั้ง หลังใส่ AGENT_TOKEN แล้ว) ----------
function setupDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t)); // ล้าง trigger เก่า
  ScriptApp.newTrigger('backupNow').timeBased().everyDays(1).atHour(HOUR).inTimezone('Asia/Bangkok').create();
  backupNow(); // ทดสอบสำรองทันที 1 ครั้ง (จะเห็นโฟลเดอร์ใน Drive + แถวในชีต)
}
