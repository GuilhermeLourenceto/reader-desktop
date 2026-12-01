const test = require('node:test');
const assert = require('node:assert/strict');
const { classifySourceResult } = require('./source-matrix-result.cjs');
const response = (source, status, challenge = false) =>
  '[source-http] ' + JSON.stringify({ source, status, challenge });
test('source matrix distinguishes real authentication evidence from generic UI text', () => {
  assert.equal(classifySourceResult('Verificar acesso no site (Cloudflare)\nAssertionError: Biblioteca', false, 'a'), 'REPRODUCIBLE_FAILURE_CANDIDATE');
  assert.equal(classifySourceResult(response('a', 403), false, 'a'), 'AUTH_OR_CHALLENGE');
  assert.equal(classifySourceResult(response('a', 200, true), false, 'a'), 'AUTH_OR_CHALLENGE');
  assert.equal(classifySourceResult(response('b', 403) + '\nERR_NAME_NOT_RESOLVED', false, 'a'), 'SITE_OR_NETWORK_UNAVAILABLE');
});
test('source matrix reports DNS, TLS, timeouts and incomplete reads independently', () => {
  for (const code of ['ERR_NAME_NOT_RESOLVED', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_CONNECTION_RESET'])
    assert.equal(classifySourceResult(code, false, 'a'), 'SITE_OR_NETWORK_UNAVAILABLE');
  assert.equal(classifySourceResult('Timeout: Biblioteca', false, 'a'), 'TIMEOUT_INCONCLUSIVE');
  assert.equal(classifySourceResult('BROWSE PASS: 5 works\nAssertionError', false, 'a'), 'PARTIAL_READ_FAILED');
  assert.equal(classifySourceResult('Nenhuma novel encontrada', false, 'a'), 'EMPTY_LIST_INCONCLUSIVE');
  assert.equal(classifySourceResult(response('a', 404), false, 'a'), 'SITE_OR_EXTENSION_UNAVAILABLE');
  assert.equal(classifySourceResult(response('a', 503), false, 'a'), 'SITE_OR_NETWORK_UNAVAILABLE');
  assert.equal(classifySourceResult(response('a', 403), true, 'a'), 'PASS');
});
test('ordinary packaging commands never publish a release', () => {
  const { scripts } = require('../package.json');
  assert.match(scripts['dist:win'], /--publish never\b/);
  assert.match(scripts['dist:linux'], /--publish never\b/);
});
