/**
 * MISRA C 2012 checker (including amendment 1 and 2).
 * Ported from the Python `misra.py` Cppcheck addon.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/misra
 */

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import { get_path_premium_addon, parsedump } from './cppcheckdata.ts'
import { misra_9_x } from './misra-9.ts'

/** Model-facing description of the MISRA checker operation. */
export const description = 'Run MISRA C 2012 checks over Cppcheck dump files and report violations.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  dumpfile: {
    type: 'array',
    items: { type: 'string' },
    description: 'Paths of dump files from cppcheck.',
  },
  fileList: {
    type: 'string',
    description: 'Path to a text file listing additional dump files, one per line.',
  },
  cli: {
    type: 'boolean',
    description: 'Emit JSON diagnostics for execution from Cppcheck.',
  },
  quiet: {
    type: 'boolean',
    description: 'Do not print "Checking ..." lines.',
  },
  template: {
    type: 'string',
    description: 'Error message template accepted for CLI parity; this addon does not use it.',
  },
  ruleTexts: {
    type: 'string',
    description: 'Path to a text file of MISRA rule texts.',
  },
  verifyRuleTexts: {
    type: 'boolean',
    description: 'Verify that all supported rule texts are present in the given file and exit.',
  },
  suppressRules: {
    type: 'string',
    description: 'Comma-separated MISRA rules to suppress.',
  },
  noSummary: {
    type: 'boolean',
    description: 'Hide the violation summary.',
  },
  showSuppressedRules: {
    type: 'boolean',
    description: 'Print the rule suppression list.',
  },
  filePrefix: {
    type: 'string',
    description: 'Prefix to strip when matching suppression file rules.',
  },
  generateTable: {
    type: 'boolean',
    description: 'Print the table of supported MISRA rules and exit.',
  },
  verify: {
    type: 'boolean',
    description: 'Compare reported violations against TODO expectations in source comments.',
  },
  severity: {
    type: 'string',
    description: 'Set a custom severity string, for example "error" or "warning".',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Source location shared by tokens, directives, and diagnostics. */
interface LocationLike {
  readonly file: string | null | undefined
  readonly linenr: number
  readonly column: number
}

/** Promoted type information attached to a token or variable declaration. */
interface ValueTypeLike {
  type: string | null | undefined
  sign: string | null | undefined
  bits: number | null | undefined
  pointer: number
  constness: number
  typeScopeId?: string | null | undefined
  typeScope: ScopeLike | null | undefined
  /**
   * Whether the type is an integral type.
   * @returns true for bool/char/short/int/long/long long.
   */
  isIntegral(): boolean
  /**
   * Whether the type is a floating type.
   * @returns true for float/double/long double.
   */
  isFloat(): boolean
  /**
   * Whether the type is an enum.
   * @returns true when the type scope is an enum.
   */
  isEnum(): boolean | null | undefined
}

/** Value-flow value attached to a token. */
interface ValueLike {
  intvalue: number | null | undefined
  valueKind: string | null | undefined
}

/** Cppcheck token AST node and token-list entry. */
interface TokenLike extends LocationLike {
  str: string
  next: TokenLike | null | undefined
  previous: TokenLike | null | undefined
  link: TokenLike | null | undefined
  scope: ScopeLike | null | undefined
  type: string | null | undefined
  isName: boolean
  isNumber: boolean
  isInt: boolean
  isFloat: boolean
  isString: boolean
  strlen: number | null | undefined
  isChar: boolean
  isBoolean: boolean
  isOp: boolean
  isArithmeticalOp: boolean
  isAssignmentOp: boolean
  isComparisonOp: boolean
  isLogicalOp: boolean
  isCast: boolean
  isUnsigned: boolean
  isSigned: boolean
  macroName: string | null | undefined
  isExpandedMacro: boolean
  isRemovedVoidParameter: boolean
  isSplittedVarDeclComma: boolean
  isSplittedVarDeclEq: boolean
  isImplicitInt: boolean
  varId: number | null | undefined
  exprId: number | null | undefined
  variable: VariableLike | null | undefined
  function: FunctionLike | null | undefined
  values: ValueLike[] | null | undefined
  valueType: ValueTypeLike | null | undefined
  typeScope: ScopeLike | null | undefined
  astParent: TokenLike | null | undefined
  astOperand1: TokenLike | null | undefined
  astOperand2: TokenLike | null | undefined
  /**
   * Return the known integer value of this token.
   * @returns the known integer value, or null when unknown.
   */
  getKnownIntValue(): number | null | undefined
  /**
   * Return the value-flow value equal to the requested integer.
   * @param value - integer value to look up.
   * @returns the matching value, or null.
   */
  getValue(value: number): ValueLike | null | undefined
  /**
   * Whether this token is a unary operator with the given spelling.
   * @param op - operator spelling.
   * @returns truthy when the token is that unary operator.
   */
  isUnaryOp(op: string): boolean | TokenLike | null | undefined
  /**
   * Whether this token is a binary operator expression.
   * @returns truthy when both operands exist.
   */
  isBinaryOp(): boolean | TokenLike | null | undefined
}

/** Cppcheck scope (global, function, block, class, struct, enum). */
interface ScopeLike {
  Id: string | number | null | undefined
  bodyStart: TokenLike | null | undefined
  bodyEnd: TokenLike | null | undefined
  className: string | null | undefined
  function: FunctionLike | null | undefined
  functions?: FunctionLike[]
  nestedIn: ScopeLike | null | undefined
  nestedList: ScopeLike[]
  type: string | null | undefined
  isExecutable: boolean
  varlist: VariableLike[]
}

/** Argument map shape accepted from the shared Cppcheck data layer. */
type ArgumentCollection = Map<number, VariableLike> | Record<number, VariableLike>

/** Cppcheck function metadata. */
interface FunctionLike {
  Id?: string | null | undefined
  argument: ArgumentCollection
  token: TokenLike | null | undefined
  tokenDef: TokenLike | null | undefined
  name: string | null | undefined
  type?: string | null | undefined
  access?: string | null | undefined
  hasVirtualSpecifier?: boolean
  isImplicitlyVirtual?: boolean
  isInlineKeyword: boolean
  isStatic: boolean
  isAttributeNoreturn?: boolean
  overriddenFunction?: boolean
  nestedIn: ScopeLike | null | undefined
}

/** Cppcheck variable metadata. */
interface VariableLike {
  Id?: string | null | undefined
  nameToken: TokenLike | null | undefined
  typeStartToken: TokenLike | null | undefined
  typeEndToken: TokenLike | null | undefined
  access: string | null | undefined
  scope: ScopeLike | null | undefined
  constness: number
  isArgument: boolean
  isArray: boolean
  isClass: boolean
  isConst: boolean
  isExtern: boolean
  isGlobal: boolean
  isLocal: boolean
  isPointer: boolean
  isReference: boolean
  isStatic: boolean
  isVolatile: boolean
}

/** Preprocessor directive. */
interface DirectiveLike extends LocationLike {
  str: string
}

/** Recorded macro usage. */
interface MacroUsageLike extends LocationLike {
  name: string | null | undefined
  usefile?: string | null | undefined
  useline?: string | null | undefined
  uselinenr?: number | string | null | undefined
  usecolumn?: string | number | null | undefined
}

/** Recorded `#if`/`#elif` condition. */
interface PreprocessorIfConditionLike extends LocationLike {
  E: string | null | undefined
  result: number
}

/** Typedef information emitted by Cppcheck. */
interface TypedefInfoLike extends LocationLike {
  name: string | null | undefined
  used: boolean
}

/** Cppcheck standard selection. */
interface StandardsLike {
  c: string
  cpp: string
  posix: boolean
}

/** Cppcheck platform type sizes. */
interface PlatformLike {
  name: string | null | undefined
  char_bit: number
  short_bit: number
  int_bit: number
  long_bit: number
  long_long_bit: number
  pointer_bit: number
}

/** Clang warning attached to a dump configuration. */
interface ClangWarningLike {
  file: string | null | undefined
  line: number
  column: number
  message: string | null | undefined
}

/** Suppression entry attached to a dump file. */
interface SuppressionLike {
  errorId: string | null | undefined
  fileName: string | null | undefined
  lineNumber: string | number | null | undefined
  symbolName: string | null | undefined
  lineBegin: string | number | null | undefined
  lineEnd: string | number | null | undefined
  suppressionType: string | null | undefined
  /**
   * Whether this suppression matches a diagnostic.
   * @param file - diagnostic file.
   * @param line - diagnostic line.
   * @param message - diagnostic message.
   * @param errorId - diagnostic error id.
   * @returns true when suppressed.
   */
  isMatch(file: string | null, line: number | string, message: string, errorId: string): boolean
}

/** One dump configuration. */
interface ConfigurationLike {
  name: string | null | undefined
  directives: DirectiveLike[]
  macro_usage: MacroUsageLike[]
  preprocessor_if_conditions: PreprocessorIfConditionLike[]
  tokenlist: TokenLike[]
  scopes: ScopeLike[]
  functions: FunctionLike[]
  variables: VariableLike[]
  typedefInfo: TypedefInfoLike[]
  standards: StandardsLike
  clang_warnings: ClangWarningLike[]
}

/** Parsed Cppcheck dump data. */
interface CppcheckDataLike {
  language: string | null | undefined
  filename: string
  rawTokens: TokenLike[]
  platform: PlatformLike | null | undefined
  suppressions: SuppressionLike[]
  iterconfigurations(): Iterable<ConfigurationLike>
}

/** JSON-compatible value used for structured summaries and diagnostics. */
type JsonLike = string | number | boolean | null | JsonLike[] | { [key: string]: JsonLike }

/** Test validation lists and formatted violations. */
interface MisraSettingsArgs {
  verify?: boolean
  cli?: boolean
  quiet?: boolean
  noSummary?: boolean
}

/**
 * Return the Python `str()` representation for the values used in diagnostics.
 * @param value - value to format.
 * @returns the Python-style string.
 */
function pyStr(value: JsonLike | undefined): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return pyJsonDumps(value)
}

/**
 * Return the character at an index with Python negative-index semantics.
 * @param text - source string.
 * @param index - zero-based or negative index.
 * @returns the selected character, or an empty string when out of range.
 */
function pyCharAt(text: string, index: number): string {
  const normalized = index < 0 ? text.length + index : index
  return normalized >= 0 && normalized < text.length ? text[normalized] ?? '' : ''
}

/**
 * Serialize a string like Python `json.dumps` with `ensure_ascii=True`.
 * @param value - string to serialize.
 * @returns the JSON string literal.
 */
function pyJsonString(value: string): string {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') out += '\\"'
    else if (character === '\\') out += '\\\\'
    else if (character === '\b') out += '\\b'
    else if (character === '\f') out += '\\f'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || code >= 0x7f) {
      if (code <= 0xffff) {
        out += '\\u' + code.toString(16).padStart(4, '0')
      } else {
        const offset = code - 0x10000
        const high = 0xd800 + (offset >> 10)
        const low = 0xdc00 + (offset & 0x3ff)
        out += '\\u' + high.toString(16).padStart(4, '0') + '\\u' + low.toString(16).padStart(4, '0')
      }
    } else {
      out += character
    }
  }
  return out + '"'
}

/**
 * Serialize a JSON value like Python `json.dumps` default formatting.
 * @param value - value to serialize.
 * @returns the JSON text with Python's default separators.
 */
function pyJsonDumps(value: JsonLike): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return pyJsonString(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return '[' + value.map(item => pyJsonDumps(item)).join(', ') + ']'
  const entries = Object.entries(value).map(([key, item]) => `${pyJsonString(key)}: ${pyJsonDumps(item)}`)
  return '{' + entries.join(', ') + '}'
}

/**
 * Return the Python `repr`-style float string used in suppression output.
 * @param value - numeric value.
 * @returns a string that keeps `.0` for integral floats.
 */
function pyFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value)
}

/** Cppcheck token is a plain object or null. */
type MaybeToken = TokenLike | null | undefined

/** Cppcheck scope is a plain object or null. */
type MaybeScope = ScopeLike | null | undefined

/**
 * Tokenize pattern matching compatible with cppcheckdata.simpleMatch.
 * @param token - first token to compare.
 * @param pattern - space-separated token spelling pattern.
 * @returns true when the token sequence matches.
 */
function simpleMatch(token: MaybeToken, pattern: string): boolean {
  let current = token
  for (const part of pattern.split(' ')) {
    if (!current || current.str !== part) return false
    current = current.next
  }
  return true
}

/**
 * Return whether a token string is a C identifier character.
 * @param character - single character to test.
 * @returns true for ASCII letters and digits.
 */
function isalnum(character: string): boolean {
  return /^[0-9A-Za-z]$/.test(character)
}

/**
 * Whether a single character is alphanumeric using Unicode letter/number classes.
 * @param character - single character to test.
 * @returns true for letters and numbers, matching Python `str.isalnum`.
 */
function isUnicodeAlnum(character: string): boolean {
  return /^[\p{L}\p{N}]$/u.test(character)
}

/** C type categories used by essential-type calculations. */
export const INT_TYPES = ['bool', 'char', 'short', 'int', 'long', 'long long']

/**
 * Whether a spelling is an unsigned type name.
 * @param ty - type spelling.
 * @returns true for `unsigned` and `uint*` spellings.
 */
function isUnsignedType(ty: string): boolean {
  return ty === 'unsigned' || ty.startsWith('uint')
}

/**
 * Whether a token is a source `.c` file.
 * @param file - file name.
 * @returns true when the file ends with `.c`.
 */
function is_source_file(file: string | null | undefined): boolean {
  return (file ?? '').endsWith('.c')
}

/**
 * Whether a file name is a C header.
 * @param file - file name.
 * @returns true when the file ends with `.h`.
 */
export function is_header(file: string | null | undefined): boolean {
  return (file ?? '').endsWith('.h')
}

/**
 * Whether an expression is an unsigned short/int value.
 * @param expr - expression token.
 * @returns true when the expression type is unsigned short or int.
 */
export function isUnsignedInt(expr: MaybeToken): boolean {
  return Boolean(expr?.valueType && ['short', 'int'].includes(expr.valueType.type ?? '') && expr.valueType.sign === 'unsigned')
}

/**
 * Match a closing token back to its opening token in the raw token stream.
 * @param rawtoken - raw token expected to be `}`.
 * @returns the matching `{` token, or null.
 */
function rawlink(rawtoken: MaybeToken): MaybeToken {
  let current = rawtoken
  if (current?.str !== '}') return null
  let indent = 0
  while (current) {
    if (current.str === '}') indent += 1
    else if (current.str === '{') {
      indent -= 1
      if (indent === 0) break
    }
    current = current.previous
  }
  return current
}

/** Identifiers described in Section 7 "Library" of the C90 standard. */
const C90_STDLIB_IDENTIFIERS: Record<string, string[]> = {
  'errno.h': ['EDOM', 'ERANGE', 'errno'],
  'stddef.h': ['NULL', 'offsetof', 'ptrdiff_t', 'size_t', 'wchar_t'],
  'assert.h': ['NDEBUG', 'assert'],
  'ctype.h': [
    'isalnum', 'isalpha', 'isblank', 'iscntrl', 'isdigit',
    'isgraph', 'islower', 'isprint', 'ispunct', 'isspace',
    'isupper', 'isxdigit', 'tolower', 'toupper',
  ],
  'locale.h': [
    'LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MONETARY',
    'LC_NUMERIC', 'LC_TIME', 'NULL', 'lconv',
    'setlocale', 'localeconv',
  ],
  'math.h': [
    'HUGE_VAL', 'acos', 'asin', 'atan2', 'cos', 'sin', 'tan', 'cosh',
    'sinh', 'tanh', 'exp', 'frexp', 'ldexp', 'log', 'loglO', 'modf',
    'pow', 'sqrt', 'ceil', 'fabs', 'floor', 'fmod',
  ],
  'setjmp.h': ['jmp_buf', 'setjmp', 'longjmp'],
  'signal.h': [
    'sig_atomic_t', 'SIG_DFL', 'SIG_ERR', 'SIG_IGN', 'SIGABRT', 'SIGFPE',
    'SIGILL', 'SIGINT', 'SIGSEGV', 'SIGTERM', 'signal', 'raise',
  ],
  'stdarg.h': ['va_list', 'va_start', 'va_arg', 'va_end'],
  'stdio.h': [
    '_IOFBF', '_IOLBF', '_IONBF', 'BUFSIZ', 'EOF', 'FILE', 'FILENAME_MAX',
    'FOPEN_MAX', 'fpos_t', 'L_tmpnam', 'NULL', 'SEEK_CUR', 'SEEK_END',
    'SEEK_SET', 'size_t', 'stderr', 'stdin', 'stdout', 'TMP_MAX',
    'remove', 'rename', 'tmpfile', 'tmpnam', 'fclose', 'fflush', 'fopen',
    'freopen', 'setbuf', 'setvbuf', 'fprintf', 'fscanf', 'printf',
    'scanf', 'sprintf', 'sscanf', 'vfprintf', 'vprintf', 'vsprintf',
    'fgetc', 'fgets', 'fputc', 'fputs', 'getc', 'getchar', 'gets', 'putc',
    'putchar', 'puts', 'ungetc', 'fread', 'fwrite', 'fgetpos', 'fseek',
    'fsetpos', 'rewind', 'clearerr', 'feof', 'ferror', 'perror',
  ],
  'stdlib.h': [
    'EXIT_FAILURE', 'EXIT_SUCCESS', 'MB_CUR_MAX', 'NULL', 'RAND_MAX',
    'div_t', 'ldiv_t', 'wchar_t', 'atof', 'atoi', 'strtod', 'rand',
    'srand', 'calloc', 'free', 'malloc', 'realloc', 'abort', 'atexit',
    'exit', 'getenv', 'system', 'bsearch', 'qsort', 'abs', 'div', 'ldiv',
    'mblen', 'mbtowc', 'wctomb', 'mbstowcs', 'wcstombs',
  ],
  'string.h': [
    'NULL', 'size_t', 'memcpy', 'memmove', 'strcpy', 'strncpy', 'strcat',
    'strncat', 'memcmp', 'strcmp', 'strcoll', 'strncmp', 'strxfrm',
    'memchr', 'strchr', 'strcspn', 'strpbrk', 'strrchr', 'strspn',
    'strstr', 'strtok', 'memset', 'strerror', 'strlen',
  ],
  'time.h': [
    'CLK_TCK', 'NULL', 'clock_t', 'time_t', 'size_t', 'tm', 'clock',
    'difftime', 'mktime', 'time', 'asctime', 'ctime', 'gmtime',
    'localtime', 'strftime',
  ],
  'limits.h': [
    'CHAR_BIT', 'SCHAR_MIN', 'SCHAR_MAX', 'UCHAR_MAX', 'CHAR_MIN',
    'CHAR_MAX', 'MB_LEN_MAX', 'SHRT_MIN', 'SHRT_MAX', 'USHRT_MAX',
    'INT_MIN', 'INT_MAX', 'UINT_MAX', 'LONG_MIN', 'LONG_MAX', 'ULONG_MAX',
  ],
  'float.h': [
    'FLT_ROUNDS', 'FLT_RADIX', 'FLT_MANT_DIG', 'DBL_MANT_DIG',
    'LDBL_MANT_DIG', 'DECIMAL_DIG', 'FLT_DIG', 'DBL_DIG', 'LDBL_DIG',
    'DBL_MIN_EXP', 'LDBL_MIN_EXP', 'FLT_MIN_10_EXP', 'DBL_MIN_10_EXP',
    'LDBL_MIN_10_EXP', 'FLT_MAX_EXP', 'DBL_MAX_EXP', 'LDBL_MAX_EXP',
    'FLT_MAX_10_EXP', 'DBL_MAX_10_EXP', 'LDBL_MAX_10_EXP', 'FLT_MAX',
    'DBL_MAX', 'LDBL_MAX', 'FLT_MIN', 'DBL_MIN', 'LDBL_MIN',
    'FLT_EPSILON', 'DBL_EPSILON', 'LDBL_EPSILON',
  ],
}

const STDINT_BASES = ['int', 'uint', 'int_least', 'uint_least', 'int_fast', 'uint_fast']
const STDINT_WIDTHS = [8, 16, 32, 64]
const STDINT_TYPES = STDINT_BASES.flatMap(base => STDINT_WIDTHS.map(width => `${base}${width}_t`))
const STDINT_H_DEFINES_MIN = ['INT', 'INT_LEAST', 'INT_FAST'].flatMap(base =>
  STDINT_WIDTHS.map(width => `${base}${width}_MIN`))
const STDINT_H_DEFINES_MAX = ['INT', 'UINT', 'INT_LEAST', 'UINT_LEAST', 'INT_FAST', 'UINT_FAST'].flatMap(base =>
  STDINT_WIDTHS.map(width => `${base}${width}_MAX`))
const STDINT_H_DEFINES_C = ['INT', 'UINT'].flatMap(base =>
  STDINT_WIDTHS.map(width => `${base}${width}_C`))
const INTTYPES_PREFIXES = [
  'PRId', 'PRIi', 'PRIo', 'PRIu', 'PRIx', 'PRIX', 'SCNd',
  'SCNi', 'SCNo', 'SCNu', 'SCNx', 'PRIdLEAST', 'PRIiLEAST',
  'PRIoLEAST', 'PRIuLEAST', 'PRIxLEAST', 'PRIXLEAST',
  'SCNdLEAST', 'SCNiLEAST', 'SCNoLEAST', 'SCNuLEAST',
  'SCNxLEAST', 'PRIdFAST', 'PRIiFAST', 'PRIoFAST', 'PRIuFAST',
  'PRIxFAST', 'PRIXFAST', 'SCNdFAST', 'SCNiFAST', 'SCNoFAST',
  'SCNuFAST', 'SCNxFAST',
]
const INTTYPES_H_DEFINES = INTTYPES_PREFIXES.flatMap(prefix =>
  STDINT_WIDTHS.map(width => `${prefix}${width}`))

/** Identifiers described in Section 7 "Library" of the C99 standard. */
const C99_STDLIB_IDENTIFIERS: Record<string, string[]> = {
  'assert.h': C90_STDLIB_IDENTIFIERS['assert.h'] ?? [],
  'complex.h': [
    'complex', 'imaginary', 'I', '_Complex_I', '_Imaginary_I',
    'CX_LIMITED_RANGE',
    'cacos', 'cacosf', 'cacosl',
    'casin', 'casinf', 'casinl',
    'catan', 'catanf', 'catanl',
    'ccos', 'ccosf', 'ccosl',
    'csin', 'csinf', 'csinl',
    'ctan', 'ctanf', 'ctanl',
    'cacosh', 'cacoshf', 'cacoshl',
    'casinh', 'casinhf', 'casinhl',
    'catanh', 'catanhf', 'catanhl',
    'ccosh', 'ccoshf', 'ccoshl',
    'csinh', 'csinhf', 'csinhl',
    'ctanh', 'ctanhf', 'ctanhl',
    'cexp', 'cexpf', 'cexpl',
    'clog', 'clogf', 'clogl',
    'cabs', 'cabsf', 'cabsl',
    'cpow', 'cpowf', 'cpowl',
    'csqrt', 'csqrtf', 'csqrtl',
    'carg', 'cargf', 'cargl',
    'cimag', 'cimagf', 'cimagl',
    'conj', 'conjf', 'conjl',
    'cproj', 'cprojf', 'cprojl',
    'creal', 'crealf', 'creall',
  ],
  'ctype.h': C90_STDLIB_IDENTIFIERS['ctype.h'] ?? [],
  'errno.h': [...(C90_STDLIB_IDENTIFIERS['errno.h'] ?? []), 'EILSEQ'],
  'fenv.h': [
    'fenv_t', 'FE_OVERFLOW', 'FE_TOWARDZERO',
    'fexcept_t', 'FE_UNDERFLOW', 'FE_UPWARD',
    'FE_DIVBYZERO', 'FE_ALL_EXCEPT', 'FE_DFL_ENV',
    'FE_INEXACT', 'FE_DOWNWARD',
    'FE_INVALID', 'FE_TONEAREST',
    'FENV_ACCESS',
    'feclearexcept', 'fegetexceptflag', 'fegetround',
    'fesetround', 'fegetenv', 'feholdexcept',
    'fesetenv', 'feupdateenv',
  ],
  'float.h': [...(C90_STDLIB_IDENTIFIERS['float.h'] ?? []), 'FLT_EVAL_METHOD'],
  'inttypes.h': [
    'PRIdMAX', 'PRIiMAX', 'PRIoMAX', 'PRIuMAX', 'PRIxMAX', 'PRIXMAX',
    'SCNdMAX', 'SCNiMAX', 'SCNoMAX', 'SCNuMAX', 'SCNxMAX', 'PRIdPTR',
    'PRIiPTR', 'PRIoPTR', 'PRIuPTR', 'PRIxPTR', 'PRIXPTR', 'SCNdPTR',
    'SCNiPTR', 'SCNoPTR', 'SCNuPTR', 'SCNxPTR',
    'imaxdiv_t', 'imaxabs', 'imaxdiv', 'strtoimax',
    'strtoumax', 'wcstoimax', 'wcstoumax',
    ...INTTYPES_H_DEFINES,
  ],
  'iso646.h': [
    'and', 'and_eq', 'bitand', 'bitor', 'compl', 'not', 'not_eq',
    'or', 'or_eq', 'xor', 'xor_eq',
  ],
  'limits.h': [...(C90_STDLIB_IDENTIFIERS['limits.h'] ?? []), 'LLONG_MIN', 'LLONG_MAX', 'ULLONG_MAX'],
  'locale.h': C90_STDLIB_IDENTIFIERS['locale.h'] ?? [],
  'math.h': [
    ...(C90_STDLIB_IDENTIFIERS['math.h'] ?? []),
    'float_t', 'double_t', 'HUGE_VAL', 'HUGE_VALF', 'HUGE_VALL',
    'INFINITY', 'NAN', 'FP_INFINITE', 'FP_NAN', 'FP_NORMAL',
    'FP_SUBNORMAL', 'FP_ZERO', 'FP_FAST_FMA', 'FP_FAST_FMAF',
    'FP_FAST_FMAL', 'FP_ILOGB0', 'FP_ILOGBNAN', 'MATH_ERRNO',
    'MATH_ERREXCEPT', 'math_errhandling', 'FP_CONTRACT', 'fpclassify',
    'isfinite', 'isinf', 'isnan', 'isnormal', 'signbit', 'acosf', 'acosl',
    'asinf', 'asinl', 'atanf', 'atanl', 'atan2', 'atan2f', 'atan2l',
    'cosf', 'cosl', 'sinf', 'sinl', 'tanf', 'tanl', 'acosh', 'acoshf',
    'acoshl', 'asinh', 'asinhf', 'asinhl', 'atanh', 'atanhf', 'atanhl',
    'cosh', 'coshf', 'coshl', 'sinh', 'sinhf', 'sinhl', 'tanh', 'tanhf',
    'tanhl', 'expf', 'expl', 'exp2', 'exp2f', 'exp2l', 'expm1', 'expm1f',
    'expm1l', 'frexpf', 'frexpl', 'ilogb', 'ilogbf', 'ilogbl', 'ldexpf',
    'ldexpl', 'logf', 'logl', 'log10f', 'log10l', 'log1p', 'log1pf',
    'log1pl', 'log2', 'log2f', 'log2l', 'logb', 'logbf', 'logbl', 'modff',
    'modfl', 'scalbn', 'scalbnf', 'scalbnl', 'scalbln', 'scalblnf',
    'scalblnl', 'cbrt', 'cbrtf', 'cbrtl', 'fabs', 'fabsf', 'fabsl',
    'hypotl', 'hypotf', 'powf', 'powl', 'sqrtf', 'sqrtl', 'erf', 'erff',
    'erfl', 'erfc', 'erfcf', 'erfcl', 'lgamma', 'lgammaf', 'lgammal',
    'tgamma', 'tgammaf', 'tgammal', 'ceilf', 'ceill', 'floorf', 'floorl',
    'nearbyint', 'nearbyintf', 'nearbyintl', 'rint', 'rintf', 'rintl',
    'lrint', 'lrintf', 'lrintl', 'llrint', 'llrintf', 'llrintl', 'round',
    'roundf', 'roundl', 'lround', 'lroundf', 'lroundl', 'llround',
    'llroundf', 'llroundl', 'trunc', 'truncf', 'truncl', 'fmodf', 'fmodl',
    'remainder', 'remainderf', 'remainderl', 'remquo', 'remquof',
    'remquol', 'copysign', 'copysignf', 'copysignl', 'nan', 'nanf',
    'nanl', 'nextafter', 'nextafterf', 'nextafterl', 'nexttoward',
    'nexttowardf', 'nexttowardl', 'fdim', 'fdimf', 'fdiml', 'fmax',
    'fmaxf', 'fmaxl', 'fmin', 'fminf', 'fminl', 'fmaf', 'fmal', 'isgreater',
    'isgreaterequal', 'isless', 'islessequal', 'islessgreater',
    'isunordered',
  ],
  'setjmp.h': C90_STDLIB_IDENTIFIERS['setjmp.h'] ?? [],
  'signal.h': C90_STDLIB_IDENTIFIERS['signal.h'] ?? [],
  'stdarg.h': [...(C90_STDLIB_IDENTIFIERS['stdarg.h'] ?? []), 'va_copy'],
  'stdbool.h': ['bool', 'true', 'false', '__bool_true_false_are_defined'],
  'stddef.h': C90_STDLIB_IDENTIFIERS['stddef.h'] ?? [],
  'stdint.h': [
    'intptr_t', 'uintptr_t', 'intmax_t', 'uintmax_t', 'INTN_MIN',
    'INTN_MAX', 'UINTN_MAX', 'INT_LEASTN_MIN', 'INT_LEASTN_MAX',
    'UINT_LEASTN_MAX', 'INT_FASTN_MIN', 'INT_FASTN_MAX', 'UINT_FASTN_MAX',
    'INTPTR_MIN', 'INTPTR_MAX', 'UINTPTR_MAX', 'INTMAX_MIN', 'INTMAX_MAX',
    'UINTMAX_MAX', 'PTRDIFF_MIN', 'PTRDIFF_MAX', 'SIG_ATOMIC_MIN',
    'SIG_ATOMIC_MAX', 'SIZE_MAX', 'WCHAR_MIN', 'WCHAR_MAX', 'WINT_MIN',
    'WINT_MAX', 'INTN_C', 'UINTN_C', 'INTMAX_C', 'UINTMAX_C',
    ...STDINT_TYPES, ...STDINT_H_DEFINES_MIN, ...STDINT_H_DEFINES_MAX, ...STDINT_H_DEFINES_C,
  ],
  'stdio.h': [
    ...(C90_STDLIB_IDENTIFIERS['stdio.h'] ?? []),
    'mode', 'restrict', 'snprintf', 'vfscanf', 'vscanf',
    'vsnprintf', 'vsscanf', 'ftell',
  ],
  'stdlib.h': [
    ...(C90_STDLIB_IDENTIFIERS['stdlib.h'] ?? []),
    '_Exit', 'labs', 'llabs', 'lldiv', 'lldiv_t', 'strtof', 'strtol',
    'strtold', 'strtoll', 'strtoul', 'strtoull',
  ],
  'string.h': C90_STDLIB_IDENTIFIERS['string.h'] ?? [],
  'tgmath.h': [
    'acos', 'asin', 'atan', 'acosh', 'asinh', 'atanh', 'cos', 'sin', 'tan',
    'cosh', 'sinh', 'tanh', 'exp', 'log', 'pow', 'sqrt', 'fabs', 'atan2',
    'cbrt', 'ceil', 'copysign', 'erf', 'erfc', 'exp2', 'expm1', 'fdim',
    'floor', 'fma', 'fmax', 'fmin', 'fmod', 'frexp', 'hypot', 'ilogb',
    'ldexp', 'lgamma', 'llrint', 'llround', 'log10', 'log1p', 'log2',
    'logb', 'lrint', 'lround', 'nearbyint', 'nextafter', 'nexttoward',
    'remainder', 'remquo', 'rint', 'round', 'scalbn', 'scalbln', 'tgamma',
    'trunc', 'carg', 'cimag', 'conj', 'cproj', 'creal',
  ],
  'time.h': [...(C90_STDLIB_IDENTIFIERS['time.h'] ?? []), 'CLOCKS_PER_SEC'],
  'wchar.h': [
    'wchar_t', 'size_t', 'mbstate_t', 'wint_t', 'tm', 'NULL', 'WCHAR_MAX',
    'WCHAR_MIN', 'WEOF', 'fwprintf', 'fwscanf', 'swprintf', 'swscanf',
    'vfwprintf', 'vfwscanf', 'vswprintf', 'vswscanf', 'vwprintf',
    'vwscanf', 'wprintf', 'wscanf', 'fgetwc', 'fgetws', 'fputwc', 'fputws',
    'fwide', 'getwc', 'getwchar', 'putwc', 'putwchar', 'ungetwc', 'wcstod',
    'wcstof', 'wcstold', 'wcstol', 'wcstoll', 'wcstoul', 'wcstoull', 'wcscpy',
    'wcsncpy', 'wmemcpy', 'wmemmove', 'wcscat', 'wcsncat', 'wcscmp', 'wcscoll',
    'wcsncmp', 'wcsxfrm', 'wmemcmp', 'wcschr', 'wcscspn', 'wcspbrk',
    'wcsrchr', 'wcsspn', 'wcsstr', 'wcstok', 'wmemchr', 'wcslen',
    'wmemset', 'wcsftime', 'btowc', 'wctob', 'mbsinit', 'mbrlen',
    'mbrtowc', 'wcrtomb', 'mbsrtowcs', 'wcsrtombs',
  ],
  'wctype.h': [
    'wint_t', 'wctrans_t', 'wctype_t', 'WEOF',
    'iswalnum', 'iswalpha', 'iswblank', 'iswcntrl', 'iswdigit',
    'iswgraph', 'iswlower', 'iswprint', 'iswpunct', 'iswspace', 'iswupper',
    'iswxdigit', 'iswctype', 'wctype', 'towlower', 'towupper', 'towctrans',
    'wctrans',
  ],
}

