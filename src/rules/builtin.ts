import type { Rule, RuleValidationContext } from "../types.js";
import { containsAddressInRun, ipv4Windows, parseCidrList } from "../scanner/cidr.js";
import { ISSUED_PLACEHOLDER_WHOLE } from "../core/placeholder-grammar.js";
import { ISO_3166_ALPHA2 } from "./iso3166.js";

/** Networks used when a rule is evaluated without a loaded config. */
const DEFAULT_PRIVATE_NETWORKS = parseCidrList(undefined);

/**
 * A dotted run of four or more octets.
 *
 * Four groups is an address. A longer run is matched whole on purpose: with
 * the old four-group pattern, `10.1.2.3.4` yielded `10.1.2.3` and the public
 * `1.2.3.4` inside it was never reported — which the masker then caught as
 * residual plaintext and turned into a refusal for the whole request.
 */
const IPV4_DOTTED_RUN = /\b[0-9]{1,3}(?:\.[0-9]{1,3}){3,}\b/g;
import { classifyTransportSpan } from "../scanner/remotes.js";

/** Luhn checksum（ISO/IEC 7812-1）；信用卡號形狀相符後必須通過才命中。 */
function luhnValid(raw: string): boolean {
  const digits = raw.replace(/[^0-9]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** IBAN mod-97（ISO 13616）：前四碼移到尾端、字母轉數字後取模必須為 1。 */
function ibanValid(raw: string): boolean {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const v = code >= 48 && code <= 57 ? code - 48 : code - 55; // 0-9 或 A=10…Z=35
    remainder = (remainder * (v < 10 ? 10 : 100) + v) % 97;
  }
  return remainder === 1;
}

/** ICAO 9303 檢查碼：字元權重 7,3,1 循環，`<` 為 0、A=10…Z=35。 */
function mrzCheckDigit(span: string): string {
  let sum = 0;
  for (let i = 0; i < span.length; i++) {
    const ch = span[i];
    const value = ch === "<" ? 0 : ch >= "0" && ch <= "9" ? ch.charCodeAt(0) - 48 : ch.charCodeAt(0) - 55;
    sum += value * (i % 3 === 0 ? 7 : i % 3 === 1 ? 3 : 1);
  }
  return String(sum % 10);
}

/**
 * TD3（護照）第 2 列：護照號碼、出生日期、到期日與複合欄各有一個檢查碼。
 * 只接受「44 個大寫英數／`<`」的整行再驗這四碼，所以一般大寫字串不會誤命中。
 */
function mrzLine2Valid(raw: string): boolean {
  if (raw.length !== 44) return false;
  return (
    mrzCheckDigit(raw.slice(0, 9)) === raw[9] &&
    mrzCheckDigit(raw.slice(13, 19)) === raw[19] &&
    mrzCheckDigit(raw.slice(21, 27)) === raw[27] &&
    mrzCheckDigit(raw.slice(0, 10) + raw.slice(13, 20) + raw.slice(21, 43)) === raw[43]
  );
}

/**
 * 台灣統一編號：乘積的各位數字和可被 5 整除（財政部 2023-04 起；被 10 整除的舊號碼必定
 * 也通過，所以不另外判斷舊制）。第 7 碼為 7 時乘積是 28，官方允許把「2+8=10」再視為 1，
 * 因此那一種算法也接受。全部同一個數字（含 00000000）不算：檢查碼對它沒有鑑別力。
 */
function twBusinessNoValid(raw: string, context?: RuleValidationContext): boolean {
  if (!/^[0-9]{8}$/.test(raw) || /^(\d)\1{7}$/.test(raw)) return false;
  // UUID/hex identifier segments are not business numbers: a structural id
  // such as `call-53626577-c305-…` cannot be masked, and ~1 in 5 random
  // 8-digit segments passes the checksum. Same exception as credit-card (#49).
  if (context !== undefined && insideUuid(context.text, context.index, raw.length)) return false;
  const weights = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const product = Number(raw[i]) * weights[i];
    sum += Math.floor(product / 10) + (product % 10);
  }
  if (sum % 5 === 0) return true;
  return raw[6] === "7" && (sum - 9) % 5 === 0;
}

