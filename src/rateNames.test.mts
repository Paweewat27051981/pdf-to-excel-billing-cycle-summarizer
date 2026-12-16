// ทดสอบกติกากลางชื่อพื้นที่/ราคาชนกัน (r51) — เรียกโค้ดคิดเงินตัวจริง
// รัน: npx tsx src/rateNames.test.mts   (exit 1 ถ้ามีเคสตก)
import { districtKey, cleanDistrict, rateRowKey, findRateConflicts, missingCyclePrices, isConflictWarning } from './rateNames.js';
import { computeTripDocument, rateImportNameWarnings } from './calc.js';

let pass = 0, fail = 0;
const check = (name: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗ FAIL'} ${name}${ok ? '' : `: ได้ ${JSON.stringify(got)} (คาด ${JSON.stringify(want)})`}`);
};
const R = (id: string, prov: string, dist: string, type: 'flat' | 'piece', price: number, x: any = {}) => ({
  id, branchId: 'b', provinceName: prov, provinceShort: '', districtName: dist, destinationName: dist, price,
  priceType: type, productCategory: 'normal', effectiveFrom: '2020-01-01', effectiveTo: null, status: 'active', ...x,
}) as any;

// ---- กุญแจชื่อ ----
const K = (d: string, p = 'เพชรบูรณ์') => districtKey(d, p);
check('อ.หล่มสัก = หล่มสัก', K('อ.หล่มสัก'), K('หล่มสัก'));
check('อำเภอ หล่มสัก = หล่มสัก', K('อำเภอ หล่มสัก'), K('หล่มสัก'));
check('หล่มสัก ไม่เท่า หล่มเก่า', K('หล่มสัก') === K('หล่มเก่า'), false);
check('เมืองพะเยา = เมือง (จ.พะเยา)', K('เมืองพะเยา', 'พะเยา'), K('เมือง', 'พะเยา'));
check('เมืองปาน ไม่เท่า เมือง (จ.ลำปาง)', K('เมืองปาน', 'ลำปาง') === K('เมือง', 'ลำปาง'), false);
check('ชุดอำเภอสลับลำดับ + ช่องว่าง', K('สวรรคโลก + ศรีสัชนาลัย + ทุ่งเสลี่ยม', 'สุโขทัย'), K('ทุ่งเสลี่ยม+สวรรคโลก+ศรีสัชนาลัย', 'สุโขทัย'));
check('ชุดอำเภอ ไม่เท่ากับอำเภอเดี่ยว', K('เมือง+น้ำปาด', 'อุตรดิตถ์') === K('น้ำปาด', 'อุตรดิตถ์'), false);
for (const n of ['อุ้มผาง', 'อมก๋อย', 'อู่ทอง']) check(`${n} ต้องไม่ถูกตัด อ`, [cleanDistrict(n), cleanDistrict('อ.' + n)], [n, n]);
check('วงเล็บเส้นทางไม่ใช่ชื่อ', K('ปลวกแดง(จากเมือง)', 'ระยอง'), K('ปลวกแดง', 'ระยอง'));
check('กลุ่มรถต่างกัน = คนละราคา', rateRowKey(R('a', 'ลำพูน', '', 'flat', 1, { rateGroup: 'กลุ่ม 1' })) === rateRowKey(R('b', 'ลำพูน', '', 'flat', 1)), false);