/** Identifiers described in Section 7 "Library" of the C11 standard. */
const C11_STDLIB_IDENTIFIERS: Record<string, string[]> = {
  'assert.h': [...(C99_STDLIB_IDENTIFIERS['assert.h'] ?? []), 'static_assert'],
  'complex.h': [
    ...(C99_STDLIB_IDENTIFIERS['complex.h'] ?? []),
    '__STDC_NO_COMPLEX__', 'CMPLX', 'CMPLXF', 'CMPLXL',
  ],
  'ctype.h': C99_STDLIB_IDENTIFIERS['ctype.h'] ?? [],
  'errno.h': [...(C99_STDLIB_IDENTIFIERS['errno.h'] ?? []), '__STDC_WANT_LIB_EXT1__', 'errno_t'],
  'fenv.h': C99_STDLIB_IDENTIFIERS['fenv.h'] ?? [],
  'float.h': [
    ...(C99_STDLIB_IDENTIFIERS['float.h'] ?? []),
    'FLT_HAS_SUBNORM', 'DBL_HAS_SUBNORM', 'LDBL_HAS_SUBNORM',
    'FLT_DECIMAL_DIG', 'DBL_DECIMAL_DIG', 'LDBL_DECIMAL_DIG',
    'FLT_TRUE_MIN', 'DBL_TRUE_MIN', 'LDBL_TRUE_MIN',
  ],
  'inttypes.h': C99_STDLIB_IDENTIFIERS['inttypes.h'] ?? [],
  'iso646.h': C99_STDLIB_IDENTIFIERS['iso646.h'] ?? [],
  'limits.h': C99_STDLIB_IDENTIFIERS['limits.h'] ?? [],
  'locale.h': C99_STDLIB_IDENTIFIERS['locale.h'] ?? [],
  'math.h': C99_STDLIB_IDENTIFIERS['math.h'] ?? [],
  'setjmp.h': C99_STDLIB_IDENTIFIERS['setjmp.h'] ?? [],
  'signal.h': C99_STDLIB_IDENTIFIERS['signal.h'] ?? [],
  'stdalign.h': ['alignas', '__alignas_is_defined'],
  'stdarg.h': C99_STDLIB_IDENTIFIERS['stdarg.h'] ?? [],
  'stdatomic.h': [
    'ATOMIC_BOOL_LOCK_FREE', 'ATOMIC_CHAR_LOCK_FREE',
    'ATOMIC_CHAR16_T_LOCK_FREE', 'ATOMIC_CHAR32_T_LOCK_FREE', 'ATOMIC_WCHAR_T_LOCK_FREE',
    'ATOMIC_SHORT_LOCK_FREE', 'ATOMIC_INT_LOCK_FREE', 'ATOMIC_LONG_LOCK_FREE',
    'ATOMIC_LLONG_LOCK_FREE', 'ATOMIC_POINTER_LOCK_FREE', 'ATOMIC_FLAG_INIT',
    'memory_order', 'atomic_flag', 'memory_order_relaxed', 'memory_order_consume',
    'memory_order_acquire', 'memory_order_release', 'memory_order_acq_rel', 'memory_order_seq_cst',
    'atomic_bool', 'atomic_char', 'atomic_schar', 'atomic_uchar', 'atomic_short', 'atomic_ushort',
    'atomic_int', 'atomic_uint', 'atomic_long', 'atomic_ulong', 'atomic_llong', 'atomic_ullong',
    'atomic_char16_t', 'atomic_char32_t', 'atomic_wchar_t', 'atomic_int_least8_t',
    'atomic_uint_least8_t', 'atomic_int_least16_t', 'atomic_uint_least16_t',
    'atomic_int_least32_t', 'atomic_uint_least32_t', 'atomic_int_least64_t',
    'atomic_uint_least64_t', 'atomic_int_fast8_t', 'atomic_uint_fast8_t',
    'atomic_int_fast16_t', 'atomic_uint_fast16_t', 'atomic_int_fast32_t',
    'atomic_uint_fast32_t', 'atomic_int_fast64_t', 'atomic_uint_fast64_t',
    'atomic_intptr_t', 'atomic_uintptr_t', 'atomic_size_t', 'atomic_ptrdiff_t',
    'atomic_intmax_t', 'atomic_uintmax_t', 'ATOMIC_VAR_INIT', 'type kill_dependency',
    'atomic_thread_fence', 'atomic_signal_fence', 'atomic_is_lock_free',
    'atomic_store', 'atomic_store_explicit', 'atomic_load', 'atomic_load_explicit',
    'atomic_exchange', 'atomic_exchange_explicit', 'atomic_compare_exchange_strong',
    'atomic_compare_exchange_strong_explicit', 'atomic_compare_exchange_weak',
    'atomic_compare_exchange_weak_explicit', 'atomic_fetch_key', 'atomic_fetch_key_explicit',
    'atomic_flag_test_and_set', 'atomic_flag_test_and_set_explicit',
    'atomic_flag_clear', 'atomic_flag_clear_explicit',
  ],
  'stdbool.h': C99_STDLIB_IDENTIFIERS['stdbool.h'] ?? [],
  'stddef.h': [
    ...(C99_STDLIB_IDENTIFIERS['stddef.h'] ?? []),
    'max_align_t', '__STDC_WANT_LIB_EXT1__', 'rsize_t',
  ],
  'stdint.h': [
    ...(C99_STDLIB_IDENTIFIERS['stdint.h'] ?? []),
    '__STDC_WANT_LIB_EXT1__', 'RSIZE_MAX',
  ],
  'stdio.h': [
    ...(C99_STDLIB_IDENTIFIERS['stdio.h'] ?? []),
    '__STDC_WANT_LIB_EXT1__', 'L_tmpnam_s', 'TMP_MAX_S', 'errno_t', 'rsize_t',
    'tmpfile_s', 'tmpnam_s', 'fopen_s', 'freopen_s', 'fprintf_s', 'fscanf_s',
    'printf_s', 'scanf_s', 'snprintf_s', 'sprintf_s', 'sscanf_s', 'vfprintf_s',
    'vfscanf_s', 'vsprintf_s', 'vsscanf_s', 'gets_s',
  ],
  'stdlib.h': [
    ...(C99_STDLIB_IDENTIFIERS['stdlib.h'] ?? []),
    'constraint_handler_t', 'set_constraint_handler_s', 'abort_handler_s',
    'ignore_handler_s', 'getenv_s', 'bsearch_s', 'qsort_s', 'wctomb_s',
    'mbstowcs_s', 'wcstombs_s',
  ],
  'stdnoreturn.h': ['noreturn'],
  'string.h': [
    ...(C99_STDLIB_IDENTIFIERS['string.h'] ?? []),
    'memcpy_s', 'memmoce_s', 'strcpy_s', 'strncpy_s', 'strcat_s',
    'strtok_s', 'memset_s', 'strerror_s', 'strerrorlen_s', 'strnlen_s',
  ],
  'tgmath.h': C99_STDLIB_IDENTIFIERS['tgmath.h'] ?? [],
  'threads.h': [
    'thread_local', 'ONCE_FLAG_INIT', 'TSS_DTOR_ITERATIONS',
    'cnd_t', 'thrd_t', 'tss_t', 'mtx_t', 'tss_dtor_t', 'thrd_start_t',
    'once_flag', 'mtx_plain', 'mtx_recursive', 'mtx_timed', 'thrd_timedout',
    'thrd_success', 'thrd_busy', 'thrd_error', 'thrd_nomem', 'call_once',
    'cnd_broadcast', 'cnd_destroy', 'cnd_init', 'cnd_signal', 'cnd_timedwait',
    'cnd_wait', 'mtx_destroy', 'mtx_init', 'mtx_lock', 'mtx_timedlock',
    'mtx_trylock', 'mtx_unlock', 'thrd_create', 'thrd_current',
    'thrd_detach', 'thrd_equal', 'thrd_exit', 'thrd_join', 'thrd_sleep',
    'thrd_yield', 'tss_create', 'tss_delete', 'tss_get', 'tss_set',
  ],
  'time.h': [...(C99_STDLIB_IDENTIFIERS['time.h'] ?? []), 'asctime_s', 'ctime_s', 'gmtime_s', 'localtime_s'],
  'uchar.h': ['mbstate_t', 'size_t', 'char16_t', 'char32_t', 'mbrtoc16', 'c16rtomb', 'mbrtoc32', 'c32rtomb'],
  'wchar.h': [
    ...(C99_STDLIB_IDENTIFIERS['wchar.h'] ?? []),
    'fwprintf_s', 'fwscanf_s', 'snwprintf_s', 'swprintf_s', 'swscanf_s',
    'vfwprintf_s', 'vfwscanf_s', 'vsnwprintf_s', 'vswprintf_s', 'vswscanf_s',
    'vwprintf_s', 'vwscanf_s', 'wprintf_s', 'wscanf_s', 'wcscpy_s', 'wcsncpy_s',
    'wmemcpy_s', 'wmemmove_s', 'wcscat_s', 'wcsncat_s', 'wcstok_s', 'wcsnlen_s',
    'wcrtomb_s', 'mbsrtowcs_s', 'wcsrtombs_s',
  ],
  'wctype.h': C99_STDLIB_IDENTIFIERS['wctype.h'] ?? [],
}

/** Reserved keywords defined in ISO/IEC 9899:1990 chapter 6.1.1. */
const C90_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do',
  'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if',
  'int', 'long', 'register', 'return', 'short', 'signed',
  'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned',
  'void', 'volatile', 'while',
])

/** Keywords added by C99 section 6.4.1. */
const C99_ADDED_KEYWORDS = new Set([
  'inline', 'restrict', '_Bool', '_Complex', '_Imaginary',
  'bool', 'complex', 'imaginary',
])

/** Keywords added by C11 section 6.4.1. */
const C11_ADDED_KEYWORDS = new Set([
  '_Alignas', '_Alignof', '_Atomic', '_Generic', '_Noreturn',
  '_Static_assert', '_Thread_local',
  'alignas', 'alignof', 'noreturn', 'static_assert', 'thread_local',
])

/** Keywords per standard, built lazily. */
const keywordCache = new Map<string, Set<string>>()

/**
 * Return the standard library identifier table for a standard.
 * @param standard - `c89`, `c99`, or another C standard name.
 * @returns the library identifier table.
 */
function getStdLib(standard: string): Record<string, string[]> {
  if (standard === 'c89') return C90_STDLIB_IDENTIFIERS
  if (standard === 'c99') return C99_STDLIB_IDENTIFIERS
  return C11_STDLIB_IDENTIFIERS
}

/**
 * Whether an identifier belongs to the C standard library.
 * @param id - identifier spelling.
 * @param standard - C standard name.
 * @returns true when the identifier appears in the library table.
 */
function isStdLibId(id: string, standard = 'c99'): boolean {
  for (const list of Object.values(getStdLib(standard))) {
    if (list.includes(id)) return true
  }
  return false
}

/**
 * Whether a keyword is reserved in the given C standard.
 * @param keyword - identifier spelling.
 * @param standard - C standard name.
 * @returns true when reserved.
 */
function isKeyword(keyword: string, standard = 'c99'): boolean {
  let keywords = keywordCache.get(standard)
  if (!keywords) {
    keywords = new Set(C90_KEYWORDS)
    if (standard === 'c99') {
      for (const item of C99_ADDED_KEYWORDS) keywords.add(item)
    } else if (standard !== 'c89') {
      for (const item of C99_ADDED_KEYWORDS) keywords.add(item)
      for (const item of C11_ADDED_KEYWORDS) keywords.add(item)
    }
    keywordCache.set(standard, keywords)
  }
  return keywords.has(keyword)
}

/** Cppcheck functions that may set `errno`; concatenated entries match Python's tuple literals. */
const ERRNO_SETTING_FUNCTIONS = new Set([
  'ftell', 'fgetpos', 'fsetpos', 'fgetwc', 'fputwcstrtoimax', 'strtoumax',
  'strtol', 'strtoul', 'strtoll', 'strtoull', 'strtof', 'strtod',
  'strtoldwcstoimax', 'wcstoumax', 'wcstol', 'wcstoul', 'wcstoll', 'wcstoull',
  'wcstof', 'wcstod', 'wcstoldwcrtomb', 'wcsrtombs', 'mbrtowc',
])

/**
 * Whether a function name is in the errno-setting function list.
 * @param functionName - function name.
 * @returns true when the function can set errno.
 */
function is_errno_setting_function(functionName: string | null | undefined): boolean {
  return Boolean(functionName && ERRNO_SETTING_FUNCTIONS.has(functionName))
}

/** Bit widths of the configured platform types. */
const typeBits: Record<'CHAR' | 'SHORT' | 'INT' | 'LONG' | 'LONG_LONG' | 'POINTER', number> = {
  CHAR: 0,
  SHORT: 0,
  INT: 0,
  LONG: 0,
  LONG_LONG: 0,
  POINTER: 0,
}

/** Shared helper for argument map iteration. */
function argumentEntries(func: FunctionLike): Array<[number, VariableLike]> {
  if (func.argument instanceof Map) {
    return [...func.argument.entries()]
  }
  return Object.entries(func.argument).map(([key, value]) => [Number(key), value])
}

/** Look up one function argument by its one-based argument number. */
function getArgument(func: FunctionLike, number: number): VariableLike | null {
  if (func.argument instanceof Map) return func.argument.get(number) ?? null
  return func.argument[number] ?? null
}

/**
 * Return whether an expression is a cast.
 * @param expr - expression token.
 * @returns true for a C-style cast expression.
 */
function isCast(expr: MaybeToken): boolean {
  if (!expr || expr.str !== '(' || !expr.astOperand1 || expr.astOperand2) return false
  if (simpleMatch(expr, '( )')) return false
  return true
}

/**
 * Return the tokens converted by a cast or assignment.
 * @param token - cast or assignment token.
 * @returns the destination and source type tokens, or null.
 */
function get_type_conversion_to_from(token: TokenLike): [MaybeToken, MaybeToken] | null {
  const get_vartok = (initial: MaybeToken): MaybeToken => {
    let expr = initial
    while (expr) {
      if (isCast(expr)) {
        expr = expr.astOperand2 === null || expr.astOperand2 === undefined ? expr.astOperand1 : expr.astOperand2
      } else if (expr.str === '.' || expr.str === '::') {
        expr = expr.astOperand2
      } else if (expr.str === '[') {
        expr = expr.astOperand1
      } else {
        break
      }
    }
    return expr && expr.variable ? expr : null
  }

  if (isCast(token)) {
    const vartok = get_vartok(token)
    if (vartok && vartok.variable) {
      return [token.next, vartok.variable.typeStartToken]
    }
  } else if (token.str === '=') {
    const lhs = get_vartok(token.astOperand1)
    const rhs = get_vartok(token.astOperand2)
    if (lhs && rhs && lhs.variable && rhs.variable) {
      return [lhs.variable.typeStartToken, rhs.variable.typeStartToken]
    }
  }
  return null
}

/**
 * Whether an expression is a composite expression per MISRA C 2012 section 8.10.3.
 * @param expr - expression token.
 * @param compositeOperator - whether an enclosing operator was already seen.
 * @returns true when composite.
 */
function is_composite_expr(expr: MaybeToken, compositeOperator = false): boolean {
  if (!expr) return false

  if (!compositeOperator) {
    if (expr.str === '?' && simpleMatch(expr.astOperand2, ':')) {
      const colon = expr.astOperand2
      if (!colon) return false
      return is_composite_expr(colon.astOperand1, true) || is_composite_expr(colon.astOperand2, true)
    }
    if (['+', '-', '*', '/', '%', '&', '|', '^', '>>', '<<', '?', ':', '~'].includes(expr.str)) {
      return is_composite_expr(expr.astOperand1, true) || is_composite_expr(expr.astOperand2, true)
    }
    return false
  }

  if (expr.isNumber) return false
  if (expr.astOperand1 || expr.astOperand2) {
    return is_composite_expr(expr.astOperand1, true) || is_composite_expr(expr.astOperand2, true)
  }
  return true
}

/**
 * Return the essential type category of an expression.
 * @param expr - expression token.
 * @returns the category string, or null when unknown.
 */
function getEssentialTypeCategory(expr: MaybeToken): string | null {
  if (!expr) return null
  if (expr.str === ',') return getEssentialTypeCategory(expr.astOperand2)
  if (['<', '<=', '==', '!=', '>=', '>', '&&', '||', '!'].includes(expr.str)) return 'bool'
  if (expr.str === '<<' || expr.str === '>>') return getEssentialTypeCategory(expr.astOperand1)
  if (expr.str.length === 1 && '+-*/%&|^'.includes(expr.str)) {
    const e1 = getEssentialTypeCategory(expr.astOperand1)
    const e2 = getEssentialTypeCategory(expr.astOperand2)
    if (e1 && e2 && e1 === e2) return e1
    if (expr.valueType) return expr.valueType.sign ?? null
  }
  if (expr.valueType && expr.valueType.typeScope && expr.valueType.typeScope.className) {
    return 'enum<' + expr.valueType.typeScope.className + '>'
  }
  let vartok: MaybeToken = expr
  while (vartok) {
    if (simpleMatch(vartok, '[') || (vartok.str === '*' && (vartok.astOperand2 === null || vartok.astOperand2 === undefined))) {
      vartok = vartok.astOperand1
    } else if (simpleMatch(vartok, '.')) {
      vartok = vartok.astOperand2
    } else {
      break
    }
  }
  if (vartok && vartok.variable) {
    let typeToken = vartok.variable.typeStartToken
    while (typeToken && typeToken.isName) {
      if (typeToken.str === 'char' && !typeToken.isSigned && !typeToken.isUnsigned) return 'char'
      if (typeToken.valueType) {
        if (typeToken.valueType.type === 'bool') return typeToken.valueType.type
        if (['float', 'double', 'long double'].includes(typeToken.valueType.type ?? '')) return 'float'
        if (typeToken.valueType.sign) return typeToken.valueType.sign
      }
      typeToken = typeToken.next
    }
  }
  if (expr.str[0] === "'" && expr.str[expr.str.length - 1] === "'") {
    if (expr.str.length === 3 || (expr.str.length === 4 && expr.str[1] === '\\')) return 'char'
    return expr.valueType?.sign ?? null
  }
  if (expr.isCast && expr.str === '(') {
    let castTok = expr.next
    while (castTok && (castTok.isName || castTok.str === '*')) {
      if (castTok.str === 'char' && !castTok.isSigned && !castTok.isUnsigned) return 'char'
      castTok = castTok.next
    }
  }
  if (expr.valueType) return expr.valueType.sign ?? null
  return null
}

/**
 * Return the essential type categories of both operands.
 * @param operand1 - first operand.
 * @param operand2 - second operand.
 * @returns the pair of categories.
 */
function getEssentialCategorylist(operand1: MaybeToken, operand2: MaybeToken): [string | null, string | null] {
  if (!operand1 || !operand2) return [null, null]
  if (operand1.str === '++' || operand1.str === '--' || operand2.str === '++' || operand2.str === '--') {
    return [null, null]
  }
  if ((operand1.valueType && operand1.valueType.pointer) || (operand2.valueType && operand2.valueType.pointer)) {
    return [null, null]
  }
  const e1 = getEssentialTypeCategory(operand1)
  const e2 = getEssentialTypeCategory(operand2)
  return [e1, e2]
}

/**
 * Return the smallest essential type that can represent an integer value.
 * @param value - integer value, or null when unknown.
 * @param is_signed - whether the value is signed.
 * @returns the essential type spelling, or null.
 */
function get_essential_type_from_value(value: number | null | undefined, is_signed: boolean): string | null {
  if (value === null || value === undefined) return null
  for (const t of ['char', 'short', 'int', 'long', 'long long']) {
    const bits = bitsOfEssentialType(t)
    if (bits >= 64) continue
    let rangeMin: number
    let rangeMax: number
    if (is_signed) {
      rangeMin = -(2 ** (bits - 1))
      rangeMax = (2 ** (bits - 1)) - 1
    } else {
      rangeMin = 0
      rangeMax = (2 ** bits) - 1
    }
    const sign = is_signed ? 'signed' : 'unsigned'
    if (is_signed && value < 0 && value >= rangeMin) return `${sign} ${t}`
    if (value >= 0 && value <= rangeMax) return `${sign} ${t}`
  }
  return null
}

/**
 * Return the essential type spelling of an expression.
 * @param expr - expression token.
 * @returns the essential type, or null when unknown.
 */
function getEssentialType(expr: MaybeToken): string | null {
  if (!expr) return null

  if (expr.str[0] === "'" && expr.str[expr.str.length - 1] === "'") {
    if (expr.str.length === 3 || (expr.str.length === 4 && expr.str[1] === '\\')) return 'char'
    return `${pyStr(expr.valueType?.sign)} ${pyStr(expr.valueType?.type)}`
  }

  if (expr.variable || isCast(expr)) {
    let typeToken = expr.variable ? expr.variable.typeStartToken : expr.next
    while (typeToken && typeToken.isName) {
      if (typeToken.str === 'char' && !typeToken.isSigned && !typeToken.isUnsigned) return 'char'
      typeToken = typeToken.next
    }
    if (expr.valueType) {
      if (expr.valueType.type === 'bool') return 'bool'
      if (expr.valueType.isFloat()) return expr.valueType.type ?? null
      if (expr.valueType.isIntegral()) {
        if ((expr.valueType.sign === null || expr.valueType.sign === undefined) && expr.valueType.type === 'char') {
          return 'char'
        }
        return `${pyStr(expr.valueType.sign)} ${pyStr(expr.valueType.type)}`
      }
    }
  } else if (expr.isNumber) {
    if (expr.valueType) {
      if (expr.valueType.type === 'bool') return 'bool'
      if (expr.valueType.isFloat()) return expr.valueType.type ?? null
      if (expr.valueType.isIntegral()) {
        if (expr.valueType.type !== 'int') {
          return `${pyStr(expr.valueType.sign)} ${pyStr(expr.valueType.type)}`
        }
        return get_essential_type_from_value(expr.getKnownIntValue(), expr.valueType.sign === 'signed')
      }
    }
  } else if (['<', '<=', '>=', '>', '==', '!=', '&&', '||', '!'].includes(expr.str)) {
    return 'bool'
  } else if (expr.astOperand1 && expr.astOperand2 &&
    ['+', '-', '*', '/', '%', '&', '|', '^', '>>', '<<', '?', ':'].includes(expr.str)) {
    if (expr.astOperand1.valueType && expr.astOperand1.valueType.pointer > 0) return null
    if (expr.astOperand2.valueType && expr.astOperand2.valueType.pointer > 0) return null
    const e1 = getEssentialType(expr.astOperand1)
    const e2 = getEssentialType(expr.astOperand2)
    if (e1 === null || e2 === null) return null
    if (is_constant_integer_expression(expr)) {
      const sign1 = e1.split(' ')[0] ?? ''
      const sign2 = e2.split(' ')[0] ?? ''
      if (sign1 === sign2 && (sign1 === 'signed' || sign1 === 'unsigned')) {
        const e = get_essential_type_from_value(expr.getKnownIntValue(), sign1 === 'signed')
        if (e) return e
      }
    }
    if (bitsOfEssentialType(e2) >= bitsOfEssentialType(e1)) return e2
    return e1
  } else if (expr.str === '~') {
    return getEssentialType(expr.astOperand1)
  }

  return null
}

/**
 * Return the bit width of an essential type spelling.
 * @param ty - essential type spelling.
 * @returns the bit width, or 0 when unknown.
 */
function bitsOfEssentialType(ty: string | null | undefined): number {
  if (!ty) return 0
  const last_type = ty.split(' ').slice(-1)[0] ?? ''
  if (last_type === 'Boolean') return 1
  if (last_type === 'char') return typeBits.CHAR
  if (last_type === 'short') return typeBits.SHORT
  if (last_type === 'int') return typeBits.INT
  if (ty.endsWith('long long')) return typeBits.LONG_LONG
  if (last_type === 'long') return typeBits.LONG
  for (const sty of STDINT_TYPES) {
    if (ty === sty) return Number(sty.replace(/[^0-9]/g, ''))
  }
  return 0
}

/**
 * Return the function pointer type spelling starting at a token.
 * @param tok - first type token.
 * @returns the type spelling, or null when not a function pointer type.
 */
function get_function_pointer_type(tok: MaybeToken): string | null {
  let ret = ''
  let current = tok
  while (current && (current.isName || current.str === '*')) {
    ret += ' ' + current.str
    current = current.next
  }
  if (!current || current.str !== '(') return null
  current = current.link
  if (!simpleMatch(current, ') (')) return null
  ret += '('
  current = current?.next?.next ?? null
  while (current && current.str !== '(' && current.str !== ')') {
    if (current.varId === null || current.varId === undefined) ret += ' ' + current.str
    current = current.next
  }
  if (!current || current.str !== ')') return null
  return ret.slice(1) + ')'
}

/**
 * Whether an expression is a constant integer expression.
 * @param expr - expression token.
 * @returns true when composed only of integer constants and arithmetic operators.
 */
function is_constant_integer_expression(expr: MaybeToken): boolean {
  if (!expr) return false
  if (expr.isInt) return true
  if (!expr.isArithmeticalOp) return false
  if (expr.astOperand1 && !is_constant_integer_expression(expr.astOperand1)) return false
  if (expr.astOperand2 && !is_constant_integer_expression(expr.astOperand2)) return false
  return true
}

/**
 * Whether a token starts a function call expression.
 * @param expr - candidate call parenthesis token.
 * @param std - C standard name.
 * @returns true when the expression is a function call.
 */
function isFunctionCall(expr: MaybeToken, std = 'c99'): boolean {
  if (!expr) return false
  if (expr.str !== '(' || !expr.astOperand1) return false
  if (expr.astOperand1 !== expr.previous) return false
  if (isKeyword(expr.astOperand1.str, std)) return false
  return true
}

/**
 * Whether a variable has external linkage.
 * @param variable - variable metadata.
 * @returns true for non-static globals.
 */
function hasExternalLinkage(variable: VariableLike): boolean {
  return variable.isGlobal && !variable.isStatic
}

/**
 * Count side effects in an expression.
 * @param expr - expression token.
 * @returns number of side-effecting operators.
 */
function countSideEffects(expr: MaybeToken): number {
  if (!expr || expr.str === ',' || expr.str === ';') return 0
  let ret = 0
  if (expr.str === '++' || expr.str === '--' || expr.str === '=') ret = 1
  return ret + countSideEffects(expr.astOperand1) + countSideEffects(expr.astOperand2)
}

/**
 * Return the three clauses of a `for` loop.
 * @param forToken - `for` token.
 * @returns `[init, condition, increment]`, or null when not a well-formed `for` loop.
 */
function getForLoopExpressions(forToken: MaybeToken): [MaybeToken, MaybeToken, MaybeToken] | null {
  if (!forToken || forToken.str !== 'for') return null
  const lpar = forToken.next
  if (!lpar || lpar.str !== '(') return null
  if (!lpar.astOperand2 || lpar.astOperand2.str !== ';') return null
  if (!lpar.astOperand2.astOperand2 || lpar.astOperand2.astOperand2.str !== ';') return null
  return [
    lpar.astOperand2.astOperand1,
    lpar.astOperand2.astOperand2.astOperand1,
    lpar.astOperand2.astOperand2.astOperand2,
  ]
}

/**
 * Find the scope belonging to a function.
 * @param cfg - configuration.
 * @param func - function metadata.
 * @returns the matching scope, or null.
 */
