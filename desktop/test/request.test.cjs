const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { requestHTTP, RequestPool } = require('../src/request.cjs');
function fixture() {
  const requests = [];
  const net = {
    request: () => {
      const request = new EventEmitter();
      request.setHeader = () => {};
      request.write = () => {};
      request.end = () => {};
      request.abort = () => {
        request.aborted = true;
        request.emit('abort');
      };
      request.followRedirect = () => {};
      requests.push(request);
      return request;
    },
  };
  const respond = (index, content = 'body') => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = { 'content-type': ['text/plain'] };
    requests[index].emit('response', response);
    response.emit('data', Buffer.from(content));
    response.emit('end');
    return response;
  };
  return { net, requests, respond };
}
test('abort and timeout reject once and release the underlying connection', async () => {
  const { net, requests } = fixture();
  const controller = new AbortController();
  const promise = requestHTTP(
    net,
    'https://example.test',
    {},
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(promise, /cancelada/);
  assert.equal(requests[0].aborted, true);
  await assert.rejects(
    requestHTTP(net, 'https://example.test', {}, { timeoutMs: 5 }),
    /38 segundos/,
  );
  assert.equal(requests[1].aborted, true);
});
test('invalid redirects and oversized responses cannot crash the request callback', async () => {
  const { net, requests } = fixture();
  const bad = requestHTTP(net, 'https://example.test');
  requests[0].emit('redirect', 302, 'GET', 'http://[');
  await assert.rejects(bad);
  const large = requestHTTP(net, 'https://example.test', {}, { maxBytes: 3 });
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headers = {};
  requests[1].emit('response', response);
  response.emit('data', Buffer.from('large'));
  response.emit('data', Buffer.from('late'));
  response.emit('end');
  await assert.rejects(large, /20 MB/);
  assert.equal(requests[1].aborted, true);
});
test('network pool bounds concurrency and cancels queued requests without opening them', async () => {
  const { net, requests, respond } = fixture();
  const pool = new RequestPool(net, 2, 3);
  const first = pool.run('https://example.test/1', { requestId: '1' });
  const second = pool.run('https://example.test/2', { requestId: '2' });
  const third = pool.run('https://example.test/3', { requestId: '3' });
  await assert.rejects(pool.run('https://example.test/4'), /Muitas/);
  assert.equal(requests.length, 2);
  pool.cancel('3');
  await assert.rejects(third, /cancelada/);
  respond(0);
  respond(1);
  await Promise.all([first, second]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.entries.size, 0);
  assert.equal(pool.active, 0);
  assert.equal(requests.length, 2);
});

test('source HTTP bridge refuses local addresses and redirect hops', async () => {
  const { net, requests } = fixture();
  await assert.rejects(
    requestHTTP(net, 'http://127.0.0.1:8000'),
    /locais|privados/,
  );
  assert.equal(requests.length, 0);
  const active = requestHTTP(net, 'https://novels.example.org');
  requests[0].emit('redirect', 302, 'GET', 'http://192.168.1.1/');
  await assert.rejects(active, /locais|privados/);
  assert.equal(requests[0].aborted, true);
});
test('HTTP bridge forwards the source-scoped Electron session', async () => {
  let configuredSession;
  const requests = [];
  const net = {
    request(options) {
      configuredSession = options.session;
      const request = new EventEmitter();
      request.setHeader = () => {};
      request.end = () => {};
      request.abort = () => request.emit('abort');
      request.followRedirect = () => {};
      requests.push(request);
      return request;
    },
  };
  const expected = { partition: 'persist:test-source' };
  const active = requestHTTP(
    net, 'https://novels.example.org', {},
    { requestSession: expected },
  );
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headers = {};
  requests[0].emit('response', response);
  response.emit('data', Buffer.from('ok'));
  response.emit('end');
  await active;
  assert.equal(configuredSession, expected);
});

test('browser session user agent is reused for site requests without overriding extension headers', async () => {
  const observed = [];
  const net = { request() {
    const request = new EventEmitter();
    request.headers = {};
    request.setHeader = (key, value) => { request.headers[key.toLowerCase()] = value; };
    request.write = () => {};
    request.end = () => {};
    request.abort = () => request.emit('abort');
    request.followRedirect = () => {};
    observed.push(request);
    return request;
  }};
  const loginSession = { getUserAgent: () => 'LNReader-Test-Chromium/1.0' };
  const requestOne = requestHTTP(net, 'https://novels.example.org', {}, { requestSession: loginSession });
  assert.equal(observed[0].headers['user-agent'], loginSession.getUserAgent());
  const reply = index => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = {};
    observed[index].emit('response', response);
    response.emit('end');
  };
  reply(0);
  await requestOne;
  const requestTwo = requestHTTP(net, 'https://novels.example.org', {
    headers: { 'UsEr-AgEnT': 'Original-Source-UA' },
  }, { requestSession: loginSession });
  assert.equal(observed[1].headers['user-agent'], 'Original-Source-UA');
  reply(1);
  await requestTwo;
});

