// token เซสชันของผู้ใช้ + fetch ที่แนบ token ให้เสมอ
// r46 (6 ธ.ค.69): server บังคับ login ทุก /api (ยกเว้นหน้า login/config/agent/รูป)
//   fetch ตรงที่ไม่แนบ token จะได้ 401 -> ทุกการเรียก /api ฝั่ง client ต้องผ่าน authFetch หรือ api() ใน App
export const TOKEN_KEY = 'branchToken';
export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } };

// เซสชันตายกลางคัน (server restart/deploy ล้าง session ใน memory) -> แจ้ง App ให้พากลับหน้า login
// ไม่งั้นผู้ใช้ค้างอยู่ในแอปกับ token ตาย กดอะไรก็ error ทุกปุ่ม (รีวิว r46)
export const AUTH_EXPIRED_EVENT = 'neosiam:auth-expired';
export const signalAuthExpired = () => { try { window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)); } catch { /* ไม่มี window (เทสต์) */ } };

export async function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const tk = getToken();
  const headers = new Headers(init.headers || {});
  if (tk && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${tk}`);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401 && tk) signalAuthExpired();
  return res;
}
