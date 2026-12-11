// 驗證 App 送來的 Firebase 登入憑證(ID token),確認呼叫者是真的登入過的使用者。
// 只用 Web Crypto,不依賴 firebase-admin(它在 Workers 跑不動)。
// 規格:https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library

const JWK_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwkCache = { keys: null, exp: 0 };

async function getKeys() {
  if (jwkCache.keys && jwkCache.exp > Date.now()) return jwkCache.keys;
  const resp = await fetch(JWK_URL);
  if (!resp.ok) throw new Error('取得 Firebase 公鑰失敗');
  const { keys } = await resp.json();
  const maxAge = Number((resp.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  jwkCache = { keys, exp: Date.now() + maxAge * 1000 };
  return keys;
}

function b64urlDecode(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

// 驗證成功回傳 uid,失敗回傳 null
export async function verifyIdToken(token, projectId) {
  try {
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
    if (header.alg !== 'RS256') return null;
    const now = Math.floor(Date.now() / 1000);
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!(payload.exp > now) || !(payload.iat <= now + 300)) return null;
    if (!payload.sub || typeof payload.sub !== 'string') return null;

    const jwk = (await getKeys()).find(k => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`));
    return ok ? payload.sub : null;
  } catch {
    return null;
  }
}
