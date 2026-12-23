'use strict';

var logEl = document.getElementById('log');

function log(line) {
  logEl.textContent += '\n' + line;
}

async function call(action, tokenOverride) {
  var endpoint = document.getElementById('endpoint').value.trim();
  var token = tokenOverride !== undefined
    ? tokenOverride
    : document.getElementById('token').value;
  if (!endpoint) { log('ERROR: paste the /exec URL first.'); return; }
  if (!token) { log('ERROR: enter the passphrase first.'); return; }

  log('\n--- ' + action + ' from origin ' + location.origin + ' ---');
  var started = performance.now();
  try {
    // Exactly the request shape the real interface would use:
    // text/plain keeps it a CORS "simple request" (no preflight),
    // the token travels inside the body, redirects are followed.
    var res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: action, token: token }),
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store'
    });
    var text = await res.text();
    var ms = Math.round(performance.now() - started);
    log('HTTP ' + res.status + ' in ' + ms + ' ms, final URL host: ' +
        new URL(res.url).host);
    try {
      log('JSON read OK: ' + JSON.stringify(JSON.parse(text), null, 2));
    } catch (e) {
      log('Response was NOT JSON. First 300 chars:\n' + text.slice(0, 300));
    }
  } catch (err) {
    var ms2 = Math.round(performance.now() - started);
    log('FETCH FAILED after ' + ms2 + ' ms: ' + err.name + ': ' + err.message);
    log('This is the CORS failure mode if the script Executions log shows ' +
        'doPost ran anyway.');
  }
}

document.getElementById('ping').addEventListener('click', function () { call('ping'); });
document.getElementById('probe').addEventListener('click', function () { call('probe'); });
document.getElementById('toggle').addEventListener('click', function () { call('toggleDummy'); });
document.getElementById('wrong').addEventListener('click', function () { call('ping', 'definitely-wrong-passphrase'); });
