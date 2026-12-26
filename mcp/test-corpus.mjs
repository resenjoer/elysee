// test-corpus.mjs —— rag-corpus.mjs 单元测试与可选真实概念卡全量验证
// 用法：
//   node mcp/test-corpus.mjs
//   TEST_REAL_CARDS_DIR=/path/to/cards node mcp/test-corpus.mjs

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  COLLECTION_RE,
  DEFAULT_MAX_CHUNK_CHARS,
  DEFAULT_OVERLAP_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  HARD_EXCLUDE_DIRS,
  normalizePosixPath,
  resolveCorpusConfigPath,
  loadCorpusConfig,
  discoverCorpusFiles,
  chunkPlainText,
  chunkMarkdown,
  chunkConceptCards,
  parseAndChunkFile,
} from './rag-corpus.mjs';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-corpus-test-'));

try {
  console.log('=== rag-corpus 单元测试 ===\n');

  test('导出常量与 normalizePosixPath 基础规范化', () => {
    assert.ok(COLLECTION_RE.test('logic_cards-01'));
    assert.ok(!COLLECTION_RE.test('bad name'));
    assert.equal(DEFAULT_MAX_CHUNK_CHARS, 420);
    assert.equal(DEFAULT_OVERLAP_CHARS, 60);
    assert.equal(DEFAULT_MAX_FILE_BYTES, 50 * 1024 * 1024);
    for (const d of ['.git', 'node_modules', '__pycache__', '_ppt-pipeline', '_logs', '.tmp']) {
      assert.ok(HARD_EXCLUDE_DIRS.has(d));
    }
    assert.equal(normalizePosixPath('\\a\\\\b/c\\'), 'a/b/c');
    assert.equal(normalizePosixPath('///foo//bar/'), 'foo/bar');
    assert.equal(normalizePosixPath(''), '');
  });

  test('resolveCorpusConfigPath 优先级（显式禁用 / 显式路径 / 环境变量 / baseDir 探测）', () => {
    const baseDir = path.join(tmpRoot, 'resolve-base');
    fs.mkdirSync(baseDir, { recursive: true });
    const autoCfg = path.join(baseDir, 'corpus.config.json');
    fs.writeFileSync(autoCfg, '{"collections":[]}', 'utf8');

    const explicitCfg = path.join(tmpRoot, 'explicit.config.json');
    const envCfg = path.join(tmpRoot, 'env.config.json');

    const prevEnv = process.env.ELYS_CORPUS_CONFIG;
    try {
      process.env.ELYS_CORPUS_CONFIG = envCfg;
      // 显式 null / false 压倒一切并禁用
      assert.equal(resolveCorpusConfigPath({ corpusConfigPath: null, baseDir }), null);
      assert.equal(resolveCorpusConfigPath({ corpusConfigPath: false, baseDir }), null);
      // 显式路径优先于环境变量与 baseDir
      assert.equal(
        resolveCorpusConfigPath({ corpusConfigPath: explicitCfg, baseDir }),
        path.resolve(explicitCfg),
      );
      // 环境变量优先于 baseDir 自动探测
      assert.equal(resolveCorpusConfigPath({ baseDir }), path.resolve(envCfg));
      // 清空环境变量后回退到 baseDir/corpus.config.json
      delete process.env.ELYS_CORPUS_CONFIG;
      assert.equal(resolveCorpusConfigPath({ baseDir }), path.resolve(autoCfg));
      // 无配置文件的目录返回 null
      const emptyDir = path.join(tmpRoot, 'empty-base');
      fs.mkdirSync(emptyDir, { recursive: true });
      assert.equal(resolveCorpusConfigPath({ baseDir: emptyDir }), null);
    } finally {
      if (prevEnv === undefined) delete process.env.ELYS_CORPUS_CONFIG;
      else process.env.ELYS_CORPUS_CONFIG = prevEnv;
    }
  });

  test('loadCorpusConfig 校验合法配置与错误拒绝', () => {
    assert.deepEqual(loadCorpusConfig(null), { configPath: null, collections: [] });

    const cfgDir = path.join(tmpRoot, 'cfg-valid');
    fs.mkdirSync(cfgDir, { recursive: true });
    const validPath = path.join(cfgDir, 'corpus.config.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        defaults: {
          maxChunkChars: 360,
          overlapChars: 40,
          maxFileBytes: 1024 * 1024,
          excludeDirs: ['drafts'],
          excludePatterns: ['\\.bak$'],
        },
        collections: [
          {
            name: 'logic',
            label: '逻辑学',
            embed: false,
            sources: [
              {
                id: 'cards.v1',
                root: './data',
                extensions: ['JSON', '.md'],
                includeFiles: ['\\sub\\a.json'],
              },
            ],
          },
        ],
      }),
      'utf8',
    );

    const loaded = loadCorpusConfig(validPath);
    assert.equal(loaded.configPath, path.resolve(validPath));
    assert.equal(loaded.collections.length, 1);
    const col = loaded.collections[0];
    assert.equal(col.name, 'logic');
    assert.equal(col.label, '逻辑学');
    assert.equal(col.embed, false);
    assert.equal(col.maxChunkChars, 360);
    assert.equal(col.overlapChars, 40);
    assert.equal(col.sources[0].id, 'cards.v1');
    assert.equal(col.sources[0].root, path.resolve(cfgDir, './data'));
    assert.deepEqual(col.sources[0].extensions, ['.json', '.md']);
    assert.deepEqual(col.sources[0].includeFiles, ['sub/a.json']);
    assert.ok(col.sources[0].excludeDirs.includes('_ppt-pipeline'));
    assert.ok(col.sources[0].excludeDirs.includes('drafts'));
    assert.equal(col.sources[0].excludePatterns.length, 1);

    // 非法集合名
    const badNamePath = path.join(tmpRoot, 'bad-name.json');
    fs.writeFileSync(
      badNamePath,
      JSON.stringify({ collections: [{ name: 'bad name!', sources: [] }] }),
      'utf8',
    );
    assert.throws(() => loadCorpusConfig(badNamePath), /name 非法/);

    // 重复集合名
    const dupNamePath = path.join(tmpRoot, 'dup-name.json');
    fs.writeFileSync(
      dupNamePath,
      JSON.stringify({
        collections: [
          { name: 'dup', sources: [] },
          { name: 'dup', sources: [] },
        ],
      }),
      'utf8',
    );
    assert.throws(() => loadCorpusConfig(dupNamePath), /重复/);

    // 非法正则
    const badRegexPath = path.join(tmpRoot, 'bad-regex.json');
    fs.writeFileSync(
      badRegexPath,
      JSON.stringify({
        collections: [
          {
            name: 'ok',
            sources: [{ root: '.', excludePatterns: ['[unclosed'] }],
          },
        ],
      }),
      'utf8',
    );
    assert.throws(() => loadCorpusConfig(badRegexPath), /非法正则/);
  });

  test('discoverCorpusFiles 硬跳过目录、过滤规则、告警与 sourceKey 规范化', () => {
    const corpusRoot = path.join(tmpRoot, 'discover-root');
    const subOk = path.join(corpusRoot, 'sub');
    const hard1 = path.join(corpusRoot, '_ppt-pipeline');
    const hard2 = path.join(corpusRoot, '_logs');
    const hard3 = path.join(corpusRoot, '__pycache__');
    const customSkip = path.join(corpusRoot, 'TempDraft');
    for (const d of [subOk, hard1, hard2, hard3, customSkip]) {
      fs.mkdirSync(d, { recursive: true });
    }

    fs.writeFileSync(path.join(corpusRoot, 'a.md'), '# A\nhello', 'utf8');
    fs.writeFileSync(path.join(corpusRoot, 'skip.bak.md'), 'should be excluded by pattern', 'utf8');
    fs.writeFileSync(path.join(corpusRoot, 'empty.txt'), '', 'utf8');
    fs.writeFileSync(path.join(corpusRoot, 'huge.txt'), 'x'.repeat(200), 'utf8');
    fs.writeFileSync(path.join(subOk, 'nested.txt'), 'nested content', 'utf8');
    fs.writeFileSync(path.join(subOk, 'card.json'), '{"title":"T","one_line":"L"}', 'utf8');
    fs.writeFileSync(path.join(hard1, 'secret.md'), 'ignored', 'utf8');
    fs.writeFileSync(path.join(hard2, 'log.md'), 'ignored', 'utf8');
    fs.writeFileSync(path.join(hard3, 'cache.md'), 'ignored', 'utf8');
    fs.writeFileSync(path.join(customSkip, 'draft.md'), 'ignored', 'utf8');

    const flatDir = path.join(tmpRoot, 'discover-flat');
    fs.mkdirSync(path.join(flatDir, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(flatDir, 'top.txt'), 'top level', 'utf8');
    fs.writeFileSync(path.join(flatDir, 'inner', 'deep.txt'), 'deep level', 'utf8');

    const singleFile = path.join(tmpRoot, 'single.md');
    fs.writeFileSync(singleFile, '# Single\nbody', 'utf8');

    const cfgPath = path.join(tmpRoot, 'discover.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        collections: [
          {
            name: 'col1',
            maxFileBytes: 100,
            sources: [
              {
                id: 'main',
                root: corpusRoot,
                extensions: ['.md', '.txt', '.json'],
                excludeDirs: ['tempdraft'],
                excludePatterns: ['\\.bak\\.md$'],
              },
              {
                // 故意重复 sourceKey 以测试去重警告
                id: 'main',
                root: corpusRoot,
                extensions: ['.md'],
                includeFiles: ['a.md'],
              },
              {
                root: path.join(tmpRoot, 'non-existent-dir'),
              },
            ],
          },
          {
            name: 'col2',
            sources: [
              {
                id: 'flat',
                root: flatDir,
                recursive: false,
              },
              {
                id: 'inc',
                root: corpusRoot,
                extensions: ['.md', '.txt'],
                includeFiles: ['sub/nested.txt'],
              },
              {
                id: 'one',
                root: singleFile,
              },
            ],
          },
        ],
      }),
      'utf8',
    );

    const cfg = loadCorpusConfig(cfgPath);
    const { files, warnings } = discoverCorpusFiles(cfg);

    const keys = files.map((f) => f.sourceKey);
    assert.deepEqual(keys, [
      'col1/main/a.md',
      'col1/main/sub/card.json',
      'col1/main/sub/nested.txt',
      'col2/flat/top.txt',
      'col2/inc/sub/nested.txt',
      'col2/one/single.md',
    ]);

    // parser 自动推断校验
    const byKey = Object.fromEntries(files.map((f) => [f.sourceKey, f]));
    assert.equal(byKey['col1/main/a.md'].parser, 'markdown');
    assert.equal(byKey['col1/main/sub/card.json'].parser, 'concept-cards');
    assert.equal(byKey['col1/main/sub/nested.txt'].parser, 'text');
    assert.equal(byKey['col1/main/sub/nested.txt'].relPath, 'sub/nested.txt');
    assert.equal(byKey['col1/main/sub/nested.txt'].displayPath, 'main/sub/nested.txt');

    // 告警应含：超大文件、缺失目录、重复 sourceKey
    assert.ok(warnings.some((w) => w.includes('超出大小上限')));
    assert.ok(warnings.some((w) => w.includes('不存在或不可访问')));
    assert.ok(warnings.some((w) => w.includes('重复 sourceKey')));

    // onlyCollection 过滤与未知集合错误
    const onlyCol2 = discoverCorpusFiles(cfg, { onlyCollection: 'col2' });
    assert.equal(onlyCol2.files.length, 3);
    assert.ok(onlyCol2.files.every((f) => f.collection === 'col2'));
    assert.throws(() => discoverCorpusFiles(cfg, { onlyCollection: 'nope' }), /未知知识库集合/);
  });

  test('chunkPlainText BOM 清理、段落打包、句界切分与超长无标点硬切重叠', () => {
    assert.deepEqual(chunkPlainText('\uFEFF   \r\n\r\n  ', { collection: 'c', relPath: 'x.txt' }), []);

    // BOM + 多余空行清理 + 段落打包
    const shortChunks = chunkPlainText(
      '\uFEFF第一段。\r\n\r\n\r\n\r\n第二段。',
      { collection: 'notes', relPath: 'a.txt' },
    );
    assert.equal(shortChunks.length, 1);
    assert.equal(shortChunks[0].itemSeq, 0);
    assert.equal(shortChunks[0].heading, '');
    assert.equal(shortChunks[0].tags, 'notes');
    assert.equal(shortChunks[0].text, '[notes | a.txt]\n第一段。\n\n第二段。');

    // 中英文长句切分
    const longSentences =
      'First sentence is moderately long enough to test English boundary splitting. ' +
      'Second sentence continues with additional details about formal logic! ' +
      '第三句使用中文句号结束，用于检验中文长段落切分效果。' +
      '第四句继续补充说明语义后承与句法可导出之间的关系？' +
      '第五句再追加一段文字以确保超过单块预算并触发分块。';
    const sentChunks = chunkPlainText(
      longSentences,
      { collection: 'mix', relPath: 's.txt' },
      { maxChunkChars: 160, overlapChars: 30 },
    );
    assert.ok(sentChunks.length >= 2);
    sentChunks.forEach((c, idx) => {
      assert.equal(c.itemSeq, idx);
      assert.ok(c.text.length <= 200, `块长超标: ${c.text.length}`);
    });

    // 超长无标点字符串绝不死循环且保留 overlap 重叠
    const unpunctuated = 'A'.repeat(250) + 'B'.repeat(250) + 'C'.repeat(200);
    const hardChunks = chunkPlainText(
      unpunctuated,
      { collection: 'hard', relPath: 'u.txt' },
      { maxChunkChars: 180, overlapChars: 40 },
    );
    assert.ok(hardChunks.length >= 4);
    for (let i = 0; i < hardChunks.length - 1; i += 1) {
      const b1 = hardChunks[i].text.split('\n')[1];
      const b2 = hardChunks[i + 1].text.split('\n')[1];
      assert.equal(b1.slice(-40), b2.slice(0, 40), '相邻硬切块应保留 40 字符重叠');
    }
  });

  test('chunkMarkdown 多级标题面包屑、跳过代码块 # 注释与长章节分块保留标题头', () => {
    const md = [
      '# 第一章 导论',
      '',
      '## 1.1 机制',
      '',
      '这里介绍核心机制与代码样例：',
      '```python',
      '# 这不是 Markdown 标题',
      '## 也不是二级标题',
      'def hello():',
      '    return 1',
      '```',
      '',
      '~~~bash',
      '# tilde 代码块里的注释同样不能切出标题',
      'echo ok',
      '~~~',
      '',
      '### 1.1.1 细节展开',
      '',
      '第一小段讨论句法。' + '第二小段补充语义。'.repeat(20),
      '',
      '## 1.2 结语',
      '',
      '收尾段落。',
    ].join('\n');

    const chunks = chunkMarkdown(
      md,
      { collection: 'docs', displayPath: 'guide/intro.md' },
      { maxChunkChars: 200, overlapChars: 20 },
    );

    assert.ok(chunks.length >= 4);
    const headings = chunks.map((c) => c.heading);
    // 只有标题没有正文的 "# 第一章 导论" 不产生空块，而是作为面包屑前缀传给子节
    assert.ok(!headings.includes('第一章 导论'));
    assert.ok(headings.includes('第一章 导论 > 1.1 机制'));
    assert.ok(headings.includes('第一章 导论 > 1.1 机制 > 1.1.1 细节展开'));
    assert.ok(headings.includes('第一章 导论 > 1.2 结语'));
    // 绝不能把代码块里的 # 当作标题
    assert.ok(!headings.some((h) => h.includes('这不是 Markdown 标题')));
    assert.ok(!headings.some((h) => h.includes('tilde 代码块')));

    // 长章节分块应保留同一标题头，且 itemSeq 连续递增
    const detailChunks = chunks.filter(
      (c) => c.heading === '第一章 导论 > 1.1 机制 > 1.1.1 细节展开',
    );
    assert.ok(detailChunks.length >= 2);
    for (const c of detailChunks) {
      assert.ok(c.text.startsWith('[docs | guide/intro.md | 第一章 导论 > 1.1 机制 > 1.1.1 细节展开]\n'));
    }
    chunks.forEach((c, i) => assert.equal(c.itemSeq, i));
  });

  test('chunkConceptCards 完整结构解析、无 [object Object]、锚点保留与损坏 JSON 降级', () => {
    const sampleCard = {
      id: 'sample',
      title: '形式语义学导论',
      author: '张三',
      translator: 'unknown（无中译本）',
      one_line: '探讨形式语言与模型论语义的基础框架。',
      logic_axis: {
        语义与语法: '语法刻画符号串，语义刻画模型中的真值。',
        外延对象: { nested: '嵌套对象也不应变成 object Object' },
      },
      core_theses: [
        '形式系统需要可靠性与完全性桥梁。',
        { claim: '对象形式化说明', ref: '第2章' },
      ],
      concepts: [
        {
          zh: '满足关系',
          orig: 'satisfaction relation',
          definition: '结构与指派共同决定公式在域中的真值，通过结构归纳逐层定义。'.repeat(6),
          role: '连接句法公式与语义模型的核心枢纽。',
          anchor: 'III.3.2（行 1489-1503）',
        },
      ],
      dichotomies: [
        {
          pair: '句法 vs 语义',
          position: '二者分别刻画可证性与后承。',
          evidence: 'IV 章首',
        },
      ],
      cross_refs: [
        {
          concept_here: '模型',
          likely_elsewhere: '02_carnap.json',
          why: '构造论与模型论的结构同源。',
          evidence: 'L120',
        },
      ],
      quotable: [
        '“句子是没有自由变元的公式。”（II.5）',
        '“语义后承要求所有满足前提的解释也满足结论。”（III.4.1）',
      ],
    };

    const chunks = chunkConceptCards(
      JSON.stringify(sampleCard),
      { collection: 'cards', relPath: 'sample.json' },
      { maxChunkChars: 240, overlapChars: 20 },
    );

    assert.ok(chunks.length >= 6);
    const fullDump = chunks.map((c) => `${c.heading}\n${c.text}\n${c.ftsSource}`).join('\n');
    assert.ok(!fullDump.includes('[object Object]'));
    assert.ok(!fullDump.includes('unknown（无中译本）'), 'unknown 开头的 translator 应被忽略');
    assert.ok(fullDump.includes('III.3.2（行 1489-1503）'), '应保留概念锚点');
    assert.ok(fullDump.includes('嵌套对象也不应变成 object Object'));
    chunks.forEach((c, idx) => {
      assert.equal(c.itemSeq, idx);
      assert.ok(c.text.length <= 240 + 40, `卡片块超长: ${c.text.length}`);
    });

    // 损坏 JSON 降级为纯文本切块
    const broken = '{ broken json: [1, 2, ';
    const fallback = chunkConceptCards(broken, { collection: 'cards', relPath: 'broken.json' });
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].heading, '');
    assert.ok(fallback[0].text.includes('{ broken json: [1, 2,'));
  });

  test('parseAndChunkFile 读取真实临时文件并校验 sha1 与分发', () => {
    const filePath = path.join(tmpRoot, 'parse-test.md');
    const content = '# 标题\n\n正文内容用于验证 SHA-1 与解析分发。';
    fs.writeFileSync(filePath, content, 'utf8');
    const expectedSha1 = crypto.createHash('sha1').update(content, 'utf8').digest('hex');

    const { sha1, chunks } = parseAndChunkFile({
      sourceKey: 'c/parse-test.md',
      collection: 'c',
      relPath: 'parse-test.md',
      displayPath: 'parse-test.md',
      absPath: filePath,
      parser: 'markdown',
      maxChunkChars: DEFAULT_MAX_CHUNK_CHARS,
      overlapChars: DEFAULT_OVERLAP_CHARS,
    });

    assert.equal(sha1, expectedSha1);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].heading, '标题');
  });

  const realCardsDir = process.env.TEST_REAL_CARDS_DIR;
  if (realCardsDir && fs.existsSync(realCardsDir)) {
    test(`真实概念卡全量解析校验 (${realCardsDir})`, () => {
      const fakeCfg = {
        collections: [
          {
            name: 'logic-cards',
            label: '逻辑概念卡',
            embed: true,
            maxChunkChars: DEFAULT_MAX_CHUNK_CHARS,
            overlapChars: DEFAULT_OVERLAP_CHARS,
            maxFileBytes: DEFAULT_MAX_FILE_BYTES,
            sources: [
              {
                id: 'cards',
                root: path.resolve(realCardsDir),
                recursive: false,
                parser: 'auto',
                extensions: ['.json'],
                includeFiles: [],
                excludeDirs: [],
                excludePatterns: [],
              },
            ],
          },
        ],
      };

      const { files, warnings } = discoverCorpusFiles(fakeCfg);
      assert.equal(warnings.length, 0, `意外告警: ${warnings.join('; ')}`);
      assert.ok(files.length > 0, '未发现任何概念卡 JSON 文件');

      let totalChunks = 0;
      let minLen = Infinity;
      let maxLen = 0;
      let sumLen = 0;

      for (const fileEntry of files) {
        assert.equal(fileEntry.parser, 'concept-cards');
        const { sha1, chunks } = parseAndChunkFile(fileEntry);
        assert.match(sha1, /^[0-9a-f]{40}$/);
        assert.ok(chunks.length > 0, `文件未产出任何 chunk: ${fileEntry.relPath}`);

        chunks.forEach((c, idx) => {
          assert.equal(c.itemSeq, idx, `${fileEntry.relPath} itemSeq 不连续`);
          assert.ok(!c.text.includes('[object Object]'), `${fileEntry.relPath} text 出现 [object Object]`);
          assert.ok(!c.heading.includes('[object Object]'), `${fileEntry.relPath} heading 出现 [object Object]`);
          assert.ok(!c.ftsSource.includes('[object Object]'), `${fileEntry.relPath} ftsSource 出现 [object Object]`);
          assert.ok(
            c.text.length <= DEFAULT_MAX_CHUNK_CHARS + 40,
            `${fileEntry.relPath} chunk#${idx} 长度超标 (${c.text.length}): ${c.heading}`,
          );
          totalChunks += 1;
          minLen = Math.min(minLen, c.text.length);
          maxLen = Math.max(maxLen, c.text.length);
          sumLen += c.text.length;
        });
      }

      const avgLen = Math.round(sumLen / totalChunks);
      console.log(
        `    [统计] 概念卡文件数=${files.length}, 总块数=${totalChunks}, 块长 min=${minLen} / avg=${avgLen} / max=${maxLen}`,
      );
    });
  }

  console.log(`\n✅ 全部通过 (${passed} 项测试)`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