/**
 * 台灣身分證字號：字母轉兩位數後，依權重 1,9,8,7,6,5,4,3,2,1,1 加總，必須被 10 整除。
 * 字母值不是字母順序（I=34、O=35、W=32、X=30、Y=31、Z=33），所以用查表而不是算術推導。
 * 檢查碼只證明號碼格式自洽，不代表實際核發。
 */
const TW_ID_LETTER_VALUES: Readonly<Record<string, number>> = {
  A: 10, B: 11, C: 12, D: 13, E: 14, F: 15, G: 16, H: 17,
  I: 34, J: 18, K: 19, L: 20, M: 21, N: 22, O: 35, P: 23,
  Q: 24, R: 25, S: 26, T: 27, U: 28, V: 29, W: 32, X: 30,
  Y: 31, Z: 33,
};

function twIdValid(raw: string): boolean {
  if (raw.length !== 10) return false;
  const letter = TW_ID_LETTER_VALUES[raw[0]];
  if (letter === undefined) return false;
  const weights = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];
  let sum = Math.floor(letter / 10) * weights[0] + (letter % 10) * weights[1];
  for (let i = 0; i < 9; i++) sum += Number(raw[i + 1]) * weights[i + 2];
  return sum % 10 === 0;
}

/**
 * 台灣地址：縣市＋鄉鎮市區＋路街／大道＋門牌。只收有「號」的完整地址；
 * 沒有縣市或沒有門牌的片段不命中。opt-in，因為中文地址在文件與測試裡也會出現。
 */
const TW_ADDRESS_COUNTY =
  "(?:(?:臺|台)北市|(?:臺|台)中市|(?:臺|台)南市|(?:臺|台)東縣|新北市|桃園市|高雄市|基隆市|新竹市|新竹縣|嘉義市|嘉義縣|苗栗縣|彰化縣|南投縣|雲林縣|屏東縣|宜蘭縣|花蓮縣|澎湖縣|金門縣|連江縣)";
const TW_ADDRESS_PATTERN = new RegExp(
  `(?<!\\d)(?:\\d{3}(?:-?\\d{3})?[ \\t]?)?${TW_ADDRESS_COUNTY}[\\u4e00-\\u9fff]{1,4}(?:區|鄉|鎮|市)[^\\n，,。;；]{1,30}?(?:路|街|大道)[^\\n，,。;；]{0,20}?\\d{1,4}(?:之\\d{1,3})?號(?:之\\d{1,3})?(?:\\d{1,3}樓(?:之\\d{1,3})?)?`,
  "g",
);

/** 英文街道地址：門牌＋1–6 個字＋街道後綴。opt-in；不涵蓋德語、日式區塊番地或中文地址。 */
const EN_STREET_SUFFIX =
  "Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Drive|Dr|Court|Ct|Crescent|Place|Pl|Terrace|Boulevard|Blvd|Highway|Hwy|Parkway|Pkwy|Circle|Cir|Trail|Trl|Plaza|Alley|Path";
const EN_ADDRESS_WORD = "(?:[\\p{L}][\\p{L}.'’\\-]*|\\d{1,3}(?:st|nd|rd|th))";
const EN_ADDRESS_PATTERN = new RegExp(
  `\\b\\d{1,5}[a-z]?(?:[-/]\\d{1,5}[a-z]?)?(?:[ \\t]+${EN_ADDRESS_WORD}){1,6}[ \\t]+(?:${EN_STREET_SUFFIX})\\b`,
  "giu",
);

/**
 * BIC/SWIFT：4 碼銀行＋2 碼國碼＋2 碼地區，可再加 3 碼分行。沒有 checksum，
 * 所以 8 碼形式要求 `SWIFT`／`BIC` 標籤；11 碼有數字可直接收，全字母仍需標籤。
 */