// ---- คิดเงินจริง ----
const trip = (stops: [string, string, number][]) => ({
  documentNo: 'T', documentDate: '2026-12-05', plateNo: 'X', provinceRaw: stops[0][0], districtRaw: stops[0][1],
  receipts: stops.map(([p, d, q], i) => ({ receiptNo: 'R' + i, receiverName: 'r', senderName: 's', provinceRaw: p, districtRaw: d, items: [{ productName: 'สินค้า', quantity: q, unit: 'กล่อง' }] })),
}) as any;
const run = (rates: any[], stops: [string, string, number][], ov = new Map()) => computeTripDocument(trip(stops), {
  cycleId: 'c', cycle: { year: 2026, month: 12, half: 'first' }, vehicles: [], rates, rateOverrides: ov, groups: [], aliases: [], rules: [],
  manualBoxSenders: [], destOverrides: [], minBoxes: null, fileName: 't',
} as any, () => 'x');
const clash = (t: any) => t.warnings.filter(isConflictWarning).length;
const lom = [R('a', 'เพชรบูรณ์', 'อ.หล่มสัก', 'flat', 2211), R('b', 'เพชรบูรณ์', 'หล่มสัก', 'flat', 2126)];
check('หล่มสัก 2 แถวราคาต่างกัน -> เตือนราคาชนกัน', clash(run(lom, [['เพชรบูรณ์', 'หล่มสัก', 10]])), 1);
check('หล่มสัก หลายจุดในใบเดียว เตือนครั้งเดียว', clash(run(lom, [['เพชรบูรณ์', 'หล่มสัก', 10], ['เพชรบูรณ์', 'หล่มสัก', 5]])), 1);
check('ราคาเฉพาะรอบทำให้เท่ากัน -> ไม่เตือน', clash(run(lom, [['เพชรบูรณ์', 'หล่มสัก', 10]], new Map([['b', { price: 2211, pieceThreshold: null }]]))), 0);
check('ราคาเฉพาะรอบทำให้ต่างกัน -> เตือน', clash(run([lom[0], { ...lom[1], price: 2211 }], [['เพชรบูรณ์', 'หล่มสัก', 10]], new Map([['b', { price: 1, pieceThreshold: null }]]))), 1);
check('ยอดเงินเดิมไม่เปลี่ยน (หยิบแถวแรก)', run(lom, [['เพชรบูรณ์', 'หล่มสัก', 10]]).tripAmount, 2211);
check('ใบที่ไม่ได้ไปหล่มสัก ไม่โดน', clash(run([...lom, R('c', 'เพชรบูรณ์', 'วิเชียรบุรี', 'flat', 1500)], [['เพชรบูรณ์', 'วิเชียรบุรี', 10]])), 0);
check('แถวเก่าหมดอายุแล้ว -> ไม่เตือน', clash(run([lom[0], { ...lom[1], effectiveTo: '2026-11-30' }], [['เพชรบูรณ์', 'หล่มสัก', 10]])), 0);
check('เมืองปาน/เมืองลำปาง คนละอำเภอ -> ไม่เตือน', clash(run([R('a', 'ลำปาง', 'เมืองลำปาง', 'flat', 1700), R('b', 'ลำปาง', 'เมืองปาน', 'flat', 2200)], [['ลำปาง', 'เมือง', 10]])), 0);
check('แถวคนละกลุ่มรถ (ตั้งใจ) -> ไม่เตือน', clash(run([R('a', 'ลำพูน', 'ลี้', 'flat', 850), R('b', 'ลำพูน', 'ลี้', 'flat', 873, { rateGroup: 'กลุ่ม 1' })], [['ลำพูน', 'ลี้', 10]])), 0);
const set3: [string, string, number][] = [['สุโขทัย', 'สวรรคโลก', 5], ['สุโขทัย', 'ศรีสัชนาลัย', 5], ['สุโขทัย', 'ทุ่งเสลี่ยม', 5]];
check('ชุดอำเภอสลับลำดับราคาต่างกัน -> เตือน', clash(run([R('a', 'สุโขทัย', 'ทุ่งเสลี่ยม+สวรรคโลก+ศรีสัชนาลัย', 'flat', 2124), R('b', 'สุโขทัย', 'สวรรคโลก + ศรีสัชนาลัย + ทุ่งเสลี่ยม', 'flat', 2038)], set3)), 1);
check('ชุดใหญ่กับชุดย่อยราคาต่างกัน -> ไม่เตือน', clash(run([R('a', 'สุโขทัย', 'ทุ่งเสลี่ยม+สวรรคโลก+ศรีสัชนาลัย', 'flat', 2124), R('b', 'สุโขทัย', 'สวรรคโลก+ทุ่งเสลี่ยม', 'flat', 1796)], set3)), 0);

// ---- รายการชนกันทั้งสาขา ----
const C = (rates: any[], ov = new Map()) => findRateConflicts(rates, ov, '2026-12-16', '2026-12-31');
check('แผงแดง: เจอ 1 ปลายทาง 2 แถว', C(lom).map((c) => c.rows.map((r) => r.price)), [[2211, 2126]]);
check('แผงแดง: ช่วงวันที่ไม่ทับกัน ไม่นับ', C([{ ...lom[0], effectiveTo: '2026-12-20' }, { ...lom[1], effectiveFrom: '2026-12-21' }]).length, 0);
check('แผงแดง: แถวปิดใช้ ไม่นับ', C([lom[0], { ...lom[1], status: 'inactive' }]).length, 0);

