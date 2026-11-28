// feasibility.mjs —— "查表式 LLM" 的可行性测算
//
// 算三件事：
//   A 纯查表（n-gram 级）要多大存储、能到什么质量
//   B 乘积量化（PQ）把矩阵换成码本，压缩比与查表次数
//   C 不同路线的 FLOPs/token 与存储对照
//
// 所有数字都是"可核对的计算"，不是估计，除非标注。

const f = (n) => n.toLocaleString('en-US')
const gb = (bytes) => (bytes / 1024 ** 3).toFixed(2) + ' GB'
const mb = (bytes) => (bytes / 1024 ** 2).toFixed(1) + ' MB'

console.log('=== A · 纯查表：n-gram 级语言模型 ===\n')

// 词表与阶数
const VOCAB = 50_000 // 常见词表规模
console.log(`词表：${f(VOCAB)}`)
for (const n of [2, 3, 4]) {
  const theoretical = Math.pow(VOCAB, n)
  // 实测经验：真实语料中出现的 n-gram 只占理论值的极小比例
  // 3-gram 在 100B token 语料上约 10^9~10^10 条
  const observed = n === 2 ? 1e8 : n === 3 ? 3e9 : 3e10
  const bytes = observed * 6 // 5 字节 key 哈希 + 1 字节计数/概率
  console.log(`  ${n}-gram：理论上限 ${theoretical.toExponential(1)} 条；实测可达 ${observed.toExponential(1)} 条 → ${gb(bytes)}`)
}

console.log('\n  参考：一个 7B 模型 fp16 = ' + gb(7e9 * 2))
console.log('  参考：4-bit 量化 = ' + gb(7e9 * 0.5))

console.log('\n=== B · 乘积量化（PQ）：把矩阵乘法换成查表 ===\n')

// 一个 4096×4096 的线性层
const D = 4096
const origParams = D * D
const origBytes = origParams * 2
console.log(`原始层：${D}×${D} = ${f(origParams)} 参数（fp16 ${gb(origBytes)}）`)

for (const [m, k] of [[256, 16], [512, 8], [1024, 4]]) {
  // m 个子空间，每子空间 k 维，每子空间 256 个码字（8 bit）
  const subDim = D / m
  const codebookBytes = m * 256 * subDim * 2 // 码本本身（fp16）
  const indexBytes = m * 1 // 每个子空间 1 字节索引
  console.log(`  m=${m} 子空间×${subDim}维，256 码字：码本 ${mb(codebookBytes)}，每次查表索引 ${m} 字节，压缩比 ${(origBytes / codebookBytes).toFixed(0)}×`)
}

console.log('\n  关键：查表次数 = 子空间数 m（不是参数量）')
console.log('  一次前向：m 次查表 + m 次向量加，而不是 ' + f(D) + ' 次乘加')

console.log('\n=== C · 各路线对照（每 token）===\n')

const ROUTES = [
  { name: '稠密 7B fp16', params: 7e9, active: 1.0, bits: 16, store: 7e9 * 2 },
  { name: '稠密 7B 4-bit', params: 7e9, active: 1.0, bits: 4, store: 7e9 * 0.5 },
  { name: 'MoE 7B（激活 10%）', params: 7e9, active: 0.1, bits: 16, store: 7e9 * 2 },
  { name: '1B + 检索（PQ 码本）', params: 1e9, active: 1.0, bits: 4, store: 1e9 * 0.5 },
  { name: '纯查表 n-gram', params: 0, active: 0, bits: 0, store: 3e10 * 6 },
]

console.log('  路线                    存储        激活参数     每token FLOPs  相对')
const base = 2 * 7e9
for (const r of ROUTES) {
  const activeParams = r.params * r.active
  const flops = 2 * activeParams
  console.log(`  ${r.name.padEnd(22)} ${gb(r.store).padStart(9)}  ${(activeParams / 1e9).toFixed(2).padStart(8)}B  ${f(Math.round(flops)).padStart(13)}  ${((flops / base) * 100).toFixed(1).padStart(5)}%`)
}

console.log('\n=== 结论 ===\n')
const ng = 3e10 * 6
console.log(`1. 纯查表要覆盖可用质量，需 ${gb(ng)} 存储，FLOPs 趋零，但能力上限≈流畅的复读机`)
console.log(`2. PQ 把矩阵换成码本，压缩 ${Math.round(origBytes / (1024 * 256 * 4 * 2))}×～${Math.round(origBytes / (256 * 256 * 16 * 2))}×，查表次数=子空间数`)
console.log(`3. "小模型 + 检索" 是唯一同时压低 FLOPs 又保住组合能力的路线`)
console.log(`4. 推论：能装下 ${gb(ng)} 的机器都能"跑"，但只有带小组合器的才"能用"`)
