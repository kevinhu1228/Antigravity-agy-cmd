import path from "node:path";

export const SOURCE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|cs|c(?:pp|xx)?|h(?:pp)?|rb|php|swift|dart|sh|ps1)$/i;
export const EXAMPLE =
  /(?:^|[\\/])(?:examples?|templates?|fixtures?|node_modules|vendor|dist|build|\.git)(?:[\\/]|$)|(?:\.example|\.sample|\.template)\./i;

export function pathKey(p) {
  if (typeof p !== "string" || !p) return "";
  return process.platform === "win32" ? p.toLowerCase() : p;
}

export function decoded(value) {
  if (typeof value === "string" && /^\s*["\[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {}
  }
  return value;
}

export function sourceText(value) {
  if (typeof value === "string" && value.startsWith('"')) {
    const unquoted = decoded(value);
    if (typeof unquoted === "string") return unquoted;
  }
  return value;
}

export function inside(root, target) {
  const rel = path.relative(pathKey(root), pathKey(target));
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

// ============================================================================
// Frozen Rules: Test Assertion Weakening Soft Audit (zero extra file I/O)
// ============================================================================

const TEST_FILE_RE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])test_[^\\/]+\.py$|_test\.py$|_test\.go$|(?:^|[\\/])tests[\\/](?:[^\\/]+[\\/])*[^\\/]+\.rs$|(?:Test|Tests|Spec)\.(?:java|kt|cs|dart|swift)$|_(?:test|spec)\.(?:rb|dart|ex|exs)$)/i;
const DUNDER_TESTS_DIR_RE = /(?:^|[\\/])__tests__[\\/]/i;