// ---- ตรวจราคาชนกัน "ทุกราคาที่ใบใช้จริง" และเฉพาะราคานั้น ----
const item = (t: any, i: number, name: string) => { t.receipts[i].items[0].productName = name; return t; };
const runT = (rates: any[], t: any, ov = new Map(), x: any = {}) => computeTripDocument(t, {
  cycleId: 'c', cycle: { year: 2026, month: 12, half: 'first' }, vehicles: [], rates, rateOverrides: ov, groups: [], aliases: [], rules: [],
  manualBoxSenders: [], destOverrides: [], minBoxes: null, fileName: 't', ...x,
} as any, () => 'x');
const S = (n: number): [string, string, number] => ['ตาก', 'แม่สอด', n];
const A = (t: any) => [t.tripAmount, clash(t)];
const cb = [R('c1', 'ตาก', 'แม่สอด', 'piece', 5, { productCategory: 'collect_back' }), R('c2', 'ตาก', 'อ.แม่สอด', 'piece', 8, { productCategory: 'collect_back' })];
const pickAll8 = new Map([['c1', { price: 8, pieceThreshold: null }], ['c2', { price: 8, pieceThreshold: null }]]);
const back = () => item(trip([S(10)]), 0, 'เก็บสินค้าคืน');
check('เก็บคืนราคาชนกัน -> เตือน', A(runT(cb, back())), [50, 1]);
check('เก็บคืน: ราคาเฉพาะรอบไม่มีผลกับเงิน แผงแดงต้องยังไม่หาย', [C(cb, pickAll8).length, C(cb, pickAll8)[0]?.masterOnly, A(runT(cb, back(), pickAll8))], [1, true, [50, 1]]);
const nm = [R('n1', 'ตาก', 'แม่สอด', 'piece', 1), R('n2', 'ตาก', 'อ.แม่สอด', 'piece', 2)];
check('ใบเก็บคืนล้วน ไม่โดนบล็อกเพราะราคางานปกติชนกัน', A(runT([cb[0], ...nm], back())), [50, 0]);
check('ใบงานปกติ ไม่โดนบล็อกเพราะราคาเก็บคืนชนกัน', A(runT([...cb, nm[0]], trip([S(10)]))), [10, 0]);
check('สาขาครึ่งราคาชิ้น: เก็บคืนล้วน ใช้ราคาชิ้นปกติ -> ต้องเตือน', clash(runT(nm, back(), new Map(), { collectBackHalfPiece: true })), 1);
const kw = [R('k1', 'ตาก', '', 'piece', 5, { productCategory: 'collect_back', senderKeyword: 's' }), R('k2', 'ตาก', '', 'piece', 6, { productCategory: 'collect_back', senderKeyword: 's' })];
check('เก็บคืนตามชื่อผู้ส่งชนกัน -> เตือน', A(runT(kw, back())), [50, 1]);
const tier = [R('t1', 'ตาก', '', 'flat', 500, { maxQty: 150 }), R('t2', 'ตาก', '', 'flat', 900, { maxQty: 150 })];
check('ราคาขั้นบันไดชนกัน -> เตือน', A(runT(tier, trip([S(10)]))), [500, 1]);
check('ขั้นบันไดไม่ชน + ราคาต่อจุดชน -> ไม่บล็อก (ไม่ได้ใช้ราคาต่อจุด)', A(runT([tier[0], ...nm], trip([S(10)]))), [500, 0]);
check('ขั้นบันไดคนละช่วงจำนวน ไม่ใช่ราคาชนกัน', clash(runT([tier[0], R('t3', 'ตาก', '', 'flat', 900, { minQty: 151 })], trip([S(10)]))), 0);
const ch = (c: string) => ({ ...trip([S(10)]), rateChoice: c });
const fx = [R('f1', 'ตาก', 'แม่สอด', 'flat', 100), R('f2', 'ตาก', 'อ.แม่สอด', 'flat', 200)];
check('คนเลือกคิดชิ้นเอง -> ราคาเหมาชนกันไม่บล็อก', A(runT([...fx, nm[0]], ch('piece'))), [10, 0]);
check('คนเลือกเหมาเอง -> ราคาชิ้นชนกันไม่บล็อก แต่เหมาชนกันบล็อก', [A(runT([fx[0], ...nm], ch('flat'))), A(runT([...fx, nm[0]], ch('flat')))], [[100, 0], [100, 1]]);
check('ระบบเลือกให้ -> เหมาหรือชิ้นชนกันก็เตือน', [clash(runT([...fx, nm[0]], trip([S(10)]))), clash(runT([fx[0], ...nm], trip([S(10)])))], [1, 1]);
check('เลือกชิ้นแต่ไม่มีราคาชิ้น (กลับไปใช้เหมา) -> เหมาชนกันต้องเตือน', A(runT(fx, ch('piece'))), [100, 1]);
const peat = [R('p1', 'ตาก', 'แม่สอด', 'piece', 26, { productCategory: 'peat_mass' }), R('p2', 'ตาก', 'อ.แม่สอด', 'piece', 47, { productCategory: 'peat_mass' })];
check('Peat ล้วนราคาชนกัน -> เตือน', A(runT(peat, item(trip([S(10)]), 0, 'Peat mass'))), [260, 1]);
check('Peat ผสมงานปกติ (ชิ้นละ 20) -> ไม่เตือน', A(runT([...peat, nm[0]], item(trip([S(10), S(10)]), 0, 'Peat mass'))), [210, 0]);
const add = [R('d1', 'ตาก', 'แม่สอด', 'flat', 700, { productCategory: 'fixed_addon' }), R('d2', 'ตาก', 'อ.แม่สอด', 'flat', 800, { productCategory: 'fixed_addon' })];
check('ค่าบวกเพิ่มชนกัน -> เตือน', A(runT([...add, nm[0]], trip([S(10)]))), [710, 1]);
check('ค่าบวกเพิ่ม เลือกราคาเฉพาะรอบแล้ว -> หาย', A(runT([...add, nm[0]], trip([S(10)]), new Map([['d1', { price: 800, pieceThreshold: null }]]))), [810, 0]);

