// .elys 实现常量（v0.2：数字类型合并为 n）
//
// 一份定义，三种用途：文本解析、二进制编解码、字段校验。
//
// v0.2 变更（D1 + D2）：
//   · 废除 i/f 两个数字类型，统一为 n（JS 里 2.0 === 2，区分本就无意义）
//   · "必须是整数"从"值推断"改为"字段声明"：每个分类器有 intFields
//   · 枚举字段不再写类型前缀：status=ok（而不是 status:s=ok），便于按位置编辑

export const VERSION = 'elys/1'

/** 分类器：名称 → { code(二进制 1 字节), required, optional, intFields, nothere } */
export const CLASSIFIERS = {
  msg:  { ver: 1, code: 0, required: ['id'],              optional: ['seq','in','of','role','depth','br'], intFields: ['seq','depth'], nothere: ['in','of'] },
  note: { ver: 1, code: 1, required: ['val'],             optional: ['id','seq','in','of','ev','lang','again','role','about','about.*','from.*','br'], intFields: ['seq','again'], nothere: ['in','of','ev','about'] },
  tool: { ver: 1, code: 2, required: ['id','name','effects'], optional: ['seq','desc','args','br'], intFields: ['seq'], nothere: [] },
  call: { ver: 1, code: 3, required: ['id','tool'],       optional: ['seq','in','of','arg.*','args','depth','again','br'], intFields: ['seq','depth','again'], nothere: ['in','of'] },
  ret:  { ver: 1, code: 4, required: ['of','val'],        optional: ['id','seq','ev','ref','status','bytes','revises','code','br'], intFields: ['seq','bytes'], nothere: ['of','ev','ref'] },
  art:  { ver: 1, code: 5, required: ['id','mime','bytes'], optional: ['seq','path','sha256','shape','br'], intFields: ['seq','bytes'], nothere: [] },
  ev:   { ver: 1, code: 6, required: ['id','kind'],       optional: ['seq','src','detail','br'], intFields: ['seq'], nothere: [] },
  ent:  { ver: 1, code: 7, required: ['id'],              optional: ['seq','kind','name','alias.*','br'], intFields: ['seq'], nothere: [] },
  rel:  { ver: 1, code: 8, required: ['id','from','to','kind'], optional: ['seq','depth','weight','br'], intFields: ['seq','depth'], nothere: ['from','to'] },
  time: { ver: 1, code: 9, required: ['val'],             optional: ['id','seq','kind','br'], intFields: ['seq'], nothere: [] },
  // 人写层（2026-11-21）：规则、禁忌、风格。只由人或 API 写入；巩固器不可触碰。
  rule: { ver: 1, code: 10, required: ['id','val'],       optional: ['seq','scope','priority','supersedes','br'], intFields: ['seq','priority'], nothere: [] },
  // 用户画像（2026-11-21）：全量记录，靠 level 决定是否影响回答
  prof: { ver: 1, code: 11, required: ['id','val'],       optional: ['seq','level','topic','supersedes','br'], intFields: ['seq','level'], nothere: [] },
}

export const CLASS_BY_CODE = Object.fromEntries(
  Object.entries(CLASSIFIERS).map(([k, v]) => [v.code, k]),
)

/** 值类型前缀（v0.2：i/f 合并为 n） */
export const VALUE_TYPES = {
  s: 'string',
  n: 'number',     // 整数与浮点统一；是否必须整数由 intFields 声明
  t: 'time',       // ISO8601 含时区
  b: 'boolean',
  z: 'null',
  x: 'composite',
}

/** 算子 */
export const OPERATORS = ['and', 'but', 'then', 'not', 'again', 'end']

/** 记号种类 */
export const MARKS = ['cls', 'id', 'val', 'ref', 'link', 'op', 'end']

/** 枚举值 */
export const ENUMS = {
  retStatus: ['ok', 'err', 'interrupted', 'superseded'],
  evKind: ['net', 'auth', 'schema', 'limit', 'human', 'absent'],
  toolEffects: ['readonly', 'write', 'destructive'],
  role: ['user', 'assistant', 'system'],
  relKind: ['uses', 'owns', 'partof', 'sameas'],
  entKind: ['person', 'project', 'tool', 'concept'],
  timeKind: ['at', 'duration', 'deadline'],
  ruleScope: ['global', 'project', 'task'],
}

/**
 * 枚举字段（D2）：值来自固定集合，序列化时**不写类型前缀**
 * 好处：省 2 字符/字段；便于按位置定位与人工编辑；读起来干净
 */
export const ENUM_FIELDS = {
  msg:  { role: ENUMS.role },
  tool: { effects: ENUMS.toolEffects },
  ret:  { status: ENUMS.retStatus },
  ev:   { kind: ENUMS.evKind },
  ent:  { kind: ENUMS.entKind },
  rel:  { kind: ENUMS.relKind },
  time: { kind: ENUMS.timeKind },
  rule: { scope: ENUMS.ruleScope },
}

/** 默认值 */
export const DEFAULTS = {
  argFlat: true,
  againActsAsDepth: false,
  depthOn: ['rel', 'msg'],
  artPathRelative: true,
  inlineComment: false,
  rootDepth: 8,
}

const RESERVED_KEYS = new Set(['cls', 'v', 'seq', 'types'])

/** 不变式检查（写入前调用）。返回错误数组，空 = 合法。 */
export function checkRecord(rec) {
  const errs = []
  const cls = rec.cls
  const def = CLASSIFIERS[cls]
  if (!def) return [`unknown classifier: ${cls}`]

  for (const f of def.required) {
    if (rec[f] === undefined) errs.push(`missing required: ${f}`)
  }

  const known = new Set([...def.required, ...def.optional])
  const prefixes = [...known].filter((p) => p.endsWith('.*')).map((p) => p.slice(0, -1))
  const isKnown = (k) => known.has(k) || prefixes.some((p) => k.startsWith(p))

  for (const k of Object.keys(rec)) {
    if (RESERVED_KEYS.has(k)) continue
    if (!isKnown(k)) errs.push(`unknown field: ${k}`)
    // D1：整数约束来自字段声明，不来自值的偶然形状
    if (def.intFields.includes(k) && !Number.isInteger(rec[k])) {
      errs.push(`${k} must be integer (declared in intFields)`)
    }
  }

  if (rec.depth !== undefined && !DEFAULTS.depthOn.includes(cls)) {
    errs.push(`depth not allowed on ${cls}`)
  }

  const enumMap = ENUM_FIELDS[cls] || {}
  for (const [field, allowed] of Object.entries(enumMap)) {
    if (rec[field] !== undefined && !allowed.includes(rec[field])) {
      errs.push(`${cls}.${field} not in enum: ${rec[field]}`)
    }
  }
  return errs
}