function get_function_scope(cfg: ConfigurationLike, func: FunctionLike | null | undefined): ScopeLike | null {
  if (func) {
    for (const scope of cfg.scopes) {
      if (scope.function === func) return scope
    }
  }
  return null
}

/**
 * Whether a variable is modified between two tokens.
 * @param start_token - first token of the range.
 * @param end_token - exclusive end token.
 * @param variable - variable to look for.
 * @returns true when an assignment targets the variable.
 */
function is_variable_changed(start_token: MaybeToken, end_token: MaybeToken, variable: VariableLike): boolean {
  let tok = start_token
  while (tok && tok !== end_token) {
    if (tok.isAssignmentOp) {
      let vartok = tok.astOperand1
      while (vartok && vartok.astOperand1) vartok = vartok.astOperand1
      if (vartok && vartok.variable === variable) return true
    }
    tok = tok.next
  }
  return false
}

/**
 * Return loop counter variables defined and modified by a `for` statement.
 * @param forToken - `for` token.
 * @param cfg - configuration.
 * @returns the initialized counters and exit-clause modified variables.
 */
function getForLoopCounterVariables(
  forToken: MaybeToken,
  cfg: ConfigurationLike,
): [Set<VariableLike>, Set<VariableLike>] | null {
  if (!forToken || forToken.str !== 'for') return null
  const tn = forToken.next
  if (!tn || tn.str !== '(') return null
  const vars_defined = new Set<VariableLike>()
  const vars_initialized = new Set<VariableLike>()
  const vars_exit = new Set<VariableLike>()
  const vars_modified = new Set<VariableLike>()
  let cur_clause = 1
  const te = tn.link
  let cur: MaybeToken = tn
  while (cur && cur !== te) {
    if (cur.variable) {
      if (cur_clause === 1 && cur.variable.nameToken === cur) {
        vars_defined.add(cur.variable)
      } else if (cur_clause === 2) {
        vars_exit.add(cur.variable)
      } else if (cur_clause === 3) {
        if (cur.next && countSideEffectsRecursive(cur.next) > 0) {
          vars_modified.add(cur.variable)
        } else if (cur.previous && (cur.previous.str === '++' || cur.previous.str === '--')) {
          const tn_ast = cur.astParent
          if (tn_ast && tn_ast === cur.previous) {
            vars_modified.add(cur.variable)
          } else if (tn_ast && tn_ast.str === '.' && tn_ast.astOperand2 && tn_ast.astOperand2.variable) {
            vars_modified.add(tn_ast.astOperand2.variable)
          }
        }
      }
    }
    if (cur_clause === 1 && cur.isAssignmentOp) {
      let var_token = cur.astOperand1
      while (var_token && var_token.str === '.') {
        var_token = var_token.astOperand2
      }
      if (var_token && var_token.variable) vars_initialized.add(var_token.variable)
    }
    if (cur_clause === 1 && cur.isName && cur.next?.str === '(') {
      const function_args_in_init = getArguments(cur.next)
      const function_scope = get_function_scope(cfg, cur.function)
      for (let arg_nr = 0; arg_nr < function_args_in_init.length; arg_nr += 1) {
        const init_arg = function_args_in_init[arg_nr]
        if (!init_arg || !init_arg.isUnaryOp('&')) continue
        let var_token = init_arg.astOperand1
        while (var_token && var_token.str === '.') {
          var_token = var_token.astOperand2
        }
        if (!var_token || !var_token.variable) continue
        let changed = false
        if (function_scope === null) {
          changed = true
        } else if (!cur.function) {
          changed = true
        } else {
          const function_body_start = function_scope.bodyStart
          const function_body_end = function_scope.bodyEnd
          const args = getArgument(cur.function, arg_nr + 1)
          if (args && is_variable_changed(function_body_start, function_body_end, args)) {
            changed = true
          }
        }
        if (changed) vars_initialized.add(var_token.variable)
      }
    }
    if (cur.str === ';') cur_clause += 1
    cur = cur.next
  }
  const first = new Set<VariableLike>([...vars_defined, ...vars_initialized])
  const exitModified = new Set<VariableLike>()
  for (const item of vars_exit) {
    if (vars_modified.has(item)) exitModified.add(item)
  }
  return [first, exitModified]
}

/**
 * Collect tokens that look like loop counters in a condition expression.
 * @param cond - condition token.
 * @returns counter candidate tokens.
 */
function findCounterTokens(cond: MaybeToken): TokenLike[] {
  if (!cond) return []
  if (cond.str === '&&' || cond.str === '||') {
    const c = findCounterTokens(cond.astOperand1)
    c.push(...findCounterTokens(cond.astOperand2))
    return c
  }
  const ret: TokenLike[] = []
  if ((cond.isArithmeticalOp && cond.astOperand1 && cond.astOperand2) ||
    (cond.isComparisonOp && cond.astOperand1 && cond.astOperand2)) {
    if (cond.astOperand1.isName) ret.push(cond.astOperand1)
    if (cond.astOperand2.isName) ret.push(cond.astOperand2)
    if (cond.astOperand1.isOp) ret.push(...findCounterTokens(cond.astOperand1))
    if (cond.astOperand2.isOp) ret.push(...findCounterTokens(cond.astOperand2))
  }
  return ret
}

/**
 * Whether a `while` loop modifies a floating-point loop counter.
 * @param whileToken - `while` token.
 * @returns true when a float counter is incremented or assigned.
 */
function isFloatCounterInWhileLoop(whileToken: TokenLike): boolean {
  if (!simpleMatch(whileToken, 'while (')) return false
  const lpar = whileToken.next
  if (!lpar) return false
  const rpar = lpar.link
  const counterTokens = findCounterTokens(lpar.astOperand2)
  const tok_varid = counterTokens.filter(tok => tok.varId).map(tok => tok.varId)
  let whileBodyStart: MaybeToken = null
  if (simpleMatch(rpar, ') {')) {
    whileBodyStart = rpar?.next ?? null
  } else if (simpleMatch(whileToken.previous, '} while') &&
    simpleMatch(whileToken.previous?.link?.previous ?? null, 'do {')) {
    whileBodyStart = whileToken.previous?.link ?? null
  } else {
    return false
  }
  let token: MaybeToken = whileBodyStart
  while (token && token !== whileBodyStart?.link) {
    token = token.next
    if (!token || !token.varId) continue
    if (!tok_varid.includes(token.varId)) continue
    if (!token.astParent || !token.valueType || !token.valueType.isFloat()) continue
    let parent: MaybeToken = token.astParent
    if (parent.str === '++' || parent.str === '--') return true
    while (parent) {
      if (parent.isAssignmentOp && parent.str !== '=' && parent.astOperand1 === token) return true
      if (parent.str === '=' && parent.astOperand1?.str === token.str && parent.astOperand1 !== token) return true
      parent = parent.astParent
    }
  }
  return false
}

/**
 * Count side effects recursively, treating initializer braces specially.
 * @param expr - expression token.
 * @returns number of side-effecting operators.
 */
function countSideEffectsRecursive(expr: MaybeToken): number {
  if (!expr || expr.str === ';') return 0
  if (expr.str === '=' && expr.astOperand1 && expr.astOperand1.str === '[') {
    const prev = expr.astOperand1.previous
    if (prev && prev.str === '{') {
      return countSideEffectsRecursive(expr.astOperand2)
    }
  }
  if (expr.str === '=' && expr.astOperand1 && expr.astOperand1.str === '.') {
    let e: MaybeToken = expr.astOperand1
    while (e && e.str === '.' && e.astOperand2) e = e.astOperand1
    if (e && e.str === '.') return 0
  }
  if (expr.isAssignmentOp || expr.str === '++' || expr.str === '--') return 1
  return countSideEffectsRecursive(expr.astOperand1) + countSideEffectsRecursive(expr.astOperand2)
}

/**
 * Whether an expression is a boolean expression.
 * @param expr - expression token.
 * @returns true when the expression has boolean semantics.
 */
function isBoolExpression(expr: MaybeToken): boolean {
  if (!expr) return false
  if (expr.valueType && (expr.valueType.type === 'bool' || expr.valueType.bits === 1)) return true
  return ['!', '==', '!=', '<', '<=', '>', '>=', '&&', '||', '0', '1', 'true', 'false'].includes(expr.str)
}

/**
 * Whether a token is an enumeration constant.
 * @param expr - expression token.
 * @returns true for a known single-value enum constant.
 */
function isEnumConstant(expr: MaybeToken): boolean {
  if (!expr || !expr.values) return false
  const values = expr.values
  return values.length === 1 && values[0]?.valueKind === 'known'
}

/**
 * Whether an expression is a constant expression.
 * @param expr - expression token.
 * @returns true when constant.
 */
function isConstantExpression(expr: TokenLike): boolean {
  if (expr.isNumber) return true
  if (expr.isName && !isEnumConstant(expr)) return false
  if (simpleMatch(expr.previous, 'sizeof (')) return true
  if (expr.astOperand1 && !isConstantExpression(expr.astOperand1)) return false
  if (expr.astOperand2 && !isConstantExpression(expr.astOperand2)) return false
  return true
}

/**
 * Whether an expression contains an unknown constant name.
 * @param expr - expression token.
 * @returns true when an unresolved constant name appears.
 */
function isUnknownConstantExpression(expr: TokenLike): boolean {
  if (expr.isName && !isEnumConstant(expr) && !expr.variable) return true
  if (expr.astOperand1 && isUnknownConstantExpression(expr.astOperand1)) return true
  if (expr.astOperand2 && isUnknownConstantExpression(expr.astOperand2)) return true
  return false
}

/**
 * Return the operator precedence used by rule 12.1.
 * @param expr - expression token.
 * @returns precedence value.
 */
function getPrecedence(expr: MaybeToken): number {
  if (!expr) return 16
  if (!expr.astOperand1 || !expr.astOperand2) return 16
  if (expr.str === '*' || expr.str === '/' || expr.str === '%') return 12
  if (expr.str === '+' || expr.str === '-') return 11
  if (expr.str === '<<' || expr.str === '>>') return 10
  if (['<', '>', '<=', '>='].includes(expr.str)) return 9
  if (expr.str === '==' || expr.str === '!=') return 8
  if (expr.str === '&') return 7
  if (expr.str === '^') return 6
  if (expr.str === '|') return 5
  if (expr.str === '&&') return 4
  if (expr.str === '||') return 3
  if (expr.str === '?' || expr.str === ':') return 2
  if (expr.isAssignmentOp) return 1
  if (expr.str === ',') return 0
  return -1
}

/**
 * Find a matching bracket in the raw token stream.
 * @param token - opening or closing bracket token.
 * @returns the matching bracket token, or null.
 */
function findRawLink(token: MaybeToken): MaybeToken {
  if (!token) return null
  let tok1: string
  let tok2: string
  let forward: boolean
  if (token.str === '{' || token.str === '(' || token.str === '[') {
    tok1 = token.str
    const index = '{(['.indexOf(token.str)
    tok2 = '})]'[index] ?? ''
    forward = true
  } else if (token.str === '}' || token.str === ')' || token.str === ']') {
    tok1 = token.str
    const index = '})]'.indexOf(token.str)
    tok2 = '{(['[index] ?? ''
    forward = false
  } else {
    return null
  }
  let indent = 0
  let current: MaybeToken = token
  while (current) {
    if (current.str === tok1) indent += 1
    else if (current.str === tok2) {
      if (indent <= 1) return current
      indent -= 1
    }
    current = forward ? current.next : current.previous
  }
  return null
}

/**
 * Whether two tokens are connected without intervening parentheses.
 * @param tok1 - start token.
 * @param tok2 - end token.
 * @returns true when tok2 is reachable without parentheses.
 */
function numberOfParentheses(tok1: MaybeToken, tok2: MaybeToken): boolean {
  let current = tok1
  while (current && current !== tok2) {
    if (current.str === '(' || current.str === ')') return false
    current = current.next
  }
  return current === tok2
}

/**
 * Find the label targeted by a `goto`.
 * @param gotoToken - `goto` token.
 * @returns the label token, or null.
 */
function findGotoLabel(gotoToken: TokenLike): MaybeToken {
  const next = gotoToken.next
  if (!next) return null
  const label = next.str
  let tok = next.next
  while (tok) {
    if (tok.str === '}' && tok.scope?.type === 'Function') break
    if (tok.str === label && tok.next?.str === ':') return tok
    tok = tok.next
  }
  return null
}

/**
 * Find an include directive for a header.
 * @param directives - configuration directives.
 * @param header - header spelling including angle brackets.
 * @returns the matching directive, or null.
 */
function findInclude(directives: DirectiveLike[], header: string): DirectiveLike | null {
  for (const directive of directives) {
    if (directive.str === '#include ' + header) return directive
  }
  return null
}

/**
 * Collect function call argument tokens recursively.
 * @param tok - argument AST root.
 * @param argumentsList - accumulator.
 */
function getArgumentsRecursive(tok: MaybeToken, argumentsList: TokenLike[]): void {
  if (!tok) return
  if (tok.str === ',') {
    getArgumentsRecursive(tok.astOperand1, argumentsList)
    getArgumentsRecursive(tok.astOperand2, argumentsList)
  } else {
    argumentsList.push(tok)
  }
}

/**
 * Return the argument tokens of a call parenthesis token.
 * @param ftok - call parenthesis token.
 * @returns argument tokens.
 */
function getArguments(ftok: MaybeToken): TokenLike[] {
  const argumentsList: TokenLike[] = []
  if (!ftok) return argumentsList
  getArgumentsRecursive(ftok.astOperand2, argumentsList)
  return argumentsList
}

/**
 * Whether a string is a valid hex escape sequence.
 * @param symbols - escape sequence without the leading backslash.
 * @returns true when valid.
 */
function isHexEscapeSequence(symbols: string): boolean {
  if (symbols.length < 3 || symbols.slice(0, 2) !== '\\x') return false
  for (let i = 2; i < symbols.length; i += 1) {
    if (!'0123456789abcdefABCDEF'.includes(symbols[i] ?? '')) return false
  }
  return true
}

/**
 * Whether a string is a valid octal escape sequence.
 * @param symbols - escape sequence.
 * @returns true when valid.
 */
function isOctalEscapeSequence(symbols: string): boolean {
  if (symbols.length < 2 || symbols.length > 4 || symbols[0] !== '\\') return false
  for (let i = 1; i < symbols.length; i += 1) {
    if (!'01234567'.includes(symbols[i] ?? '')) return false
  }
  return true
}

/**
 * Whether a string is a valid simple escape sequence.
 * @param symbols - escape sequence.
 * @returns true when valid.
 */
function isSimpleEscapeSequence(symbols: string): boolean {
  if (symbols.length !== 2 || symbols[0] !== '\\') return false
  return ["'", '"', '?', '\\', 'a', 'b', 'f', 'n', 'r', 't', 'v'].includes(symbols[1] ?? '')
}

/**
 * Whether a token is a ternary operator.
 * @param token - candidate token.
 * @returns true for `? :`.
 */
function isTernaryOperator(token: MaybeToken): boolean {
  if (!token) return false
  if (!token.astOperand2) return false
  return token.str === '?' && token.astOperand2.str === ':'
}

/**
 * Return ternary operands recursively, including nested ones.
 * @param token - ternary token.
 * @returns operand tokens.
 */
function getTernaryOperandsRecursive(token: MaybeToken): TokenLike[] {
  if (!isTernaryOperator(token) || !token || !token.astOperand2) return []
  const result: TokenLike[] = []
  const first = token.astOperand2.astOperand1
  const second = token.astOperand2.astOperand2
  result.push(...getTernaryOperandsRecursive(first))
  if (first && !isTernaryOperator(first)) result.push(first)
  result.push(...getTernaryOperandsRecursive(second))
  if (second && !isTernaryOperator(second)) result.push(second)
  return result
}

/**
 * Whether a string contains an octal or hexadecimal escape sequence.
 * @param symbols - string literal body.
 * @returns true when a numeric escape is present.
 */
function hasNumericEscapeSequence(symbols: string): boolean {
  if (!symbols.includes('\\')) return false
  for (let i = 0; i + 1 < symbols.length; i += 2) {
    const c = symbols[i] ?? ''
    const cn = symbols[i + 1] ?? ''
    if (c === '\\' && (cn === 'x' || '01234567'.includes(cn))) return true
  }
  return false
}

/**
 * Whether a closing brace ends a non-returning block.
 * @param tok - candidate closing brace.
 * @returns true when the block cannot fall through.
 */
function isNoReturnScope(tok: MaybeToken): boolean {
  if (!tok || tok.str !== '}') return false
  if (!tok.previous || tok.previous.str !== ';') return false
  if (simpleMatch(tok.previous.previous, 'break ;')) return true
  let prev = tok.previous.previous
  while (prev && prev.str !== ';' && prev.str !== '{' && prev.str !== '}') {
    if (prev.str === ']' || prev.str === ')') prev = prev.link
    if (!prev) return false
    prev = prev.previous
  }
  if (prev && prev.next && (prev.next.str === 'throw' || prev.next.str === 'return')) return true
  return false
}

/**
 * Return the token a value is assigned to.
 * @param vartok - value token.
 * @returns the assignment target token, or null.
 */
function getAssignedVariableToken(vartok: MaybeToken): MaybeToken {
  if (!vartok) return null
  let parent = vartok.astParent
  while (parent && parent.isArithmeticalOp) parent = parent.astParent
  if (parent && parent.isAssignmentOp) return parent.astOperand1
  return null
}

/**
 * Return the function whose return value uses a token.
 * @param valueToken - value token.
 * @returns the function metadata, or null.
 */
function getFunctionUsingReturnValue(valueToken: MaybeToken): FunctionLike | null {
  if (!valueToken) return null
  if (!valueToken.astParent) return null
  const operator = valueToken.astParent
  if (operator.str === 'return') return operator.scope?.function ?? null
  if (operator.isArithmeticalOp) return getFunctionUsingReturnValue(operator)
  return null
}

/**
 * Whether a token is preceded by a specific sequence of token spellings.
 * @param token - token to inspect.
 * @param sequence - expected preceding spellings.
 * @returns true when the sequence matches.
 */
function tokenFollowsSequence(token: MaybeToken, sequence: readonly string[]): boolean {
  if (!token) return false
  let current: TokenLike = token
  for (const expected of [...sequence].reverse()) {
    const prev: MaybeToken = current.previous
    if (!prev) return false
    if (prev.str !== expected) return false
    current = prev
  }
  return true
}

/**
 * Return the function name and arguments for a call token.
 * Mirrors cppcheckdata.get_function_call_name_args.
 * @param token - call name token.
 * @returns the qualified name and argument tokens, or `[null, null]`.
 */
function getFunctionCallNameArgs(token: MaybeToken): [string | null, TokenLike[] | null] {
  if (!token) return [null, null]
  if (!token.isName || !token.scope?.isExecutable) return [null, null]
  if (!simpleMatch(token.next, '(')) return [null, null]
  let name: string
  if (token.function) {
    let nametok = token.function.token ?? token.function.tokenDef
    if (!nametok) return [null, null]
    if (token === token.function.token || token === token.function.tokenDef) return [null, null]
    name = nametok.str
    while (nametok.previous?.previous && nametok.previous.str === '::' && nametok.previous.previous.isName) {
      name = nametok.previous.previous.str + '::' + name
      nametok = nametok.previous.previous
    }
    let scope = token.function.nestedIn
    while (scope) {
      if (scope.className) name = scope.className + '::' + name
      scope = scope.nestedIn
    }
  } else {
    let nametok: TokenLike = token
    name = nametok.str
    while (nametok.previous?.previous && nametok.previous.str === '::' && nametok.previous.previous.isName) {
      name = nametok.previous.previous.str + '::' + name
      nametok = nametok.previous.previous
    }
  }
  return [name, getArguments(token.next)]
}

/** Parsed `#define` directive details. */
class Define {
  name = ''
  args: string[] = []
  expansionList = ''

  /**
   * Parse a preprocessor define directive.
   * @param directive - directive record.
   */
  constructor(directive: { str: string }) {
    const res = /^#define ([A-Za-z0-9_]+)\(([A-Za-z0-9_, ]+)\)[ ]+(.*)/.exec(directive.str)
    if (res) {
      this.name = res[1] ?? ''
      this.args = (res[2] ?? '').trim().split(',')
      this.expansionList = res[3] ?? ''
    } else {
      const plain = /^#define ([A-Za-z0-9_]+)[ ]+(.*)/.exec(directive.str)
      if (plain) {
        this.name = plain[1] ?? ''
        this.expansionList = plain[2] ?? ''
      }
    }
  }
}

/** MISRA rule numbers implemented by this addon, in source order. */
const ADDON_RULES = [
  '1.2', '1.4', '2.2', '2.3', '2.4', '2.5', '2.7', '3.1', '4.1', '4.2', '5.1', '5.2', '5.4', '5.5',
  '5.6', '5.7', '5.8', '5.9', '6.1', '6.2', '7.1', '7.2', '7.3', '7.4', '8.1', '8.2', '8.4', '8.5',
  '8.6', '8.7', '8.8', '8.9', '8.10', '8.11', '8.12', '8.14', '9.2', '9.3', '9.4', '9.5', '10.1',
  '10.2', '10.3', '10.4', '10.5', '10.6', '10.7', '10.8', '11.1', '11.2', '11.3', '11.4', '11.5',
  '11.6', '11.7', '11.8', '11.9', '12.1', '12.2', '12.3', '12.4', '13.1', '13.3', '13.4', '13.5',
  '13.6', '14.1', '14.2', '14.4', '15.1', '15.2', '15.3', '15.4', '15.5', '15.6', '15.7', '16.1',
  '16.2', '16.3', '16.4', '16.5', '16.6', '16.7', '17.1', '17.2', '17.3', '17.6', '17.7', '17.8',
  '18.4', '18.5', '18.7', '18.8', '19.2', '20.1', '20.2', '20.3', '20.4', '20.5', '20.7', '20.8',
  '20.9', '20.10', '20.11', '20.12', '20.13', '20.14', '21.1', '21.2', '21.3', '21.4', '21.5', '21.6',
  '21.7', '21.8', '21.9', '21.10', '21.11', '21.12', '21.14', '21.15', '21.16', '21.19', '21.20',
  '21.21', '22.5', '22.7', '22.8', '22.9', '22.10',
]

/** MISRA rules handled by Cppcheck itself. */
const CPPCHECK_RULES = [
  '1.3', '2.1', '2.2', '2.6', '5.3', '8.3', '8.13', '9.1', '14.3', '13.2', '13.6', '17.4', '17.5',
  '18.1', '18.2', '18.3', '18.6', '19.1', '20.6', '21.13', '21.17', '21.18', '22.1', '22.2', '22.3',
  '22.4', '22.6',
]

/**
 * Return the MISRA rules handled by this addon.
 * @returns rule number strings in source order.
 */
function getAddonRules(): string[] {
  return [...ADDON_RULES]
}

/**
 * Return the MISRA rules handled by Cppcheck.
 * @returns rule number strings.
 */
function getCppcheckRules(): string[] {
  return [...CPPCHECK_RULES]
}

/**
 * Remove a path prefix and any leftover leading separators.
 * @param file_path - path to trim.
 * @param prefix - prefix to remove.
 * @returns the trimmed path.
 */
function remove_file_prefix(file_path: string, prefix: string): string {
  if (file_path.startsWith(prefix)) {
    return file_path.slice(prefix.length).replace(/^[\\/]+/, '')
  }
  return file_path
}

/** Rule text and metadata for one MISRA rule. */
class Rule {
  static readonly MISRA_SEVERITY_LEVELS = ['Required', 'Mandatory', 'Advisory']
  num1: number
  num2: number
  text = ''
  private severity = ''

  /**
   * Create a rule record.
   * @param num1 - rule chapter number.
   * @param num2 - rule section number.
   */
  constructor(num1: number, num2: number) {
    this.num1 = num1
    this.num2 = num2
  }

  /** Rule number in hundreds form. */
  get num(): number {
    return this.num1 * 100 + this.num2
  }

  /** MISRA severity level, or an empty string when unknown. */
  get misra_severity(): string {
    return this.severity
  }

  set misra_severity(value: string) {
    this.severity = Rule.MISRA_SEVERITY_LEVELS.includes(value) ? value : ''
  }

  /** Cppcheck severity level. */
  get cppcheck_severity(): string {
    return 'style'
  }
}

/** Settings controlling quiet, verify, and summary output. */
class MisraSettings {
  verify = false
  quiet = false
  show_summary = true

  /**
   * Create settings from CLI arguments.
   * @param args - parsed CLI arguments.
   */
  constructor(args: MisraSettingsArgs) {
    if (args.verify) this.verify = true
    if (args.cli) {
      this.quiet = true
      this.show_summary = false
    }
    if (args.quiet) this.quiet = true
    if (args.noSummary) this.show_summary = false
  }
}

/** Cppcheck summary record shape used for CTU information. */
type CtuRecord = { [key: string]: JsonLike }

/**
 * Whether a value is a plain JSON object.
 * @param value - candidate value.
 * @returns true for non-array objects.
 */
function isJsonRecord(value: unknown): value is CtuRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Build a source location from a CTU summary record.
 * @param record - CTU summary record.
 * @returns a location usable by the checker.
 */
function ctuLocation(record: CtuRecord): LocationLike {
  const file = typeof record.file === 'string' ? record.file : null
  const line = typeof record.line === 'number' ? record.line : 0
  const column = typeof record.column === 'number' ? record.column : 0
  return { file, linenr: line, column }
}

/**
 * Expand a leading `~` path component using the current home directory.
 * @param path - user-supplied path.
 * @returns the expanded path.
 */
function expandUser(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Normalize a user-supplied path the way Python's expanduser + normpath do.
 * @param path - user-supplied path.
 * @returns the normalized path.
 */
function normalizeUserPath(path: string): string {
  return normalize(expandUser(path))
}

/**
 * Whether a path names an existing regular file.
 * @param path - path to inspect.
 * @returns true when the path exists and is a file.
 */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python os.path.isfile.
    return false
  }
}

/**
 * Decode a rule-texts file with the same encoding probe order as the Python addon.
 * @param filename - file to read.
 * @param emit - output callback for codec warnings.
 * @returns the decoded lines.
 */
function readRuleTextLines(filename: string, emit: (line: string) => void): string[] {
  const buffer = readFileSync(filename)
  let text: string | null = null
  const decodeAscii = (): string | null => {
    for (const byte of buffer) {
      if (byte > 0x7f) return null
    }
    return buffer.toString('latin1')
  }
  const decode = (encoding: string): string | null => {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(buffer)
    } catch (_error) {
      // Invalid bytes for this codec; try the next probe.
      return null
    }
  }
  const probes: Array<() => string | null> = [
    decodeAscii,
    () => decode('utf-8'),
    () => decode('windows-1250'),
    () => decode('windows-1252'),
  ]
  for (const probe of probes) {
    const decoded = probe()
    if (decoded !== null) {
      text = decoded
      break
    }
  }
  if (text === null) {
    emit('Could not find a suitable codec for "' + filename + '".')
    emit('If you know the codec please report it to the developers so the list can be enhanced.')
    emit('Trying with default codec now and ignoring errors if possible ...')
    text = new TextDecoder('utf-8').decode(buffer)
  }
  return text.split(/\r\n|\n|\r/)
}

/**
 * Sort key matching the MISRA rule id ordering in the summary.
 * @param key - violation id.
 * @returns numeric comparison components.
 */
function misraSortKey(key: string): number[] {
  return key.split(/[.-]([0-9]*)/).map(part => (/^[0-9]+$/.test(part) ? Number(part) : 0))
}

/**
 * Compare two MISRA sort keys lexicographically.
 * @param left - left key.
 * @param right - right key.
 * @returns negative, zero, or positive comparison result.
 */
function compareMisraKeys(left: string, right: string): number {
  const a = misraSortKey(left)
  const b = misraSortKey(right)
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av - bv
  }
  return 0
}

/** MISRA C 2012 rule checker state and rule implementations. */
class MisraChecker {
  settings: MisraSettings
  verify_expected: string[] = []
  verify_actual: string[] = []
  violations = new Map<string, string[]>()
  ruleTexts = new Map<number, Rule>()
  ruleText_filename: string | null = null
  suppressedRules = new Map<number, Map<string | null, Array<[number | null, string | null] | null>>>()
  filePrefix: string | null = null
  suppressionStats = new Map<number, number>()
  stdversion: string
  severity: string | null = null
  existing_violations = new Set<string>()
  private ctuSummaryTypedefs = false
  private ctuSummaryTagnames = false
  private ctuSummaryIdentifiers = false
  private ctuSummaryUsage = false
  path_premium_addon: string | null = null
  is_cpp = false
  output: string[] = []
  exitCode = 0
  cli = false
  suppressions: SuppressionLike[] = []

  /**
   * Create a checker.
   * @param settings - output and verification settings.
   * @param stdversion - default C standard version.
   */
  constructor(settings: MisraSettings, stdversion = 'c89') {
    this.settings = settings
    this.stdversion = stdversion
  }

  /**
   * Append one output line.
   * @param line - line to emit.
   */
  emit(line: string): void {
    this.output.push(line)
  }

  /**
   * Return the number of significant naming characters for a configuration.
   * @param cfg - configuration.
   * @returns 31 for C89 and 63 otherwise.
   */
  get_num_significant_naming_chars(cfg: ConfigurationLike): number {
    if (cfg.standards.c === 'c89') return 31
    return 63
  }

  /**
   * Emit the CTU typedef summary once.
   * @param dumpfile - dump file name.
   * @param typedef_info - typedef information list.
   */
  private saveCtuSummaryTypedefs(dumpfile: string, typedef_info: TypedefInfoLike[]): void {
    if (this.ctuSummaryTypedefs) return
    this.ctuSummaryTypedefs = true
    const summary: JsonLike[] = []
    for (const ti of typedef_info) {
      summary.push({
        name: ti.name ?? null,
        file: ti.file ?? null,
        line: ti.linenr,
        column: ti.column,
        used: ti.used,
      })
    }
    if (summary.length > 0) this.reportSummary(dumpfile, 'MisraTypedefInfo', summary)
  }