// ---- ชื่อสะกดผิด ----
const seen = [{ provinceRaw: 'พิจิตร', districtRaw: 'ตะพานหิน' }, { provinceRaw: 'ตาก', districtRaw: 'อุ้มผาง' }, { provinceRaw: 'สุโขทัย', districtRaw: 'ศรีสัชนาลัย' }, { provinceRaw: 'สุโขทัย', districtRaw: 'สวรรคโลก' }];
const iss = (p: string, d: string) => rateImportNameWarnings([R('x', p, d, 'flat', 1)], [], seen).nameIssues.map((x) => [x.name, x.suggest[0]]);
check('ตะพานพิน -> แนะนำ ตะพานหิน', iss('พิจิตร', 'ตะพานพิน'), [['ตะพานพิน', 'ตะพานหิน']]);
check('ศรีสัชนาชัย ในชุดอำเภอ -> แนะนำ ศรีสัชนาลัย', iss('สุโขทัย', 'สวรรคโลก + ศรีสัชนาชัย'), [['ศรีสัชนาชัย', 'ศรีสัชนาลัย']]);
check('อุ้มผ่าง -> แนะนำ อุ้มผาง (ไม่ใช่ ุ้มผาง)', iss('ตาก', 'อุ้มผ่าง'), [['อุ้มผ่าง', 'อุ้มผาง']]);
check('ชื่อถูก ไม่ถาม', iss('พิจิตร', 'อ.ตะพานหิน'), []);
check('อำเภอจริงที่ยังไม่เคยวิ่ง ไม่ถาม', iss('พิจิตร', 'วังทรายพูน'), []);

// ---- งวดที่ราคาหาย ----
const cy = [{ id: 'o', name: 'เก่า', startDate: '2026-12-01', endDate: '2026-12-15' }, { id: 'n', name: 'ใหม่', startDate: '2026-12-16', endDate: '2026-12-31' }];
const rs = Array.from({ length: 10 }, (_, i) => ({ id: 'r' + i, status: 'active' })) as any[];
const ovs = (n: number) => [...rs.map((r) => ({ branchId: 'b', cycleId: 'o', rateMasterId: r.id, price: 1 })), ...rs.slice(0, n).map((r) => ({ branchId: 'b', cycleId: 'n', rateMasterId: r.id, price: 2 }))];
const M = (n: number, c: any = cy[1], today = '2026-12-16') => missingCyclePrices(cy, ovs(n), rs, 'b', c, today)?.missing.length ?? 0;
check('เหลือ 1 จาก 10 -> เตือนขาด 9', M(1), 9);
check('ครบ -> ไม่เตือน', M(10), 0);
check('ขาดเล็กน้อย -> ไม่เตือน', M(8), 0);
check('งวดจบแล้ว -> ไม่ชวนเติมย้อนหลัง', M(1, cy[1], '2027-01-05'), 0);

console.log(`\nผ่าน ${pass} / ตก ${fail}`);
if (fail) process.exit(1);
