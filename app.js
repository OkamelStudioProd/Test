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

async function callVariant(kind) {
  var endpoint = document.getElementById('endpoint').value.trim();
  var token = document.getElementById('token').value;
  if (!endpoint || !token) { log('ERROR: paste URL and passphrase first.'); return; }
  log('\n--- ping (' + kind + ') from origin ' + location.origin + ' ---');
  var started = performance.now();
  try {
    var opts = { method: 'POST', redirect: 'follow', credentials: 'omit', cache: 'no-store' };
    if (kind === 'no-cors') {
      opts.mode = 'no-cors';
      opts.headers = { 'Content-Type': 'text/plain;charset=utf-8' };
      opts.body = JSON.stringify({ action: 'ping', token: token });
    } else {
      opts.body = new URLSearchParams({ payload: JSON.stringify({ action: 'ping', token: token }) });
    }
    var res = await fetch(endpoint, opts);
    log('Resolved: type=' + res.type + ' status=' + res.status + ' in ' +
        Math.round(performance.now() - started) + ' ms');
    if (res.type !== 'opaque') log('Body: ' + (await res.text()).slice(0, 300));
    else log('Opaque response (expected for no-cors). Check Executions for doPost.');
  } catch (err) {
    log('FETCH FAILED after ' + Math.round(performance.now() - started) +
        ' ms: ' + err.name + ': ' + err.message);
  }
}
document.getElementById('nocors').addEventListener('click', function () { callVariant('no-cors'); });
document.getElementById('form').addEventListener('click', function () { callVariant('form'); });