test('session lookup failure rejects just one source without freezing other sources', async () => {
  const { net, requests, respond } = fixture();
  const pool = new RequestPool(net, 1, 3, {
    sessionForSource: sourceId => {
      if (sourceId === 'invalid-source') throw new Error('Sessão inválida da fonte');
      return undefined;
    },
  });
  const blocked = pool.run('https://example.test/bad', {
    sourceId: 'invalid-source',
    requestId: 'invalid',
  });
  const healthy = pool.run('https://example.test/good', {
    sourceId: 'healthy-source',
    requestId: 'healthy',
  });
  await assert.rejects(blocked, /Sessão inválida/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1, 'queue continues with the healthy source');
  respond(0);
  await healthy;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.entries.size, 0);
  assert.equal(pool.active, 0);
});

test('pool rejeita DNS privado antes de criar conexão', async () => {
  const { net, requests } = fixture();
  const pool = new RequestPool(net, 2, 8, {
    requireDnsValidation: true,
    dnsResolver: async () => ({ resolvedAddresses: [{ address: '127.0.0.1' }] }),
  });
  await assert.rejects(pool.run('https://host.example.org'), /DNS/);
  assert.equal(requests.length, 0);
});
test('redirecionamento para novo domínio valida DNS antes da próxima conexão', async () => {
  const { net, requests, respond } = fixture();
  const seen = [];
  const pool = new RequestPool(net, 2, 8, {
    requireDnsValidation: true,
    dnsResolver: async host => {
      seen.push(host);
      return { resolvedAddresses: [{ address: host === 'bad.example.org' ? '10.1.2.3' : '93.184.215.14' }] };
    },
  });
  const good = pool.run('https://good.example.org/', { requestId: 'r1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  requests[0].emit('redirect', 302, 'GET', 'https://bad.example.org/private');
  await assert.rejects(good, /DNS/);
  assert.deepEqual(seen, ['good.example.org', 'bad.example.org']);
  assert.equal(requests.length, 1);
  const retry = pool.run('https://good.example.org/', { requestId: 'r2' });
  await new Promise(resolve => setImmediate(resolve));
  requests[1].emit('redirect', 302, 'GET', 'https://cdn.example.org/novel');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  respond(2);
  await retry;
  assert.equal(seen.includes('cdn.example.org'), true);
});

test('DNS validation uses the exact source session, never the default resolver', async () => {
  const { net, requests, respond } = fixture();
  const seen = [];
  const sourceSession = {
    resolveHost: async (host, options) => {
      seen.push({ resolver: 'source', host, options });
      return { resolvedAddresses: [{ address: '104.21.30.25' }] };
    },
  };
  const pool = new RequestPool(net, 2, 8, {
    requireDnsValidation: true,
    dnsResolver: async () => {
      seen.push({ resolver: 'default' });
      // A default-session DNS answer must not block the per-source request.
      return { resolvedAddresses: [{ address: '127.0.0.1' }] };
    },
    sessionForSource: id => id === 'src' ? sourceSession : undefined,
  });
  const promise = pool.run('https://novel.example.org', { sourceId: 'src' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].resolver, 'source');
  assert.equal(seen[0].host, 'novel.example.org');
  assert.equal(seen[0].options.cacheUsage, 'disallowed');
  respond(0);
  await promise;
});

test('DNS guard rejects a private address from the same source session', async () => {
  const { net, requests } = fixture();
  const pool = new RequestPool(net, 1, 4, {
    requireDnsValidation: true,
    dnsResolver: async () => ({ resolvedAddresses: [{ address: '93.184.215.14' }] }),
    sessionForSource: () => ({
      resolveHost: async () => ({
        resolvedAddresses: [{ address: '192.168.0.1' }],
      }),
    }),
  });
  await assert.rejects(
    pool.run('https://malicious.example.org', { sourceId: 'untrusted' }),
    /DNS da fonte retornou endereço local ou privado/,
  );
  assert.equal(requests.length, 0, 'connection must not be opened');
});

test('cancelling a pending DNS lookup releases the pool and ignores late results', async () => {
  const { net, requests, respond } = fixture();
  let late;
  const pool = new RequestPool(net, 1, 8, {
    dnsResolver: host => host === 'slow.example.org'
      ? new Promise(resolve => { late = resolve; })
      : Promise.resolve({ resolvedAddresses: ['93.184.215.14'] }),
  });
  const stalled = pool.run('https://slow.example.org', { requestId: 'slow' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof late, 'function');
  const next = pool.run('https://fast.example.org', { requestId: 'fast' });
  pool.cancel('slow');
  await assert.rejects(stalled, /cancelada/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  late({ resolvedAddresses: ['93.184.215.14'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  respond(0);
  await next;
});

test('a stalled DNS lookup times out rather than blocking healthy sources', async () => {
  const { net, requests, respond } = fixture();
  const pool = new RequestPool(net, 1, 8, {
    dnsTimeoutMs: 10,
    dnsResolver: host => host === 'slow.example.org'
      ? new Promise(() => {})
      : Promise.resolve({ resolvedAddresses: ['93.184.215.14'] }),
  });
  const stalled = pool.run('https://slow.example.org');
  const next = pool.run('https://fast.example.org');
  await assert.rejects(stalled, /DNS/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  respond(0);
  await next;
});
