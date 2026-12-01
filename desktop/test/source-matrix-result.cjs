// Classify observed evidence, not source names, navigation labels or generic
// suggestions to open a webview. Keep external failures distinct from app bugs.
function classifySourceResult(log, ok, sourceId) {
  if (ok) return 'PASS';
  const responses = [];
  for (const line of String(log).split(/\r?\n/)) {
    const marker = line.indexOf('[source-http]');
    if (marker < 0) continue;
    try {
      const response = JSON.parse(line.slice(marker + '[source-http]'.length).trim());
      if (response.source === sourceId) responses.push(response);
    } catch { /* A partial diagnostic is not evidence. */ }
  }
  if (responses.some(response => response.challenge === true || [401, 403].includes(response.status)))
    return 'AUTH_OR_CHALLENGE';
  if (/\b(?:ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_CONNECTION[A-Z_]*|ERR_SSL[A-Z_]*|ECONNREFUSED|ERR_CERT[A-Z_]*|EAI_AGAIN)\b/i.test(log) ||
      responses.some(response => response.status >= 500 && response.status <= 599))
    return 'SITE_OR_NETWORK_UNAVAILABLE';
  if (/timed out|\btimeout\b|demorou|ERR_TIMED_OUT/i.test(log))
    return 'TIMEOUT_INCONCLUSIVE';
  if (/BROWSE PASS:/i.test(log)) return 'PARTIAL_READ_FAILED';
  if (/Nenhuma novel encontrada|Nenhum resultado encontrado/i.test(log))
    return 'EMPTY_LIST_INCONCLUSIVE';
  if (responses.some(response => response.status === 404 || response.status === 410) ||
      /\bHTTP (?:404|410)\b/i.test(log))
    return 'SITE_OR_EXTENSION_UNAVAILABLE';
  return 'REPRODUCIBLE_FAILURE_CANDIDATE';
}
module.exports = { classifySourceResult };