  /**
   * Emit the CTU tag-name summary once.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  private saveCtuSummaryTagnames(dumpfile: string, cfg: ConfigurationLike): void {
    if (this.ctuSummaryTagnames) return
    this.ctuSummaryTagnames = true
    const summary: JsonLike[] = []
    for (const scope of cfg.scopes) {
      if (!scope.className) continue
      if (scope.className.startsWith('Anonymous')) continue
      if (scope.type !== 'Struct' && scope.type !== 'Enum') continue
      let used = false
      let tok = scope.bodyEnd
      while (tok) {
        if (tok.str === scope.className) {
          used = true
          break
        }
        tok = tok.next
      }
      const start = scope.bodyStart
      if (!start) continue
      summary.push({
        name: scope.className,
        used,
        file: start.file ?? null,
        line: start.linenr,
        column: start.column,
      })
    }
    if (summary.length > 0) this.reportSummary(dumpfile, 'MisraTagName', summary)
  }

  /**
   * Emit the CTU identifier summaries once.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  private saveCtuSummaryIdentifiers(dumpfile: string, cfg: ConfigurationLike): void {
    if (this.ctuSummaryIdentifiers) return
    this.ctuSummaryIdentifiers = true

    const external_identifiers: CtuRecord[] = []
    const internal_identifiers: CtuRecord[] = []
    const local_identifiers: CtuRecord[] = []

    const identifier = (nameToken: TokenLike): CtuRecord => ({
      name: nameToken.str,
      file: nameToken.file ?? null,
      line: nameToken.linenr,
      column: nameToken.column,
    })

    const names: string[] = []

    for (const variable of cfg.variables) {
      if (!variable.nameToken) continue
      if (variable.access !== 'Global') {
        if (names.includes(variable.nameToken.str)) continue
        names.push(variable.nameToken.str)
        local_identifiers.push(identifier(variable.nameToken))
      } else if (variable.isStatic) {
        names.push(variable.nameToken.str)
        const item = identifier(variable.nameToken)
        item.inlinefunc = false
        internal_identifiers.push(item)
      } else {
        names.push(variable.nameToken.str)
        const item = identifier(variable.nameToken)
        item.decl = variable.isExtern
        external_identifiers.push(item)
      }
    }

    for (const func of cfg.functions) {
      if (!func.tokenDef) continue
      if (func.isStatic) {
        const item = identifier(func.tokenDef)
        item.inlinefunc = func.isInlineKeyword
        internal_identifiers.push(item)
      } else {
        const item = identifier(func.token ?? func.tokenDef)
        item.decl = !func.token
        external_identifiers.push(item)
      }
    }

    this.reportSummary(dumpfile, 'MisraExternalIdentifiers', external_identifiers)
    this.reportSummary(dumpfile, 'MisraInternalIdentifiers', internal_identifiers)
    this.reportSummary(dumpfile, 'MisraLocalIdentifiers', local_identifiers)
  }

  /**
   * Emit the CTU usage summary once.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  private saveCtuSummaryUsage(dumpfile: string, cfg: ConfigurationLike): void {
    if (this.ctuSummaryUsage) return
    this.ctuSummaryUsage = true

    const names: JsonLike[] = []
    for (const token of cfg.tokenlist) {
      if (!token.isName) continue
      if (token.function && token !== token.function.tokenDef) {
        if (!token.function.isStatic) {
          names.push({ name: token.str, file: token.file ?? null })
        }
      } else if (token.variable) {
        if (token === token.variable.nameToken) continue
        if (token.variable.access === 'Global' && !token.variable.isStatic) {
          names.push({ name: token.str, file: token.file ?? null })
        }
      }
    }
    if (names.length > 0) this.reportSummary(dumpfile, 'MisraUsage', names)
  }

  /**
   * Emit a raw Cppcheck-style diagnostic, honoring dump suppressions and `--cli`.
   * @param location - diagnostic location.
   * @param severity - diagnostic severity.
   * @param message - diagnostic message.
   * @param addon - addon name.
   * @param errorId - diagnostic error id.
   * @param extra - extra message suffix.
   * @param columnOverride - optional column override.
   */
  reportRawError(
    location: LocationLike,
    severity: string,
    message: string,
    addon: string,
    errorId: string,
    extra = '',
    columnOverride: number | null = null,
  ): void {
    if (this.cli) {
      const msg: JsonLike = {
        file: location.file ?? null,
        linenr: location.linenr,
        column: columnOverride === null ? location.column : columnOverride,
        severity,
        message,
        addon,
        errorId,
        extra,
      }
      this.emit(pyJsonDumps(msg))
      return
    }
    if (this.isSuppressed(location, message, `${addon}-${errorId}`)) return
    const loc = `[${pyStr(location.file)}:${location.linenr}]`
    let text = message
    if (extra.length > 0) text += ' (' + extra + ')'
    this.emit(`${loc} (${severity}) ${text} [${addon}-${errorId}]`)
    this.exitCode = 1
  }

  /**
   * Whether a diagnostic is suppressed by the current dump suppressions.
   * @param location - diagnostic location.
   * @param message - diagnostic message.
   * @param errorId - addon-qualified error id.
   * @returns true when suppressed.
   */
  isSuppressed(location: LocationLike, message: string, errorId: string): boolean {
    for (const suppression of this.suppressions) {
      if (suppression.isMatch(location.file ?? null, location.linenr, message, errorId)) return true
    }
    return false
  }

  /**
   * Emit a CTU summary line to the CLI stream or append it to the ctu-info file.
   * @param dumpfile - dump file name.
   * @param summary_type - summary kind.
   * @param summary_data - summary payload.
   */
  reportSummary(dumpfile: string, summary_type: string, summary_data: JsonLike): void {
    const msg: JsonLike = { summary: summary_type, data: summary_data }
    if (this.cli) {
      this.emit(pyJsonDumps(msg))
    } else {
      // dumpfile ends with ".dump"
      const ctu_info_file = dumpfile.slice(0, -4) + 'ctu-info'
      appendFileSync(ctu_info_file, pyJsonDumps(msg) + '\n', 'utf8')
    }
  }

  /**
   * Emit a checker progress message when `--cli` is active.
   * @param message - checker message.
   * @param addon - addon name.
   */
  logChecker(message: string, addon: string): void {
    if (this.cli) {
      this.emit(pyJsonDumps({ addon, severity: 'none', message, errorId: 'logChecker' }))
    }
  }

  /**
   * Report an incomplete-configuration diagnostic.
   * @param location - diagnostic location.
   * @param errmsg - detail message.
   */
  report_config_error(location: LocationLike, errmsg: string): void {
    const message = 'Because of missing configuration, misra checking is incomplete. There can be false negatives! ' + errmsg
    if (this.settings.verify) {
      this.verify_actual.push(`${pyStr(location.file)}:${location.linenr} config`)
    } else {
      this.reportRawError(location, 'error', message, 'misra', 'config')
    }
  }

  /**
   * Report a MISRA rule violation.
   * @param location - violation location.
   * @param num1 - rule chapter number.
   * @param num2 - rule section number.
   */
  reportError(location: LocationLike, num1: number, num2: number): void {
    const ruleNum = num1 * 100 + num2
    if (this.isRuleGloballySuppressed(ruleNum)) return
    if (this.settings.verify) {
      this.verify_actual.push(`${pyStr(location.file)}:${location.linenr} ${num1}.${num2}`)
      return
    }
    if (this.isRuleSuppressed(location.file, location.linenr, ruleNum)) {
      this.suppressionStats.set(ruleNum, (this.suppressionStats.get(ruleNum) ?? 0) + 1)
      return
    }
    const errorId = `c2012-${num1}.${num2}`
    let misra_severity = 'Undefined'
    let cppcheck_severity = 'style'
    let errmsg: string
    const ruleText = this.ruleTexts.get(ruleNum)
    if (ruleText) {
      errmsg = ruleText.text
      if (ruleText.misra_severity) misra_severity = ruleText.misra_severity
      cppcheck_severity = ruleText.cppcheck_severity
    } else if (this.ruleTexts.size === 0) {
      if (this.ruleText_filename === null) {
        errmsg = 'misra violation (use --rule-texts=<file> to get proper output)'
      } else {
        errmsg = 'misra violation (rule-texts-file not found: ' + this.ruleText_filename + ')'
      }
    } else {
      errmsg = `misra violation ${ruleNum} with no text in the supplied rule-texts-file`
    }
    if (this.severity) cppcheck_severity = this.severity
    const this_violation = `${pyStr(location.file)}-${location.linenr}-${location.column}-${ruleNum}`
    if (!this.existing_violations.has(this_violation)) {
      this.existing_violations.add(this_violation)
      this.reportRawError(location, cppcheck_severity, errmsg, 'misra', errorId, misra_severity)
      const list = this.violations.get(misra_severity)
      if (list) list.push('misra-' + errorId)
      else this.violations.set(misra_severity, ['misra-' + errorId])
    }
  }

  /**
   * Add a suppression rule.
   * @param ruleNum - rule number in hundreds form.
   * @param fileName - optional file name.
   * @param lineNumber - optional line number.
   * @param symbolName - optional symbol name.
   */
  addSuppressedRule(
    ruleNum: number,
    fileName: string | null = null,
    lineNumber: number | null = null,
    symbolName: string | null = null,
  ): void {
    const normalized_filename = fileName !== null ? normalize(expandUser(fileName)) : null
    const line_symbol: [number | null, string | null] | null =
      lineNumber !== null || symbolName !== null ? [lineNumber, symbolName] : null
    let fileDict = this.suppressedRules.get(ruleNum)
    if (!fileDict) {
      fileDict = new Map()
      fileDict.set(normalized_filename, [line_symbol])
      this.suppressedRules.set(ruleNum, fileDict)
      return
    }
    let ruleItemList = fileDict.get(normalized_filename)
    if (!ruleItemList) {
      ruleItemList = [line_symbol]
      fileDict.set(normalized_filename, ruleItemList)
      return
    }
    if (line_symbol === null) {
      if (!ruleItemList.includes(null)) ruleItemList.push(null)
    } else {
      let matched = false
      for (const each of ruleItemList) {
        if (each !== null && each[0] === line_symbol[0] && each[1] === line_symbol[1]) matched = true
      }
      if (!matched) ruleItemList.push(line_symbol)
    }
  }

  /**
   * Whether a rule is suppressed for a file and line.
   * @param file_path - diagnostic file path.
   * @param linenr - diagnostic line number.
   * @param ruleNum - rule number in hundreds form.
   * @returns true when suppressed.
   */
  isRuleSuppressed(file_path: string | null | undefined, linenr: number, ruleNum: number): boolean {
    let filename: string | null = null
    if (file_path !== null && file_path !== undefined) {
      filename = this.filePrefix !== null ? remove_file_prefix(file_path, this.filePrefix) : basename(file_path)
    }
    const fileDict = this.suppressedRules.get(ruleNum)
    if (!fileDict) return false
    if (fileDict.has(null)) return true
    const ruleItemList = fileDict.get(filename)
    if (!ruleItemList) return false
    if (ruleItemList.includes(null)) return true
    for (const each of ruleItemList) {
      if (each !== null && each[0] === linenr) return true
    }
    return false
  }

  /**
   * Whether a rule is suppressed globally.
   * @param rule_num - rule number in hundreds form.
   * @returns true when globally suppressed.
   */
  isRuleGloballySuppressed(rule_num: number): boolean {
    const fileDict = this.suppressedRules.get(rule_num)
    if (!fileDict) return false
    return fileDict.has(null)
  }

  /** Print the suppression list sorted by rule number. */
  showSuppressedRules(): void {
    this.emit('Suppressed Rules List:')
    const outlist: string[] = []
    for (const [ruleNum, fileDict] of this.suppressedRules) {
      for (const [fname, ruleItemList] of fileDict) {
        for (const item of ruleItemList) {
          const item_str = item === null ? 'None' : pyStr(item[0])
          outlist.push(`${pyFloat(ruleNum / 100)}: ${pyStr(fname)}: ${item_str} (${this.suppressionStats.get(ruleNum) ?? 0} locations suppressed)`)
        }
      }
    }
    outlist.sort((left, right) => (left < right ? 1 : left > right ? -1 : 0))
    for (const line of outlist) this.emit('  ' + line)
  }

  /**
   * Set the prefix stripped when matching suppression files.
   * @param prefix - prefix to strip.
   */
  setFilePrefix(prefix: string): void {
    this.filePrefix = prefix
  }

  /**
   * Override the severity used for every reported violation.
   * @param severity - custom severity.
   */
  setSeverity(severity: string): void {
    this.severity = severity
  }

  /**
   * Parse and register a comma-separated suppression rule list.
   * @param suppressionlist - comma-separated rule numbers.
   */
  setSuppressionList(suppressionlist: string): void {
    const rule_pattern = /^([0-9]+).([0-9]+)/
    for (const item of suppressionlist.split(',')) {
      const res = rule_pattern.exec(item)
      if (res) {
        const num1 = Number(res[1])
        const num2 = Number(res[2])
        this.addSuppressedRule(num1 * 100 + num2)
      }
    }
  }

  /**
   * Load MISRA rule texts from a text file.
   * @param filename - rule-texts file path.
   */
  loadRuleTexts(filename: string): void {
    let appendixA = false
    const lines = readRuleTextLines(filename, (line) => {
      this.emit(line)
    })
    let rule: Rule | null = null
    let rule_line_number = 0
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (line.length === 0) continue
      if (!appendixA) {
        if (line.includes('Appendix A') && line.indexOf('Summary of guidelines') >= 10) appendixA = true
        continue
      }
      if (line.includes('Appendix B')) break
      const res = /^Rule ([0-9]+)\.([0-9]+)/.exec(line)
      if (res) {
        rule_line_number = 0
        const num1 = Number(res[1])
        const num2 = Number(res[2])
        rule = new Rule(num1, num2)
        const sev = /.*[ ]*(Advisory|Required|Mandatory)$/.exec(line)
        if (sev) {
          rule.misra_severity = sev[1] ?? ''
          rule_line_number = 1
        }
        continue
      }
      if (rule === null) continue
      rule_line_number += 1
      if (rule_line_number === 1) {
        const sev = /.*[ ]*(Advisory|Required|Mandatory)$/.exec(line)
        if (sev) {
          rule.misra_severity = sev[1] ?? ''
          continue
        }
        rule_line_number = 2
      }
      if (!rule.text && /^[#A-Z].*/.test(line)) {
        rule.text = line.trim()
        this.ruleTexts.set(rule.num, rule)
        continue
      }
      if (/^[a-z].*/.test(line)) {
        const existing = this.ruleTexts.get(rule.num)
        if (existing) existing.text += ' ' + line.trim()
        continue
      }
      rule = null
    }
  }

  /** Print rule numbers that have no rule text. */
  verifyRuleTexts(): void {
    const rule_texts_rules: string[] = []
    for (const rule of this.ruleTexts.values()) {
      rule_texts_rules.push(`${rule.num1}.${rule.num2}`)
    }
    const all_rules = [...getAddonRules(), ...getCppcheckRules()]
    const missing_rules = [...new Set(all_rules)].filter(rule => !rule_texts_rules.includes(rule))
    if (missing_rules.length === 0) {
      this.emit('Rule texts are correct.')
    } else {
      this.emit('Missing rule texts: ' + missing_rules.join(', '))
    }
  }

  /**
   * Print a status line unless quiet mode is active.
   * @param line - line to print.
   */
  printStatus(line: string): void {
    if (!this.settings.quiet) this.emit(line)
  }

  /**
   * Execute one rule check unless the rule is suppressed.
   * @param rule_num - rule number in hundreds form.
   * @param check_function - check callback.
   */
  executeCheck(rule_num: number, check_function: () => void): void {
    if (!this.isRuleGloballySuppressed(rule_num)) {
      const misra_cpp = new Set([202, 203, 402, 701, 702, 1203, 1204, 1305, 1702, 1901])
      if (!this.is_cpp || misra_cpp.has(rule_num)) {
        const errmsg = `Misra C: ${Math.floor(rule_num / 100)}.${rule_num % 100}`
        this.logChecker(errmsg, 'misra')
        check_function()
      }
    }
  }

  /** Print the supported-rule table. */
  generateTable(): void {
    const numberOfRules: Record<number, number> = {
      1: 3, 2: 7, 3: 2, 4: 2, 5: 9, 6: 2, 7: 4, 8: 14, 9: 5, 10: 8, 11: 9,
      12: 4, 13: 6, 14: 4, 15: 7, 16: 7, 17: 8, 18: 8, 19: 2, 20: 14, 21: 21, 22: 10,
    }
    const addon = getAddonRules()
    const cppcheck = getCppcheckRules()
    for (let i1 = 1; i1 <= 22; i1 += 1) {
      const count = numberOfRules[i1] ?? 0
      for (let i2 = 1; i2 <= count; i2 += 1) {
        let num = `${i1}.${i2}`
        let s = ''
        if (addon.includes(num)) s = 'X (Addon)'
        else if (cppcheck.includes(num)) s = 'X (Cppcheck)'
        num = num + '       '
        this.emit(num.slice(0, 8) + s)
      }
    }
  }

  /** Return the expected violations collected in verify mode. */
  getVerifyExpected(): string[] {
    return this.verify_expected
  }

  /** Return the actual violations collected in verify mode. */
  getVerifyActual(): string[] {
    return this.verify_actual
  }

