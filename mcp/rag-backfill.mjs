#!/usr/bin/env node
// rag-backfill.mjs —— 手动同步语料并补齐历史向量（index.sqlite 的 vec IS NULL 或换模型后的旧向量）
// 用法：node rag-backfill.mjs [--batch 32] [--source all|ledger|session|corpus] [--collection <name>] [--config <path>] [--no-embed] [--force-embed]
// 依赖：Ollama 可用（ELYS_EMBED_URL / ELYS_EMBED_MODEL 可覆盖，默认 quentinz/bge-small-zh-v1.5）。

import { openRagIndex } from './rag-index.mjs';
import { getEmbedConfig } from './rag-embed.mjs';

const OFFLINE_REQUEST_TIMEOUT_MS = 30000;
const VALID_SOURCES = new Set(['all', 'ledger', 'session', 'corpus']);

function parseArgs(argv) {
  let batch = 32;
  let source = null;
  let collection = null;
  let configPath;
  let noEmbed = false;
  let forceEmbed = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--batch') {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('--batch 必须是正整数');
      }
      batch = value;
      i += 1;
      continue;
    }
    if (arg === '--source') {
      const value = argv[i + 1];
      if (!VALID_SOURCES.has(value)) {
        throw new Error('--source 必须是 all、ledger、session 或 corpus');
      }
      source = value;
      i += 1;
      continue;
    }
    if (arg === '--collection') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('--collection 需要提供集合名');
      }
      collection = value;
      i += 1;
      continue;
    }
    if (arg === '--config') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('--config 需要提供配置文件路径');
      }
      configPath = value;
      i += 1;
      continue;
    }
    if (arg === '--no-embed') {
      noEmbed = true;
      continue;
    }
    if (arg === '--force-embed') {
      forceEmbed = true;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  if (collection && !source) source = 'corpus';
  if (!source) source = 'all';
  if (collection && source !== 'corpus') {
    throw new Error('--collection 只能与 --source corpus 一起使用');
  }
  return { batch, source, collection, configPath, noEmbed, forceEmbed };
}

function printHelp() {
  console.log(
    '用法: node rag-backfill.mjs [--batch 32] [--source all|ledger|session|corpus] [--collection <name>] [--config <path>] [--no-embed] [--force-embed]',
  );
  console.log(
    '环境变量: ELYS_MCP_DIR, ELYS_CORPUS_CONFIG, ELYS_EMBED_URL, ELYS_EMBED_MODEL, ELYS_EMBED_MODE=off (默认地址同时参考 OLLAMA_HOST)',
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  const config = getEmbedConfig();
  if (!args.noEmbed && !config.enabled) {
    console.error('Embedding 已关闭（ELYS_EMBED_MODE=off），未补算。若只需同步 FTS5 索引请加 --no-embed。');
    return 1;
  }

  const ragOptions = {};
  if (args.configPath !== undefined) ragOptions.corpusConfigPath = args.configPath;
  const rag = openRagIndex(ragOptions);
  try {
    console.log(
      `source=${args.source}${args.collection ? ` collection=${args.collection}` : ''} model=${config.model} batch=${args.batch} timeout_ms=${OFFLINE_REQUEST_TIMEOUT_MS}${args.noEmbed ? ' mode=fts_only' : ''}${args.forceEmbed ? ' force_embed=true' : ''}`,
    );

    if (args.source === 'all' || args.source === 'ledger') {
      await rag.syncLedgers({ backfill: false });
    }
    if (args.source === 'all' || args.source === 'session') {
      await rag.syncSessions({ backfill: false });
    }
    if (args.source === 'all' || args.source === 'corpus') {
      const corpusRes = await rag.syncCorpus({
        onlyCollection: args.collection,
        backfill: false,
      });
      if (corpusRes.configured) {
        console.log(
          `corpus_sync files=${corpusRes.files} added=${corpusRes.added} updated=${corpusRes.updated} unchanged=${corpusRes.unchanged} pruned=${corpusRes.pruned} chunks=${corpusRes.totalChunks}`,
        );
        for (const warn of corpusRes.warnings) {
          console.error(`[corpus-warn] ${warn}`);
        }
      } else if (args.source === 'corpus') {
        console.error('未找到 corpus.config.json，请设置 ELYS_CORPUS_CONFIG 或传 --config。');
        return 1;
      }
    }

    if (args.noEmbed) {
      console.log('已跳过向量补算（--no-embed），FTS5 索引同步完成。');
      return 0;
    }

    const backfillSourceType = args.source === 'all' ? null : args.source;
    const before = rag.countMissingVectors({
      sourceType: backfillSourceType,
      collection: args.collection,
      forceEmbed: args.forceEmbed,
    });
    console.log(`missing_before=${before}`);
    if (before === 0) {
      console.log('没有需要补算的向量。');
      return 0;
    }

    const result = await rag.backfillVectors({
      batch: args.batch,
      limit: Number.POSITIVE_INFINITY,
      timeoutMs: OFFLINE_REQUEST_TIMEOUT_MS,
      sourceType: backfillSourceType,
      collection: args.collection,
      forceEmbed: args.forceEmbed,
      onProgress: ({ embedded, totalMissing }) => {
        console.log(`embedded=${embedded}/${totalMissing}`);
      },
    });
    console.log(
      `done embedded=${result.embedded} attempted=${result.attempted} remaining=${result.remaining} ok=${result.ok}${result.reason ? ` reason=${result.reason}` : ''}`,
    );
    return result.ok && result.remaining === 0 ? 0 : 1;
  } finally {
    rag.close();
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(`rag-backfill 失败: ${err && err.message ? err.message : String(err)}`);
  process.exitCode = 1;
}
