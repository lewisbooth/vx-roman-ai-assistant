const STORAGE_KEY = "roman:shopper";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
let pageToken: string | undefined;

function savedToken() {
  for (const storage of ["localStorage", "sessionStorage"] as const) {
    try {
      const value = window[storage].getItem(STORAGE_KEY);
      if (value && TOKEN.test(value)) return value;
    } catch {
      // Private browsing may deny access to one or both storage areas.
    }
  }
  return pageToken;
}

function persist(bytes: Uint8Array) {
  const existing = savedToken();
  if (existing) return existing;
  pageToken = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  for (const storage of ["localStorage", "sessionStorage"] as const) {
    try {
      window[storage].setItem(STORAGE_KEY, pageToken);
      break;
    } catch {
      // Try tab storage, then retain the token for this page.
    }
  }
  return pageToken;
}

async function migrateLegacyBearer(bearer: string) {
  // Both inputs contain ASCII only. Match the server's legacyRomanProfileToken.
  const ascii = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));
  const hash = new Uint8Array(await window.crypto.subtle.digest("SHA-256", ascii(bearer)));
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return persist(new Uint8Array(await window.crypto.subtle.digest("SHA-256", ascii(`roman-profile-v1:${hex}`))));
}

async function tokenUnderLock(create: () => string | Promise<string>): Promise<string> {
  try {
    return await window.navigator.locks.request(STORAGE_KEY, create);
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") return create();
    throw error;
  }
}

/** The signed proxy binds this opaque browser credential to its authenticated shop. */
export function shopperToken(legacyBearer?: string): string | Promise<string> {
  const existing = savedToken();
  if (existing) return existing;
  const saveOrReuseToken = () => {
    const saved = savedToken();
    if (saved) return saved;
    if (legacyBearer && window.crypto.subtle) return migrateLegacyBearer(legacyBearer);
    return persist(window.crypto.getRandomValues(new Uint8Array(32)));
  };
  // Concurrent first use in different tabs must share the first persisted token.
  if (window.navigator.locks) return tokenUnderLock(saveOrReuseToken);
  return saveOrReuseToken();
}