  /**
   * Check rule 1.2.
   * @param cfg - configuration.
   */
  misra_1_2(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (simpleMatch(token, '? :') ||
        (simpleMatch(token, '( {') && simpleMatch(token.next?.link?.previous ?? null, '; } )'))) {
        this.reportError(token, 1, 2)
      }
    }
  }

  /**
   * Check rule 1.4.
   * @param cfg - configuration.
   */
  misra_1_4(cfg: ConfigurationLike): void {
    const annexK = new Set([
      'tmpfile_s', 'tmpnam_s', 'fopen_s', 'freopen_s', 'fprintf_s', 'fscanf_s', 'printf_s', 'scanf_s',
      'snprintf_s', 'sprintf_s', 'sscanf_s', 'vfprintf_s', 'vfscanf_s', 'vprintf_s', 'vscanf_s',
      'vsnprintf_s', 'vsprintf_s', 'vsscanf_s', 'gets_s', 'set_constraint_handler_s', 'abort_handler_s',
      'ignore_handler_s', 'getenv_s', 'bsearch_s', 'qsort_s', 'wctomb_s', 'mbstowcs_s', 'wcstombs_s',
      'memcpy_s', 'memmove_s', 'strcpy_s', 'strncpy_s', 'strcat_s', 'strncat_s', 'strtok_s', 'memset_s',
      'strerror_s', 'strerrorlen_s', 'strnlen_s', 'asctime_s', 'ctime_s', 'gmtime_s', 'localtime_s',
      'fwprintf_s', 'fwscanf_s', 'snwprintf_s', 'swprintf_s', 'swscanf_s', 'vfwprintf_s', 'vfwscanf_s',
      'vsnwprintf_s', 'vswprintf_s', 'vswscanf_s', 'vwprintf_s', 'vwscanf_s', 'wprintf_s', 'wscanf_s',
      'wcscpy_s', 'wcsncpy_s', 'wmemcpy_s', 'wmemmove_s', 'wcscat_s', 'wcsncat_s', 'wcstok_s', 'wcsnlen_s',
      'wcrtomb_s', 'mbsrtowcs_s', 'wcsrtombs_s',
    ])
    for (const token of cfg.tokenlist) {
      if (['_Atomic', '_Noreturn', '_Generic', '_Thread_local', '_Alignas', '_Alignof'].includes(token.str)) {
        this.reportError(token, 1, 4)
      }
      if (token.str.endsWith('_s') && isFunctionCall(token.next, cfg.standards.c)) {
        // See C specification C11 - Annex K, page 578
        if (annexK.has(token.str)) this.reportError(token, 1, 4)
      }
    }
  }

  /**
   * Check rule 2.2.
   * @param cfg - configuration.
   */
  misra_2_2(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (token.isExpandedMacro) continue
      if ((token.str === '+' || token.str === '-') && token.astOperand2) {
        if (simpleMatch(token.astOperand1, '0')) {
          if (token.astOperand1) this.reportError(token.astOperand1, 2, 2)
        } else if (simpleMatch(token.astOperand2, '0')) {
          this.reportError(token.astOperand2, 2, 2)
        }
      }
      if (token.str === '*' && token.astOperand2) {
        if (simpleMatch(token.astOperand2, '0')) {
          if (token.astOperand1) this.reportError(token.astOperand1, 2, 2)
        } else if (simpleMatch(token.astOperand1, '0')) {
          this.reportError(token.astOperand2, 2, 2)
        } else if (simpleMatch(token.astOperand1, '1')) {
          if (token.astOperand1) this.reportError(token.astOperand1, 2, 2)
        } else if (simpleMatch(token.astOperand2, '1')) {
          this.reportError(token.astOperand2, 2, 2)
        }
      }
    }
  }

  /**
   * Check rule 2.3.
   * @param dumpfile - dump file name.
   * @param typedefInfo - typedef information.
   */
  misra_2_3(dumpfile: string, typedefInfo: TypedefInfoLike[]): void {
    this.saveCtuSummaryTypedefs(dumpfile, typedefInfo)
  }

  /**
   * Check rule 2.4.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_2_4(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryTagnames(dumpfile, cfg)
  }

  /**
   * Check rule 2.5.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_2_5(dumpfile: string, cfg: ConfigurationLike): void {
    const used_macros: Array<string | null | undefined> = []
    const unused_macro = new Map<string, CtuRecord>()
    for (const usage of cfg.macro_usage) {
      used_macros.push(usage.name)
    }
    for (const directive of cfg.directives) {
      const res_define = /^#define[ \t]+([a-zA-Z_][a-zA-Z_0-9]*).*/.exec(directive.str)
      const res_undef = /^#undef[ \t]+([a-zA-Z_][a-zA-Z_0-9]*).*/.exec(directive.str)
      if (res_define) {
        const macro_name = res_define[1] ?? ''
        unused_macro.set(macro_name, {
          name: macro_name,
          used: used_macros.includes(macro_name),
          file: directive.file ?? null,
          line: directive.linenr,
          column: directive.column,
        })
      } else if (res_undef) {
        const macro_name = res_undef[1] ?? ''
        // assuming that if we have #undef, we also have #define somewhere
        const existing = unused_macro.get(macro_name)
        if (existing) {
          existing.used = true
        } else {
          unused_macro.set(macro_name, {
            name: macro_name,
            used: true,
            file: directive.file ?? null,
            line: directive.linenr,
            column: directive.column,
          })
          used_macros.push(macro_name)
        }
      }
    }
    if (unused_macro.size > 0) {
      this.reportSummary(dumpfile, 'MisraMacro', [...unused_macro.values()])
    }
  }

  /**
   * Check rule 2.7.
   * @param data - configuration.
   */
  misra_2_7(data: ConfigurationLike): void {
    for (const func of data.functions) {
      if (argumentEntries(func).length === 0) continue
      const func_param_list: VariableLike[] = []
      for (const [, func_arg] of argumentEntries(func)) {
        if (func_arg.typeStartToken && func_arg.typeStartToken.str === '...') continue
        func_param_list.push(func_arg)
      }
      for (const scope of data.scopes) {
        if (scope.type === 'Function' && scope.function === func) {
          let token = scope.bodyStart
          while (token && token.next && token !== scope.bodyEnd && func_param_list.length > 0) {
            if (token.variable) {
              const index = func_param_list.indexOf(token.variable)
              if (index >= 0) func_param_list.splice(index, 1)
            }
            token = token.next
          }
          const reported_linenrs = new Set<TokenLike | number>()
          for (const func_param of func_param_list) {
            if (func_param.nameToken) {
              const linenr = func_param.nameToken
              if (!reported_linenrs.has(linenr)) {
                this.reportError(func_param.nameToken, 2, 7)
                reported_linenrs.add(linenr)
              }
            } else if (func.tokenDef) {
              const linenr = func.tokenDef.linenr
              if (!reported_linenrs.has(linenr)) {
                this.reportError(func.tokenDef, 2, 7)
                reported_linenrs.add(linenr)
              }
            }
          }
        }
      }
    }
  }

  /**
   * Check rule 3.1.
   * @param rawTokens - raw token list.
   */
  misra_3_1(rawTokens: TokenLike[]): void {
    for (const token of rawTokens) {
      const starts_with_double_slash = token.str.startsWith('//')
      const starts_with_block_comment = token.str.startsWith('/*')
      let s = token.str.replace(/^\/+/, '')
      if ((starts_with_double_slash || starts_with_block_comment) && s.includes('/*')) {
        // Block comment inside of regular comment, violation
        this.reportError(token, 3, 1)
      } else if (starts_with_block_comment && s.includes('//')) {
        // "//" in block comment, check if it's a uri
        while (s.includes('//')) {
          const index = s.indexOf('//')
          const possible_uri = s.slice(0, index)
          s = s.slice(index + 2)
          if (!/\w+:$/.test(possible_uri)) {
            // Violation if no uri was found
            this.reportError(token, 3, 1)
            break
          }
        }
      }
    }
  }

  /**
   * Check rule 4.1.
   * @param rawTokens - raw token list.
   */
  misra_4_1(rawTokens: TokenLike[]): void {
    for (const token of rawTokens) {
      const first = token.str.charAt(0)
      if (first !== '"' && first !== "'") continue
      if (token.str.length < 3) continue

      const delimiter = first
      const symbols = token.str.slice(1, -1)

      // No closing delimiter. This will not compile.
      if (token.str.charAt(token.str.length - 1) !== delimiter) continue

      if (symbols.length < 2) continue
      if (!hasNumericEscapeSequence(symbols)) continue

      // String literals that contains one or more escape sequences. All of them should be terminated.
      for (const part of symbols.split('\\').slice(1)) {
        const sequence = '\\' + part
        if (isHexEscapeSequence(sequence) || isOctalEscapeSequence(sequence) || isSimpleEscapeSequence(sequence)) {
          continue
        }
        this.reportError(token, 4, 1)
      }
    }
  }

  /**
   * Check rule 4.2.
   * @param rawTokens - raw token list.
   */
  misra_4_2(rawTokens: TokenLike[]): void {
    for (const token of rawTokens) {
      if (token.str.charAt(0) !== '"' || token.str.charAt(token.str.length - 1) !== '"') continue
      // Check for trigraph sequence as defined by ISO/IEC 9899:1999
      for (const sequence of ['??=', '??(', '??/', '??)', "??'", '??<', '??!', '??>', '??-']) {
        if (token.str.slice(1, -1).includes(sequence)) {
          // First trigraph sequence match, report error and leave loop.
          this.reportError(token, 4, 2)
          break
        }
      }
    }
  }

  /**
   * Check rule 5.1.
   * @param data - configuration.
   */
  misra_5_1(data: ConfigurationLike): void {
    const long_vars = new Map<string, TokenLike[]>()
    const num_sign_chars = this.get_num_significant_naming_chars(data)
    for (const variable of data.variables) {
      if (!variable.nameToken) continue
      if (variable.nameToken.str.length <= num_sign_chars) continue
      if (!hasExternalLinkage(variable)) continue
      const prefix = variable.nameToken.str.slice(0, num_sign_chars)
      const list = long_vars.get(prefix)
      if (list) list.push(variable.nameToken)
      else long_vars.set(prefix, [variable.nameToken])
    }
    for (const tokens of long_vars.values()) {
      if (tokens.length < 2) continue
      const sorted = [...tokens].sort((left, right) => left.linenr - right.linenr || left.column - right.column)
      for (const tok of sorted.slice(1)) {
        this.reportError(tok, 5, 1)
      }
    }
  }

  /**
   * Check rule 5.2.
   * @param data - configuration.
   */
  misra_5_2(data: ConfigurationLike): void {
    const scopeVars = new Map<ScopeLike, { varlist: VariableLike[]; scopelist: ScopeLike[] }>()
    const num_sign_chars = this.get_num_significant_naming_chars(data)
    for (const variable of data.variables) {
      if (!variable.nameToken) continue
      if (variable.nameToken.str.length <= num_sign_chars) continue
      const scope = variable.nameToken.scope
      if (!scope) continue
      let entry = scopeVars.get(scope)
      if (!entry) {
        entry = { varlist: [], scopelist: [] }
        scopeVars.set(scope, entry)
      }
      entry.varlist.push(variable)
    }
    for (const scope of data.scopes) {
      if (scope.nestedIn && scope.className) {
        let entry = scopeVars.get(scope.nestedIn)
        if (!entry) {
          entry = { varlist: [], scopelist: [] }
          scopeVars.set(scope.nestedIn, entry)
        }
        entry.scopelist.push(scope)
      }
    }
    for (const entry of scopeVars.values()) {
      if (entry.varlist.length <= 1) continue
      for (let i = 0; i < entry.varlist.length; i += 1) {
        const variable1 = entry.varlist[i]
        if (!variable1?.nameToken) continue
        const name1 = variable1.nameToken.str.slice(0, num_sign_chars)
        for (const variable2 of entry.varlist.slice(i + 1)) {
          if (!variable2.nameToken) continue
          if (variable1.isArgument && variable2.isArgument) continue
          if (hasExternalLinkage(variable1) || hasExternalLinkage(variable2)) continue
          if (name1 === variable2.nameToken.str.slice(0, num_sign_chars) && variable1 !== variable2) {
            if (variable1.nameToken.linenr > variable2.nameToken.linenr) {
              this.reportError(variable1.nameToken, 5, 2)
            } else {
              this.reportError(variable2.nameToken, 5, 2)
            }
          }
        }
        for (const innerscope of entry.scopelist) {
          const innerName = (innerscope.className ?? '').slice(0, num_sign_chars)
          if (name1 === innerName) {
            const bodyStart = innerscope.bodyStart
            if (bodyStart && variable1.nameToken.linenr > bodyStart.linenr) {
              this.reportError(variable1.nameToken, 5, 2)
            } else if (bodyStart) {
              this.reportError(bodyStart, 5, 2)
            }
          }
        }
      }
      if (entry.scopelist.length <= 1) continue
      for (let i = 0; i < entry.scopelist.length; i += 1) {
        const scopename1 = entry.scopelist[i]
        if (!scopename1) continue
        const name1 = (scopename1.className ?? '').slice(0, num_sign_chars)
        for (const scopename2 of entry.scopelist.slice(i + 1)) {
          if (name1 === (scopename2.className ?? '').slice(0, num_sign_chars)) {
            const start1 = scopename1.bodyStart
            const start2 = scopename2.bodyStart
            if (start1 && start2) {
              if (start1.linenr > start2.linenr) this.reportError(start1, 5, 2)
              else this.reportError(start2, 5, 2)
            }
          }
        }
      }
    }
  }

  /**
   * Check rule 5.4.
   * @param data - configuration.
   */
  misra_5_4(data: ConfigurationLike): void {
    const num_sign_chars = this.get_num_significant_naming_chars(data)
    const macro = new Map<DirectiveLike, { name: string; params: string[] }>()
    const compile_name = /^#define ([a-zA-Z0-9_]+)/
    const compile_param = /^#define ([a-zA-Z0-9_]+)[(]([a-zA-Z0-9_, ]+)[)]/
    const short_names = new Map<string, DirectiveLike>()
    const macro_w_arg: DirectiveLike[] = []
    for (const dir of data.directives) {
      const res1 = compile_name.exec(dir.str)
      if (res1) {
        if (!macro.has(dir)) macro.set(dir, { name: '', params: [] })
        const full_name = res1[1] ?? ''
        const entry = macro.get(dir)
        if (entry) entry.name = full_name
        const short_name = full_name.slice(0, num_sign_chars)
        if (short_names.has(short_name)) {
          const existingDir = short_names.get(short_name)
          const existingEntry = existingDir ? macro.get(existingDir) : undefined
          if (existingEntry && full_name !== existingEntry.name) this.reportError(dir, 5, 4)
        } else {
          short_names.set(short_name, dir)
        }
      }
      const res2 = compile_param.exec(dir.str)
      if (res2) {
        const res_gp2 = (res2[2] ?? '').split(',').map(macroname => macroname.replace(/ /g, ''))
        const entry = macro.get(dir)
        if (entry) entry.params.push(...res_gp2)
        macro_w_arg.push(dir)
      }
    }
    for (const mvar of macro_w_arg) {
      const entry = macro.get(mvar)
      if (!entry) continue
      const params = entry.params
      for (let i = 0; i < params.length; i += 1) {
        const macroparam1 = params[i] ?? ''
        for (let j = 0; j < params.length; j += 1) {
          const macroparam2 = params[j] ?? ''
          if (j > i && macroparam1.slice(0, num_sign_chars) === macroparam2.slice(0, num_sign_chars)) {
            this.reportError(mvar, 5, 4)
          }
        }
        const shortName = macroparam1.slice(0, num_sign_chars)
        const m_var1 = short_names.get(shortName)
        if (m_var1) {
          if (m_var1.linenr > mvar.linenr) this.reportError(m_var1, 5, 4)
          else this.reportError(mvar, 5, 4)
        }
      }
    }
  }

  /**
   * Check rule 5.5.
   * @param data - configuration.
   */
  misra_5_5(data: ConfigurationLike): void {
    const num_sign_chars = this.get_num_significant_naming_chars(data)
    const macroNames = new Map<string, DirectiveLike>()
    const compiled = /^#define ([A-Za-z0-9_]+)/
    for (const dir of data.directives) {
      const res = compiled.exec(dir.str)
      if (res) macroNames.set((res[1] ?? '').slice(0, num_sign_chars), dir)
    }
    for (const variable of data.variables) {
      if (variable.nameToken && macroNames.has(variable.nameToken.str.slice(0, num_sign_chars))) {
        this.reportError(variable.nameToken, 5, 5)
      }
    }
    for (const scope of data.scopes) {
      if (scope.className && macroNames.has(scope.className.slice(0, num_sign_chars)) && scope.bodyStart) {
        this.reportError(scope.bodyStart, 5, 5)
      }
    }
  }

  /**
   * Check rule 5.6.
   * @param dumpfile - dump file name.
   * @param typedefInfo - typedef information.
   */
  misra_5_6(dumpfile: string, typedefInfo: TypedefInfoLike[]): void {
    this.saveCtuSummaryTypedefs(dumpfile, typedefInfo)
  }

  /**
   * Check rule 5.7.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_5_7(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryTagnames(dumpfile, cfg)
  }

  /**
   * Check rule 5.8.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_5_8(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryIdentifiers(dumpfile, cfg)
  }

  /**
   * Check rule 5.9.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_5_9(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryIdentifiers(dumpfile, cfg)
  }

  /**
   * Check rule 6.1.
   * @param data - configuration.
   */
  misra_6_1(data: ConfigurationLike): void {
    // Bitfield type must be bool or explicitly signed/unsigned int
    for (const token of data.tokenlist) {
      if (!token.valueType) continue
      if (token.valueType.bits === null || token.valueType.bits === undefined) continue
      if (!token.variable) continue
      if (!token.scope) continue
      if (token.scope.type !== 'Struct') continue

      if (data.standards.c === 'c89') {
        const start = token.variable.typeStartToken
        if (token.valueType.type !== 'int' && !(start && isUnsignedType(start.str))) {
          this.reportError(token, 6, 1)
        }
      } else if (['c99', 'c11', 'c17', 'c18'].includes(data.standards.c)) {
        if (token.valueType.type === 'bool') continue
      }

      let isExplicitlySignedOrUnsigned = false
      let typeToken = token.variable.typeStartToken
      while (typeToken) {
        if (typeToken.isUnsigned || typeToken.isSigned || isUnsignedType(typeToken.str)) {
          isExplicitlySignedOrUnsigned = true
          break
        }
        if (typeToken === token.variable.typeEndToken) break
        typeToken = typeToken.next
      }

      if (!isExplicitlySignedOrUnsigned) this.reportError(token, 6, 1)
    }
  }

  /**
   * Check rule 6.2.
   * @param data - configuration.
   */
  misra_6_2(data: ConfigurationLike): void {
    // Bitfields of size 1 can not be signed
    for (const token of data.tokenlist) {
      if (!token.valueType) continue
      if (!token.scope) continue
      if (token.scope.type !== 'Struct') continue
      if (token.valueType.bits === 1 && token.valueType.sign === 'signed') {
        this.reportError(token, 6, 2)
      }
    }
  }

  /**
   * Check rule 7.1.
   * @param rawTokens - raw token list.
   */
  misra_7_1(rawTokens: TokenLike[]): void {
    const compiled = /^0[0-7]+$/
    for (const tok of rawTokens) {
      if (compiled.test(tok.str)) this.reportError(tok, 7, 1)
    }
  }

  /**
   * Check rule 7.2.
   * @param data - configuration.
   */
  misra_7_2(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.isInt && !token.str.toUpperCase().includes('U') && token.valueType && token.valueType.sign === 'unsigned') {
        this.reportError(token, 7, 2)
      }
    }
  }

  /**
   * Check rule 7.3.
   * @param rawTokens - raw token list.
   */
  misra_7_3(rawTokens: TokenLike[]): void {
    // Match decimal digits, hex digits, decimal point, and e/E p/P floating
    // point constant exponent separators.
    const compiled = /^(0[xX])?[0-9a-fA-FpP.]+[Uu]*l+[Uu]*$/
    for (const tok of rawTokens) {
      if (compiled.test(tok.str)) this.reportError(tok, 7, 3)
    }
  }

  /**
   * Check rule 7.4.
   * @param data - configuration.
   */
  misra_7_4(data: ConfigurationLike): void {
    // A string literal shall not be assigned to an object unless the object's type is constant.
    const reportErrorIfVariableIsNotConst = (variable: TokenLike, stringLiteral: TokenLike): void => {
      if (variable.valueType) {
        if ((variable.valueType.constness % 2) !== 1) {
          this.reportError(stringLiteral, 7, 4)
        }
      }
    }

    for (const token of data.tokenlist) {
      if (token.isString) {
        // Check normal variable assignment
        const variable = getAssignedVariableToken(token)
        if (variable) reportErrorIfVariableIsNotConst(variable, token)

        // Check use as return value
        const func = getFunctionUsingReturnValue(token)
        if (func) {
          // "Primitive" test since there is no info available on return value type
          if (!tokenFollowsSequence(func.tokenDef, ['const', 'char', '*'])) {
            this.reportError(token, 7, 4)
          }
        }
      }

      // Check use as function parameter
      if (isFunctionCall(token, data.standards.c) && token.astOperand1 && token.astOperand1.function) {
        const functionDeclaration = token.astOperand1.function
        if (functionDeclaration.tokenDef) {
          if (functionDeclaration.tokenDef === token.astOperand1) {
            // Token is not a function call, but it is the definition of the function
            continue
          }
          const parametersUsed = getArguments(token)
          for (let i = 0; i < parametersUsed.length; i += 1) {
            const usedParameter = parametersUsed[i]
            const parameterDefinition = getArgument(functionDeclaration, i + 1)
            if (usedParameter?.isString && parameterDefinition?.nameToken) {
              reportErrorIfVariableIsNotConst(parameterDefinition.nameToken, usedParameter)
            }
          }
        }
      }
    }
  }

  /**
   * Check rule 8.1.
   * @param cfg - configuration.
   */
  misra_8_1(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (token.isImplicitInt && !token.isUnsigned && !token.isSigned) {
        this.reportError(token, 8, 1)
      }
    }
  }

  /**
   * Check rule 8.2.
   * @param data - configuration.
   * @param rawTokens - raw token list.
   */
  misra_8_2(data: ConfigurationLike, rawTokens: TokenLike[]): void {
    const getFollowingRawTokens = (tokens: TokenLike[], token: TokenLike, count: number): TokenLike[] => {
      const following: TokenLike[] = []
      for (const rawToken of tokens) {
        if (rawToken.file === token.file && rawToken.linenr === token.linenr && rawToken.column === token.column) {
          let current: MaybeToken = rawToken
          for (let i = 0; i < count; i += 1) {
            current = current.next
            // Skip comments
            while (current && (current.str.startsWith('/*') || current.str.startsWith('//'))) {
              current = current.next
            }
            if (!current) break
            following.push(current)
          }
        }
      }
      return following
    }

    // Zero arguments should be in form ( void )
    const checkZeroArguments = (func: FunctionLike, startCall: TokenLike): void => {
      if (!func.tokenDef) return
      if (!startCall.isRemovedVoidParameter && argumentEntries(func).length === 0) {
        if (func.tokenDef.next) this.reportError(func.tokenDef.next, 8, 2)
        else this.reportError(func.tokenDef, 8, 2)
      }
    }

    const checkDeclarationArgumentsViolations = (func: FunctionLike, startCall: TokenLike, endCall: TokenLike): void => {
      // Collect the tokens for the arguments in function definition
      const argNameTokens = new Set<TokenLike>()
      for (const [, argument] of argumentEntries(func)) {
        if (!argument.typeStartToken) continue
        if (!argument.nameToken) continue
        argNameTokens.add(argument.nameToken)
      }

      // Check if we have the same number of variables in both the declaration and the definition.
      let foundVariables = 0
      let current: MaybeToken = startCall
      while (current && current !== endCall) {
        if (current.varId) foundVariables += 1
        current = current.next
      }

      if (argNameTokens.size !== foundVariables) {
        if (func.tokenDef?.next) this.reportError(func.tokenDef.next, 8, 2)
        else if (func.tokenDef) this.reportError(func.tokenDef, 8, 2)
      }
    }

    const checkDefinitionArgumentsViolations = (func: FunctionLike, _startCall: TokenLike, endCall: TokenLike): void => {
      for (const [, argument] of argumentEntries(func)) {
        const typeStartToken = argument.typeStartToken
        if (!typeStartToken) continue

        // Arguments should have a name unless variable length arg
        if (!argument.nameToken && typeStartToken.str !== '...') {
          this.reportError(typeStartToken, 8, 2)
        }

        // Type declaration on next line (old style declaration list) is not allowed
        if (typeStartToken.linenr > endCall.linenr) {
          this.reportError(typeStartToken, 8, 2)
        }
      }
    }

    // Check arguments in function declaration
    for (const func of data.functions) {
      // Check arguments in function definition
      const tokenImpl = func.token
      if (tokenImpl) {
        const startCall = tokenImpl.next
        if (!startCall || startCall.str !== '(') continue
        const endCall = startCall.link
        if (!endCall || endCall.str !== ')') continue
        checkZeroArguments(func, startCall)
        checkDefinitionArgumentsViolations(func, startCall, endCall)
      }

      // Check arguments in function declaration
      const tokenDef = func.tokenDef
      if (tokenDef) {
        const startCall = tokenDef.next
        if (!startCall || startCall.str !== '(') continue
        const endCall = startCall.link
        if (!endCall || endCall.str !== ')') continue
        checkZeroArguments(func, startCall)
        if (tokenImpl) checkDeclarationArgumentsViolations(func, startCall, endCall)
        else checkDefinitionArgumentsViolations(func, startCall, endCall)
      }
    }

    // Check arguments in pointer declarations
    for (const variable of data.variables) {
      if (!variable.isPointer) continue
      if (!variable.nameToken) continue
      const rawTokensFollowingPtr = getFollowingRawTokens(rawTokens, variable.nameToken, 3)
      if (rawTokensFollowingPtr.length !== 3) continue

      // Compliant:           returnType (*ptrName) ( ArgType )
      // Non-compliant:       returnType (*ptrName) ( )
      const [first, second, third] = rawTokensFollowingPtr
      if (first?.str === ')' && second?.str === '(' && third?.str === ')') {
        this.reportError(variable.nameToken, 8, 2)
      }
    }
  }

  /**
   * Insert a token into a map of token lists.
   * @param dict - target map.
   * @param key - key to append under.
   * @param value - token to append.
   */
  private insert_in_dict(dict: Map<string, TokenLike[]>, key: string, value: TokenLike): void {
    const list = dict.get(key)
    if (list) list.push(value)
    else dict.set(key, [value])
  }

  /**
   * Check rule 8.4.
   * @param cfg - configuration.
   */
  misra_8_4(cfg: ConfigurationLike): void {
    for (const func of cfg.functions) {
      if (func.isStatic) continue
      if (!func.token) continue
      if (!is_source_file(func.token.file)) continue
      if (func.token !== func.tokenDef) continue
      if (func.tokenDef.str === 'main') continue
      this.reportError(func.tokenDef, 8, 4)
    }
    const extern_var_with_def = new Map<string, TokenLike[]>()
    const extern_var_without_def = new Map<string, TokenLike[]>()
    for (const variable of cfg.variables) {
      if (!variable.isGlobal) continue
      if (variable.isStatic) continue
      if (!variable.nameToken) continue
      const tok = variable.nameToken
      const next = tok.next
      if (next && next.str === ';') {
        if (next.isSplittedVarDeclEq) this.insert_in_dict(extern_var_with_def, tok.str, tok)
        else this.insert_in_dict(extern_var_without_def, tok.str, tok)
      } else {
        this.insert_in_dict(extern_var_without_def, tok.str, tok)
      }
    }

    for (const [name, tokens] of extern_var_with_def) {
      if (!extern_var_without_def.has(name)) {
        for (const tok of tokens) this.reportError(tok, 8, 4)
      }
    }

    for (const [var_str, var_tok] of extern_var_without_def) {
      let warn = true
      if (!extern_var_with_def.has(var_str)) {
        for (const tok of var_tok) {
          if (tok.variable?.isExtern) {
            warn = false
            break
          }
        }
        if (warn) {
          for (const tok of var_tok) this.reportError(tok, 8, 4)
        }
      }
    }
  }

  /**
   * Check rule 8.5.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_8_5(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryIdentifiers(dumpfile, cfg)
  }

  /**
   * Check rule 8.6.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_8_6(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryIdentifiers(dumpfile, cfg)
  }

  /**
   * Check rule 8.7.
   * @param dumpfile - dump file name.
   * @param cfg - configuration.
   */
  misra_8_7(dumpfile: string, cfg: ConfigurationLike): void {
    this.saveCtuSummaryUsage(dumpfile, cfg)
  }

  /**
   * Check rule 8.8.
   * @param cfg - configuration.
   */
  misra_8_8(cfg: ConfigurationLike): void {
    const vars = new Map<string, VariableLike[]>()
    for (const variable of cfg.variables) {
      if (variable.access !== 'Global') continue
      if (!variable.nameToken) continue
      const varname = variable.nameToken.str
      const list = vars.get(varname)
      if (list) list.push(variable)
      else vars.set(varname, [variable])
    }
    for (const varlist of vars.values()) {
      let static_var: VariableLike | null = null
      let extern_var: VariableLike | null = null
      for (const variable of varlist) {
        if (variable.isStatic) static_var = variable
        else if (variable.isExtern) extern_var = variable
      }
      if (static_var && extern_var?.nameToken) {
        this.reportError(extern_var.nameToken, 8, 8)
      }
    }
  }

  /**
   * Check rule 8.9.
   * @param cfg - configuration.
   */
  misra_8_9(cfg: ConfigurationLike): void {
    const variables = new Map<VariableLike, number>()
    for (const scope of cfg.scopes) {
      if (scope.type !== 'Function') continue
      const variables_used_in_scope: VariableLike[] = []
      let tok = scope.bodyStart
      while (tok && tok !== scope.bodyEnd) {
        if (tok.variable && tok.variable.access === 'Global' && tok.variable.isStatic) {
          if (!variables_used_in_scope.includes(tok.variable)) variables_used_in_scope.push(tok.variable)
        }
        tok = tok.next
      }
      for (const variable of variables_used_in_scope) {
        variables.set(variable, (variables.get(variable) ?? 0) + 1)
      }
    }
    for (const [variable, count] of variables) {
      if (count === 1 && variable.nameToken) this.reportError(variable.nameToken, 8, 9)
    }
  }

  /**
   * Check rule 8.10.
   * @param cfg - configuration.
   */
  misra_8_10(cfg: ConfigurationLike): void {
    for (const func of cfg.functions) {
      if (func.isInlineKeyword && !func.isStatic && func.tokenDef) {
        this.reportError(func.tokenDef, 8, 10)
      }
    }
  }

  /**
   * Check rule 8.11.
   * @param data - configuration.
   */
  misra_8_11(data: ConfigurationLike): void {
    for (const variable of data.variables) {
      const nameToken = variable.nameToken
      if (variable.isExtern && nameToken && simpleMatch(nameToken.next ?? null, '[ ]') &&
        nameToken.scope?.type === 'Global') {
        this.reportError(nameToken, 8, 11)
      }
    }
  }

  /**
   * Check rule 8.12.
   * @param data - configuration.
   */
  misra_8_12(data: ConfigurationLike): void {
    for (const scope of data.scopes) {
      if (scope.type !== 'Enum') continue
      const enum_values: Array<number | null | undefined> = []
      const implicit_enum_values: Array<number | null | undefined> = []
      let e_token: MaybeToken = scope.bodyStart?.next ?? null
      while (e_token && e_token !== scope.bodyEnd) {
        if (e_token.str === '(') {
          e_token = e_token.link
          continue
        }
        const prev = e_token.previous
        if (!prev || (prev.str !== ',' && prev.str !== '{')) {
          e_token = e_token.next
          continue
        }
        if (e_token.isName && e_token.values && e_token.values.length > 0 && e_token.valueType &&
          e_token.valueType.typeScope === scope) {
          const token_values = e_token.values.map(value => value.intvalue)
          enum_values.push(...token_values)
          if (e_token.next?.str !== '=') implicit_enum_values.push(...token_values)
        }
        e_token = e_token.next
      }
      for (const implicit_enum_value of implicit_enum_values) {
        if (enum_values.filter(value => value === implicit_enum_value).length !== 1) {
          if (scope.bodyStart) this.reportError(scope.bodyStart, 8, 12)
        }
      }
    }
  }

  /**
   * Check rule 8.14.
   * @param rawTokens - raw token list.
   */
  misra_8_14(rawTokens: TokenLike[]): void {
    for (const token of rawTokens) {
      if (token.str === 'restrict') this.reportError(token, 8, 14)
    }
  }

  /**
   * Check rule 9.2.
   * @param data - configuration.
   */
  misra_9_2(data: ConfigurationLike): void {
    misra_9_x(this, data, 902)
  }

  /**
   * Check rule 9.3.
   * @param data - configuration.
   */
  misra_9_3(data: ConfigurationLike): void {
    misra_9_x(this, data, 903)
  }

  /**
   * Check rule 9.4.
   * @param data - configuration.
   */
  misra_9_4(data: ConfigurationLike): void {
    misra_9_x(this, data, 904)
  }

  /**
   * Check rule 9.5.
   * @param data - configuration.
   * @param rawTokens - raw token list.
   */
  misra_9_5(data: ConfigurationLike, rawTokens: TokenLike[]): void {
    misra_9_x(this, data, 905, rawTokens)
  }

  /**
   * Check rule 10.1.
   * @param data - configuration.
   */
  misra_10_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!token.isOp) continue

      const left = getTernaryOperandsRecursive(token.astOperand1)
      const right = getTernaryOperandsRecursive(token.astOperand2)
      const leftList: MaybeToken[] = left.length > 0 ? left : [token.astOperand1]
      const rightList: MaybeToken[] = right.length > 0 ? right : [token.astOperand2]
      for (const t1 of leftList) {
        for (const t2 of rightList) {
          const e1 = getEssentialTypeCategory(t1)
          const e2 = getEssentialTypeCategory(t2)
          if (!e1 || !e2) continue
          if (token.str === '<<' || token.str === '>>') {
            if (!isUnsignedType(e1) || (!isUnsignedType(e2) && !token.astOperand2?.isNumber)) {
              this.reportError(token, 10, 1)
            }
          } else if (token.str === '~' || token.str === '&' || token.str === '|' || token.str === '^') {
            const e1_et = getEssentialType(token.astOperand1)
            const e2_et = getEssentialType(token.astOperand2)
            if (e1_et === 'char' || e2_et === 'char') {
              this.reportError(token, 10, 1)
            }
          }
        }
      }
    }
  }

  /**
   * Check rule 10.2.
   * @param data - configuration.
   */
  misra_10_2(data: ConfigurationLike): void {
    const isEssentiallySignedOrUnsigned = (op: MaybeToken): boolean => {
      const e = getEssentialType(op)
      if (!e) return false
      const first = e.split(' ')[0] ?? ''
      return first === 'unsigned' || first === 'signed'
    }

    const isEssentiallyChar = (op: MaybeToken): boolean => {
      if (!op) return false
      if (op.str === '+') {
        return isEssentiallyChar(op.astOperand1) || isEssentiallyChar(op.astOperand2)
      }
      return op.isChar
    }

    for (const token of data.tokenlist) {
      if (token.str !== '+' && token.str !== '-') continue

      if (!isEssentiallyChar(token.astOperand1) && !isEssentiallyChar(token.astOperand2)) continue

      if (token.str === '+') {
        if (isEssentiallyChar(token.astOperand1) && !isEssentiallySignedOrUnsigned(token.astOperand2)) {
          this.reportError(token, 10, 2)
        }
        if (isEssentiallyChar(token.astOperand2) && !isEssentiallySignedOrUnsigned(token.astOperand1)) {
          this.reportError(token, 10, 2)
        }
      }

      if (token.str === '-') {
        const e1 = getEssentialType(token.astOperand1)
        if (e1 && e1.split(' ').slice(-1)[0] !== 'char') {
          this.reportError(token, 10, 2)
        }
        if (!isEssentiallyChar(token.astOperand2) && !isEssentiallySignedOrUnsigned(token.astOperand2)) {
          this.reportError(token, 10, 2)
        }
      }
    }
  }

  /**
   * Check rule 10.3.
   * @param cfg - configuration.
   */
  misra_10_3(cfg: ConfigurationLike): void {
    const get_category = (essential_type: string | null): string | null => {
      if (essential_type) {
        if (essential_type === 'bool' || essential_type === 'char') return essential_type
        if (['float', 'double'].includes(essential_type.split(' ').slice(-1)[0] ?? '')) return 'floating'
        if (['unsigned', 'signed'].includes(essential_type.split(' ')[0] ?? '')) return essential_type.split(' ')[0] ?? null
      }
      return null
    }
    for (const tok of cfg.tokenlist) {
      if (tok.isAssignmentOp) {
        const lhs = getEssentialType(tok.astOperand1)
        const rhs = getEssentialType(tok.astOperand2)
        if (lhs === null || rhs === null) continue
        const lhs_category = get_category(lhs)
        const rhs_category = get_category(rhs)
        if (lhs_category && rhs_category && lhs_category !== rhs_category &&
          rhs_category !== 'signed' && rhs_category !== 'unsigned') {
          this.reportError(tok, 10, 3)
        }
        const rhsToken = tok.astOperand2
        if (bitsOfEssentialType(lhs) < bitsOfEssentialType(rhs) &&
          (lhs !== 'bool' || !(rhsToken && (rhsToken.str === '0' || rhsToken.str === '1')))) {
          this.reportError(tok, 10, 3)
        }
      }
    }
  }

  /**
   * Check rule 10.4.
   * @param data - configuration.
   */
  misra_10_4(data: ConfigurationLike): void {
    const op = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '+=', '-=', ':'])
    for (const token of data.tokenlist) {
      if (!op.has(token.str) && !token.isComparisonOp) continue
      if (!token.astOperand1 || !token.astOperand2) continue
      if (!token.astOperand1.valueType || !token.astOperand2.valueType) continue
      const op1 = token.astOperand1
      const op2 = token.astOperand2
      let e1: string | null
      let e2: string | null
      if ((op.has(op1.str) || op1.isComparisonOp) && (op.has(op2.str) || op2.isComparisonOp)) {
        const pair = getEssentialCategorylist(op1.astOperand2, op2.astOperand1)
        e1 = pair[0]
        e2 = pair[1]
      } else if (op.has(op1.str) || op1.isComparisonOp) {
        const pair = getEssentialCategorylist(op1.astOperand2, op2)
        e1 = pair[0]
        e2 = pair[1]
      } else if (op.has(op2.str) || op2.isComparisonOp) {
        const pair = getEssentialCategorylist(op1, op2.astOperand1)
        e1 = pair[0]
        e2 = pair[1]
      } else {
        const pair = getEssentialCategorylist(op1, op2)
        e1 = pair[0]
        e2 = pair[1]
      }
      if (token.str === '+=' || token.str === '+') {
        if (e1 === 'char' && (e2 === 'signed' || e2 === 'unsigned')) continue
        if (e2 === 'char' && (e1 === 'signed' || e1 === 'unsigned')) continue
      }
      if (token.str === '-=' || token.str === '-') {
        if (e1 === 'char' && (e2 === 'signed' || e2 === 'unsigned')) continue
      }
      if (e1 && e2 && e1.includes('Anonymous') && (e2 === 'signed' || e2 === 'unsigned')) continue
      if (e1 && e2 && e2.includes('Anonymous') && (e1 === 'signed' || e1 === 'unsigned')) continue
      if (e1 && e2 && e1 !== e2) this.reportError(token, 10, 4)
    }
  }

  /**
   * Check rule 10.5.
   * @param cfg - configuration.
   */
  misra_10_5(cfg: ConfigurationLike): void {
    const get_essential_category = (token: MaybeToken): string | null => {
      const essential_type = getEssentialType(token)
      if (essential_type) {
        if (essential_type === 'bool' || essential_type === 'char') return essential_type
        if (['float', 'double'].includes(essential_type.split(' ').slice(-1)[0] ?? '')) return 'floating'
        if (['unsigned', 'signed'].includes(essential_type.split(' ')[0] ?? '')) return essential_type.split(' ')[0] ?? null
      }
      return null
    }
    for (const token of cfg.tokenlist) {
      if (!isCast(token)) continue
      const to_type = get_essential_category(token)
      if (to_type === null) continue
      const from_type = get_essential_category(token.astOperand1)
      if (from_type === null) continue
      if (to_type === from_type) continue
      if (to_type === 'bool' || from_type === 'bool') {
        if (token.astOperand1?.isInt && token.astOperand1.getKnownIntValue() === 1) continue
        this.reportError(token, 10, 5)
        continue
      }
      if (to_type === 'enum') {
        this.reportError(token, 10, 5)
        continue
      }
      if (from_type === 'float' && to_type === 'char') {
        this.reportError(token, 10, 5)
        continue
      }
      if (from_type === 'char' && to_type === 'float') {
        this.reportError(token, 10, 5)
        continue
      }
    }
  }

  /**
   * Check rule 10.6.
   * @param data - configuration.
   */
  misra_10_6(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== '=' || !token.astOperand1 || !token.astOperand2) continue
      if (!is_composite_expr(token.astOperand2)) continue
      const vt1 = token.astOperand1.valueType
      const vt2 = token.astOperand2.valueType
      if (!vt1 || vt1.pointer > 0) continue
      if (!vt2 || vt2.pointer > 0) continue
      const e = isCast(token.astOperand2) ? vt2.type : getEssentialType(token.astOperand2)
      if (!e) continue
      if (e === 'char' && vt1.type === 'int') {
        // When arithmetic operations are performed on char values, they are usually promoted to int
        continue
      }
      const lhsbits = vt1.bits ? vt1.bits : bitsOfEssentialType(vt1.type)
      if (lhsbits > bitsOfEssentialType(e)) this.reportError(token, 10, 6)
    }
  }

  /**
   * Check rule 10.7.
   * @param cfg - configuration.
   */
  misra_10_7(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (!token.astOperand1 || !token.astOperand2) continue
      if (!token.isArithmeticalOp) continue
      if (!is_composite_expr(token)) continue
      const parent = token.astParent
      if (!parent) continue
      if (!parent.isArithmeticalOp) {
        if (!parent.isAssignmentOp) continue
        if (parent.str === '=') continue
      }
      const token_type = getEssentialType(token)
      if (token_type === null) continue
      const sibling = token === parent.astOperand2 ? parent.astOperand1 : parent.astOperand2
      const sibling_type = getEssentialType(sibling)
      if (sibling_type === null) continue
      const b1 = bitsOfEssentialType(token_type)
      const b2 = bitsOfEssentialType(sibling_type)
      if (b1 > 0 && b1 < b2) this.reportError(token, 10, 7)
    }
  }

  /**
   * Check rule 10.8.
   * @param data - configuration.
   */
  misra_10_8(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!isCast(token)) continue
      if (!token.valueType || token.valueType.pointer > 0) continue
      const op1 = token.astOperand1
      if (!op1 || !op1.valueType || op1.valueType.pointer > 0) continue
      if (!op1.astOperand1) continue
      if (!['+', '-', '*', '/', '%', '&', '|', '^', '>>', '<<', '?', ':', '~'].includes(op1.str)) continue
      if (op1.str !== '~' && !op1.astOperand2) continue
      let e2: string | null
      if (op1.str === '~') {
        e2 = getEssentialTypeCategory(op1.astOperand1)
      } else {
        const [cat1, cat2] = getEssentialCategorylist(op1.astOperand1, op1.astOperand2)
        if (cat1 !== cat2) continue
        e2 = cat1
      }
      const e1 = getEssentialTypeCategory(token)
      if (e1 !== e2) {
        this.reportError(token, 10, 8)
      } else {
        const e = getEssentialType(op1)
        if (!e) continue
        if (bitsOfEssentialType(token.valueType.type) > bitsOfEssentialType(e)) {
          this.reportError(token, 10, 8)
        }
      }
    }
  }

  /**
   * Check rule 11.1.
   * @param data - configuration.
   */
  misra_11_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      const to_from = get_type_conversion_to_from(token)
      if (to_from === null) continue
      const from_type = get_function_pointer_type(to_from[1])
      if (from_type === null) continue
      const to_type = get_function_pointer_type(to_from[0])
      if (to_type === null || to_type !== from_type) this.reportError(token, 11, 1)
    }
  }

  /**
   * Check rule 11.2.
   * @param data - configuration.
   */
  misra_11_2(data: ConfigurationLike): void {
    const get_pointer_type = (type_token: MaybeToken): MaybeToken => {
      let current = type_token
      while (current && (current.str === 'const' || current.str === 'struct')) current = current.next
      if (!current) return null
      if (!current.isName) return null
      return current.next?.str === '*' ? current : null
    }

    const incomplete_types: string[] = []

    for (const token of data.tokenlist) {
      if (token.str === 'struct' && token.next && token.next.next && token.next.isName && token.next.next.str === ';') {
        incomplete_types.push(token.next.str)
      }
      const to_from = get_type_conversion_to_from(token)
      if (to_from === null) continue
      const to_pointer_type_token = get_pointer_type(to_from[0])
      if (!to_pointer_type_token) continue
      const from_pointer_type_token = get_pointer_type(to_from[1])
      if (!from_pointer_type_token) continue
      if (to_pointer_type_token.str === from_pointer_type_token.str) continue
      if ((!from_pointer_type_token.typeScope && incomplete_types.includes(from_pointer_type_token.str)) ||
        (!to_pointer_type_token.typeScope && incomplete_types.includes(to_pointer_type_token.str))) {
        this.reportError(token, 11, 2)
      }
    }
  }

  /**
   * Check rule 11.3.
   * @param data - configuration.
   */
  misra_11_3(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!isCast(token)) continue
      const vt1 = token.valueType
      const vt2 = token.astOperand1?.valueType
      if (!vt1 || !vt2) continue
      if (vt1.type === 'void' || vt2.type === 'void') continue
      if ((vt1.pointer > 0 && vt1.type === 'record' &&
        vt2.pointer > 0 && vt2.type === 'record' &&
        vt1.typeScopeId !== vt2.typeScopeId) ||
        (vt1.pointer === vt2.pointer && vt1.pointer > 0 &&
          vt1.type !== vt2.type && vt1.type !== 'char')) {
        this.reportError(token, 11, 3)
      }
    }
  }

  /**
   * Check rule 11.4.
   * @param data - configuration.
   */
  misra_11_4(data: ConfigurationLike): void {
    // Get list of macro definitions
    const macros = new Map<string, DirectiveLike[]>()
    for (const directive of data.directives) {
      // #define X ((peripheral_t *)0x40000U)
      const res = /^#define ([A-Za-z0-9_]+).*/.exec(directive.str)
      if (res) {
        const name = res[1] ?? ''
        const list = macros.get(name)
        if (list) list.push(directive)
        else macros.set(name, [directive])
      }
    }

    // If macro definition is non-compliant then warn about the macro definition instead of
    // the macro usages. To reduce diagnostics for a non-compliant macro.
    const bad_macros: string[] = []
    for (const token of data.tokenlist) {
      if (!isCast(token)) continue
      const vt1 = token.valueType
      const op1 = token.astOperand1
      const vt2 = op1?.valueType
      if (!vt1 || !op1 || !vt2) continue
      if (vt2.pointer > 0 && vt1.pointer === 0 && (vt1.isIntegral() || vt1.isEnum()) && vt2.type !== 'void') {
        this.reportError(token, 11, 4)
      } else if (vt1.pointer > 0 && vt2.pointer === 0 && (vt2.isIntegral() || vt2.isEnum()) && vt1.type !== 'void') {
        if (token.macroName !== null && token.macroName !== undefined &&
          token.macroName === op1.macroName &&
          op1.isInt &&
          token.link?.previous?.str === '*' &&
          token.macroName === token.link.previous.macroName &&
          macros.has(token.macroName) &&
          (macros.get(token.macroName)?.length ?? 0) === 1) {
          if (!bad_macros.includes(token.macroName)) {
            bad_macros.push(token.macroName)
            const definition = macros.get(token.macroName)?.[0]
            if (definition) this.reportError(definition, 11, 4)
          }
          continue
        }
        this.reportError(token, 11, 4)
      }
    }
  }

  /**
   * Check rule 11.5.
   * @param data - configuration.
   */
  misra_11_5(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!isCast(token)) {
        if (token.astOperand1 && token.astOperand2 && token.str === '=' && token.next?.str !== '(') {
          const vt1 = token.astOperand1.valueType
          const vt2 = token.astOperand2.valueType
          if (!vt1 || !vt2) continue
          if (vt1.pointer > 0 && vt1.type !== 'void' && vt2.pointer === vt1.pointer && vt2.type === 'void') {
            this.reportError(token, 11, 5)
          }
        }
        continue
      }
      if (token.astOperand1?.astOperand1 &&
        ['malloc', 'calloc', 'realloc', 'free'].includes(token.astOperand1.astOperand1.str)) {
        continue
      }
      const vt1 = token.valueType
      const vt2 = token.astOperand1?.valueType
      if (!vt1 || !vt2) continue
      if (vt1.pointer > 0 && vt1.type !== 'void' && vt2.pointer === vt1.pointer && vt2.type === 'void') {
        this.reportError(token, 11, 5)
      }
    }
  }

  /**
   * Check rule 11.6.
   * @param data - configuration.
   */
  misra_11_6(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!isCast(token)) continue
      const vt1 = token.valueType
      const vt2 = token.astOperand1?.valueType
      if (!vt1 || !vt2) continue
      if ((vt1.pointer === 1 && vt1.type === 'void' && vt2.pointer === 0 &&
        token.astOperand1?.getKnownIntValue() !== 0) ||
        (vt1.pointer === 0 && vt1.type !== 'void' && vt2.pointer === 1 && vt2.type === 'void')) {
        this.reportError(token, 11, 6)
      }
    }
  }

  /**
   * Check rule 11.7.
   * @param data - configuration.
   */
  misra_11_7(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!isCast(token)) continue
      const vt1 = token.valueType
      const vt2 = token.astOperand1?.valueType
      if (!vt1 || !vt2) continue
      if (token.astOperand1?.astOperand1) continue
      if ((vt2.pointer > 0 && vt1.pointer === 0 &&
        !vt1.isIntegral() && !vt1.isEnum() && vt1.type !== 'void') ||
        (vt1.pointer > 0 && vt2.pointer === 0 &&
          !vt2.isIntegral() && !vt2.isEnum() && vt1.type !== 'void')) {
        this.reportError(token, 11, 7)
      }
    }
  }

  /**
   * Check rule 11.8.
   * @param data - configuration.
   */
  misra_11_8(data: ConfigurationLike): void {
    // TODO: reuse code in CERT-EXP05
    for (const token of data.tokenlist) {
      if (isCast(token)) {
        // C-style cast
        if (!token.valueType) continue
        if (!token.astOperand1?.valueType) continue
        if (token.valueType.pointer === 0) continue
        if (token.astOperand1.valueType.pointer === 0) continue
        const const1 = token.valueType.constness
        const const2 = token.astOperand1.valueType.constness
        if ((const1 % 2) < (const2 % 2)) this.reportError(token, 11, 8)
      } else if (token.str === '(' && token.astOperand1 && token.astOperand2 && token.astOperand1.function) {
        // Function call
        const func = token.astOperand1.function
        const args = getArguments(token)
        for (const [argnr, argvar] of argumentEntries(func)) {
          if (argnr < 1 || argnr > args.length) continue
          if (!argvar.isPointer) continue
          const argtok = args[argnr - 1]
          if (!argtok || !argtok.valueType) continue
          if (argtok.valueType.pointer === 0) continue
          const const1 = argvar.constness
          const const2 = argtok.valueType.constness
          if ((const1 % 2) < (const2 % 2)) this.reportError(token, 11, 8)
        }
      }
    }
  }

  /**
   * Check rule 11.9.
   * @param data - configuration.
   */
  misra_11_9(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.astOperand1 && token.astOperand2 && ['=', '==', '!=', '?', ':'].includes(token.str)) {
        const vt1 = token.astOperand1.valueType
        const vt2 = token.astOperand2.valueType
        if (!vt1 || !vt2) continue
        if (vt1.pointer > 0 && vt2.pointer === 0 && token.astOperand2.str === 'NULL') continue
        const values = token.astOperand2.values
        if (values && values.length > 0 && vt1.pointer > 0 && vt2.pointer === 0) {
          if (token.astOperand2.getValue(0)) this.reportError(token, 11, 9)
        }
      }
    }
  }

  /**
   * Check rule 12.1 for sizeof expressions.
   * @param rawTokens - raw token list.
   */
  misra_12_1_sizeof(rawTokens: TokenLike[]): void {
    let state = 0
    const compiled = /^[a-zA-Z_]/
    for (const tok of rawTokens) {
      if (tok.str.startsWith('//') || tok.str.startsWith('/*')) continue
      if (tok.str === 'sizeof') {
        state = 1
      } else if (state === 1) {
        if (compiled.test(tok.str)) state = 2
        else state = 0
      } else if (state === 2) {
        if (['+', '-', '*', '/', '%'].includes(tok.str)) this.reportError(tok, 12, 1)
        else state = 0
      }
    }
  }

  /**
   * Check rule 12.1.
   * @param data - configuration.
   */
  misra_12_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      const p = getPrecedence(token)
      if (p < 2 || p > 12) continue
      const p1 = getPrecedence(token.astOperand1)
      if (p < p1 && p1 <= 12 && numberOfParentheses(token.astOperand1, token)) {
        this.reportError(token, 12, 1)
        continue
      }
      const p2 = getPrecedence(token.astOperand2)
      if (p < p2 && p2 <= 12 && numberOfParentheses(token, token.astOperand2)) {
        this.reportError(token, 12, 1)
        continue
      }
    }
  }

  /**
   * Check rule 12.2.
   * @param data - configuration.
   */
  misra_12_2(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== '<<' && token.str !== '>>') continue
      const operand2 = token.astOperand2
      if (!operand2 || !operand2.values || operand2.values.length === 0) continue
      let maxval = 0
      for (const val of operand2.values) {
        if (val.intvalue && val.intvalue > maxval) maxval = val.intvalue
      }
      if (maxval === 0) continue
      const sz = bitsOfEssentialType(getEssentialType(token.astOperand1))
      if (sz <= 0) continue
      if (maxval >= sz) this.reportError(token, 12, 2)
    }
  }

  /**
   * Check rule 12.3.
   * @param data - configuration.
   */
  misra_12_3(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === ';' && token.isSplittedVarDeclComma) {
        this.reportError(token, 12, 3)
      }
      if (token.str === ',' && token.astParent && token.astParent.str === ';') {
        this.reportError(token, 12, 3)
      }
      if (token.str === ',' && !token.astParent) {
        if (token.scope?.type === 'Class' || token.scope?.type === 'Struct') {
          // Is this initlist..
          let tok: MaybeToken = token
          while (tok && tok.str === ',') {
            tok = tok.next
            if (tok && tok.next && tok.isName && tok.next.str === '(') {
              tok = tok.next.link?.next ?? null
            }
          }
          if (tok?.str === '{') {
            // This comma is used in initlist, do not warn
            continue
          }
        }
        let prev = token.previous
        while (prev) {
          if (prev.str === ';') {
            this.reportError(token, 12, 3)
            break
          }
          if (prev.str === '(' || prev.str === '{' || prev.str === '[') break
          if (prev.str === ')' || prev.str === '}' || prev.str === ']') {
            prev = prev.link ?? null
            if (!prev) break
          }
          prev = prev.previous
        }
      }
    }
  }

  /**
   * Check one expression for rule 12.4.
   * @param expr - expression token.
   */
  misra_12_4_check_expr(expr: TokenLike): void {
    if (!expr.astOperand2 || !expr.astOperand1) return
    const vt = expr.valueType
    if (!vt) return
    if (vt.sign !== 'unsigned') return
    if (vt.pointer > 0) return
    if (!vt.isIntegral()) return
    const op1 = expr.astOperand1.getKnownIntValue()
    if (op1 === null || op1 === undefined) return
    const op2 = expr.astOperand2.getKnownIntValue()
    if (op2 === null || op2 === undefined) return
    const bits = bitsOfEssentialType('unsigned ' + (vt.type ?? ''))
    if (bits <= 0 || bits >= 64) return
    const max_value = (2 ** bits) - 1
    if (!is_constant_integer_expression(expr)) return
    if ((expr.str === '+' && op1 + op2 > max_value) ||
      (expr.str === '-' && op1 - op2 < 0) ||
      (expr.str === '*' && op1 * op2 > max_value)) {
      this.reportError(expr, 12, 4)
    }
  }

  /**
   * Check rule 12.4.
   * @param cfg - configuration.
   */
  misra_12_4(cfg: ConfigurationLike): void {
    if (cfg.tokenlist.length === 0) return
    let expr: MaybeToken = cfg.tokenlist[0] ?? null
    while (expr && expr.next) {
      expr = expr.next
      if (expr.str === '?' && expr.astOperand2?.str === ':') {
        const colon: MaybeToken = expr.astOperand2
        const known_value = expr.astOperand1?.getKnownIntValue() ?? null
        if (known_value === 1) {
          let tok: MaybeToken = expr
          while (tok && tok !== colon) {
            this.misra_12_4_check_expr(tok)
            tok = tok.next
          }
          expr = tok
          while (expr && expr.str !== ';' && expr.str !== '{' && expr.str !== '}') {
            expr = expr.next
          }
          continue
        }
        if (known_value === 0) expr = colon
      }
      this.misra_12_4_check_expr(expr)
    }
  }

  /**
   * Check rule 13.1.
   * @param data - configuration.
   */
  misra_13_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (simpleMatch(token, ') {') && (token.next?.astParent ?? null) === (token.link ?? null)) {
        // pass
      } else if (!simpleMatch(token, '= {')) {
        continue
      }
      const init = token.next
      if (!init) continue
      const end = init.link
      if (!end) continue // syntax is broken

      let tn: MaybeToken = init
      while (tn && tn !== end) {
        if (tn.str === '[' && tn.link) {
          tn = tn.link
          if (tn.next && tn.next.str === '=') {
            tn = tn.next.next
            continue
          }
          break
        }
        if (tn.str === '.' && tn.next && tn.next.isName) {
          tn = tn.next
          if (tn.next && tn.next.str === '=') {
            tn = tn.next.next
          }
          continue
        }
        if (tn.str === '++' || tn.str === '--' || tn.isAssignmentOp) {
          this.reportError(init, 13, 1)
        }
        tn = tn.next
      }
    }
  }

  /**
   * Check rule 13.3.
   * @param data - configuration.
   */
  misra_13_3(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== '++' && token.str !== '--') continue
      let astTop: TokenLike = token
      while (astTop.astParent && astTop.astParent.str !== ',' && astTop.astParent.str !== ';') {
        astTop = astTop.astParent
      }
      if (countSideEffects(astTop) >= 2) this.reportError(astTop, 13, 3)
    }
  }

  /**
   * Check rule 13.4.
   * @param data - configuration.
   */
  misra_13_4(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== '=') continue
      if (!token.astParent) continue
      if (!token.astOperand1 || !token.astOperand2) continue
      if (token.astOperand1.str === '[' &&
        (token.astOperand1.previous?.str === '{' || token.astOperand1.previous?.str === ',')) {
        continue
      }
      if (token.astParent.str !== ',' && token.astParent.str !== ';' && token.astParent.str !== '{') {
        this.reportError(token, 13, 4)
      }
    }
  }

  /**
   * Check rule 13.5.
   * @param data - configuration.
   */
  misra_13_5(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.isLogicalOp && countSideEffectsRecursive(token.astOperand2) > 0) {
        this.reportError(token, 13, 5)
      }
    }
  }

  /**
   * Check rule 13.6.
   * @param data - configuration.
   */
  misra_13_6(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === 'sizeof' && countSideEffectsRecursive(token.next) > 0) {
        this.reportError(token, 13, 6)
      }
    }
  }

  /**
   * Check rule 14.1.
   * @param data - configuration.
   */
  misra_14_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === 'for') {
        const exprs = getForLoopExpressions(token)
        if (!exprs) continue
        for (const counter of findCounterTokens(exprs[1])) {
          if (counter.valueType && counter.valueType.isFloat()) {
            this.reportError(token, 14, 1)
          }
        }
      } else if (token.str === 'while') {
        if (isFloatCounterInWhileLoop(token)) this.reportError(token, 14, 1)
      }
    }
  }

  /**
   * Check rule 14.2.
   * @param data - configuration.
   */
  misra_14_2(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== 'for') continue
      const expressions = getForLoopExpressions(token)
      if (!expressions) continue
      const firstClause = expressions[0]
      if (firstClause && !firstClause.isAssignmentOp) {
        if (firstClause.str !== '(' || !firstClause.previous?.isName) {
          this.reportError(token, 14, 2)
        }
      }
      if (countSideEffectsRecursive(expressions[1]) > 0) this.reportError(token, 14, 2)
      if (countSideEffectsRecursive(expressions[2]) > 1) this.reportError(token, 14, 2)

      const counters = getForLoopCounterVariables(token, data)
      if (!counters) continue
      const [counter_vars_first_clause, counter_vars_exit_modified] = counters
      if (counter_vars_exit_modified.size === 0) {
        // if it's not possible to identify a loop counter, all 3 clauses must be empty
        for (let idx = 0; idx < expressions.length; idx += 1) {
          if (expressions[idx]) {
            this.reportError(token, 14, 2)
            break
          }
        }
      } else if (counter_vars_exit_modified.size > 1) {
        // there shall be a single loop counter
        this.reportError(token, 14, 2)
      } else {
        const loop_counter = counter_vars_exit_modified.values().next().value
        // if the first clause is not empty, then it shall (declare and) initialize the loop counter
        if (loop_counter && expressions[0] !== null && expressions[0] !== undefined &&
          !counter_vars_first_clause.has(loop_counter)) {
          this.reportError(token, 14, 2)
        }

        // Inspect modification of loop counter in loop body
        const body_scope = token.next?.link?.next?.scope
        if (!body_scope) continue
        let tn = body_scope.bodyStart
        while (tn && tn !== body_scope.bodyEnd) {
          if (tn.variable === loop_counter) {
            if (tn.next) {
              // TODO: Check modifications in function calls
              if (countSideEffectsRecursive(tn.next) > 0) this.reportError(tn, 14, 2)
            }
          }
          tn = tn.next
        }
      }
    }
  }

  /**
   * Check rule 14.4.
   * @param data - configuration.
   */
  misra_14_4(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== '(') continue
      if (!token.astOperand1 || (token.astOperand1.str !== 'if' && token.astOperand1.str !== 'while')) continue
      if (isBoolExpression(token.astOperand2)) continue
      if (token.astOperand2?.valueType) this.reportError(token, 14, 4)
    }
  }

  /**
   * Check rule 15.1.
   * @param data - configuration.
   */
  misra_15_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === 'goto') this.reportError(token, 15, 1)
    }
  }

  /**
   * Check rule 15.2.
   * @param data - configuration.
   */
  misra_15_2(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== 'goto') continue
      if (!token.next || !token.next.isName) continue
      if (!findGotoLabel(token)) this.reportError(token, 15, 2)
    }
  }

  /**
   * Check rule 15.3.
   * @param data - configuration.
   */
  misra_15_3(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== 'goto') continue
      if (!token.next || !token.next.isName) continue
      const tok = findGotoLabel(token)
      if (!tok) continue
      let scope = token.scope
      while (scope && scope !== tok.scope) scope = scope.nestedIn
      if (!scope) {
        this.reportError(token, 15, 3)
      } else if (scope.type === 'Switch') {
        // Jump crosses from one switch-clause to another is non-compliant
        // Search for start of a current case block
        let tcase_start: MaybeToken = token
        while (tcase_start && tcase_start.str !== 'case' && tcase_start.str !== 'default') {
          tcase_start = tcase_start.previous
        }
        // Make sure that goto label doesn't occurs in the other switch-clauses
        if (tcase_start) {
          let t = scope.bodyStart
          let in_this_case = false
          while (t && t !== scope.bodyEnd) {
            if (t === tcase_start) in_this_case = true
            if (in_this_case && t.str !== 'case' && t.str !== 'default') in_this_case = false
            if (t === tok && !in_this_case) {
              this.reportError(token, 15, 3)
              break
            }
            t = t.next
          }
        }
      }
    }
  }

  /**
   * Check rule 15.4.
   * @param data - configuration.
   */
  misra_15_4(data: ConfigurationLike): void {
    // Return a list of scopes affected by a break or goto
    const getLoopsAffectedByBreak = (knownLoops: ScopeLike[], scope: MaybeScope, isGoto: boolean): void => {
      if (scope && scope.type && scope.type !== 'Global' && scope.type !== 'Function') {
        if (!isGoto && scope.type === 'Switch') return
        if (scope.type === 'For' || scope.type === 'While' || scope.type === 'Do') {
          knownLoops.push(scope)
          if (!isGoto) return
        }
        getLoopsAffectedByBreak(knownLoops, scope.nestedIn, isGoto)
      }
    }

    const loopWithBreaks = new Map<ScopeLike, number>()
    for (const token of data.tokenlist) {
      if (token.str !== 'break' && token.str !== 'goto') continue
      const affectedLoopScopes: ScopeLike[] = []
      getLoopsAffectedByBreak(affectedLoopScopes, token.scope, token.str === 'goto')
      for (const scope of affectedLoopScopes) {
        loopWithBreaks.set(scope, (loopWithBreaks.get(scope) ?? 0) + 1)
      }
    }

    for (const [scope, breakCount] of loopWithBreaks) {
      if (breakCount > 1 && scope.bodyStart) this.reportError(scope.bodyStart, 15, 4)
    }
  }

  /**
   * Check rule 15.5.
   * @param data - configuration.
   */
  misra_15_5(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === 'return' && token.scope?.type !== 'Function') {
        this.reportError(token, 15, 5)
      }
    }
  }

  /**
   * Check rule 15.6.
   * @param rawTokens - raw token list.
   */
  misra_15_6(rawTokens: TokenLike[]): void {
    let state = 0
    let indent = 0
    let tok1: MaybeToken = null

    const tokAt = (tok: MaybeToken, index: number): MaybeToken => {
      let current = tok
      let i = index
      while (i < 0 && current) {
        current = current.previous
        if (current && (current.str.startsWith('//') || current.str.startsWith('/*'))) continue
        i += 1
      }
      while (i > 0 && current) {
        current = current.next
        if (current && (current.str.startsWith('//') || current.str.startsWith('/*'))) continue
        i -= 1
      }
      return current
    }

    const strtokens = (tok: MaybeToken, i1: number, i2: number): string => {
      const start = tokAt(tok, i1)
      const end = tokAt(tok, i2)
      let current = start
      let s = ''
      while (current !== end) {
        if (!current) break
        if (current.str.startsWith('//') || current.str.startsWith('/*')) {
          current = current.next
          continue
        }
        s += ' ' + current.str
        current = current.next
      }
      s += ' ' + (end?.str ?? '')
      return s.slice(1)
    }

    for (const token of rawTokens) {
      if (token.str === 'if' || token.str === 'for' || token.str === 'while') {
        if (strtokens(token, -1, 0) === '# if') continue
        if (strtokens(token, -1, 0) === '} while') {
          // is there a 'do { .. } while'?
          const start = rawlink(tokAt(token, -1))
          if (start && strtokens(start, -1, 0) === 'do {') continue
        }
        if (state === 2 && tok1) this.reportError(tok1, 15, 6)
        state = 1
        indent = 0
        tok1 = token
      } else if (token.str === 'else') {
        if (strtokens(token, -1, 0) === '# else') continue
        if (strtokens(token, 0, 1) === 'else if') continue
        if (state === 2 && tok1) this.reportError(tok1, 15, 6)
        state = 2
        indent = 0
        tok1 = token
      } else if (state === 1) {
        if (indent === 0 && token.str !== '(') {
          state = 0
          continue
        }
        if (token.str === '(') indent += 1
        else if (token.str === ')') {
          if (indent === 0) state = 0
          else if (indent === 1) state = 2
          indent -= 1
        }
      } else if (state === 2) {
        if (token.str.startsWith('//') || token.str.startsWith('/*')) continue
        state = 0
        if (token.str !== '{' && token.str !== '#') {
          if (tok1) this.reportError(tok1, 15, 6)
        }
      }
    }
  }

  /**
   * Check rule 15.7.
   * @param data - configuration.
   */
  misra_15_7(data: ConfigurationLike): void {
    for (const scope of data.scopes) {
      if (scope.type !== 'Else') continue
      if (!simpleMatch(scope.bodyStart, '{ if (')) continue
      if ((scope.bodyStart?.column ?? 0) > 0) continue
      const tok = scope.bodyStart?.next?.next?.link ?? null
      if (!simpleMatch(tok, ') {')) continue
      const endTok = tok?.next?.link ?? null
      if (!endTok) continue
      if (!simpleMatch(endTok, '} else')) this.reportError(endTok, 15, 7)
    }
  }

  /**
   * Check rule 16.1.
   * @param cfg - configuration.
   */
  misra_16_1(cfg: ConfigurationLike): void {
    for (const scope of cfg.scopes) {
      if (scope.type !== 'Switch') continue
      let in_case_or_default = false
      let tok: MaybeToken = scope.bodyStart?.next ?? null
      while (tok && tok !== scope.bodyEnd) {
        if (!in_case_or_default) {
          if (tok.str !== 'case' && tok.str !== 'default') this.reportError(tok, 16, 1)
          else in_case_or_default = true
        } else {
          if (simpleMatch(tok, 'break ;')) {
            in_case_or_default = false
            tok = tok.next
          }
        }
        if (tok && tok.str === '{') {
          tok = tok.link ?? null
          if (tok && tok.scope?.type === 'Unconditional' &&
            simpleMatch(tok.previous?.previous ?? null, 'break ;')) {
            in_case_or_default = false
          }
        }
        tok = tok?.next ?? null
      }
    }
  }

  /**
   * Check rule 16.2.
   * @param data - configuration.
   */
  misra_16_2(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === 'case' && token.scope?.type !== 'Switch') this.reportError(token, 16, 2)
    }
  }

  /**
   * Check rule 16.3.
   * @param rawTokens - raw token list.
   */
  misra_16_3(rawTokens: TokenLike[]): void {
    const STATE_NONE = 0 // default state, not in switch case/default block
    const STATE_BREAK = 1 // break/comment is seen but not its ';'
    const STATE_OK = 2 // a case/default is allowed (we have seen 'break;'/'comment'/'{'/attribute)
    const STATE_SWITCH = 3 // walking through switch statement scope

    let directive: MaybeToken = null
    let state = STATE_NONE
    let end_switch_token: MaybeToken = null // end '}' for the switch scope
    for (const token of rawTokens) {
      if (simpleMatch(token, '# define') || simpleMatch(token, '# pragma')) directive = token
      if (directive) {
        if (token.linenr !== directive.linenr) directive = null
        else continue
      }

      // Find switch scope borders
      if (token.str === 'switch') state = STATE_SWITCH
      if (state === STATE_SWITCH) {
        if (token.str === '{') end_switch_token = findRawLink(token)
        else continue
      }

      if (token.str === 'break' || token.str === 'return' || token.str === 'throw') {
        state = STATE_BREAK
      } else if (token.str === ';') {
        if (state === STATE_BREAK) state = STATE_OK
        else if (token.next && token.next === end_switch_token) this.reportError(token.next, 16, 3)
        else state = STATE_NONE
      } else if (token.str.startsWith('/*') || token.str.startsWith('//')) {
        if (token.str.toLowerCase().includes('fallthrough')) state = STATE_OK
      } else if (simpleMatch(token, '[ [ fallthrough ] ] ;')) {
        state = STATE_BREAK
      } else if (token.str === '{') {
        state = STATE_OK
      } else if (token.str === '}' && state === STATE_OK) {
        // is this {} an unconditional block of code?
        let prev = findRawLink(token)
        if (prev) {
          prev = prev.previous
          while (prev && (prev.str.slice(0, 2) === '//' || prev.str.slice(0, 2) === '/*')) {
            prev = prev.previous
          }
        }
        if (prev === null || prev === undefined ||
          (prev.str !== ':' && prev.str !== ';' && prev.str !== '{' && prev.str !== '}')) {
          state = STATE_NONE
        }
      } else if (token.str === 'case' || token.str === 'default') {
        if (state !== STATE_OK) this.reportError(token, 16, 3)
        state = STATE_OK
      }
    }
  }

  /**
   * Check rule 16.4.
   * @param data - configuration.
   */
  misra_16_4(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== 'switch') continue
      if (!simpleMatch(token, 'switch (')) continue
      if (!simpleMatch(token.next?.link ?? null, ') {')) continue
      const startTok = token.next?.link?.next ?? null
      let tok: MaybeToken = startTok?.next ?? null
      while (tok && tok.str !== '}') {
        if (tok.str === '{') tok = tok.link ?? null
        else if (tok.str === 'default') break
        if (!tok) break
        tok = tok.next
      }
      if (tok && tok.str !== 'default') this.reportError(token, 16, 4)
    }
  }

  /**
   * Check rule 16.5.
   * @param data - configuration.
   */
  misra_16_5(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== 'default') continue
      if (token.previous?.str === '{') continue
      let tok2: MaybeToken = token
      while (tok2) {
        if (tok2.str === '}' || tok2.str === 'case') break
        if (tok2.str === '{') {
          tok2 = tok2.link ?? null
          if (!tok2) break
        }
        tok2 = tok2.next
      }
      if (tok2 && tok2.str === 'case') this.reportError(token, 16, 5)
    }
  }

  /**
   * Check rule 16.6.
   * @param data - configuration.
   */
  misra_16_6(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!(simpleMatch(token, 'switch (') && simpleMatch(token.next?.link ?? null, ') {'))) continue
      let tok: MaybeToken = token.next?.link?.next?.next ?? null
      let count = 0
      while (tok) {
        if (tok.str === 'break' || tok.str === 'return' || tok.str === 'throw') {
          count += 1
        } else if (tok.str === '{') {
          tok = tok.link ?? null
          if (!tok) break
          if (isNoReturnScope(tok)) count += 1
        } else if (tok.str === '}') {
          break
        }
        tok = tok.next
      }
      if (count < 2) this.reportError(token, 16, 6)
    }
  }

  /**
   * Check rule 16.7.
   * @param data - configuration.
   */
  misra_16_7(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (simpleMatch(token, 'switch (') && isBoolExpression(token.next?.astOperand2)) {
        this.reportError(token, 16, 7)
      }
    }
  }

  /**
   * Check rule 17.1.
   * @param data - configuration.
   */
  misra_17_1(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if ((isFunctionCall(token, data.standards.c) && token.astOperand1 &&
        ['va_list', 'va_arg', 'va_start', 'va_end', 'va_copy'].includes(token.astOperand1.str)) ||
        token.str === 'va_list') {
        this.reportError(token, 17, 1)
      }
    }
  }

  /**
   * Check rule 17.2.
   * @param data - configuration.
   */
  misra_17_2(data: ConfigurationLike): void {
    // find recursions..
    const find_recursive_call = (
      search_for_function: FunctionLike | null,
      direct_call: FunctionLike | null,
      calls_map: Map<FunctionLike | null, FunctionLike[]>,
      visited = new Set<FunctionLike>(),
    ): boolean => {
      if (direct_call === search_for_function) return true
      for (const indirect_call of calls_map.get(direct_call) ?? []) {
        if (indirect_call === search_for_function) return true
        if (visited.has(indirect_call)) continue
        visited.add(indirect_call)
        if (find_recursive_call(search_for_function, indirect_call, calls_map, visited)) return true
      }
      return false
    }

    // List functions called in each function
    const function_calls = new Map<FunctionLike | null, FunctionLike[]>()
    for (const scope of data.scopes) {
      if (scope.type !== 'Function') continue
      const calls: FunctionLike[] = []
      let tok = scope.bodyStart
      while (tok && tok !== scope.bodyEnd) {
        tok = tok.next
        if (!tok || !isFunctionCall(tok, data.standards.c)) continue
        const f = tok.astOperand1?.function
        if (f && !calls.includes(f)) calls.push(f)
      }
      function_calls.set(scope.function ?? null, calls)
    }

    // Report warnings for all recursions..
    for (const [func, calls] of function_calls) {
      for (const call of calls) {
        if (!find_recursive_call(func, call, function_calls)) {
          // Function call is not recursive
          continue
        }
        // Warn about all functions calls..
        for (const scope of data.scopes) {
          if (scope.type !== 'Function' || (scope.function ?? null) !== func) continue
          let tok = scope.bodyStart
          while (tok && tok !== scope.bodyEnd) {
            if (tok.function && tok.function === call) this.reportError(tok, 17, 2)
            tok = tok.next
          }
        }
      }
    }
  }

  /**
   * Check rule 17.3.
   * @param cfg - configuration.
   */
  misra_17_3(cfg: ConfigurationLike): void {
    // Check for Clang warnings related to implicit function declarations
    for (const warning of cfg.clang_warnings) {
      if ((warning.message ?? '').endsWith('[-Wimplicit-function-declaration]')) {
        this.reportError({ file: warning.file ?? null, linenr: warning.line, column: warning.column }, 17, 3)
      }
    }

    // Additional check for implicit function calls in expressions
    for (const token of cfg.tokenlist) {
      if (token.isName && !token.function && !token.valueType) {
        const n1 = token.next
        if (n1 && n1.str === '(' && !n1.valueType) {
          const n2 = n1.next
          const n3 = n2?.next
          if (n2 && n2.str === '*' && n3 && n3.isName && n3.valueType && n3.valueType.pointer > 0) {
            // this is a function pointer definition the tokens look like this int16_t ( * misra_8_2_p_a ) ()
            // and the int16_t causes the detection as the '(' follows
            continue
          }
          if (!isKeyword(token.str, cfg.standards.c) && !isStdLibId(token.str, cfg.standards.c)) {
            this.reportError(token, 17, 3)
          }
        }
      }
    }
  }

  /**
   * Check configuration-dependent array sizes and unknown identifiers.
   * @param data - configuration.
   */
  misra_config(data: ConfigurationLike): void {
    for (const variable of data.variables) {
      if (!variable.isArray || !variable.nameToken || !simpleMatch(variable.nameToken.next ?? null, '[')) continue
      let tok: MaybeToken = variable.nameToken.next ?? null
      while (tok && tok.str === '[') {
        const sz = tok.astOperand2
        const known = sz ? sz.getKnownIntValue() : null
        if (sz && (known === null || known === undefined)) {
          let has_var = false
          let unknown_constant = false
          const tokens: Array<MaybeToken> = [sz]
          while (tokens.length > 0) {
            const t = tokens.pop()
            if (t) {
              if (t.isName && (t.getKnownIntValue() === null || t.getKnownIntValue() === undefined)) {
                if (t.varId || t.variable) {
                  has_var = true
                  continue
                }
                unknown_constant = true
                this.report_config_error(tok, `Unknown constant ${t.str}, please review configuration`)
              }
              if (t.isArithmeticalOp) {
                if (t.astOperand1) tokens.push(t.astOperand1)
                if (t.astOperand2) tokens.push(t.astOperand2)
              }
            }
          }
          if (!unknown_constant && !has_var) {
            this.report_config_error(tok, 'Unknown array size, please review configuration')
          }
        }
        tok = tok.link?.next ?? null
      }
    }

    for (const token of data.tokenlist) {
      if (token.str !== 'while' && token.str !== 'if') continue
      let tok = token.next
      if (!tok || tok.str !== '(') continue
      const end_token = tok.link
      while (tok && tok !== end_token) {
        tok = tok.next
        if (!tok) break
        if (tok.str === 'sizeof' && tok.next?.str === '(') {
          tok = tok.next.link ?? null
          continue
        }
        if (tok.str === '(' && tok.isCast) {
          tok = tok.link ?? null
          continue
        }
        if (!tok.isName) continue
        if (tok.function || tok.variable || tok.varId || tok.valueType || tok.typeScope) continue
        if (tok.next?.str === '(' || tok.str === 'EOF') continue
        if (isKeyword(tok.str, data.standards.c) || isStdLibId(tok.str, data.standards.c)) continue
        if (!tok.astParent) continue
        if (tok.astParent.str === '.' && tok.astParent.valueType) continue
        this.report_config_error(tok, `Variable '${tok.str}' is unknown`)
      }
    }
  }

  /**
   * Check rule 17.6.
   * @param rawTokens - raw token list.
   */
  misra_17_6(rawTokens: TokenLike[]): void {
    for (const token of rawTokens) {
      if (simpleMatch(token, '[ static')) this.reportError(token, 17, 6)
    }
  }

  /**
   * Check rule 17.7.
   * @param data - configuration.
   */
  misra_17_7(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!token.scope?.isExecutable) continue
      if (token.str !== '(' || token.astParent) continue
      if (!token.astOperand1 || !token.astOperand1.isName) continue
      const op1 = token.astOperand1
      if (op1.varId && (!op1.variable || get_function_pointer_type(op1.variable.typeStartToken) === null)) continue
      if (!token.valueType) continue
      if (token.valueType.type === 'void' && token.valueType.pointer === 0) continue
      this.reportError(token, 17, 7)
    }
  }

  /**
   * Check rule 17.8.
   * @param data - configuration.
   */
  misra_17_8(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!(token.isAssignmentOp || token.str === '++' || token.str === '--')) continue
      if (!token.astOperand1) continue
      const variable = token.astOperand1.variable
      if (variable && variable.isArgument) this.reportError(token, 17, 8)
    }
  }

  /**
   * Check rule 18.4.
   * @param data - configuration.
   */
  misra_18_4(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!['+', '-', '+=', '-='].includes(token.str)) continue
      if (!token.astOperand1 || !token.astOperand2) continue
      const vt1 = token.astOperand1.valueType
      const vt2 = token.astOperand2.valueType
      if ((vt1 && vt1.pointer > 0) || (vt2 && vt2.pointer > 0)) this.reportError(token, 18, 4)
    }
  }

  /**
   * Check rule 18.5.
   * @param data - configuration.
   */
  misra_18_5(data: ConfigurationLike): void {
    for (const variable of data.variables) {
      if (!variable.isPointer) continue
      let typetok = variable.nameToken
      let count = 0
      while (typetok) {
        if (typetok.str === '*') count += 1
        else if (!typetok.isName) break
        typetok = typetok.previous
      }
      if (count > 2 && variable.nameToken) this.reportError(variable.nameToken, 18, 5)
    }
  }

  /**
   * Check rule 18.7.
   * @param data - configuration.
   */
  misra_18_7(data: ConfigurationLike): void {
    for (const scope of data.scopes) {
      if (scope.type !== 'Struct') continue
      let token: MaybeToken = scope.bodyStart?.next ?? null
      while (token && token !== scope.bodyEnd) {
        // Handle nested structures to not duplicate an error.
        if (token.str === '{') {
          token = token.link ?? null
          if (!token) break
        }

        // skip function pointer parameter types
        if (!token.astOperand1) {
          // pass
        } else if (simpleMatch(token, '[ ]')) {
          this.reportError(token, 18, 7)
          break
        }
        token = token.next
      }
    }
  }

  /**
   * Check rule 18.8.
   * @param data - configuration.
   */
  misra_18_8(data: ConfigurationLike): void {
    for (const variable of data.variables) {
      if (!variable.isArray || !variable.isLocal) continue
      // TODO Array dimensions are not available in dump, must look in tokens
      const typetok = variable.nameToken?.next
      if (!typetok || typetok.str !== '[') continue
      // Unknown define or syntax error
      if (!typetok.astOperand2) continue
      if (!isConstantExpression(typetok.astOperand2) && !isUnknownConstantExpression(typetok.astOperand2)) {
        if (variable.nameToken) this.reportError(variable.nameToken, 18, 8)
      }
    }
  }

  /**
   * Check rule 19.2.
   * @param data - configuration.
   */
  misra_19_2(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str === 'union') this.reportError(token, 19, 2)
    }
  }

  /**
   * Check rule 20.1.
   * @param data - configuration.
   */
  misra_20_1(data: ConfigurationLike): void {
    const token_in_file = new Map<string | null, number>()
    for (const token of data.tokenlist) {
      const file = token.file ?? null
      const existing = token_in_file.get(file)
      if (existing === undefined) token_in_file.set(file, token.linenr)
      else token_in_file.set(file, Math.min(existing, token.linenr))
    }

    for (const directive of data.directives) {
      if (!directive.str.startsWith('#include')) continue
      const file = directive.file ?? null
      const firstLine = token_in_file.get(file)
      if (firstLine === undefined) continue
      if (firstLine < directive.linenr) this.reportError(directive, 20, 1)
    }
  }

  /**
   * Check rule 20.2.
   * @param data - configuration.
   */
  misra_20_2(data: ConfigurationLike): void {
    for (const directive of data.directives) {
      if (!directive.str.startsWith('#include ')) continue
      for (const pattern of ['\\', '//', '/*', ',', "'"]) {
        if (directive.str.includes(pattern)) {
          this.reportError(directive, 20, 2)
          break
        }
      }
    }
  }

  /**
   * Check rule 20.3.
   * @param data - configuration.
   */
  misra_20_3(data: ConfigurationLike): void {
    for (const directive of data.directives) {
      if (!directive.str.startsWith('#include ')) continue
      const words = directive.str.split(' ')
      // If include directive contains more than two words, here would be violation anyway.
      if (words.length > 2) {
        this.reportError(directive, 20, 3)
      } else if (words.length > 1) {
        const filename = words[1] ?? ''
        if (!((filename.startsWith('"') && filename.endsWith('"')) ||
          (filename.startsWith('<') && filename.endsWith('>')))) {
          // We are handle only directly included files in the following format: #include file.h
          // Cases with macro expansion provided by MISRA document are skipped because we don't
          // always have access to directive definition.
          if (filename.includes('.')) this.reportError(directive, 20, 3)
        }
      }
    }
  }

  /**
   * Check rule 20.4.
   * @param data - configuration.
   */
  misra_20_4(data: ConfigurationLike): void {
    for (const directive of data.directives) {
      const res = /#define ([a-z][a-z0-9_]+)/.exec(directive.str)
      if (res && isKeyword(res[1] ?? '', data.standards.c)) {
        this.reportError(directive, 20, 4)
      }
    }
  }

  /**
   * Check rule 20.5.
   * @param data - configuration.
   */
  misra_20_5(data: ConfigurationLike): void {
    for (const directive of data.directives) {
      if (directive.str.startsWith('#undef ')) this.reportError(directive, 20, 5)
    }
  }

  /**
   * Check rule 20.7.
   * @param data - configuration.
   */
  misra_20_7(data: ConfigurationLike): void {
    const find_string_concat = (exp: string, arg: string, directive_args: string[]): [boolean, boolean] => {
      // Handle concatenation of string literals, e.g.:
      // #define MACRO(A, B) (A " " B)
      // Addon should not report errors for both macro arguments.
      const arg_pos = exp.indexOf(arg)
      let need_check = false
      let skip_next = false
      let state_in_string = false
      let pos_search = arg_pos + 1
      const args = directive_args.filter(item => item !== arg).map(item => item.trim())
      const strippedArg = arg.trim()
      while (pos_search < exp.length) {
        const ch = exp[pos_search] ?? ''
        if (ch === '"') {
          state_in_string = !state_in_string
          pos_search += 1
        } else if (isUnicodeAlnum(ch)) {
          let word = ''
          while (pos_search < exp.length && isUnicodeAlnum(exp[pos_search] ?? '')) {
            word += exp[pos_search] ?? ''
            pos_search += 1
          }
          if (word === strippedArg) {
            pos_search += 1
          } else if (args.includes(word)) {
            skip_next = true
            break
          }
        } else if (ch === ' ') {
          pos_search += 1
        } else if (state_in_string) {
          pos_search += 1
        } else {
          need_check = true
          break
        }
      }
      return [need_check, skip_next]
    }

    for (const directive of data.directives) {
      const d = new Define(directive)
      const exp = '(' + d.expansionList + ')'
      let skip_next = false
      for (const arg of d.args) {
        if (skip_next) {
          const result = find_string_concat(exp, arg, d.args)
          skip_next = result[1]
          continue
        }
        const result = find_string_concat(exp, arg, d.args)
        const need_check = result[0]
        skip_next = result[1]
        if (!need_check) continue

        let pos = 0
        while (pos < exp.length) {
          pos = exp.indexOf(arg, pos)
          if (pos < 0) break
          // is 'arg' used at position pos
          let pos1 = pos - 1
          let pos2 = pos + arg.length
          pos = pos2
          if (pos1 >= 0 && (isalnum(exp[pos1] ?? '') || exp[pos1] === '_')) continue
          if (pos2 < exp.length && (isalnum(exp[pos2] ?? '') || exp[pos2] === '_')) continue

          while (pos1 >= 0 && exp[pos1] === ' ') pos1 -= 1
          if (pyCharAt(exp, pos1) === '#') continue
          if (!'([,.'.includes(pyCharAt(exp, pos1))) {
            this.reportError(directive, 20, 7)
            break
          }
          while (pos2 < exp.length && exp[pos2] === ' ') pos2 += 1
          if (pos2 < exp.length && !')]#,'.includes(exp[pos2] ?? '')) {
            this.reportError(directive, 20, 7)
            break
          }
        }
      }
    }
  }

  /**
   * Check rule 20.8.
   * @param cfg - configuration.
   */
  misra_20_8(cfg: ConfigurationLike): void {
    for (const cond of cfg.preprocessor_if_conditions) {
      if (cond.result !== 0 && cond.result !== 1) {
        this.reportError(cond, 20, 8)
      }
    }
  }

  /**
   * Check rule 20.9.
   * @param cfg - configuration.
   */
  misra_20_9(cfg: ConfigurationLike): void {
    for (const cond of cfg.preprocessor_if_conditions) {
      if (cond.E === null || cond.E === undefined) continue
      const defined: string[] = []
      for (const directive of cfg.directives) {
        if (directive.file === cond.file && directive.linenr === cond.linenr) {
          for (const match of directive.str.matchAll(/[^_a-zA-Z0-9]defined[ ]*\([ ]*([_a-zA-Z0-9]+)[ ]*\)/g)) {
            defined.push(match[1] ?? '')
          }
          for (const match of directive.str.matchAll(/[^_a-zA-Z0-9]defined[ ]*([_a-zA-Z0-9]+)/g)) {
            defined.push(match[1] ?? '')
          }
          break
        }
      }
      for (const s of cond.E.split(' ')) {
        const first = s.charAt(0)
        if ((first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z')) {
          if (isKeyword(s, cfg.standards.c)) continue
          if (defined.includes(s)) continue
          this.reportError(cond, 20, 9)
        }
      }
    }
  }

  /**
   * Check rule 20.10.
   * @param data - configuration.
   */
  misra_20_10(data: ConfigurationLike): void {
    for (const directive of data.directives) {
      const d = new Define(directive)
      if (d.expansionList.includes('#')) this.reportError(directive, 20, 10)
    }
  }

  /**
   * Check rule 20.11.
   * @param cfg - configuration.
   */
  misra_20_11(cfg: ConfigurationLike): void {
    for (const directive of cfg.directives) {
      const d = new Define(directive)
      for (const arg of d.args) {
        const res = new RegExp('[^#]#[ ]*' + arg + '[ ]*##').exec(' ' + d.expansionList)
        if (res) this.reportError(directive, 20, 11)
      }
    }
  }

  /**
   * Check rule 20.12.
   * @param cfg - configuration.
   */
  misra_20_12(cfg: ConfigurationLike): void {
    const is_hash_hash_op = (expansion_list: string, arg: string): boolean => {
      return new RegExp('##[ ]*' + arg + '[^a-zA-Z0-9_]').test(expansion_list) ||
        new RegExp('[^a-zA-Z0-9_]' + arg + '[ ]*##').test(expansion_list)
    }

    const is_other_op = (expansion_list: string, arg: string): boolean => {
      let pos = expansion_list.indexOf(arg)
      while (pos >= 0) {
        let pos1 = pos - 1
        let pos2 = pos + arg.length
        pos = expansion_list.indexOf(arg, pos2)
        const ch1 = pyCharAt(expansion_list, pos1)
        if (isalnum(ch1) || ch1 === '_') continue
        const ch2 = expansion_list[pos2] ?? ''
        if (isalnum(ch2) || ch2 === '_') continue
        while (pyCharAt(expansion_list, pos1) === ' ') pos1 -= 1
        if (pyCharAt(expansion_list, pos1) === '#') continue
        while (pos2 < expansion_list.length && expansion_list[pos2] === ' ') pos2 += 1
        if ((expansion_list[pos2] ?? '') === '#') continue
        return true
      }
      return false
    }

    const is_arg_macro_usage = (directive: DirectiveLike, _arg: string): boolean => {
      for (const macro_usage of cfg.macro_usage) {
        if (macro_usage.file === directive.file && macro_usage.linenr === directive.linenr) {
          for (const macro_usage_arg of cfg.macro_usage) {
            if (macro_usage_arg === macro_usage) continue
            if (macro_usage.usefile === macro_usage_arg.usefile &&
              macro_usage.uselinenr === macro_usage_arg.uselinenr &&
              macro_usage.usecolumn === macro_usage_arg.usecolumn) {
              // TODO: check arg better
              return true
            }
          }
        }
      }
      return false
    }

    for (const directive of cfg.directives) {
      const define = new Define(directive)
      const expansion_list = '(' + define.expansionList + ')'
      for (const arg of define.args) {
        if (!is_hash_hash_op(expansion_list, arg)) continue
        if (!is_other_op(expansion_list, arg)) continue
        if (is_arg_macro_usage(directive, arg)) {
          this.reportError(directive, 20, 12)
          break
        }
      }
    }
  }

  /**
   * Check rule 20.13.
   * @param data - configuration.
   */
  misra_20_13(data: ConfigurationLike): void {
    const dir_pattern = /^#[ ]*([^ (<]*)/
    const allowed = [
      'define', 'elif', 'else', 'endif', 'error', 'if', 'ifdef', 'ifndef', 'include',
      'pragma', 'undef', 'warning',
    ]
    for (const directive of data.directives) {
      let dir = directive.str
      const mo = dir_pattern.exec(dir)
      if (mo) dir = mo[1] ?? ''
      if (!allowed.includes(dir)) this.reportError(directive, 20, 13)
    }
  }

  /**
   * Check rule 20.14.
   * @param data - configuration.
   */
  misra_20_14(data: ConfigurationLike): void {
    // stack for #if blocks. contains the #if directive until the corresponding #endif is seen.
    // the size increases when there are inner #if directives.
    const ifStack: DirectiveLike[] = []
    for (const directive of data.directives) {
      if (directive.str.startsWith('#if ') || directive.str.startsWith('#ifdef ') ||
        directive.str.startsWith('#ifndef ')) {
        ifStack.push(directive)
      } else if (directive.str === '#else' || directive.str.startsWith('#elif ')) {
        if (ifStack.length === 0) {
          this.reportError(directive, 20, 14)
          ifStack.push(directive)
        } else if (directive.file !== ifStack[ifStack.length - 1]?.file) {
          this.reportError(directive, 20, 14)
        }
      } else if (directive.str === '#endif') {
        if (ifStack.length === 0) {
          this.reportError(directive, 20, 14)
        } else if (directive.file !== ifStack[ifStack.length - 1]?.file) {
          this.reportError(directive, 20, 14)
          ifStack.pop()
        }
      }
    }
  }

  /**
   * Check rule 21.1.
   * @param data - configuration.
   */
  misra_21_1(data: ConfigurationLike): void {
    const re_forbidden_macro = /#(?:define|undef) _[_A-Z]+/
    const re_macro_name = /#(?:define|undef) (.+)[ $]/
    for (const d of data.directives) {
      // Search for forbidden identifiers
      if (re_forbidden_macro.test(d.str)) {
        this.reportError(d, 21, 1)
        continue
      }

      // Search standard library identifiers in macro names
      const m = re_macro_name.exec(d.str)
      if (!m) continue
      const name = m[1] ?? ''
      if (isStdLibId(name, data.standards.c)) this.reportError(d, 21, 1)
    }
  }

  /**
   * Check rule 21.2.
   * @param cfg - configuration.
   */
  misra_21_2(cfg: ConfigurationLike): void {
    for (const directive of cfg.directives) {
      const define = new Define(directive)
      if (/^_+BUILTIN_.*/.test(define.name.toUpperCase())) this.reportError(directive, 21, 2)
    }
    for (const func of cfg.functions) {
      if (func.name && isStdLibId(func.name, cfg.standards.c)) {
        const tok = func.tokenDef ?? func.token
        if (tok) this.reportError(tok, 21, 2)
      }
    }
  }

  /**
   * Check rule 21.3.
   * @param data - configuration.
   */
  misra_21_3(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (isFunctionCall(token, data.standards.c) && token.astOperand1 &&
        ['malloc', 'calloc', 'realloc', 'free'].includes(token.astOperand1.str)) {
        this.reportError(token, 21, 3)
      }
    }
  }

  /**
   * Check rule 21.4.
   * @param data - configuration.
   */
  misra_21_4(data: ConfigurationLike): void {
    const directive = findInclude(data.directives, '<setjmp.h>')
    if (directive) this.reportError(directive, 21, 4)
  }

  /**
   * Check rule 21.5.
   * @param data - configuration.
   */
  misra_21_5(data: ConfigurationLike): void {
    const directive = findInclude(data.directives, '<signal.h>')
    if (directive) this.reportError(directive, 21, 5)
  }

  /**
   * Check rule 21.6.
   * @param data - configuration.
   */
  misra_21_6(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (!isFunctionCall(token) || token.previous?.function) continue
      const standard_id = getStdLib(data.standards.c)
      const funcname = token.previous?.str ?? ''
      if ((standard_id['stdio.h'] ?? []).includes(funcname) ||
        (standard_id['wchar.h'] ?? []).includes(funcname)) {
        this.reportError(token, 21, 6)
      }
    }
  }

  /**
   * Check rule 21.7.
   * @param data - configuration.
   */
  misra_21_7(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (isFunctionCall(token, data.standards.c) && token.astOperand1 &&
        ['atof', 'atoi', 'atol', 'atoll'].includes(token.astOperand1.str)) {
        this.reportError(token, 21, 7)
      }
    }
  }

  /**
   * Check rule 21.8.
   * @param data - configuration.
   */
  misra_21_8(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (isFunctionCall(token, data.standards.c) && token.astOperand1 &&
        ['abort', 'exit', 'getenv'].includes(token.astOperand1.str)) {
        this.reportError(token, 21, 8)
      }
    }
  }

  /**
   * Check rule 21.9.
   * @param data - configuration.
   */
  misra_21_9(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if ((token.str === 'bsearch' || token.str === 'qsort') && token.next?.str === '(') {
        this.reportError(token, 21, 9)
      }
    }
  }

  /**
   * Check rule 21.10.
   * @param data - configuration.
   */
  misra_21_10(data: ConfigurationLike): void {
    const directive = findInclude(data.directives, '<time.h>')
    if (directive) this.reportError(directive, 21, 10)

    for (const token of data.tokenlist) {
      if (token.str === 'wcsftime' && token.next?.str === '(') {
        this.reportError(token, 21, 10)
      }
    }
  }

  /**
   * Check rule 21.11.
   * @param data - configuration.
   */
  misra_21_11(data: ConfigurationLike): void {
    const directive = findInclude(data.directives, '<tgmath.h>')
    if (directive) this.reportError(directive, 21, 11)
  }

  /**
   * Check rule 21.12.
   * @param data - configuration.
   */
  misra_21_12(data: ConfigurationLike): void {
    if (findInclude(data.directives, '<fenv.h>')) {
      for (const token of data.tokenlist) {
        if (token.str === 'fexcept_t' && token.isName) this.reportError(token, 21, 12)
        if (isFunctionCall(token, data.standards.c) && token.astOperand1 &&
          ['feclearexcept', 'fegetexceptflag', 'feraiseexcept', 'fesetexceptflag', 'fetestexcept']
            .includes(token.astOperand1.str)) {
          this.reportError(token, 21, 12)
        }
      }
    }
  }

  /**
   * Check rule 21.14.
   * @param data - configuration.
   */
  misra_21_14(data: ConfigurationLike): void {
    // buffers used in strcpy/strlen/etc function calls
    const string_buffers: number[] = []
    for (const token of data.tokenlist) {
      if (token.str.charAt(0) === 's' && isFunctionCall(token.next, data.standards.c)) {
        const [name, rawArgs] = getFunctionCallNameArgs(token)
        if (name === null) continue
        const args = rawArgs ?? []
        const get_string_buffers = (match: boolean, argnum: number[]): number[] => {
          if (!match) return []
          const ret: number[] = []
          for (const a of argnum) {
            if (a < args.length) {
              let arg: MaybeToken = args[a]
              while (arg && (arg.str === '.' || arg.str === '::')) {
                arg = arg.astOperand2 ?? null
              }
              if (arg && arg.varId && !ret.includes(arg.varId)) ret.push(arg.varId)
            }
          }
          return ret
        }
        string_buffers.push(...get_string_buffers(name === 'strcpy', [0, 1]))
        string_buffers.push(...get_string_buffers(name === 'strncpy', [0, 1]))
        string_buffers.push(...get_string_buffers(name === 'strlen', [0]))
        string_buffers.push(...get_string_buffers(name === 'strcmp', [0, 1]))
        string_buffers.push(...get_string_buffers(name === 'sprintf', [0]))
        string_buffers.push(...get_string_buffers(name === 'snprintf', [0, 3]))
      }
    }

    for (const token of data.tokenlist) {
      if (token.str !== 'memcmp') continue
      const [name, rawArgs] = getFunctionCallNameArgs(token)
      if (name === null) continue
      const args = rawArgs ?? []
      if (args.length !== 3) continue
      for (const rawArg of args.slice(0, 2)) {
        if (rawArg.str.endsWith('"')) {
          this.reportError(rawArg, 21, 14)
          continue
        }
        let arg: MaybeToken = rawArg
        while (arg && (arg.str === '.' || arg.str === '::')) {
          arg = arg.astOperand2 ?? null
        }
        if (arg && arg.varId && string_buffers.includes(arg.varId)) {
          this.reportError(arg, 21, 14)
        }
      }
    }
  }

  /**
   * Check rule 21.15.
   * @param data - configuration.
   */
  misra_21_15(data: ConfigurationLike): void {
    for (const token of data.tokenlist) {
      if (token.str !== 'memcpy' && token.str !== 'memmove' && token.str !== 'memcmp') continue
      const [name, rawArgs] = getFunctionCallNameArgs(token)
      if (name === null) continue
      const args = rawArgs ?? []
      if (args.length !== 3) continue
      const arg0 = args[0]
      const arg1 = args[1]
      if (!arg0 || !arg1) continue
      if (!arg0.valueType || !arg1.valueType) continue
      if (arg0.valueType.type === arg1.valueType.type) continue
      if (arg0.valueType.type === 'void' || arg1.valueType.type === 'void') continue
      this.reportError(token, 21, 15)
    }
  }

  /**
   * Check rule 21.16.
   * @param cfg - configuration.
   */
  misra_21_16(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (token.str !== 'memcmp') continue
      const [name, rawArgs] = getFunctionCallNameArgs(token)
      if (name === null) continue
      const args = rawArgs ?? []
      if (args.length !== 3) continue
      for (const arg of args.slice(0, 2)) {
        if (!arg.valueType) continue
        if (arg.valueType.pointer > 1) continue
        const category = getEssentialTypeCategory(arg)
        if (category === 'unsigned' || category === 'signed' || category === 'bool') continue
        if (arg.valueType.isEnum()) continue
        this.reportError(token, 21, 16)
      }
    }
  }

  /**
   * Check rule 21.19.
   * @param cfg - configuration.
   */
  misra_21_19(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (['localeconv', 'getenv', 'setlocale', 'strerror'].includes(token.str) && simpleMatch(token.next, '(')) {
        const [name] = getFunctionCallNameArgs(token)
        if (name === null || name !== token.str) continue
        let parent: MaybeToken = token.next
        while (simpleMatch(parent?.astParent ?? null, '+')) parent = parent?.astParent ?? null
        const astParent = parent?.astParent ?? null
        // x = f()
        if (simpleMatch(astParent, '=') && parent === astParent?.astOperand2) {
          const lhs = astParent?.astOperand1
          if (lhs && lhs.valueType && lhs.valueType.pointer > 0 && lhs.valueType.constness === 0) {
            this.reportError(token, 21, 19)
          }
        }
      }
      if (token.str === '=') {
        let lhs = token.astOperand1
        while (simpleMatch(lhs, '*') && (lhs?.astOperand2 === null || lhs?.astOperand2 === undefined)) {
          lhs = lhs?.astOperand1 ?? null
        }
        if (!simpleMatch(lhs, '.')) continue
        while (simpleMatch(lhs, '.')) lhs = lhs?.astOperand1 ?? null
        if (lhs && lhs.variable && simpleMatch(lhs.variable.typeStartToken, 'lconv')) {
          this.reportError(token, 21, 19)
        }
      }
    }
  }

  /**
   * Check rule 21.20.
   * @param cfg - configuration.
   */
  misra_21_20(cfg: ConfigurationLike): void {
    let assigned = new Map<string, number[]>()
    let invalid: number[] = []
    for (const token of cfg.tokenlist) {
      // No sophisticated data flow analysis, bail out if control flow is "interrupted"
      if (token.str === '{' || token.str === '}' || token.str === 'break' ||
        token.str === 'continue' || token.str === 'return') {
        assigned = new Map()
        invalid = []
        continue
      }

      // When pointer is assigned, remove it from 'assigned' and 'invalid'
      if (token.varId && token.varId > 0 && simpleMatch(token.next, '=')) {
        const varId = token.varId
        for (const list of assigned.values()) {
          while (list.includes(varId)) list.splice(list.indexOf(varId), 1)
        }
        while (invalid.includes(varId)) invalid.splice(invalid.indexOf(varId), 1)
        continue
      }

      // Calling dangerous function
      if (['asctime', 'ctime', 'gmtime', 'localtime', 'localeconv', 'getenv', 'setlocale', 'strerror']
        .includes(token.str)) {
        const [name] = getFunctionCallNameArgs(token)
        if (name && name === token.str) {
          // make assigned pointers invalid
          for (const varId of assigned.get(name) ?? []) {
            if (!invalid.includes(varId)) invalid.push(varId)
          }

          // assign pointer
          let parent: MaybeToken = token.next
          while (parent && (parent.astParent?.str === '+' || isCast(parent.astParent))) {
            parent = parent.astParent ?? null
          }
          const astParent = parent?.astParent ?? null
          if (parent && astParent && simpleMatch(astParent, '=')) {
            const eq = astParent
            const vartok = eq.previous
            if (vartok && vartok.varId && vartok.varId > 0) {
              if (!assigned.has(name)) {
                assigned.set(name, [vartok.varId])
              } else {
                const list = assigned.get(name)
                if (list && !list.includes(vartok.varId)) list.push(vartok.varId)
              }
            }
          }
        }
        continue
      }

      // taking value of invalid pointer..
      if (token.astParent && token.varId) {
        if (invalid.includes(token.varId)) this.reportError(token, 21, 20)
      }
    }
  }

  /**
   * Check rule 21.21.
   * @param cfg - configuration.
   */
  misra_21_21(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (token.str !== 'system') continue
      const [name, rawArgs] = getFunctionCallNameArgs(token)
      if (name === 'system' && (rawArgs?.length ?? -1) === 1) {
        this.reportError(token, 21, 21)
      }
    }
  }

  /**
   * Check rule 22.5.
   * @param cfg - configuration.
   */
  misra_22_5(cfg: ConfigurationLike): void {
    for (const token of cfg.tokenlist) {
      if (token.isUnaryOp('*') || (token.isBinaryOp() && token.str === '.')) {
        const fileptr = token.astOperand1
        if (fileptr?.variable && simpleMatch(fileptr.variable.typeStartToken, 'FILE *')) {
          this.reportError(token, 22, 5)
        }
      }
    }
  }

  /**
   * Check rule 22.7.
   * @param cfg - configuration.
   */
  misra_22_7(cfg: ConfigurationLike): void {
    for (const eofToken of cfg.tokenlist) {
      if (eofToken.str !== 'EOF') continue
      const parent = eofToken.astParent
      if (!parent || !parent.isComparisonOp) continue
      let eofTokenSibling = parent.astOperand1 === eofToken ? parent.astOperand2 : parent.astOperand1
      while (eofTokenSibling && isCast(eofTokenSibling) && eofTokenSibling.valueType &&
        eofTokenSibling.valueType.type && eofTokenSibling.valueType.type === 'int') {
        eofTokenSibling = eofTokenSibling.astOperand2 ? eofTokenSibling.astOperand2 : eofTokenSibling.astOperand1
      }
      if (eofTokenSibling && eofTokenSibling.valueType && eofTokenSibling.valueType.type &&
        ['bool', 'char', 'short'].includes(eofTokenSibling.valueType.type)) {
        this.reportError(eofToken, 22, 7)
      }
    }
  }

  /**
   * Check rule 22.8.
   * @param cfg - configuration.
   */
  misra_22_8(cfg: ConfigurationLike): void {
    let is_zero = false
    for (const token of cfg.tokenlist) {
      if (simpleMatch(token, 'errno = 0')) is_zero = true
      if (token.str === '(' && !simpleMatch(token.link, ') {')) {
        const [name] = getFunctionCallNameArgs(token.previous)
        if (name === null) continue
        if (is_errno_setting_function(name)) {
          if (!is_zero) this.reportError(token, 22, 8)
        } else {
          is_zero = false
        }
      }
    }
  }

  /**
   * Check rule 22.9.
   * @param cfg - configuration.
   */
  misra_22_9(cfg: ConfigurationLike): void {
    let errno_is_set = false
    for (const token of cfg.tokenlist) {
      if (token.str === '(' && !simpleMatch(token.link, ') {')) {
        const [name] = getFunctionCallNameArgs(token.previous)
        if (name === null) continue
        errno_is_set = is_errno_setting_function(name)
      }
      if (errno_is_set && (token.str === '{' || token.str === '}' || token.str === ';')) {
        errno_is_set = false
        let tok = token.next
        while (tok && tok.str !== '{' && tok.str !== '}' && tok.str !== ';' && tok.str !== 'errno') {
          tok = tok.next
        }
        if (!tok || tok.str !== 'errno' || !tok.astParent || !tok.astParent.isComparisonOp) {
          this.reportError(token, 22, 9)
        }
      }
    }
  }

  /**
   * Check rule 22.10.
   * @param cfg - configuration.
   */
  misra_22_10(cfg: ConfigurationLike): void {
    let last_function_call: string | null = null
    for (const token of cfg.tokenlist) {
      if (token.isName && token.next?.str === '(' && !simpleMatch(token.next.link, ') {')) {
        const [name] = getFunctionCallNameArgs(token)
        last_function_call = name
      }
      if (token.str === '}') last_function_call = null
      if (token.str === 'errno' && token.astParent && token.astParent.isComparisonOp) {
        if (last_function_call === null || !is_errno_setting_function(last_function_call)) {
          this.reportError(token, 22, 10)
        }
      }
    }
  }

  /**
   * Parse one dump file and execute every configured rule check.
   * @param dumpfile - dump file path.
   * @param path_premium_addon - optional premium addon path.
   */
  parseDump(dumpfile: string, path_premium_addon: string | null = null): void {
    const fillVerifyExpected = (verify_expected: string[], tok: TokenLike): void => {
      // Add expected suppressions to verify_expected list.
      const rule_re = /^[0-9]+\.[0-9]+/
      if (tok.str.startsWith('//') && !tok.str.includes('TODO')) {
        for (const word of tok.str.slice(2).split(' ')) {
          if (rule_re.test(word) || word === 'config') {
            verify_expected.push(`${pyStr(tok.file)}:${tok.linenr} ${word}`)
          }
        }
      }
    }

    const data: CppcheckDataLike = parsedump(dumpfile)
    this.suppressions = data.suppressions
    if (data.platform) {
      typeBits.CHAR = data.platform.char_bit
      typeBits.SHORT = data.platform.short_bit
      typeBits.INT = data.platform.int_bit
      typeBits.LONG = data.platform.long_bit
      typeBits.LONG_LONG = data.platform.long_long_bit
      typeBits.POINTER = data.platform.pointer_bit
    }

    if (this.settings.verify) {
      // Add suppressions from the current file
      for (const tok of data.rawTokens) {
        fillVerifyExpected(this.verify_expected, tok)
      }
      // Add suppressions from the included headers
      const include_re = /^#include [<"]([a-zA-Z0-9]+[a-zA-Z\-_./\\0-9]*)[">]$/
      const dump_dir = dirname(data.filename)
      for (const conf of data.iterconfigurations()) {
        for (const directive of conf.directives) {
          const m = include_re.exec(directive.str)
          if (!m) continue
          const header_dump_path = join(dump_dir, (m[1] ?? '') + '.dump')
          if (!existsSync(header_dump_path)) continue
          const header_data: CppcheckDataLike = parsedump(header_dump_path)
          for (const tok of header_data.rawTokens) {
            fillVerifyExpected(this.verify_expected, tok)
          }
        }
      }
    } else {
      this.printStatus('Checking ' + dumpfile + '...')
    }

    this.is_cpp = data.language === 'cpp'

    let cfgNumber = 0
    for (const cfg of data.iterconfigurations()) {
      if (!this.settings.quiet) {
        this.printStatus(`Checking ${dumpfile}, config ${pyStr(cfg.name)}...`)
      }

      this.executeCheck(102, () => { this.misra_1_2(cfg) })
      if (!path_premium_addon) this.executeCheck(104, () => { this.misra_1_4(cfg) })
      this.executeCheck(202, () => { this.misra_2_2(cfg) })
      this.executeCheck(203, () => { this.misra_2_3(dumpfile, cfg.typedefInfo) })
      this.executeCheck(204, () => { this.misra_2_4(dumpfile, cfg) })
      this.executeCheck(205, () => { this.misra_2_5(dumpfile, cfg) })
      this.executeCheck(207, () => { this.misra_2_7(cfg) })
      // data.rawTokens is same for all configurations
      if (cfgNumber === 0) {
        this.executeCheck(301, () => { this.misra_3_1(data.rawTokens) })
        // self.executeCheck(302, self.misra_3_2, data.rawTokens)
        this.executeCheck(401, () => { this.misra_4_1(data.rawTokens) })
        this.executeCheck(402, () => { this.misra_4_2(data.rawTokens) })
      }
      this.executeCheck(501, () => { this.misra_5_1(cfg) })
      this.executeCheck(502, () => { this.misra_5_2(cfg) })
      this.executeCheck(504, () => { this.misra_5_4(cfg) })
      this.executeCheck(505, () => { this.misra_5_5(cfg) })
      this.executeCheck(506, () => { this.misra_5_6(dumpfile, cfg.typedefInfo) })
      this.executeCheck(507, () => { this.misra_5_7(dumpfile, cfg) })
      this.executeCheck(508, () => { this.misra_5_8(dumpfile, cfg) })
      this.executeCheck(509, () => { this.misra_5_9(dumpfile, cfg) })
      this.executeCheck(601, () => { this.misra_6_1(cfg) })
      this.executeCheck(602, () => { this.misra_6_2(cfg) })
      if (cfgNumber === 0) this.executeCheck(701, () => { this.misra_7_1(data.rawTokens) })
      this.executeCheck(702, () => { this.misra_7_2(cfg) })
      if (cfgNumber === 0) this.executeCheck(703, () => { this.misra_7_3(data.rawTokens) })
      this.executeCheck(704, () => { this.misra_7_4(cfg) })
      this.executeCheck(801, () => { this.misra_8_1(cfg) })
      if (cfgNumber === 0) this.executeCheck(802, () => { this.misra_8_2(cfg, data.rawTokens) })
      this.executeCheck(804, () => { this.misra_8_4(cfg) })
      this.executeCheck(805, () => { this.misra_8_5(dumpfile, cfg) })
      this.executeCheck(806, () => { this.misra_8_6(dumpfile, cfg) })
      this.executeCheck(807, () => { this.misra_8_7(dumpfile, cfg) })
      this.executeCheck(808, () => { this.misra_8_8(cfg) })
      this.executeCheck(809, () => { this.misra_8_9(cfg) })
      this.executeCheck(810, () => { this.misra_8_10(cfg) })
      this.executeCheck(811, () => { this.misra_8_11(cfg) })
      this.executeCheck(812, () => { this.misra_8_12(cfg) })
      if (cfgNumber === 0) this.executeCheck(814, () => { this.misra_8_14(data.rawTokens) })
      this.executeCheck(902, () => { this.misra_9_2(cfg) })
      this.executeCheck(903, () => { this.misra_9_3(cfg) })
      this.executeCheck(904, () => { this.misra_9_4(cfg) })
      if (cfgNumber === 0) this.executeCheck(905, () => { this.misra_9_5(cfg, data.rawTokens) })
      if (!path_premium_addon) {
        this.executeCheck(1001, () => { this.misra_10_1(cfg) })
        this.executeCheck(1002, () => { this.misra_10_2(cfg) })
        this.executeCheck(1003, () => { this.misra_10_3(cfg) })
        this.executeCheck(1004, () => { this.misra_10_4(cfg) })
        this.executeCheck(1005, () => { this.misra_10_5(cfg) })
        this.executeCheck(1006, () => { this.misra_10_6(cfg) })
        this.executeCheck(1007, () => { this.misra_10_7(cfg) })
        this.executeCheck(1008, () => { this.misra_10_8(cfg) })
      }
      this.executeCheck(1101, () => { this.misra_11_1(cfg) })
      this.executeCheck(1102, () => { this.misra_11_2(cfg) })
      this.executeCheck(1103, () => { this.misra_11_3(cfg) })
      this.executeCheck(1104, () => { this.misra_11_4(cfg) })
      this.executeCheck(1105, () => { this.misra_11_5(cfg) })
      this.executeCheck(1106, () => { this.misra_11_6(cfg) })
      this.executeCheck(1107, () => { this.misra_11_7(cfg) })
      this.executeCheck(1108, () => { this.misra_11_8(cfg) })
      this.executeCheck(1109, () => { this.misra_11_9(cfg) })
      if (cfgNumber === 0) this.executeCheck(1201, () => { this.misra_12_1_sizeof(data.rawTokens) })
      this.executeCheck(1201, () => { this.misra_12_1(cfg) })
      this.executeCheck(1202, () => { this.misra_12_2(cfg) })
      this.executeCheck(1203, () => { this.misra_12_3(cfg) })
      this.executeCheck(1204, () => { this.misra_12_4(cfg) })
      this.executeCheck(1301, () => { this.misra_13_1(cfg) })
      this.executeCheck(1303, () => { this.misra_13_3(cfg) })
      this.executeCheck(1304, () => { this.misra_13_4(cfg) })
      this.executeCheck(1305, () => { this.misra_13_5(cfg) })
      this.executeCheck(1306, () => { this.misra_13_6(cfg) })
      this.executeCheck(1401, () => { this.misra_14_1(cfg) })
      this.executeCheck(1402, () => { this.misra_14_2(cfg) })
      this.executeCheck(1404, () => { this.misra_14_4(cfg) })
      this.executeCheck(1501, () => { this.misra_15_1(cfg) })
      this.executeCheck(1502, () => { this.misra_15_2(cfg) })
      this.executeCheck(1503, () => { this.misra_15_3(cfg) })
      this.executeCheck(1504, () => { this.misra_15_4(cfg) })
      this.executeCheck(1505, () => { this.misra_15_5(cfg) })
      if (cfgNumber === 0) this.executeCheck(1506, () => { this.misra_15_6(data.rawTokens) })
      this.executeCheck(1507, () => { this.misra_15_7(cfg) })
      this.executeCheck(1601, () => { this.misra_16_1(cfg) })
      this.executeCheck(1602, () => { this.misra_16_2(cfg) })
      if (cfgNumber === 0) this.executeCheck(1603, () => { this.misra_16_3(data.rawTokens) })
      this.executeCheck(1604, () => { this.misra_16_4(cfg) })
      this.executeCheck(1605, () => { this.misra_16_5(cfg) })
      this.executeCheck(1606, () => { this.misra_16_6(cfg) })
      this.executeCheck(1607, () => { this.misra_16_7(cfg) })
      this.executeCheck(1701, () => { this.misra_17_1(cfg) })
      this.executeCheck(1702, () => { this.misra_17_2(cfg) })
      this.executeCheck(1703, () => { this.misra_17_3(cfg) })
      this.misra_config(cfg)
      if (cfgNumber === 0) this.executeCheck(1706, () => { this.misra_17_6(data.rawTokens) })
      this.executeCheck(1707, () => { this.misra_17_7(cfg) })
      this.executeCheck(1708, () => { this.misra_17_8(cfg) })
      this.executeCheck(1804, () => { this.misra_18_4(cfg) })
      this.executeCheck(1805, () => { this.misra_18_5(cfg) })
      this.executeCheck(1807, () => { this.misra_18_7(cfg) })
      this.executeCheck(1808, () => { this.misra_18_8(cfg) })
      this.executeCheck(1902, () => { this.misra_19_2(cfg) })
      this.executeCheck(2001, () => { this.misra_20_1(cfg) })
      this.executeCheck(2002, () => { this.misra_20_2(cfg) })
      this.executeCheck(2003, () => { this.misra_20_3(cfg) })
      this.executeCheck(2004, () => { this.misra_20_4(cfg) })
      this.executeCheck(2005, () => { this.misra_20_5(cfg) })
      this.executeCheck(2007, () => { this.misra_20_7(cfg) })
      this.executeCheck(2008, () => { this.misra_20_8(cfg) })
      this.executeCheck(2009, () => { this.misra_20_9(cfg) })
      this.executeCheck(2010, () => { this.misra_20_10(cfg) })
      this.executeCheck(2011, () => { this.misra_20_11(cfg) })
      this.executeCheck(2012, () => { this.misra_20_12(cfg) })
      this.executeCheck(2013, () => { this.misra_20_13(cfg) })
      this.executeCheck(2014, () => { this.misra_20_14(cfg) })
      this.executeCheck(2101, () => { this.misra_21_1(cfg) })
      this.executeCheck(2102, () => { this.misra_21_2(cfg) })
      this.executeCheck(2103, () => { this.misra_21_3(cfg) })
      this.executeCheck(2104, () => { this.misra_21_4(cfg) })
      this.executeCheck(2105, () => { this.misra_21_5(cfg) })
      this.executeCheck(2106, () => { this.misra_21_6(cfg) })
      this.executeCheck(2107, () => { this.misra_21_7(cfg) })
      this.executeCheck(2108, () => { this.misra_21_8(cfg) })
      this.executeCheck(2109, () => { this.misra_21_9(cfg) })
      this.executeCheck(2110, () => { this.misra_21_10(cfg) })
      this.executeCheck(2111, () => { this.misra_21_11(cfg) })
      this.executeCheck(2112, () => { this.misra_21_12(cfg) })
      this.executeCheck(2114, () => { this.misra_21_14(cfg) })
      this.executeCheck(2115, () => { this.misra_21_15(cfg) })
      this.executeCheck(2116, () => { this.misra_21_16(cfg) })
      this.executeCheck(2119, () => { this.misra_21_19(cfg) })
      this.executeCheck(2120, () => { this.misra_21_20(cfg) })
      this.executeCheck(2121, () => { this.misra_21_21(cfg) })
      // 22.4 is already covered by Cppcheck writeReadOnlyFile
      this.executeCheck(2205, () => { this.misra_22_5(cfg) })
      this.executeCheck(2207, () => { this.misra_22_7(cfg) })
      this.executeCheck(2208, () => { this.misra_22_8(cfg) })
      this.executeCheck(2209, () => { this.misra_22_9(cfg) })
      this.executeCheck(2210, () => { this.misra_22_10(cfg) })
      cfgNumber += 1
    }
  }

  /**
   * Parse one CTU info JSON line.
   * @param line - input line.
   * @returns the summary record, or null.
   */
  private readCtuInfoLine(line: string): CtuRecord | null {
    if (!line.startsWith('{')) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_error) {
      return null
    }
    if (!isJsonRecord(parsed)) return null
    if (!Object.hasOwn(parsed, 'summary')) return null
    if (!Object.hasOwn(parsed, 'data')) return null
    return parsed
  }

  /**
   * Analyse CTU info files and report cross-file violations.
   * @param ctu_info_files - paths to `.ctu-info` files.
   */
  analyseCtuInfo(ctu_info_files: string[]): void {
    const all_typedef_info = new Map<string, CtuRecord>()
    const all_tagname_info = new Map<string, CtuRecord>()
    const all_macro_info = new Map<string, CtuRecord>()
    const all_external_identifiers_decl = new Map<string, CtuRecord>()
    const all_external_identifiers_def = new Map<string, CtuRecord>()
    const all_internal_identifiers = new Map<string, CtuRecord>()
    const all_local_identifiers = new Map<string, CtuRecord>()
    const all_usage_files = new Map<string, Array<string | null>>()

    const is_different_location = (loc1: CtuRecord, loc2: CtuRecord): boolean =>
      loc1.file !== loc2.file || loc1.line !== loc2.line

    const is_different_file = (loc1: CtuRecord, loc2: CtuRecord): boolean => loc1.file !== loc2.file

    const itemName = (item: CtuRecord): string | null => {
      const value = item.name
      return typeof value === 'string' ? value : null
    }

    try {
      for (const filename of ctu_info_files) {
        const text = readFileSync(filename, 'utf8')
        for (const line of text.split(/\r\n|\n|\r/)) {
          const s = this.readCtuInfoLine(line)
          if (s === null) continue
          const summary_type = typeof s.summary === 'string' ? s.summary : ''
          const rawData = s.data
          const summary_data: JsonLike[] = Array.isArray(rawData) ? rawData : []

          if (summary_type === 'MisraTypedefInfo') {
            for (const item of summary_data) {
              if (!isJsonRecord(item)) continue
              const key = itemName(item)
              if (key === null) continue
              const existing = all_typedef_info.get(key)
              if (existing) {
                if (is_different_location(existing, item)) {
                  this.reportError(ctuLocation(existing), 5, 6)
                  this.reportError(ctuLocation(item), 5, 6)
                } else {
                  existing.used = Boolean(existing.used) || Boolean(item.used)
                }
              } else {
                all_typedef_info.set(key, item)
              }
            }
          }

          if (summary_type === 'MisraTagName') {
            for (const item of summary_data) {
              if (!isJsonRecord(item)) continue
              const key = itemName(item)
              if (key === null) continue
              const existing = all_tagname_info.get(key)
              if (existing) {
                if (is_different_location(existing, item)) {
                  this.reportError(ctuLocation(existing), 5, 7)
                  this.reportError(ctuLocation(item), 5, 7)
                } else {
                  existing.used = Boolean(existing.used) || Boolean(item.used)
                }
              } else {
                all_tagname_info.set(key, item)
              }
            }
          }

          if (summary_type === 'MisraMacro') {
            for (const item of summary_data) {
              if (!isJsonRecord(item)) continue
              const key = itemName(item)
              if (key === null) continue
              const existing = all_macro_info.get(key)
              if (existing) {
                existing.used = Boolean(existing.used) || Boolean(item.used)
              } else {
                all_macro_info.set(key, item)
              }
            }
          }

          if (summary_type === 'MisraExternalIdentifiers') {
            const records = summary_data.filter(isJsonRecord)
            records.sort((left, right) => {
              const lk = `${pyStr(left.file)} ${pyStr(left.line)} ${pyStr(left.column)}`
              const rk = `${pyStr(right.file)} ${pyStr(right.line)} ${pyStr(right.column)}`
              return lk < rk ? -1 : lk > rk ? 1 : 0
            })
            for (const item of records) {
              const is_declaration = Boolean(item.decl)
              const target = is_declaration ? all_external_identifiers_decl : all_external_identifiers_def
              const name = itemName(item)
              if (name === null) continue
              const existing = target.get(name)
              if (existing) {
                if (is_declaration && is_different_location(item, existing)) {
                  this.reportError(ctuLocation(item), 8, 5)
                  this.reportError(ctuLocation(existing), 8, 5)
                } else if (is_different_file(item, existing)) {
                  this.reportError(ctuLocation(item), 8, 6)
                  this.reportError(ctuLocation(existing), 8, 6)
                }
              }
              target.set(name, item)
            }
          }

          if (summary_type === 'MisraInternalIdentifiers') {
            for (const item of summary_data) {
              if (!isJsonRecord(item)) continue
              const name = itemName(item)
              if (name === null) continue
              const existing = all_internal_identifiers.get(name)
              if (existing) {
                if (!item.inlinefunc || item.file !== existing.file) {
                  this.reportError(ctuLocation(item), 5, 9)
                  this.reportError(ctuLocation(existing), 5, 9)
                }
              }
              all_internal_identifiers.set(name, item)
            }
          }

          if (summary_type === 'MisraLocalIdentifiers') {
            for (const item of summary_data) {
              if (!isJsonRecord(item)) continue
              const name = itemName(item)
              if (name === null) continue
              all_local_identifiers.set(name, item)
            }
          }

          if (summary_type === 'MisraUsage') {
            for (const item of summary_data) {
              if (!isJsonRecord(item)) continue
              const name = itemName(item)
              if (name === null) continue
              const file = typeof item.file === 'string' ? item.file : null
              const files = all_usage_files.get(name)
              if (files) files.push(file)
              else all_usage_files.set(name, [file])
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw error
    }

    const unused_typedefs = [...all_typedef_info.values()].filter(tdi => !tdi.used)
    for (const tdi of unused_typedefs) this.reportError(ctuLocation(tdi), 2, 3)

    const unused_tags = [...all_tagname_info.values()].filter(tag => !tag.used)
    for (const tag of unused_tags) this.reportError(ctuLocation(tag), 2, 4)

    const unused_macros = [...all_macro_info.values()].filter(item => !item.used)
    for (const item of unused_macros) this.reportError(ctuLocation(item), 2, 5)

    const all_external_identifiers = new Map<string, CtuRecord>(all_external_identifiers_decl)
    for (const [key, value] of all_external_identifiers_def) all_external_identifiers.set(key, value)
    for (const [name, external_identifier] of all_external_identifiers) {
      const internal_identifier = all_internal_identifiers.get(name)
      if (internal_identifier) {
        this.reportError(ctuLocation(internal_identifier), 5, 8)
        this.reportError(ctuLocation(external_identifier), 5, 8)
      }

      const local_identifier = all_local_identifiers.get(name)
      if (local_identifier) {
        this.reportError(ctuLocation(local_identifier), 5, 8)
        this.reportError(ctuLocation(external_identifier), 5, 8)
      }
    }

    for (const [name, files] of all_usage_files) {
      const count = files.length
      if (count !== 1 || !all_external_identifiers_def.has(name)) continue
      const definition = all_external_identifiers_def.get(name)
      if (!definition) continue
      if (files[0] !== ctuLocation(definition).file) continue
      const external = all_external_identifiers.get(name)
      if (external) this.reportError(ctuLocation(external), 8, 7)
    }
  }
}

/**
 * Return dump files and ctu-info files from CLI arguments and an optional file list.
 * @param args - validated arguments.
 * @param cwd - workspace root for relative paths.
 * @returns resolved dump and ctu-info paths.
 */
function getDumpFiles(args: Args, cwd: string): { dumpFiles: string[]; ctuInfoFiles: string[] } {
  const allFiles: string[] = [...(args.dumpfile ?? [])]
  if (args.fileList) {
    const text = readFileSync(resolve(cwd, args.fileList), 'utf8').replace(/\r\n?/g, '\n')
    if (text.length > 0) {
      const lines = text.split('\n')
      if (lines[lines.length - 1] === '') lines.pop()
      for (const line of lines) allFiles.push(line.replace(/\s+$/u, ''))
    }
  }
  const dumpFiles: string[] = []
  const ctuInfoFiles: string[] = []
  for (const file of allFiles) {
    const resolved = resolve(cwd, file)
    if (file.endsWith('.ctu-info')) ctuInfoFiles.push(resolved)
    else dumpFiles.push(resolved)
  }
  return { dumpFiles, ctuInfoFiles }
}

/**
 * Run the MISRA C 2012 checker.
 * @param args - validated operation arguments.
 * @param ctx - workspace root and cancellation context.
 * @returns exit code and captured output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const settings = new MisraSettings(args)
  const checker = new MisraChecker(settings)
  checker.cli = args.cli === true

  try {
    checker.path_premium_addon = get_path_premium_addon() ?? null

    if (args.generateTable) {
      checker.generateTable()
      return { exitCode: 0, output: checker.output.join('\n') }
    }

    if (args.ruleTexts) {
      const displayFilename = normalizeUserPath(args.ruleTexts)
      const filename = resolve(ctx.cwd, displayFilename)
      checker.ruleText_filename = displayFilename
      if (isFile(filename)) {
        checker.loadRuleTexts(filename)
        if (args.verifyRuleTexts) {
          checker.verifyRuleTexts()
          return { exitCode: 0, output: checker.output.join('\n') }
        }
      } else if (args.verifyRuleTexts) {
        checker.emit('Fatal error: file is not found: ' + displayFilename)
        return { exitCode: 1, output: checker.output.join('\n') }
      }
    }

    if (args.verifyRuleTexts && !args.ruleTexts) {
      checker.emit('Error: Please specify rule texts file with --rule-texts=<file>')
      return { exitCode: 1, output: checker.output.join('\n') }
    }

    if (args.suppressRules) checker.setSuppressionList(args.suppressRules)
    if (args.filePrefix) checker.setFilePrefix(args.filePrefix)

    const { dumpFiles, ctuInfoFiles } = getDumpFiles(args, ctx.cwd)

    if (dumpFiles.length === 0 && ctuInfoFiles.length === 0) {
      if (!args.quiet) checker.emit('No input files.')
      return { exitCode: 0, output: checker.output.join('\n') }
    }

    if (args.severity) checker.setSeverity(args.severity)

    let verifyExitCode = 0
    for (const item of dumpFiles) {
      checker.parseDump(item, checker.path_premium_addon)
      if (settings.verify) {
        const verify_expected = checker.getVerifyExpected()
        const verify_actual = checker.getVerifyActual()
        let exitCode = 0
        for (const expected of verify_expected) {
          if (!verify_actual.includes(expected)) {
            checker.emit('Expected but not seen: ' + expected)
            exitCode = 1
          }
        }
        for (const actual of verify_actual) {
          if (!verify_expected.includes(actual)) {
            checker.emit('Not expected: ' + actual)
            exitCode = 1
          }
        }
        // Existing behavior of verify mode is to exit on the first un-expected output.
        if (exitCode !== 0) return { exitCode, output: checker.output.join('\n') }
        verifyExitCode = 0
      }
    }

    checker.analyseCtuInfo(ctuInfoFiles)

    if (settings.verify) {
      return { exitCode: verifyExitCode, output: checker.output.join('\n') }
    }

    const number_of_violations = checker.violations.size
    if (number_of_violations > 0) {
      if (settings.show_summary) {
        checker.emit('')
        checker.emit('MISRA rules violations found:')
        for (const [violation, ids] of checker.violations) {
          checker.emit(`\t${violation}: ${ids.length}`)
        }
        checker.emit('')
        checker.emit('MISRA rules violated:')
        const rules_violated = new Map<string, number>()
        for (const ids of checker.violations.values()) {
          for (const misra_id of ids) {
            rules_violated.set(misra_id, (rules_violated.get(misra_id) ?? 0) + 1)
          }
        }
        const sortedIds = [...rules_violated.keys()].sort(compareMisraKeys)
        for (const misra_id of sortedIds) {
          const res = /^misra-c2012-([0-9]+)\.([0-9]+)/.exec(misra_id)
          const num = res ? Number(res[1]) * 100 + Number(res[2]) : 0
          let severity = '-'
          if (checker.ruleTexts.has(num)) {
            severity = checker.ruleTexts.get(num)?.cppcheck_severity ?? '-'
          }
          checker.emit(`\t${misra_id.padStart(15)} (${severity}): ${rules_violated.get(misra_id) ?? 0}`)
        }
      }
    }

    if (args.showSuppressedRules) checker.showSuppressedRules()

    return { exitCode: checker.exitCode, output: checker.output.join('\n') }
  } catch (error) {
    checker.emit(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: checker.output.join('\n') }
  }
}
