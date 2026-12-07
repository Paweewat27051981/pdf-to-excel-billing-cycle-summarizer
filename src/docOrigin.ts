// ---------------------------------------------------------------------------
// สาขาต้นทางจากเลขใบกระจายจัสทราน: "JB" + 2 หลัก = สาขาที่เป็นผู้กระจายสินค้า
//   เช่น JB0326110383 -> 03 = นครสวรรค์, JB1626000123 -> 16 = เชียงราย
// กฎจากเจ้าของ (7 ธ.ค.69): สาขาที่คิดเงินใบ = ตามรหัสนี้ ไม่ใช่ตามทะเบียนรถ
//   (รถคันเดียววิ่งให้หลายเจ้าได้ เช่น บย 5104 วิ่งทั้งงาน EKP = JB13 และเชียงราย = JB16)
// ตั้งค่าต่อสาขาที่ Branch.jastranCodes (HQ/admin แก้ในเมนูจัดการสาขา)
//   - สาขาที่ตั้งรหัส: รับเฉพาะใบรหัสของตัวเอง
//   - สาขาที่ยังไม่ตั้ง: รับได้ทุกใบ "ยกเว้น" รหัสที่สาขาอื่นจองไว้แล้ว (กันตั้งค่าไม่ครบแล้วด่านรั่ว)
// ใบที่ไม่ได้ขึ้นต้นด้วย JB+2 หลัก (คีย์เอง/ไฟล์อื่น/ใบลากยาว B...) ไม่โดนตรวจ
// ใช้ร่วมกันทั้ง server (ด่านตอนบันทึก + กรองรายการจัสทราน) และหน้าเว็บ (เตือนในหน้าตรวจ)
// ---------------------------------------------------------------------------

export type BranchLike = { id: string; name: string; status?: string; jastranCodes?: string };

/** รหัสสาขาต้นทาง 2 หลักจากเลขใบ หรือ null ถ้าไม่ใช่รูปแบบ JB+2 หลัก */
export function docOriginCode(docNo: unknown): string | null {
  const m = /^\s*JB(\d{2})/i.exec(String(docNo ?? ''));
  return m ? m[1] : null;
}

/** แปลงข้อความตั้งค่า เช่น "16", "JB13, JB16", "3" -> ["16"], ["13","16"], ["03"]; ตัวเลขเกิน 2 หลักไม่นับ */
export function parseOriginCodes(text: unknown): string[] {
  const nums = String(text ?? '').match(/\d+/g) || [];
  return [...new Set(nums.filter((s) => s.length <= 2).map((s) => s.padStart(2, '0')))];
}

/** ข้อความตั้งค่าที่มีตัวเลขเกิน 2 หลัก (เช่น พิมพ์ "JB0826" มาทั้งก้อน) — ต้องเตือน ไม่ใช่ทิ้งเงียบแล้วด่านปิด */
export function invalidOriginInput(text: unknown): string[] {
  return (String(text ?? '').match(/\d+/g) || []).filter((s) => s.length > 2);
}

const activeOthers = (branchId: string, branches: BranchLike[]) =>
  branches.filter((b) => b.id !== branchId && b.status !== 'inactive');

/** สาขาอื่นที่จองรหัสนี้ไว้ */
export function originOwners(code: string, branchId: string, branches: BranchLike[]): BranchLike[] {
  return activeOthers(branchId, branches).filter((b) => parseOriginCodes(b.jastranCodes).includes(code));
}

/** สาขานี้รับใบเลขนี้ได้ไหม */
export function originAllowed(docNo: unknown, branch: BranchLike | undefined | null, branches: BranchLike[]): boolean {
  if (!branch) return true;
  const code = docOriginCode(docNo);
  if (!code) return true;
  const mine = parseOriginCodes(branch.jastranCodes);
  if (mine.length) return mine.includes(code);
  return originOwners(code, branch.id, branches).length === 0;   // ยังไม่ตั้ง: ห้ามรหัสที่สาขาอื่นจองไว้
}

/** ข้อความบล็อก (ภาษาไทย) ถ้าใบนี้ไม่ใช่ของสาขา — null = ผ่าน */
export function originBlockMessage(docNo: unknown, branch: BranchLike | undefined | null, branches: BranchLike[] = []): string | null {
  if (!branch || originAllowed(docNo, branch, branches)) return null;
  const code = docOriginCode(docNo)!;
  const owners = originOwners(code, branch.id, branches).map((b) => b.name);
  const mine = parseOriginCodes(branch.jastranCodes);
  const whose = owners.length ? `เป็นใบของสาขา ${owners.join(' / ')}` : 'ไม่ใช่สาขาใดในระบบนี้ (เช่น งานของบริษัทอื่น) จึงไม่คิดค่าเที่ยว';
  const accept = mine.length ? ` · สาขา ${branch.name} รับเฉพาะ ${mine.map((c) => 'JB' + c).join(', ')}` : '';
  return `ใบ ${String(docNo ?? '').trim()} มาจากสาขาต้นทางรหัส ${code} (JB${code}) — ${whose}${accept}`;
}