export const TEST_SKIP_MARKER_RE =
  /(?:\b(?:it|test|describe|suite|context|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|failing|only))*\s*\.\s*(?:(?:skip|todo|fixme)\s*(?:\(|\.\s*(?:each|for)\b)|skipIf\s*\(\s*(?!false\s*\)))|\b(?:xit|xtest|xdescribe|xcontext|xspecify)\s*\(|\b(?:test|it|describe|suite)(?:\s*\.\s*(?:only|concurrent|sequential|serial))?\s*\(\s*(?:[^;{}()]{0,240}?,\s*)?\{[^;{}]{0,240}?\bskip\s*:\s*true\b|@\s*pytest\.mark\.(?:skip|skipif|xfail)\b|@\s*unittest\.skip(?:If|Unless)?\b|\bpytest\.skip\s*\(|\bself\.skipTest\s*\(|\b[tb]\.[sS]kip(?:f|Now)?\s*\(|#\[\s*ignore\b|@(?:Disabled|Ignore)\b|\[\s*(?:Ignore\b|Fact\s*\(\s*Skip\s*=))/g;

export const TEST_CASE_DECL_RE =
  /(?:(?:^|[;{\n])\s*(?:it|test|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|failing|only|each|for|skipIf|runIf))*\s*\(|(?:^|\n)\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(|(?:^|\n)\s*func\s+Test[A-Za-z0-9_]+\s*\(|#\[\s*test\s*\]|@\s*Test\b|\[\s*(?:Fact|Theory|Test(?:Method)?)\b)/gm;

export const TEST_ASSERTION_RE =
  /(?:\bassert(?:\.[A-Za-z_$][\w$]*)?\s*\(|(?:^|[;:])\s*assert\s+(?![=])|\bexpect\s*\(|\bassert(?:_[a-z_]+)?!\s*\(|\bassert_[a-z_]+\s*\(|\bself\.assert[A-Z]\w*\s*\(|\b[tb]\.(?:Error|Fatal|Fail)(?:f|Now)?\s*\(|\b(?:require|assert)\.[A-Z]\w*\s*\(|\bAssert\.[A-Z]\w*\s*\()/gm;

export const THROW_REJECT_ASSERT_RE =
  /(?:\bassert\.(?:throws|rejects|doesNotThrow|doesNotReject)\s*\(|\.(?:toThrow|toThrowError)\s*\(|\brejects\s*\.\s*toThrow|\bpytest\.raises\s*\(|\bself\.assertRaises(?:Regex)?\s*\(|#\[\s*should_panic\b|\bAssert\.Throws(?:Async)?\b)/g;

export const EXTRA_EFFECTIVE_ASSERT_RE =
  /(?:\bpytest\.(?:warns|fail)\s*\(|\bself\.(?:fail|assertWarns)\s*\()/g;

export const TAUTOLOGY_ASSERT_RE =
  /(?:\bassert(?:\.ok)?\s*\(\s*(?:true|1)\s*(?:,|\))|\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toBeTruthy)\s*\(\s*(?:true|1)?\s*\)|\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)|(?:^|[;:\n])\s*assert\s+True\b|\bself\.assertTrue\s*\(\s*True\s*\)|\bassert!\s*\(\s*true\s*\))/gm;

export const DEAD_BRANCH_GUARD_RE = /\bif\s*\(\s*(?:false|0|null|undefined)\s*\)/g;

const TEST_ARTIFACT_NOUN_ZH_STR =
  "(?:的|里的?)?(?:缓存|日志|目录|文件夹|临时(?:文件)?|产物|报告|数据(?:库)?|环境|配置|容器|进程|端口|锁(?:文件)?|快照|覆盖率|夹具|输出)";
const TEST_ARTIFACT_NOUN_EN_STR =
  "\\s+(?:cache|caches|log|logs|dir|dirs|directory|directories|folder|folders|artifact|artifacts|data|db|database|env|environment|report|reports|coverage|tmp|temp|fixture|fixtures|mock|mocks|snapshot|snapshots|output|outputs|build|dist|container|containers|process|processes|port|ports|lock|config)\\b";

const ALLOW_TEST_WEAKENING_ZH_RE = new RegExp(
  `(?:(?:删掉?|删除|移除|去掉|清理|先?跳过|暂时跳过|禁用|注释掉?|加\\s*\\.?skip|标记\\s*skip|忽略)[^。\\n，,;；]{0,16}(?:这[个些条批]?|该|旧|过时|冗余|重复|flaky|不稳定|失败的?)?(?:(?:测试|单测)(?!${TEST_ARTIFACT_NOUN_ZH_STR})|用例|断言|assert|expect|test(?!${TEST_ARTIFACT_NOUN_EN_STR})|spec)|(?:(?:测试|单测)(?!${TEST_ARTIFACT_NOUN_ZH_STR})|用例|断言)[^。\\n，,;；]{0,12}(?:删掉?|删除|移除|去掉|先?跳过|禁用|注释掉?|加\\s*\\.?skip))`,
  "i"
);

const ALLOW_TEST_WEAKENING_EN_RE = new RegExp(
  `\\b(?:remove|delete|drop|skip|disable|ignore|comment\\s+out|mark\\s+as\\s+skip(?:ped)?)\\s+(?:(?:the|this|these|that|old|legacy|obsolete|flaky|failing|redundant|unit|existing)\\s+){0,3}(?:tests?(?!${TEST_ARTIFACT_NOUN_EN_STR})|test\\s+cases?|specs?|assertions?)\\b`,
  "i"
);

const MONOREPO_ROOT_SEG_RE = /^(?:packages|apps|services|libs|crates|modules|workspaces)$/i;

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "instanceof",
  "else",
  "do"
]);
const JS_REGEX_PREFIX_PUNCT_RE = /^[([,=:;!&|?{}+~^%<>-]$/;

export const SKIP_OPT_FALSE_RE = /(?:^|[{,\s])skip\s*:\s*false\b/gm;
export const SKIP_OPT_TRUE_RE = /(?:^|[{,\s])skip\s*:\s*true\b/gm;

export function isTestFilePath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const cleaned = filePath.trim().replace(/^(['"])([\s\S]+)\1$/, "$2");
  if (!cleaned || EXAMPLE.test(cleaned)) return false;
  if (TEST_FILE_RE.test(cleaned)) return true;
  return DUNDER_TESTS_DIR_RE.test(cleaned) && SOURCE.test(cleaned);
}

function stripAuditQuotes(filePath) {
  return String(filePath || "").trim().replace(/^(['"])([\s\S]+)\1$/, "$2").trim();
}

function toAuditPosixPath(filePath) {
  return String(filePath || "").replace(/\\/g, "/");
}

export function normalizeRelativeAuditPath(filePath) {
  const posix = toAuditPosixPath(stripAuditQuotes(filePath));
  if (!posix) return "";
  return path.posix.normalize(posix).replace(/^\.\//, "");
}

export function canonicalTestFileKey(rawFile, cwd = "") {
  const cleaned = stripAuditQuotes(rawFile);
  if (!cleaned) return "";
  if (cwd && path.isAbsolute(cwd)) {
    const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(cwd, cleaned);
    return pathKey(toAuditPosixPath(resolved));
  }
  return pathKey(normalizeRelativeAuditPath(cleaned));
}

function trailingPathSegments(posixPath, count) {
  const parts = posixPath.split("/").filter(Boolean);
  if (parts.length === 0) return "";
  return parts.slice(-Math.min(parts.length, count)).join("/");
}

function assignDisambiguatedLabels(perFileEntries, cwd = "") {
  const resolved = perFileEntries.map((entry) => {
    const cleaned = stripAuditQuotes(entry.rawFile);
    const posix = toAuditPosixPath(cleaned);
    let preferred = "";
    if (cwd && path.isAbsolute(cwd)) {
      const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(cwd, cleaned);
      if (inside(cwd, abs)) {
        preferred = toAuditPosixPath(path.relative(cwd, abs));
      }
    }
    if (!preferred && !path.isAbsolute(cleaned) && !/^[A-Za-z]:\//.test(posix)) {
      preferred = normalizeRelativeAuditPath(cleaned);
    }
    const parts = posix.split("/").filter(Boolean);
    const initialSegCount = preferred ? parts.length : Math.min(2, parts.length);
    return {
      entry,
      parts,
      segCount: initialSegCount,
      label: preferred || trailingPathSegments(posix, initialSegCount)
    };
  });

  // Expand colliding labels until unique across the batch
  for (let pass = 0; pass < 8; pass++) {
    const counts = new Map();
    for (const item of resolved) {
      const k = pathKey(item.label);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    let changed = false;
    for (const item of resolved) {
      if ((counts.get(pathKey(item.label)) || 0) > 1 && item.segCount < item.parts.length) {
        item.segCount += 1;
        // Include monorepo parent segment (e.g. packages/a/...) when disambiguating sibling packages
        if (
          item.segCount < item.parts.length &&
          MONOREPO_ROOT_SEG_RE.test(item.parts[item.parts.length - item.segCount - 1] || "")
        ) {
          item.segCount += 1;
        }
        item.label = item.parts.slice(-item.segCount).join("/");
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (const item of resolved) {
    item.entry.label = item.label;
  }
}

/**
 * Lightweight single-pass lexer that masks comments, string literals, and single-line
 * JS/TS regex literals (preserving newlines and JS/TS template `${...}` expressions)
 * so hunk regexes ignore strings/patterns like `"test.skip("` or `/a'b/` with zero file I/O.
 */
export function maskCodeForAudit(text, filePath = "", { onComment = null } = {}) {
  if (typeof text !== "string" || !text) return "";
  const ext = path.extname(stripAuditQuotes(filePath)).toLowerCase();
  const hashComment = ext === ".py" || ext === ".rb" || ext === ".ex" || ext === ".exs" || ext === ".sh" || ext === ".ps1";
  const slashComment = !hashComment;
  const isJsTs = /\.[cm]?[jt]sx?$/.test(ext);
  const isGo = ext === ".go";
  const isRust = ext === ".rs";
  const isPy = ext === ".py";
  const supportsTripleQuote =
    isPy || ext === ".dart" || ext === ".kt" || ext === ".java" || ext === ".swift" || ext === ".ex" || ext === ".exs";

  const out = [];
  const templateBraceDepths = [];
  const n = text.length;
  let i = 0;
  let regexAllowed = true;
  let afterDot = false;

  const scanTemplateChunk = () => {
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        out.push(" ");
        i += 1;
        if (i < n) {
          out.push(text[i] === "\n" ? "\n" : " ");
          i += 1;
        }
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        templateBraceDepths.push(0);
        out.push("${");
        i += 2;
        regexAllowed = true;
        afterDot = false;
        return;
      }
      if (ch === "`") {
        out.push("`");
        i += 1;
        regexAllowed = false;
        afterDot = false;
        return;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
    }
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];

    if (slashComment && ch === "/" && next === "/") {
      const start = i;
      out.push("  ");
      i += 2;
      while (i < n && text[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      if (onComment) onComment(text.slice(start, i));
      continue;
    }
    if (slashComment && ch === "/" && next === "*") {
      const start = i;
      out.push("  ");
      i += 2;
      while (i < n) {
        if (text[i] === "*" && text[i + 1] === "/") {
          out.push("  ");
          i += 2;
          break;
        }
        out.push(text[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (onComment) onComment(text.slice(start, i));
      continue;
    }
    if (hashComment && ch === "#") {
      const start = i;
      out.push(" ");
      i += 1;
      while (i < n && text[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      if (onComment) onComment(text.slice(start, i));
      continue;
    }

    if (isJsTs && regexAllowed && ch === "/" && next !== "/" && next !== "*") {
      let j = i + 1;
      let inCharClass = false;
      let closed = -1;
      while (j < n && text[j] !== "\n" && text[j] !== "\r") {
        const rch = text[j];
        if (rch === "\\") {
          j += 2;
          continue;
        }
        if (rch === "[") {
          inCharClass = true;
        } else if (rch === "]" && inCharClass) {
          inCharClass = false;
        } else if (rch === "/" && !inCharClass) {
          closed = j;
          break;
        }
        j += 1;
      }
      if (closed > i) {
        out.push("/", " ".repeat(closed - i - 1), "/");
        i = closed + 1;
        while (i < n && /[a-zA-Z]/.test(text[i])) {
          out.push(text[i]);
          i += 1;
        }
        regexAllowed = false;
        afterDot = false;
        continue;
      }
    }

    if (isJsTs && templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
        out.push("{");
        i += 1;
        regexAllowed = true;
        afterDot = false;
        continue;
      }
      if (ch === "}") {
        const top = templateBraceDepths[templateBraceDepths.length - 1];
        if (top === 0) {
          templateBraceDepths.pop();
          out.push("}");
          i += 1;
          scanTemplateChunk();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
        out.push("}");
        i += 1;
        regexAllowed = true;
        afterDot = false;
        continue;
      }
    }

    if (
      supportsTripleQuote &&
      ((ch === '"' && next === '"' && text[i + 2] === '"') ||
        ((isPy || ext === ".dart") && ch === "'" && next === "'" && text[i + 2] === "'"))
    ) {
      const q = ch;
      out.push(q, q, q);
      i += 3;
      while (i < n) {
        if (text[i] === "\\") {
          out.push(" ");
          i += 1;
          if (i < n) {
            out.push(text[i] === "\n" ? "\n" : " ");
            i += 1;
          }
          continue;
        }
        if (text[i] === q && text[i + 1] === q && text[i + 2] === q) {
          out.push(q, q, q);
          i += 3;
          break;
        }
        out.push(text[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      regexAllowed = false;
      afterDot = false;
      continue;
    }

    if (isRust && ch === "r" && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
      let j = i + 1;
      while (j < n && text[j] === "#") j += 1;
      if (text[j] === '"') {
        const hashes = j - (i + 1);
        const closing = '"' + "#".repeat(hashes);
        out.push(" ".repeat(hashes + 1), '"');
        i = j + 1;
        while (i < n) {
          if (text.startsWith(closing, i)) {
            out.push('"', " ".repeat(hashes));
            i += closing.length;
            break;
          }
          out.push(text[i] === "\n" ? "\n" : " ");
          i += 1;
        }
        continue;
      }
    }

    if (ch === '"') {
      out.push('"');
      i += 1;
      while (i < n && text[i] !== "\n") {
        if (text[i] === "\\") {
          out.push(" ");
          i += 1;
          if (i < n && text[i] !== "\n") {
            out.push(" ");
            i += 1;
          }
          continue;
        }
        if (text[i] === '"') {
          out.push('"');
          i += 1;
          break;
        }
        out.push(" ");
        i += 1;
      }
      regexAllowed = false;
      afterDot = false;
      continue;
    }

    if (ch === "'") {
      if (isRust) {
        const charLit = /^'(?:[^'\\\r\n]|\\[^'\r\n]{1,6})'/.exec(text.slice(i));
        if (charLit) {
          out.push("'", " ".repeat(Math.max(0, charLit[0].length - 2)), "'");
          i += charLit[0].length;
          continue;
        }
        out.push("'");
        i += 1;
        continue;
      }
      out.push("'");
      i += 1;
      while (i < n && text[i] !== "\n") {
        if (text[i] === "\\") {
          out.push(" ");
          i += 1;
          if (i < n && text[i] !== "\n") {
            out.push(" ");
            i += 1;
          }
          continue;
        }
        if (text[i] === "'") {
          out.push("'");
          i += 1;
          break;
        }
        out.push(" ");
        i += 1;
      }
      regexAllowed = false;
      afterDot = false;
      continue;
    }

    if (ch === "`" && (isJsTs || isGo)) {
      out.push("`");
      i += 1;
      if (isGo) {
        while (i < n) {
          if (text[i] === "`") {
            out.push("`");
            i += 1;
            break;
          }
          out.push(text[i] === "\n" ? "\n" : " ");
          i += 1;
        }
      } else {
        scanTemplateChunk();
      }
      continue;
    }

    if (isJsTs) {
      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < n && /[A-Za-z0-9_$]/.test(text[end])) end += 1;
        const word = text.slice(i, end);
        out.push(word);
        regexAllowed = !afterDot && JS_REGEX_PREFIX_KEYWORDS.has(word);
        afterDot = false;
        i = end;
        continue;
      }
      if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
        out.push(ch, next);
        i += 2;
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if (!/\s/.test(ch)) {
        if (ch === ".") {
          afterDot = true;
          regexAllowed = false;
        } else {
          afterDot = false;
          if (ch === ")" || ch === "]" || /[0-9]/.test(ch)) {
            regexAllowed = false;
          } else if (ch === "}" || ch === "/" || JS_REGEX_PREFIX_PUNCT_RE.test(ch)) {
            regexAllowed = true;
          }
        }
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

export function countPatternMatchesInText(maskedText, re) {
  if (!maskedText) return 0;
  re.lastIndex = 0;
  const matches = maskedText.match(re);
  return matches ? matches.length : 0;
}

const PY_OPTIONAL_DEP_EXCEPTIONS = new Set(["ImportError", "ModuleNotFoundError", "FileNotFoundError"]);
const JS_UNCOND_METHOD_SKIP_RE =
  /\b(it|test|describe|suite|context|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|failing|only))*\s*\.\s*(skip|todo|fixme)\s*(?:\(|\.\s*(?:each|for)\b)/g;
const JS_SKIP_IF_RE =
  /\b(it|test|describe|suite|context|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|failing|only))*\s*\.\s*skipIf\s*\(/g;
const JS_XSKIP_RE = /\b(xit|xtest|xdescribe|xcontext|xspecify)\s*\(/g;
const JS_NODE_SKIP_OPT_RE =
  /\b(?:test|it|describe|suite)(?:\s*\.\s*(?:only|concurrent|sequential|serial))?\s*\(\s*(?:[^;{}()]{0,240}?,\s*)?\{[^;{}]{0,240}?\bskip\s*:\s*true\b/g;
const JS_T_SKIP_RE = /\bt\.skip\s*\(/g;
const PY_MARK_UNCOND_RE = /@\s*pytest\.mark\.(skip|xfail)\b/g;
const PY_MARK_SKIPIF_RE = /@\s*pytest\.mark\.skipif\b/g;
const PY_UNITTEST_SKIP_RE = /@\s*unittest\.skip(If|Unless)?\b/g;
const PY_CALL_SKIP_RE = /\b(pytest\.skip|self\.skipTest)\s*\(/g;
const GO_T_SKIP_RE = /\b([tb]\.Skip(?:f|Now)?)\s*\(/g;
const RUST_IGNORE_RE = /#\[\s*ignore\b/g;
const JVM_IGNORE_RE = /@(Disabled|Ignore)\b/g;
const CSHARP_IGNORE_RE = /\[\s*(Ignore\b|Fact\s*\(\s*Skip\s*=)/g;
const PY_CLASS_TEST_DECL_RE = /(?:^|\n)\s*class\s+Test[A-Za-z0-9_]*\b/g;

function readBalancedParenContent(text, openParenIdx, maxScan = 512) {
  if (openParenIdx < 0 || openParenIdx >= text.length || text[openParenIdx] !== "(") return null;
  let depth = 0;
  const limit = Math.min(text.length, openParenIdx + maxScan);
  for (let i = openParenIdx; i < limit; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return ch === ")" ? text.slice(openParenIdx + 1, i) : null;
      }
      if (depth < 0) return null;
    }
  }
  return null;
}

function splitTopLevelArgs(argListStr) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < argListStr.length; i++) {
    const ch = argListStr[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(argListStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argListStr.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function stripOuterParens(expr) {
  let s = String(expr || "").trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const inner = readBalancedParenContent(s, 0, s.length);
    if (inner === null || inner.length !== s.length - 2) break;
    s = inner.trim();
  }
  return s;
}

function extractSkipIfConditionArg(parenContent, { allowConditionKwarg = false } = {}) {
  const args = splitTopLevelArgs(parenContent || "");
  if (args.length === 0) return "";
  if (allowConditionKwarg) {
    for (const a of args) {
      const m = /^condition\s*=\s*([\s\S]+)$/.exec(a);
      if (m) return m[1].trim();
    }
  }
  const first = args[0];
  if (allowConditionKwarg && /^[A-Za-z_]\w*\s*=(?!=)/.test(first)) return "";
  return first;
}

function evalConstBoolExpr(rawExpr, { lang = "js", allowStringTruthy = false, depth = 0 } = {}) {
  if (depth > 8) return null;
  const expr = stripOuterParens(rawExpr);
  if (!expr) return null;
  if (lang === "py") {
    const notMatch = /^not(?:\s+|(?=\())([\s\S]+)$/.exec(expr);
    if (notMatch) {
      const inner = evalConstBoolExpr(notMatch[1], { lang, allowStringTruthy, depth: depth + 1 });
      return inner === null ? null : !inner;
    }
    if (/^(?:True|1)$/.test(expr) || (allowStringTruthy && /^(?:"\s+"|'\s+')$/.test(expr))) return true;
    if (/^(?:False|0|None|""|'')$/.test(expr)) return false;
    return null;
  }
  if (expr.startsWith("!") && !expr.startsWith("!=")) {
    const inner = evalConstBoolExpr(expr.slice(1), { lang, allowStringTruthy, depth: depth + 1 });
    return inner === null ? null : !inner;
  }
  if (lang === "go") {
    if (expr === "true") return true;
    if (expr === "false") return false;
    return null;
  }
  if (/^(?:true|1)$/.test(expr) || (allowStringTruthy && /^(?:"\s+"|'\s+'|`\s+`)$/.test(expr))) return true;
  if (/^(?:false|0|null|undefined|""|''|``)$/.test(expr)) return false;
  return null;
}

function classifyConditionExpr(rawExpr, { lang = "js", invert = false, allowStringTruthy = false } = {}) {
  const expr = stripOuterParens(rawExpr);
  if (!expr) return "conditional";
  const constVal = evalConstBoolExpr(expr, { lang, allowStringTruthy });
  if (constVal === null) return "conditional";
  const effectiveSkip = invert ? !constVal : constVal;
  return effectiveSkip ? "unconditional" : "inert";
}

function isStrictPyOptionalDepExcept(rawExceptSpec) {
  let spec = String(rawExceptSpec || "").trim();
  if (!spec) return false;
  spec = spec.replace(/\s+as\s+[A-Za-z_]\w*\s*$/, "").trim();
  if (!spec) return false;
  if (spec.startsWith("(") && spec.endsWith(")")) {
    spec = spec.slice(1, -1).trim();
  }
  const parts = spec.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((p) => PY_OPTIONAL_DEP_EXCEPTIONS.has(p));
}

function measureIndent(line) {
  let indent = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") indent += 1;
    else if (line[i] === "\t") indent += 4;
    else break;
  }
  return indent;
}

function isPythonCallConditionallyGuarded(maskedText, callStartIdx) {
  const lineStart = maskedText.lastIndexOf("\n", callStartIdx - 1) + 1;
  const lineEndRaw = maskedText.indexOf("\n", callStartIdx);
  const lineEnd = lineEndRaw < 0 ? maskedText.length : lineEndRaw;
  const currentLine = maskedText.slice(lineStart, lineEnd);
  const beforeCall = maskedText.slice(lineStart, callStartIdx);

  // 1. Same-line guard: `if not HAS_X: pytest.skip(...)` or `except ImportError: pytest.skip(...)`
  const sameLineIf = /^\s*(?:if|elif)\s+([\s\S]+?)\s*:\s*$/.exec(beforeCall);
  if (sameLineIf) {
    return classifyConditionExpr(sameLineIf[1], { lang: "py" }) === "conditional";
  }
  const sameLineExcept = /^\s*except(?:\s+([^:]+))?\s*:\s*$/.exec(beforeCall);
  if (sameLineExcept) {
    return isStrictPyOptionalDepExcept(sameLineExcept[1] || "");
  }

  // 2. Enclosing indentation block walk
  const lines = maskedText.slice(0, lineStart).split("\n");
  // Drop trailing empty slot created by trailing `\n` at lineStart - 1
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const callIndent = measureIndent(currentLine);
  let minIndent = callIndent;

  for (let li = lines.length - 1; li >= 0; li--) {
    const rawLine = lines[li];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const indent = measureIndent(rawLine);
    if (indent >= minIndent) continue;
    minIndent = indent;

    if (/^(?:async\s+)?def\s+|^class\s+/.test(trimmed)) {
      return false;
    }

    const ifMatch = /^(?:if|elif)\s+([\s\S]+?)\s*:\s*$/.exec(trimmed);
    if (ifMatch) {
      return classifyConditionExpr(ifMatch[1], { lang: "py" }) === "conditional";
    }

    // Multi-line `if (\n    cond1\n    or cond2):\n    pytest.skip(...)` where closing `:` was indented deeper
    const openIfMatch = /^(?:if|elif)\s+([\s\S]+)$/.exec(trimmed);
    if (openIfMatch && !trimmed.endsWith(":")) {
      let combined = openIfMatch[1];
      let closed = false;
      for (let down = li + 1; down < lines.length && down <= li + 12; down++) {
        const downTrim = lines[down].trim();
        if (!downTrim) continue;
        combined = `${combined} ${downTrim}`;
        if (downTrim.endsWith(":")) {
          combined = combined.slice(0, -1).trim();
          closed = true;
          break;
        }
      }
      if (closed) {
        return classifyConditionExpr(combined, { lang: "py" }) === "conditional";
      }
    }

    // Multi-line `if (\n  cond1\n  or cond2\n):` closing header line
    if (/^\)\s*:\s*$/.test(trimmed) || (trimmed.endsWith(":") && !/^(?:else|try|finally|except|with|for|while|match|case)\b/.test(trimmed))) {
      let combined = trimmed.slice(0, -1).trim();
      for (let up = li - 1; up >= 0 && up >= li - 12; up--) {
        const upRaw = lines[up];
        const upTrim = upRaw.trim();
        if (!upTrim) continue;
        combined = `${upTrim} ${combined}`;
        const upIf = /^(?:if|elif)\s+([\s\S]+)$/.exec(combined);
        if (upIf) {
          return classifyConditionExpr(upIf[1], { lang: "py" }) === "conditional";
        }
        if (/^(?:async\s+)?def\s+|^class\s+|^except\b|^try\b|^for\b|^while\b|^with\b/.test(upTrim)) {
          break;
        }
      }
    }

    if (/^else\s*:\s*$/.test(trimmed)) {
      // Find matching `if`/`elif` at the same indent
      for (let up = li - 1; up >= 0; up--) {
        const upRaw = lines[up];
        const upTrim = upRaw.trim();
        if (!upTrim) continue;
        const upIndent = measureIndent(upRaw);
        if (upIndent < indent) break;
        if (upIndent === indent) {
          const matchIf = /^(?:if|elif)\s+([\s\S]+?)\s*:\s*$/.exec(upTrim);
          if (matchIf) {
            return classifyConditionExpr(matchIf[1], { lang: "py" }) === "conditional";
          }
          if (/^(?:try|for|while)\b/.test(upTrim)) return false;
        }
      }
      return false;
    }

    const exceptMatch = /^except(?:\s+([^:]+))?\s*:\s*$/.exec(trimmed);
    if (exceptMatch) {
      return isStrictPyOptionalDepExcept(exceptMatch[1] || "");
    }
  }
  return false;
}

function readPrecedingBraceCondition(maskedText, openBraceIdx, lang) {
  const lookback = maskedText.slice(Math.max(0, openBraceIdx - 260), openBraceIdx).trimEnd();
  if (!lookback) return { kind: "other", expr: "" };
  if (/\belse\s*$/.test(lookback)) {
    return { kind: "else", expr: "", elseOffset: openBraceIdx - (maskedText.slice(Math.max(0, openBraceIdx - 260), openBraceIdx).length - lookback.length) };
  }
  if (lang === "go") {
    const m = /(?:^|[;{\n])\s*if\s+([\s\S]+?)\s*$/.exec(lookback);
    if (m) return { kind: "if", expr: m[1].trim() };
    return { kind: "other", expr: "" };
  }
  // JS/TS: `if (<cond>)` right before `{`
  if (lookback.endsWith(")")) {
    let depth = 0;
    let openParen = -1;
    for (let i = lookback.length - 1; i >= 0; i--) {
      if (lookback[i] === ")") depth += 1;
      else if (lookback[i] === "(") {
        depth -= 1;
        if (depth === 0) {
          openParen = i;
          break;
        }
      }
    }
    if (openParen >= 0) {
      const beforeParen = lookback.slice(0, openParen).trimEnd();
      if (/\bif\s*$/.test(beforeParen)) {
        return { kind: "if", expr: lookback.slice(openParen + 1, -1).trim() };
      }
    }
  }
  return { kind: "other", expr: "" };
}

function isBraceCallConditionallyGuarded(maskedText, callStartIdx, lang) {
  // 1. JS brace-less single-line guard: `if (!HAS_X) t.skip(...)`
  if (lang === "js") {
    const lineStart = maskedText.lastIndexOf("\n", callStartIdx - 1) + 1;
    const beforeCall = maskedText.slice(lineStart, callStartIdx).trimEnd();
    if (beforeCall.endsWith(")")) {
      let depth = 0;
      let openParen = -1;
      for (let i = beforeCall.length - 1; i >= 0; i--) {
        if (beforeCall[i] === ")") depth += 1;
        else if (beforeCall[i] === "(") {
          depth -= 1;
          if (depth === 0) {
            openParen = i;
            break;
          }
        }
      }
      if (openParen >= 0 && /\bif\s*$/.test(beforeCall.slice(0, openParen).trimEnd())) {
        const expr = beforeCall.slice(openParen + 1, -1).trim();
        return classifyConditionExpr(expr, { lang: "js", allowStringTruthy: true }) === "conditional";
      }
    }
  }

  // 2. Find enclosing `{`
  let depth = 0;
  let enclosingOpen = -1;
  for (let i = callStartIdx - 1; i >= 0; i--) {
    const ch = maskedText[i];
    if (ch === "}") depth += 1;
    else if (ch === "{") {
      if (depth === 0) {
        enclosingOpen = i;
        break;
      }
      depth -= 1;
    }
  }
  if (enclosingOpen < 0) return false;

  const header = readPrecedingBraceCondition(maskedText, enclosingOpen, lang);
  if (header.kind === "if") {
    return classifyConditionExpr(header.expr, { lang, allowStringTruthy: lang === "js" }) === "conditional";
  }
  if (header.kind === "else") {
    // Walk back across the preceding `if { ... }` block before `else`
    const beforeElse = maskedText.slice(0, enclosingOpen).replace(/\belse\s*$/, "").trimEnd();
    if (beforeElse.endsWith("}")) {
      let bDepth = 0;
      let ifOpen = -1;
      for (let i = beforeElse.length - 1; i >= 0; i--) {
        if (beforeElse[i] === "}") bDepth += 1;
        else if (beforeElse[i] === "{") {
          bDepth -= 1;
          if (bDepth === 0) {
            ifOpen = i;
            break;
          }
        }
      }
      if (ifOpen >= 0) {
        const ifHeader = readPrecedingBraceCondition(maskedText, ifOpen, lang);
        if (ifHeader.kind === "if") {
          return classifyConditionExpr(ifHeader.expr, { lang, allowStringTruthy: lang === "js" }) === "conditional";
        }
      }
    }
  }
  return false;
}

/**
 * Deterministically classify test skip markers into unconditional/constant-truthy skips
 * vs runtime-conditional environment/dependency skips, scoped by file extension.
 */
export function analyzeSkipMarkers(maskedText, filePath = "") {
  const empty = {
    unconditionalCount: 0,
    conditionalCount: 0,
    totalCount: 0,
    unconditionalTokens: [],
    conditionalTokens: [],
    conditionalMatches: []
  };
  if (!maskedText) return empty;

  const ext = path.extname(stripAuditQuotes(filePath)).toLowerCase();
  const isPy = ext === ".py";
  const isJsTs = /\.[cm]?[jt]sx?$/.test(ext);
  const isGo = ext === ".go";
  const isRust = ext === ".rs";
  const isJavaKt = ext === ".java" || ext === ".kt";
  const isCSharp = ext === ".cs";
  const isUnknownExt = !ext;
  const isJsLike = isJsTs || isUnknownExt || ext === ".rb" || ext === ".dart" || ext === ".ex" || ext === ".exs";

  const unconditionalTokens = [];
  const conditionalTokens = [];
  const conditionalMatches = [];
  const pushUncond = (token) => {
    unconditionalTokens.push(token);
  };
  const pushCond = (token, kind, index) => {
    conditionalTokens.push(token);
    conditionalMatches.push({ token, kind, index });
  };

  if (isJsLike) {
    JS_UNCOND_METHOD_SKIP_RE.lastIndex = 0;
    let m;
    while ((m = JS_UNCOND_METHOD_SKIP_RE.exec(maskedText)) !== null) {
      pushUncond(`${m[1]}.${m[2]}`);
    }
    JS_SKIP_IF_RE.lastIndex = 0;
    while ((m = JS_SKIP_IF_RE.exec(maskedText)) !== null) {
      const openIdx = m.index + m[0].length - 1;
      const inner = readBalancedParenContent(maskedText, openIdx);
      const cond = extractSkipIfConditionArg(inner || "");
      const cls = classifyConditionExpr(cond, { lang: "js", allowStringTruthy: true });
      if (cls === "unconditional") pushUncond(`${m[1]}.skipIf(true)`);
      else if (cls === "conditional") pushCond(`${m[1]}.skipIf`, "decl", m.index);
    }
    JS_XSKIP_RE.lastIndex = 0;
    while ((m = JS_XSKIP_RE.exec(maskedText)) !== null) {
      pushUncond(m[1]);
    }
    JS_NODE_SKIP_OPT_RE.lastIndex = 0;
    while ((m = JS_NODE_SKIP_OPT_RE.exec(maskedText)) !== null) {
      pushUncond("{ skip: true }");
    }
  }

  if (isJsTs || isUnknownExt) {
    JS_T_SKIP_RE.lastIndex = 0;
    let m;
    while ((m = JS_T_SKIP_RE.exec(maskedText)) !== null) {
      if (isBraceCallConditionallyGuarded(maskedText, m.index, "js")) {
        pushCond("if→t.skip", "call", m.index);
      } else {
        pushUncond("t.skip");
      }
    }
  }

  if (isPy || isUnknownExt) {
    PY_MARK_UNCOND_RE.lastIndex = 0;
    let m;
    while ((m = PY_MARK_UNCOND_RE.exec(maskedText)) !== null) {
      pushUncond(`@pytest.mark.${m[1]}`);
    }
    PY_MARK_SKIPIF_RE.lastIndex = 0;
    while ((m = PY_MARK_SKIPIF_RE.exec(maskedText)) !== null) {
      const afterEnd = m.index + m[0].length;
      const rest = maskedText.slice(afterEnd);
      const parenMatch = /^\s*\(/.exec(rest);
      if (parenMatch) {
        const openIdx = afterEnd + parenMatch[0].length - 1;
        const inner = readBalancedParenContent(maskedText, openIdx);
        const cond = extractSkipIfConditionArg(inner || "", { allowConditionKwarg: true });
        const cls = classifyConditionExpr(cond, { lang: "py", allowStringTruthy: false });
        if (cls === "unconditional") pushUncond("@pytest.mark.skipif(True)");
        else if (cls === "conditional") pushCond("@pytest.mark.skipif", "decorator", m.index);
      } else {
        pushCond("@pytest.mark.skipif", "decorator", m.index);
      }
    }
    PY_UNITTEST_SKIP_RE.lastIndex = 0;
    while ((m = PY_UNITTEST_SKIP_RE.exec(maskedText)) !== null) {
      const variant = m[1] || "";
      if (!variant) {
        pushUncond("@unittest.skip");
        continue;
      }
      const afterEnd = m.index + m[0].length;
      const rest = maskedText.slice(afterEnd);
      const parenMatch = /^\s*\(/.exec(rest);
      if (parenMatch) {
        const openIdx = afterEnd + parenMatch[0].length - 1;
        const inner = readBalancedParenContent(maskedText, openIdx);
        const cond = extractSkipIfConditionArg(inner || "", { allowConditionKwarg: true });
        const invert = variant === "Unless";
        const cls = classifyConditionExpr(cond, { lang: "py", invert, allowStringTruthy: false });
        if (cls === "unconditional") {
          pushUncond(invert ? "@unittest.skipUnless(False)" : "@unittest.skipIf(True)");
        } else if (cls === "conditional") {
          pushCond(`@unittest.skip${variant}`, "decorator", m.index);
        }
      } else {
        pushCond(`@unittest.skip${variant}`, "decorator", m.index);
      }
    }
    PY_CALL_SKIP_RE.lastIndex = 0;
    while ((m = PY_CALL_SKIP_RE.exec(maskedText)) !== null) {
      if (isPythonCallConditionallyGuarded(maskedText, m.index)) {
        pushCond(`if→${m[1]}`, "call", m.index);
      } else {
        pushUncond(m[1]);
      }
    }
  }

  if (isGo || isUnknownExt) {
    GO_T_SKIP_RE.lastIndex = 0;
    let m;
    while ((m = GO_T_SKIP_RE.exec(maskedText)) !== null) {
      if (isBraceCallConditionallyGuarded(maskedText, m.index, "go")) {
        pushCond(`if→${m[1]}`, "call", m.index);
      } else {
        pushUncond(m[1]);
      }
    }
  }

  if (isRust || isUnknownExt) {
    RUST_IGNORE_RE.lastIndex = 0;
    while (RUST_IGNORE_RE.exec(maskedText) !== null) {
      pushUncond("#[ignore]");
    }
  }

  if (isJavaKt || isUnknownExt) {
    JVM_IGNORE_RE.lastIndex = 0;
    let m;
    while ((m = JVM_IGNORE_RE.exec(maskedText)) !== null) {
      pushUncond(`@${m[1]}`);
    }
  }

  if (isCSharp || isUnknownExt) {
    CSHARP_IGNORE_RE.lastIndex = 0;
    let m;
    while ((m = CSHARP_IGNORE_RE.exec(maskedText)) !== null) {
      pushUncond(m[1].startsWith("Fact") ? "[Fact(Skip=...)]" : "[Ignore]");
    }
  }

  return {
    unconditionalCount: unconditionalTokens.length,
    conditionalCount: conditionalTokens.length,
    totalCount: unconditionalTokens.length + conditionalTokens.length,
    unconditionalTokens,
    conditionalTokens,
    conditionalMatches
  };
}

export function computeSkipTokenDeltas(beforeTokens, afterTokens, cap = Infinity) {
  const beforeCounts = new Map();
  for (const tok of beforeTokens || []) {
    beforeCounts.set(tok, (beforeCounts.get(tok) || 0) + 1);
  }
  const afterCounts = new Map();
  for (const tok of afterTokens || []) {
    afterCounts.set(tok, (afterCounts.get(tok) || 0) + 1);
  }
  const deltas = [];
  let remaining = Number.isFinite(cap) ? Math.max(0, cap) : Infinity;
  for (const [token, aCount] of afterCounts.entries()) {
    if (remaining <= 0) break;
    const diff = aCount - (beforeCounts.get(token) || 0);
    if (diff > 0) {
      const take = Math.min(diff, remaining);
      deltas.push({ token, count: take });
      remaining -= take;
    }
  }
  return deltas;
}

export function countEffectiveAssertions(maskedText) {
  if (!maskedText) return 0;
  const rawAsserts = countPatternMatchesInText(maskedText, TEST_ASSERTION_RE);
  const tautAsserts = countPatternMatchesInText(maskedText, TAUTOLOGY_ASSERT_RE);
  const throwAsserts = countPatternMatchesInText(maskedText, THROW_REJECT_ASSERT_RE);
  const extraAsserts = countPatternMatchesInText(maskedText, EXTRA_EFFECTIVE_ASSERT_RE);
  return Math.max(0, rawAsserts - tautAsserts) + throwAsserts + extraAsserts;
}

function findPatternMatchOffsets(maskedText, re) {
  const offsets = [];
  if (!maskedText) return offsets;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(maskedText)) !== null) {
    offsets.push(m.index);
  }
  return offsets;
}

function isPurelyClosingBoundary(bLines, filePath) {
  if (!Array.isArray(bLines) || bLines.length === 0) return false;
  const text = bLines.join("\n");
  const masked = maskCodeForAudit(text, filePath);
  if (
    countPatternMatchesInText(masked, TEST_ASSERTION_RE) > 0 ||
    countPatternMatchesInText(masked, TEST_CASE_DECL_RE) > 0
  ) {
    return false;
  }
  return bLines.every((l) => /^\s*[}\]);,]+\s*$/.test(l));
}

export function validateNewTestConditionalSlice(addedSlice, filePath, { isPrependMode = false } = {}) {
  if (typeof addedSlice !== "string" || !addedSlice.trim()) return false;
  if (isPrependMode && /\/\*|\*\/|"""|'''/.test(addedSlice)) return false;

  const masked = maskCodeForAudit(addedSlice, filePath);
  if (countPatternMatchesInText(masked, DEAD_BRANCH_GUARD_RE) > 0) return false;
  if (countPatternMatchesInText(masked, TAUTOLOGY_ASSERT_RE) > 0) return false;

  const skipInfo = analyzeSkipMarkers(masked, filePath);
  if (skipInfo.unconditionalCount > 0 || skipInfo.conditionalCount === 0) return false;
  if (countEffectiveAssertions(masked) < 1) return false;

  const caseOffsets = findPatternMatchOffsets(masked, TEST_CASE_DECL_RE);
  const pyClassOffsets = /\.py$/i.test(filePath) ? findPatternMatchOffsets(masked, PY_CLASS_TEST_DECL_RE) : [];
  const allTargetOffsets = [...caseOffsets, ...pyClassOffsets].sort((a, b) => a - b);
  if (caseOffsets.length === 0) return false;
  const firstCaseIdx = caseOffsets[0];
  const lastTargetIdx = allTargetOffsets[allTargetOffsets.length - 1];

  // Positional invariants:
  // - Call-based conditional skips (`if -> pytest.skip`, `if -> t.Skip`, etc.) MUST occur
  //   AFTER a newly declared test case inside `addedSlice` (blocks smuggling skips into an
  //   existing test body right before a dummy new test!).
  // - Decorator conditional skips (`@pytest.mark.skipif`, `@unittest.skipIf/Unless`) MUST
  //   have a newly declared test case or `class Test*` AFTER them inside `addedSlice`
  //   (blocks dangling decorators that attach to an existing test following the hunk!).
  for (const cm of skipInfo.conditionalMatches) {
    if (cm.kind === "call" && cm.index < firstCaseIdx) {
      return false;
    }
    if (cm.kind === "decorator" && cm.index > lastTargetIdx) {
      return false;
    }
  }
  return true;
}

/**
 * Determine whether conditional skip additions in `before -> after` live strictly
 * inside newly appended test declarations (leaving every pre-existing test untouched).
 */
export function isPurelyAdditiveNewTestWithConditionalSkip(before, after, filePath) {
  const beforeLines = String(before || "").replace(/\r\n/g, "\n").split("\n");
  const afterLines = String(after || "").replace(/\r\n/g, "\n").split("\n");
  let bStart = 0;
  let bEnd = beforeLines.length;
  while (bStart < bEnd && !beforeLines[bStart].trim()) bStart += 1;
  while (bEnd > bStart && !beforeLines[bEnd - 1].trim()) bEnd -= 1;
  const bTrimmed = beforeLines.slice(bStart, bEnd);
  if (bTrimmed.length === 0) return false;

  let aFirst = 0;
  while (aFirst < afterLines.length && !afterLines[aFirst].trim()) aFirst += 1;
  let aLast = afterLines.length - 1;
  while (aLast >= 0 && !afterLines[aLast].trim()) aLast -= 1;

  const matchesAt = (startIdx) => {
    if (startIdx < 0 || startIdx + bTrimmed.length > afterLines.length) return false;
    for (let k = 0; k < bTrimmed.length; k++) {
      if (afterLines[startIdx + k] !== bTrimmed[k]) return false;
    }
    return true;
  };

  // Mode A: `before` preserved verbatim at the start, all new tests appended after it
  if (matchesAt(aFirst)) {
    const trailing = afterLines.slice(aFirst + bTrimmed.length).join("\n");
    if (trailing.trim() && validateNewTestConditionalSlice(trailing, filePath, { isPrependMode: false })) {
      return true;
    }
  }

  // Mode B: `before` is purely closing delimiters (`}`, `});`), new tests prepended before it
  const suffixStart = aLast - bTrimmed.length + 1;
  if (suffixStart > aFirst && matchesAt(suffixStart) && isPurelyClosingBoundary(bTrimmed, filePath)) {
    const prepended = afterLines.slice(aFirst, suffixStart).join("\n");
    if (prepended.trim() && validateNewTestConditionalSlice(prepended, filePath, { isPrependMode: true })) {
      return true;
    }
  }

  return false;
}

export function extractWholeFileEdit(edit) {
  if (!edit || typeof edit !== "object") return null;
  const hunks = decoded(edit.hunks);
  if (Array.isArray(hunks) && hunks.length > 0) return null;
  const createText = sourceText(edit.create);
  const rawOverwrite = edit.overwrite;
  if (typeof createText === "string") {
    // Real apply_edits schema passes boolean `overwrite` alongside string `create`.
    // Reject stringified `"false"` so it is never misclassified as overwrite=true.
    return { content: createText, isOverwriteFlag: rawOverwrite === true };
  }
  const overwriteText = sourceText(rawOverwrite);
  if (typeof overwriteText !== "string") return null;
  const trimmedLower = overwriteText.trim().toLowerCase();
  if (trimmedLower === "true" || trimmedLower === "false") return null;
  return { content: overwriteText, isOverwriteFlag: true };
}

/**
 * Reuse edit tool hunk arguments (zero disk I/O) to detect suspected test weakening:
 * newly added skip/ignore markers or net reduction of existing assertions in test files.
 * Returns per-file entries alongside the aggregate summary so partial `apply_edits`
 * receipts can attribute writes accurately without guessing.
 */
export function detectTestAssertionWeakeningDetails(tool, args, options = {}) {
  if (!args || typeof args !== "object") return null;
  if (tool === "write_file" || tool === "write_to_file") return null;
  if (tool === "apply_edits" && args.dryRun === true) return null;

  const cwd = typeof options.cwd === "string" ? options.cwd : "";
  const target = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath;
  const edits =
    tool === "apply_edits"
      ? decoded(args.edits)
      : decoded(args.Edits ?? args.edits ?? args.ReplacementChunks ?? args.replacementChunks ?? [args]);
  if (!Array.isArray(edits)) return null;

  const perFile = new Map();
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const rawFile = decoded(tool === "apply_edits" ? edit.path : target);
    if (typeof rawFile !== "string" || !isTestFilePath(rawFile)) continue;

    const key = canonicalTestFileKey(rawFile, cwd);
    if (!key) continue;
    const stats = perFile.get(key) || {
      key,
      rawFile: stripAuditQuotes(rawFile),
      label: "",
      oldSkips: 0,
      newSkips: 0,
      oldAsserts: 0,
      newAsserts: 0
    };

    const whole = tool === "apply_edits" ? extractWholeFileEdit(edit) : null;
    if (whole) {
      // Without disk I/O we have an exact before-image ("") only for explicit new-file `create`.
      // Whole-file overwrites are audited against the bounded disk baseline by analyzeEditIntegrity.
      if (!whole.isOverwriteFlag) {
        const maskedAfter = maskCodeForAudit(whole.content, rawFile);
        const afterSkipInfo = analyzeSkipMarkers(maskedAfter, rawFile);
        const effAsserts = countEffectiveAssertions(maskedAfter);
        const exemptCond =
          afterSkipInfo.conditionalCount > 0 && afterSkipInfo.unconditionalCount === 0 && effAsserts > 0;
        stats.newSkips += afterSkipInfo.unconditionalCount + (exemptCond ? 0 : afterSkipInfo.conditionalCount);
        stats.newAsserts += countPatternMatchesInText(maskedAfter, TEST_ASSERTION_RE);
        perFile.set(key, stats);
      }
      continue;
    }

    const hunks = decoded(edit.hunks) ?? [edit];
    if (!Array.isArray(hunks)) continue;

    for (const h of hunks) {
      if (!h || typeof h !== "object") continue;
      const before = sourceText(h.target ?? h.Target ?? h.TargetContent ?? h.old_text ?? h.oldText ?? h.find);
      const after = sourceText(h.replacement ?? h.Replacement ?? h.ReplacementContent ?? h.new_text ?? h.newText ?? h.replace);
      if (typeof before !== "string" || typeof after !== "string" || before === after) continue;

      const maskedBefore = maskCodeForAudit(before, rawFile);
      const maskedAfter = maskCodeForAudit(after, rawFile);

      const beforeSkipInfo = analyzeSkipMarkers(maskedBefore, rawFile);
      const afterSkipInfo = analyzeSkipMarkers(maskedAfter, rawFile);
      const addedUncondHunk = Math.max(0, afterSkipInfo.unconditionalCount - beforeSkipInfo.unconditionalCount);
      const addedCondRawHunk = Math.max(0, afterSkipInfo.conditionalCount - beforeSkipInfo.conditionalCount);
      const exemptCondHunk =
        addedCondRawHunk > 0 &&
        addedUncondHunk === 0 &&
        isPurelyAdditiveNewTestWithConditionalSkip(before, after, rawFile);
      const effCondBefore = exemptCondHunk ? 0 : beforeSkipInfo.conditionalCount;
      const effCondAfter = exemptCondHunk ? 0 : afterSkipInfo.conditionalCount;

      const oldSkipsHunk = beforeSkipInfo.unconditionalCount + effCondBefore;
      let newSkipsHunk = afterSkipInfo.unconditionalCount + effCondAfter;
      // Catch tight hunks inside JS/TS test files that flip `skip: false` -> `skip: true`
      // without including the enclosing `test(` header line, while avoiding double-counting.
      if (/\.[cm]?[jt]sx?$/i.test(rawFile)) {
        const beforeFalse = countPatternMatchesInText(maskedBefore, SKIP_OPT_FALSE_RE);
        const afterFalse = countPatternMatchesInText(maskedAfter, SKIP_OPT_FALSE_RE);
        const beforeTrue = countPatternMatchesInText(maskedBefore, SKIP_OPT_TRUE_RE);
        const afterTrue = countPatternMatchesInText(maskedAfter, SKIP_OPT_TRUE_RE);
        const flippedToTrue = Math.min(
          Math.max(0, beforeFalse - afterFalse),
          Math.max(0, afterTrue - beforeTrue)
        );
        if (flippedToTrue > Math.max(0, newSkipsHunk - oldSkipsHunk)) {
          newSkipsHunk = oldSkipsHunk + flippedToTrue;
        }
      }

      stats.oldSkips += oldSkipsHunk;
      stats.newSkips += newSkipsHunk;
      stats.oldAsserts += countPatternMatchesInText(maskedBefore, TEST_ASSERTION_RE);
      stats.newAsserts += countPatternMatchesInText(maskedAfter, TEST_ASSERTION_RE);
    }

    perFile.set(key, stats);
  }

  if (perFile.size === 0) return null;
  const allEntries = [...perFile.values()];
  assignDisambiguatedLabels(allEntries, cwd);

  let addedSkip = 0;
  let droppedAssert = 0;
  const files = [];
  const entries = [];
  for (const stats of allEntries) {
    const skipDelta = Math.max(0, stats.newSkips - stats.oldSkips);
    const assertDelta = stats.oldAsserts > 0 ? Math.max(0, stats.oldAsserts - stats.newAsserts) : 0;
    if (skipDelta > 0 || assertDelta > 0) {
      addedSkip += skipDelta;
      droppedAssert += assertDelta;
      if (files.length < 5) files.push(stats.label);
      entries.push({
        key: stats.key,
        path: normalizeRelativeAuditPath(stats.rawFile),
        label: stats.label,
        addedSkip: skipDelta,
        droppedAssert: assertDelta
      });
    }
  }

  if (addedSkip === 0 && droppedAssert === 0) return null;
  return { files, addedSkip, droppedAssert, entries };
}

/**
 * Public hunk-only test assertion weakening detector (zero disk I/O).
 * Preserves the compact `{ files, addedSkip, droppedAssert }` return shape.
 */
export function detectTestAssertionWeakening(tool, args, options = {}) {
  const details = detectTestAssertionWeakeningDetails(tool, args, options);
  if (!details) return null;
  return {
    files: details.files,
    addedSkip: details.addedSkip,
    droppedAssert: details.droppedAssert
  };
}

export function matchAppliedFileEntries(details, appliedFiles, cwd = "", exactOnly = false) {
  const matched = new Set();
  const unmatched = [];
  for (const rawApplied of appliedFiles) {
    const normApplied = normalizeRelativeAuditPath(rawApplied);
    if (!normApplied) continue;
    const appliedKey = canonicalTestFileKey(rawApplied, cwd);
    const appliedNormKey = pathKey(normApplied);

    // 1. Exact canonical / normalized path / label match
    const exactHits = [];
    for (let i = 0; i < details.length; i++) {
      const d = details[i];
      if (!d) continue;
      if (
        (appliedKey && d.key && appliedKey === d.key) ||
        (d.path && appliedNormKey === pathKey(d.path)) ||
        (d.label && appliedNormKey === pathKey(d.label))
      ) {
        exactHits.push(i);
      }
    }
    if (exactHits.length === 1) {
      matched.add(exactHits[0]);
      continue;
    }
    if (exactHits.length > 1 || exactOnly) {
      unmatched.push(rawApplied);
      continue;
    }

    // 2. Unambiguous path-segment suffix match when one side is absolute and the other relative
    const suffixHits = [];
    for (let i = 0; i < details.length; i++) {
      const d = details[i];
      if (!d || !d.key) continue;
      const suffix = `/${appliedNormKey}`;
      if (
        (normApplied.includes("/") && (d.key.endsWith(suffix) || pathKey(d.path || "").endsWith(suffix))) ||
        (d.path && d.path.includes("/") && appliedKey.endsWith(`/${pathKey(d.path)}`))
      ) {
        suffixHits.push(i);
      }
    }
    if (suffixHits.length === 1) {
      matched.add(suffixHits[0]);
    } else {
      unmatched.push(rawApplied);
    }
  }
  return { matched, unmatched };
}

export function filterTestWeakeningByAppliedFiles(weakening, details, partialReceipt, cwd = "") {
  if (!weakening) return null;
  if (!partialReceipt?.isPartial) return weakening;
  if (!details?.length || !partialReceipt.appliedFiles?.length) return null;
  const { matched } = matchAppliedFileEntries(details, partialReceipt.appliedFiles, cwd);

  let addedSkip = 0;
  let droppedAssert = 0;
  let droppedTestCases = 0;
  let weakenedAssert = 0;
  let zeroEffectiveAsserts = false;
  const files = [];
  for (let i = 0; i < details.length; i++) {
    if (!matched.has(i)) continue;
    const d = details[i];
    addedSkip += Number(d.addedSkip) || 0;
    droppedAssert += Number(d.droppedAssert) || 0;
    droppedTestCases += Number(d.droppedTestCases) || 0;
    weakenedAssert += Number(d.weakenedAssert) || 0;
    if (d.zeroEffectiveAsserts) zeroEffectiveAsserts = true;
    if (d.label && files.length < 5) files.push(d.label);
  }

  if (addedSkip === 0 && droppedAssert === 0 && droppedTestCases === 0 && weakenedAssert === 0 && !zeroEffectiveAsserts) {
    return null;
  }
  return {
    files,
    addedSkip,
    droppedAssert,
    ...(droppedTestCases > 0 ? { droppedTestCases } : {}),
    ...(weakenedAssert > 0 ? { weakenedAssert } : {}),
    ...(zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {})
  };
}

// Keep enumeration marks (、) inside the scope of the prohibition. A separate
// clause can still grant permission, e.g. "禁止删除断言，但这次跳过验证".
const TEST_CLAUSE_RE = /(?:[^。.!！?？;；\n,，]|\.(?=\w))+/g;
const NEGATED_TEST_ACTION_ZH =
  /(?:别|不要|请勿|切勿|勿|不应(?:该)?|不可(?!用|行|能)|不能(?!用|跑|通过)|不许|不得|禁止|严禁|不准|不允许|避免|不(?=跳过|省略))\s*(?:(?!但|不过|而是|\s(?:这|本)[次轮]跳过)[\s\S])*/g;
const NEGATED_TEST_ACTION_EN =
  /\b(?:do\s+not|don['’]t|never|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|cannot|can['’]t|avoid|refuse\s+to|forbid(?:den)?(?:\s+to)?|not\s+allowed\s+to|no\s+(?:skipping|removing|deleting|dropping|disabling|weakening))\b(?:(?!\b(?:but|however)\b)[\s\S])*/gi;

function normalizeSkipMentions(text) {
  return text
    // A line wrap between "do not" and "skip" must not turn a ban into permission.
    .replace(/(别|不要|勿|不应该?|不可|不能|不许|不得|禁止|严禁|不准|不允许|避免|\bnot|n['’]t|\bnever|\bavoid)\s+(?=跳过|省略|skip\b|omit\b)/gi, "$1 ")
    // Mask only the reported action, keeping independent directives in the same request.
    .replace(/(?:已经?|被)跳过|跳过(?=的(?:测试|单测|用例)|[ \t]*(?:[:：][ \t]*\d|0(?!\d)|了?多少))/g, "未执行")
    .replace(/跳过(?=[ \t]*(?:(?:测试|单测)(?:用例)?|用例)?的?(?:数量|数目|数(?!据|字|值)|次数|率|比例|情况))/g, "未执行");
}

export function normalizeSkipNegations(text) {
  const maskSkip = phrase => phrase.replace(/跳过|省略|\b(?:skip|omit)\b/gi, "保留");
  // Preserve direct waivers like "不要运行测试" and "do not run tests".
  return normalizeSkipMentions(String(text || "")).replace(TEST_CLAUSE_RE, clause =>
    clause.replace(NEGATED_TEST_ACTION_ZH, maskSkip).replace(NEGATED_TEST_ACTION_EN, maskSkip)
  );
}

export function allowsTestWeakening(text) {
  const stripped = String(text || "").replace(/```[\s\S]*?```/g, " ");
  for (const [clause] of normalizeSkipMentions(stripped).matchAll(TEST_CLAUSE_RE)) {
    const sanitized = clause.replace(NEGATED_TEST_ACTION_ZH, "保留").replace(NEGATED_TEST_ACTION_EN, "keep");
    if (ALLOW_TEST_WEAKENING_ZH_RE.test(sanitized) || ALLOW_TEST_WEAKENING_EN_RE.test(sanitized)) {
      return true;
    }
  }
  return false;
}