const BIC_PATTERN = /\b[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b/g;
const BIC_LABEL_PATTERN = /\b(?:SWIFT|BIC|Bank Identifier Code)\b(?:[^A-Za-z0-9]{0,4}code)?[^A-Za-z0-9]{0,8}$/i;

function bicValid(raw: string, context: { text: string; index: number }): boolean {
  if (!ISO_3166_ALPHA2.has(raw.slice(4, 6))) return false;
  // An 11-character all-letter run is how ordinary uppercase words (for
  // example PLACEHOLDER) collide with BIC. A digit in the bank/location/branch
  // code is common in real BICs; without one, require the same label as 8.
  if (raw.length === 11 && /\d/.test(raw)) return true;
  const before = context.text.slice(Math.max(0, context.index - 48), context.index);
  return BIC_LABEL_PATTERN.test(before);
}

/** 僅公共可路由 IPv4 視為敏感；私有／回環／鏈路本地／CGNAT／保留段不命中（config 常見值）。 */
function publicIPv4(raw: string): boolean {
  const octets = raw.split(".").map(Number);
  // A run longer than four octets is reported whole when any window is a
  // public address, so a suffix like the 1.2.3.4 in 10.1.2.3.4 is never left
  // unmasked.
  if (octets.length > 4) return ipv4Windows(raw).some((window) => publicIPv4(window));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a >= 224) return false; // multicast / reserved
  return true;
}

/**
 * Values on the right of `password:` / `secret =` that are source code, not a
 * literal: environment lookups, a method-call chain, or a member read off a
 * config-like object (issue #49). Only the unquoted branch of generic-secret
 * reaches this, and every form here is narrow on purpose: a bare
 * `word.word` could be a real password, so it is not exempt.
 */
// Call arguments and bracket keys may hold identifiers, numbers or an
// ENV_NAME-style string, never another literal: `decrypt("hunter2hunter2")`
// keeps being reported.
// Backticks and `=` are excluded too, so a template literal or a keyword
// argument (`hash(pw=…)`) never qualifies.
const ARG = `(?:[^()'"\`=\\[\\]]|'[A-Z][A-Z0-9_]*'|"[A-Z][A-Z0-9_]*")*`;
const IDENT = "[A-Za-z_$][\\w$]*";
const STEP = `(?:\\??\\.${IDENT}|\\[${ARG}\\]|\\(${ARG}\\))`;
const TAIL = "[;,)]*$";
/**
 * A member/call chain: `z.string().min(6)`, `getPassword()`, `os.getenv("DB_PASS")`.
 * Every STEP alternative starts with a different character, so matching is
 * linear; "contains a call" is checked separately rather than with a second
 * quantified group that would backtrack.
 */
const CODE_CHAIN = new RegExp(`^${IDENT}${STEP}*${TAIL}`);
/** A member read off an env or config-like root: `process.env.X`, `config.clientSecret`. */
const CONFIG_MEMBER = new RegExp(
  `^(?:process\\.env|import\\.meta\\.env|os\\.environ|ENV|this|self|config|cfg|conf|settings|options|opts|props|params|args|req|request|ctx|context|env|secrets)${STEP}+${TAIL}`,
);

/** Longer values are not exempted; a real expression on one line is short. */
const MAX_EXPRESSION_LENGTH = 256;

function assignedValue(match: string): string {
  return match.replace(/^[^:=]*[:=]\s*/, "");
}

/** A whole issued placeholder as an unquoted value. A quoted value is
 * ambiguous (a shell word can continue after the closing quote), so it stays
 * a finding; the core splits it at the placeholder boundary and masks the
 * surrounding parts instead of passing a hidden suffix. */
const ISSUED_PLACEHOLDER_VALUE = ISSUED_PLACEHOLDER_WHOLE;

function isIssuedPlaceholderValue(match: string, text: string, index: number): boolean {
  // The unquoted value branch swallows a trailing `;` (`\S` includes it); in a
  // connection string that semicolon is the field delimiter, not the value.
  const value = assignedValue(match).replace(/;+$/, "").trim();
  if (!ISSUED_PLACEHOLDER_VALUE.test(value)) return false;
  // JS `\S` stops at some characters a shell keeps in the word (NBSP, VT, FF,
  // lone CR). Only end-of-text, space, tab, LF, `;` and CRLF end the value.
  const end = index + match.length;
  const after = text[end];
  if (after === undefined || after === " " || after === "\t" || after === "\n") return true;
  // `;` ends a shell word (command separator) and a connection-string field.
  if (after === ";") return true;
  return after === "\r" && text[end + 1] === "\n";
}

function isCodeExpressionValue(match: string): boolean {
  const value = assignedValue(match);
  if (value.length > MAX_EXPRESSION_LENGTH) return false;
  if (value.startsWith("'") || value.startsWith('"')) return false;
  return (value.includes("(") && CODE_CHAIN.test(value)) || CONFIG_MEMBER.test(value);
}

