import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { FreightError, notFound } from '../freight/terms.js';

const maxInput = 18000;
const mime = new Map([['js', 'text/javascript'], ['css', 'text/css'], ['html', 'text/html']]);
const modes = new Set(['single', 'split']);

function respond(response, status, type, body, cache = 'no-store') {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': cache,
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  });
  response.end(body);
}

function json(response, value, status = 200) {
  respond(response, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new FreightError('CONTENT_TYPE', '操作须使用 JSON', 415);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= maxInput) chunks.push(chunk);
  }
  if (size > maxInput) throw new FreightError('BODY_LIMIT', '请求内容超出限制', 413);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new FreightError('INVALID_JSON', '请求体不是合法 JSON', 400);
  }
}

function number(search, key, defaultValue) {
  if (!search.has(key)) return defaultValue;
  const raw = search.get(key);
  if (!/^\d+$/.test(raw)) throw new FreightError('INVALID_NUMBER', '分页参数格式有误', 400);
  return Number(raw);
}

async function api(ledger, request, response, url) {
  const { pathname, searchParams } = url;
  if (pathname === '/api/commands') {
    if (request.method !== 'POST') throw new FreightError('BAD_METHOD', '操作须使用 POST', 405);
    const result = ledger.execute(await readBody(request));
    return json(response, result, result.replayed ? 200 : 201);
  }
  if (request.method !== 'GET') throw new FreightError('BAD_METHOD', '查询须使用 GET', 405);
  if (pathname === '/api/queue') return json(response, ledger.page({
    waiting: searchParams.get('waiting') ?? '',
    after: searchParams.get('after') ?? '',
    epoch: number(searchParams, 'epoch'),
    limit: number(searchParams, 'limit', 12)
  }));
  if (pathname === '/api/flights') return json(response, ledger.flights());
  if (pathname === '/api/groups') return json(response, ledger.groupList());
  const [, , resource, key, action, item, extra] = pathname.split('/');
  if (extra !== undefined || !key) throw notFound('查询');
  if (resource === 'parcels' && action === 'history' && item && /^\d+$/.test(item)) {
    return json(response, ledger.historyFact(key, Number(item)));
  }
  if (item !== undefined) throw notFound('查询');
  if (resource === 'parcels' && !action) return json(response, ledger.detail(key));
  if (resource === 'parcels' && action === 'history') {
    return json(response, ledger.history(key, number(searchParams, 'before')));
  }
  if (resource === 'receipts' && !action) return json(response, ledger.receipt(key));
  if (resource === 'groups' && !action) return json(response, ledger.groupDetail(key));
  if (resource === 'flights' && action === 'receipts') return json(response, ledger.manifest(key, {
    after: searchParams.get('after') ?? '',
    cutoff: number(searchParams, 'cutoff'),
    limit: number(searchParams, 'limit', 16)
  }));
  throw notFound('查询');
}

async function asset(response, pathname, dist) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length > 2) throw notFound('页面');
  const [mode = 'split', resource = 'index.html'] = parts;
  const extension = resource.split('.').at(-1);
  if (!modes.has(mode) || basename(resource) !== resource || !/^[\w.-]+$/.test(resource) || !mime.has(extension)) {
    throw notFound('页面');
  }
  let body;
  try {
    body = await readFile(join(dist, mode, resource));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw notFound('资源');
  }
  return respond(response, 200, mime.get(extension) + '; charset=utf-8', body,
    /-[a-zA-Z0-9_-]{8}\.js$/.test(resource) ? 'public, max-age=31536000, immutable' : 'no-cache');
}

export function gateway(ledger, dist) {
  return createServer({ requestTimeout: 10000 }, async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) return await api(ledger, request, response, url);
      if (request.method !== 'GET') throw new FreightError('BAD_METHOD', '查询须使用 GET', 405);
      return await asset(response, url.pathname, dist);
    } catch (error) {
      if (error instanceof FreightError) {
        return json(response, { code: error.code, message: error.message, facts: error.facts }, error.status);
      }
      console.error(error);
      return json(response, { code: 'INTERNAL', message: '货站操作未能提交，请刷新核对' }, 500);
    }
  });
}