/**
 * A whole-token template placeholder that only names a variable:
 * `${pass}`, `${cfg.db.password}`, `{{ password }}`, `<password>`. An
 * interpolation holding a literal (`${"S3cr3tPass"}`) is not a placeholder.
 */
const PLACEHOLDER =
  /^(?:\$\{\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\}|\{\{\s*[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*\s*\}\}|<[A-Za-z][\w -]*>)$/;

/**
 * True when the password part of `user:password@` is a template placeholder,
 * as in `mongodb://${user}:${pass}@host` or `postgres://<user>:<password>@…`.
 * `userinfo` runs from just after `://` to (and possibly including) the `@`.
 */
function passwordPart(userinfo: string): string | undefined {
  const at = userinfo.lastIndexOf("@");
  const body = at === -1 ? userinfo : userinfo.slice(0, at);
  const colon = body.indexOf(":");
  return colon === -1 ? undefined : body.slice(colon + 1);
}

function placeholderPassword(userinfo: string): boolean {
  const password = passwordPart(userinfo);
  return password !== undefined && PLACEHOLDER.test(password);
}

/**
 * The password part is exactly one issued placeholder: the secret it replaced
 * is already masked, and the rule's own delimiter (`@` or `;`/end) ends the
 * value. Any surrounding text, quoting, or continuation makes the segment
 * differ from the token and stays a finding.
 */
function issuedPlaceholderPassword(userinfo: string): boolean {
  const password = passwordPart(userinfo);
  return password !== undefined && ISSUED_PLACEHOLDER_VALUE.test(password);
}

/** The `Password=`/`Pwd=` field at the end of an ADO string, checked whole. */
function issuedPlaceholderAdoPassword(match: string): boolean {
  // The pattern's greedy middle can cover more than one password field. Only a
  // match with a single field can be exempted: an earlier plaintext field would
  // otherwise pass next to the masked one. Embedded or quoted `Password=` text
  // also counts, so the overcount refuses conservatively instead of exempting a
  // match that might hide another field.
  const fields = match.match(/(?:Password|Pwd)\s*=/gi);
  if (fields === null || fields.length !== 1) return false;
  const field = /(?:Password|Pwd)\s*=\s*([^;]*)$/i.exec(match);
  return field !== null && ISSUED_PLACEHOLDER_VALUE.test(field[1].trim());
}

const UUID_SHAPE = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/g;

/** True when [index, index+length) lies inside a UUID-shaped run in `text`. */
function insideUuid(text: string, index: number, length: number): boolean {
  const from = Math.max(0, index - 36);
  const window = text.slice(from, index + length + 36);
  for (const uuid of window.matchAll(UUID_SHAPE)) {
    const start = from + uuid.index;
    if (start <= index && index + length <= start + uuid[0].length) return true;
  }
  return false;
}

/** Scale suffix of an image file: `@2x.png`, `@1.5x.webp`, `@2x-dark.png`, `@2x.<hash>.png`. */
const RETINA_IMAGE = /@\d(?:\.\d{1,2})?x(?:-[a-z0-9-]+|\.[0-9a-f]{8,32})?\.(?:png|jpe?g|gif|webp|avif|svg)$/i;
/** The same name without its extension, as the last word of the text: `@2x.<hash>`. */
const RETINA_STEM = /^@\d(?:\.\d{1,2})?x\.[0-9a-f]{8,32}$/i;

/** `logo@2x.png` is not a mailbox: no top-level domain is an image extension or a build hash. */
function isRetinaImageName(match: string, context: { text: string; index: number }): boolean {
  if (RETINA_IMAGE.test(match)) return true;
  const at = context.index + match.indexOf("@");
  return context.text.length - at <= 48 && RETINA_STEM.test(context.text.slice(at));
}

/** Luhn plus shape checks: not one repeated digit, not part of a UUID (#49). */
function creditCardValid(match: string, context: { text: string; index: number }): boolean {
  const digits = match.replace(/[^0-9]/g, "");
  if (/^(\d)\1*$/.test(digits)) return false;
  if (insideUuid(context.text, context.index, match.length)) return false;
  return luhnValid(match);
}

export const BUILTIN_RULES: Rule[] = [
  // ── API Keys / Secrets / Tokens ──────────────────────────────────────────
  {
    id: "openai-key",
    type: "API_KEY",
    severity: "HIGH",
    description: "OpenAI API Key",
    // 涵蓋舊格式 sk-xxx 與新格式 sk-proj-xxx / sk-svcacct-xxx（上限放寬至 120）
    pattern: /sk-[A-Za-z0-9\-_]{20,120}/g,
  },
  {
    id: "anthropic-key",
    type: "API_KEY",
    severity: "HIGH",
    description: "Anthropic API Key",
    pattern: /sk-ant-[A-Za-z0-9\-_]{20,80}/g,
  },
  {
    id: "google-key",
    type: "API_KEY",
    severity: "HIGH",
    description: "Google API Key",
    pattern: /AIza[0-9A-Za-z\-_]{35}/g,
  },
  {
    id: "aws-access-key",
    type: "API_KEY",
    severity: "HIGH",
    description: "AWS Access Key ID",
    // AWS key 固定以 AKIA / ASIA / ABIA / ACCA 開頭，後接 16 個大寫英數字
    // 加上 word boundary 避免命中嵌入較長字串中的片段（如 base64）
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "aws-secret",
    type: "SECRET",
    severity: "HIGH",
    description: "AWS Secret Access Key",
    // 改進規則：要求明確的 AWS secret 關鍵字前綴
    // 匹配格式：aws_secret_access_key, aws_secret_key, secretAccessKey, etc.
    // 避免誤報 Git commit hash 或一般 Base64 字串
    pattern: /(?:aws_secret_access_key|aws_secret_key|aws.?secret|secretAccessKey|aws.?access)\s*[:=]\s*['"]?([A-Za-z0-9\/+]{40})['"]?/gi,
  },
  {
    id: "github-pat",
    type: "TOKEN",
    severity: "HIGH",
    description: "GitHub Personal Access Token",
    pattern: /ghp_[A-Za-z0-9]{36}/g,
  },
  {
    id: "github-fine-grained-pat",
    type: "TOKEN",
    severity: "HIGH",
    description: "GitHub Fine-Grained Personal Access Token",
    // 2022 年起新格式
    pattern: /github_pat_[A-Za-z0-9_]{82}/g,
  },
  {
    id: "github-oauth-app",
    type: "TOKEN",
    severity: "HIGH",
    description: "GitHub OAuth / App Token",
    pattern: /gho_[A-Za-z0-9]{36}|ghs_[A-Za-z0-9]{36}/g,
  },
  {
    id: "generic-bearer",
    type: "TOKEN",
    severity: "HIGH",
    description: "Generic Bearer Token（長度 ≥ 32 的字串）",
    pattern: /bearer\s+[A-Za-z0-9\-_\.]{32,}/gi,
  },
  {
    id: "generic-secret",
    type: "SECRET",
    severity: "HIGH",
    description: "Generic Secret / Password 賦值",
    // 同時涵蓋有引號（YAML/JSON）與無引號（.env）寫法
    // (?!\$\{) 排除環境變數參照 ${VAR}；(?!\*) 排除遮罩值 ********
    // 值只由 space/tab/LF 結束；NBSP、VT、FF、lone CR 在 shell 裡仍屬同一個
    // 字，`\S` 會在這些字元停下而留下尾巴。`;` 不是通用分隔符（dotenv/YAML
    // 的值可以含 `;`），所以留在值裡一起遮；已發出 placeholder 後面接 `;` 的
    // 情況由 isIssuedPlaceholderValue 去掉尾端 `;` 後豁免。
    // 引號值後沒有空白時 shell 也會把尾巴接成同一個字（`"pw"tail`），所以兩個
    // 分支都用 `[^ \t\n]` 收完整個字。
    pattern:
      /(?:password|passwd|secret|private_key|client_secret)\s*[:=]\s*(?:['"](?!\$\{)[^'"]{8,}['"][^ \t\n]*|(?!['"$\*])[^ \t\n]{8,})/gi,
    // 無引號值若是程式碼表達式（process.env.X、z.string()、config.secret）不算機密（#49）；
    // 值「整個」是已發出的 placeholder 時才是已遮罩內容；混入其他文字仍要偵測（跨 token 時由核心切開遮罩）。
    validate: (match, context) =>
      !isCodeExpressionValue(match) && !isIssuedPlaceholderValue(match, context.text, context.index),
  },
  {
    id: "url-userinfo",
    type: "SECRET",
    severity: "HIGH",
    description: "URL 內嵌憑證（user:password@）",
    // 取到 authority 內最後一個 `@` 為止的完整 userinfo：`https://u:pa@ss@host`
    // 若停在第一個 `@`，`ss` 會留在遮罩之外。前置 group 不吃 `:`，且以 `://`
    // 起頭（skipPrefix 只回報 userinfo），避免可變長度 lookbehind 在每個位置
    // 重掃造成二次方成長。
    pattern: /:\/\/[^\s/?#:]*:[^\s/?#]*@/gi,
    skipPrefix: 3,
    // 密碼段是 ${…}／{{…}}／<…> 模板佔位時不是憑證（#49）；整個密碼段剛好是
    // 已發出的 placeholder 時，憑證內容已遮罩（#154）。
    validate: (match) => !placeholderPassword(match) && !issuedPlaceholderPassword(match),
  },
  {
    id: "jwt",
    type: "TOKEN",
    severity: "HIGH",
    description: "JWT Token",
    // 移除最後一段 character class 中的 . 以減少誤匹配
    pattern: /eyJ[A-Za-z0-9\-_]+\.eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_+/=]+/g,
  },
  {
    id: "stripe-live-secret",
    type: "API_KEY",
    severity: "HIGH",
    description: "Stripe Live Secret Key",
    pattern: /sk_live_[A-Za-z0-9]{24,}/g,
  },
  {
    id: "stripe-live-publishable",
    type: "API_KEY",
    severity: "HIGH",
    description: "Stripe Live Publishable Key",
    pattern: /pk_live_[A-Za-z0-9]{24,}/g,
  },
  {
    id: "slack-bot",
    type: "TOKEN",
    severity: "HIGH",
    description: "Slack Bot Token",
    pattern: /xoxb-[0-9A-Za-z\-]{40,}/g,
  },
  {
    id: "slack-user-app",
    type: "TOKEN",
    severity: "HIGH",
    description: "Slack User / App Token",
    pattern: /xoxp-[0-9A-Za-z\-]{40,}|xoxa-[0-9A-Za-z\-]{40,}/g,
  },
  {
    id: "huggingface-token",
    type: "API_KEY",
    severity: "HIGH",
    description: "Hugging Face API Token",
    pattern: /hf_[A-Za-z0-9]{34,}/g,
  },
  {
    id: "pem-private-key",
    type: "SECRET",
    severity: "HIGH",
    description: "PEM Private Key",
    // Full PEM block first (header + body + END) so the base64 body cannot
    // survive a redaction/pseudonymization that only renamed the header; a
    // truncated block (no END line) falls back to the header-only match.
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----|-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g,
  },

  // ── PII ──────────────────────────────────────────────────────────────────
  {
    id: "email",
    type: "PII_EMAIL",
    severity: "MEDIUM",
    description: "Email 地址",
    // The local part is capped at 64 octets, the RFC 5321 limit. Unbounded
    // `+` made the rule quadratic on a long token with no `@`: every start
    // position consumed the rest of the run before failing.
    pattern: /[a-zA-Z0-9._%+\-]{1,64}@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g,
    // `user@host:path` and `ssh://user@host/…` are Git transports, not
    // mailboxes (#34). The password half of `scheme://user:password@host` is
    // a credential, reported by `url-userinfo` instead. Only this rule skips
    // those spans; private domains, path keywords and URL credentials keep
    // their own findings.
    validate: (match, context) =>
      !isRetinaImageName(match, context) &&
      classifyTransportSpan(context.text, context.index, match.length, context.tokens) === null,
  },
  {
    id: "phone-tw",
    type: "PII_PHONE_TW",
    severity: "MEDIUM",
    description: "台灣手機號碼",
    // Opt-in（P2, 2026-10-06 owner 拍板；2026-10-07 實作）：數字段對 SGP1
    // token 類字串的誤報是量測到的主要 FP 源（0.294%）。要開啟：
    // settings.rule_overrides["phone-tw"]: true。漏真電話風險見 README。
    // 前後緊貼英數字或底線時不算獨立號碼：宿主產生的 message id 是隨機
    // 英數字串，裡面的數字段不是電話，命中只會讓整個結構識別碼被拒。
    optIn: true,
    pattern: /(?<!\w)(?:\+886[-\s]?|0)9\d{2}[-\s]?\d{3}[-\s]?\d{3}(?!\w)/g,
  },
  {
    id: "phone-intl",
    type: "PII_PHONE_INTL",
    severity: "LOW",
    description: "國際電話號碼",
    // Opt-in，同 phone-tw（P2）。要開啟：settings.rule_overrides["phone-intl"]: true
    optIn: true,
    // 數字之間可有一個空格或連字號（+44 20 7946 0958、+1-202-555-0143），總位數 7–15（E.164）。
    // + 前緊接英數字、底線或點時不算（版本號建置編號 1.2.3+20261125、算式 2+2）。
    pattern: /(?<![\w.])\+[1-9](?:[ -]?\d){6,14}\b/g,
  },
  {
    id: "id-tw",
    type: "PII_ID_TW",
    severity: "HIGH",
    description: "台灣身份證字號",
    // 加上 word boundary 避免擷取較長字串的片段；形狀相符後仍須通過檢查碼。
    pattern: /\b[A-Z][12]\d{8}\b/g,
    validate: twIdValid,
  },
  {
    id: "passport-mrz",
    type: "PII_PASSPORT",
    severity: "HIGH",
    description: "護照號碼（MRZ 第 2 列）",
    // 護照號碼沒有通用格式，猜「標籤＋號碼」會命中任何 6–9 位英數；只有 MRZ 那一行
    // 自帶四個檢查碼，能用形狀以外的證據判斷，所以只收 TD3 第 2 列。
    pattern: /^[A-Z0-9<]{44}(?=\r?$)/gm,
    validate: mrzLine2Valid,
  },
  {
    id: "ssn-us",
    type: "PII_SSN",
    severity: "HIGH",
    description: "美國社會安全號碼（SSN）",
    // Opt-in：只有形狀、沒有檢查碼。000/666/9xx 區段、00 群組、0000 序號都不是有效 SSN。
    // 要開啟：settings.rule_overrides["ssn-us"]: true
    optIn: true,
    pattern: /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
  },
  {
    id: "tw-business-no",
    type: "TW_BUSINESS_NO",
    severity: "MEDIUM",
    description: "台灣統一編號",
    // Opt-in：新制檢查碼只約掉八成，日期、流水號與版本號都可能通過，不算低誤報。
    // 要開啟：settings.rule_overrides["tw-business-no"]: true
    // 前後緊貼英數字或底線時不算獨立統編：宿主產生的 message id 是隨機
    // 英數字串，裡面的 8 位數字曾通過檢查碼並讓整個請求被拒。
    optIn: true,
    pattern: /(?<!\w)[0-9]{8}(?!\w)/g,
    validate: twBusinessNoValid,
  },

  // ── 資料庫連線字串 ────────────────────────────────────────────────────────
  {
    id: "db-connection",
    type: "DB_CONNECTION",
    severity: "HIGH",
    description: "資料庫連線字串（含密碼）",
    pattern:
      /(?:mongodb(?:\+srv)?|postgresql|postgres|mysql|redis|mssql):\/\/[^:\s]+:[^@\s]+@[^\s"']+/gi,
    // 密碼段是模板佔位時不是憑證（#49）；整個密碼段剛好是已發出的 placeholder
    // 時，憑證內容已遮罩（#154）。
    validate: (match) => {
      const userinfo = match.slice(match.indexOf("://") + 3);
      return !placeholderPassword(userinfo) && !issuedPlaceholderPassword(userinfo);
    },
  },
  {
    id: "db-connection-ado",
    type: "DB_CONNECTION",
    severity: "HIGH",
    description: "DB Connection String（ADO 格式）",
    // (?:[^;]+;)* 允許 Server 與 Password 之間存在任意數量的中間欄位
    pattern:
      /(?:Data Source|Server|Host)\s*=\s*[^;]+;(?:[^;]+;)*\s*(?:Password|Pwd)\s*=\s*[^;]+/gi,
    // 密碼欄位整個值剛好是已發出的 placeholder 時，憑證內容已遮罩（#154）；
    // 值前後有任何其他字元就不豁免。
    validate: (match) => !issuedPlaceholderAdoPassword(match),
  },

  // ── 金融／網路 PII（regex 框形狀，validate 再驗校驗碼／可路由性）────────
  {
    id: "credit-card",
    type: "PII_CREDIT_CARD",
    severity: "HIGH",
    description: "信用卡號（Luhn 驗證）",
    // 13–19 位數字，允許空格或連字號分隔；Luhn 不過由 validate 排除
    pattern: /\b(?:[0-9][ -]?){12,18}[0-9]\b/g,
    validate: creditCardValid,
  },
  {
    id: "iban",
    type: "PII_IBAN",
    severity: "HIGH",
    description: "IBAN 國際銀行帳號（mod-97 驗證）",
    // 緊湊或四字一空格兩種形狀（檢查碼後可有一空格）；mod-97 不過由 validate 排除
    pattern: /\b[A-Z]{2}[0-9]{2} ?(?:[A-Z0-9]{11,30}|(?:[A-Z0-9]{4} ){2,7}[A-Z0-9]{1,4})\b/g,
    validate: ibanValid,
  },
  {
    id: "public-ipv4",
    type: "PII_IP",
    severity: "MEDIUM",
    description: "公共 IPv4 位址",
    // 私有／回環／CGNAT／保留段由 validate 排除，避免 config 常數誤報
    pattern: IPV4_DOTTED_RUN,
    validate: publicIPv4,
  },
  {
    id: "private-ipv4",
    type: "PII_IP",
    severity: "MEDIUM",
    description: "私有 IPv4 位址",
    // Opt-in：內網拓撲通常敏感，但位址字面值對版本號、時間戳的誤報也高。
    // 要開啟：settings.rule_overrides["private-ipv4"]: true。預設涵蓋
    // RFC 1918、CGNAT 與 link-local；settings.private_cidrs 可縮小範圍。
    optIn: true,
    pattern: IPV4_DOTTED_RUN,
    // getRules 會以 settings.private_cidrs 換掉這個 validator。
    validate: (match) => containsAddressInRun(DEFAULT_PRIVATE_NETWORKS, match),
  },
  {
    id: "url",
    type: "PII_URL",
    severity: "LOW",
    description: "HTTP(S) URL",
    // Opt-in：always-on 會把 wire 請求的 endpoint 當 PII 導致 fail-closed 拒絕
    // （tests/opencode-transparent.test.ts 曾回歸）。要開啟：settings.rule_overrides.url: true
    // 結尾不吃句讀（.,;:!?），避免把句子標點吞進遮罩範圍
    optIn: true,
    pattern: /\bhttps?:\/\/[^\s<>"'`\\)\]]*[^\s<>"'`\\)\][.,;:!?]/g,
  },
  {
    id: "address-tw",
    type: "PII_ADDRESS",
    severity: "MEDIUM",
    description: "台灣地址（縣市＋路街＋門牌）",
    // Opt-in：中文地址在文件、測試與範例裡也會出現，不能預設開。
    // 要開啟：settings.rule_overrides["address-tw"]: true
    optIn: true,
    pattern: TW_ADDRESS_PATTERN,
  },
  {
    id: "address-en",
    type: "PII_ADDRESS",
    severity: "MEDIUM",
    description: "英文街道地址",
    // Opt-in：US／UK／CA／AU 的門牌＋街道後綴；不含德語、日式區塊番地與中文地址。
    // 要開啟：settings.rule_overrides["address-en"]: true
    optIn: true,
    pattern: EN_ADDRESS_PATTERN,
  },
  {
    id: "bic-swift",
    type: "PII_BIC",
    severity: "MEDIUM",
    description: "BIC/SWIFT 銀行識別碼",
    // Opt-in：8 碼形式要求 SWIFT／BIC 標籤；11 碼有數字可裸，全字母需標籤。
    // 兩者都驗 ISO 3166 國碼。要開啟：settings.rule_overrides["bic-swift"]: true
    optIn: true,
    pattern: BIC_PATTERN,
    validate: bicValid,
  },
];

/** 所有 builtin 規則的 stable id（供 config rule_overrides 驗證；tests 保證每條規則都有 id）。 */
export const BUILTIN_RULE_IDS: ReadonlySet<string> = new Set(
  BUILTIN_RULES.map((rule) => rule.id).filter((id): id is string => id !== undefined),
);
