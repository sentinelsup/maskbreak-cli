#!/usr/bin/env node
'use strict';
// maskbreak: set up Maskbreak in an app from the terminal.
//
//   npx maskbreak init      find the key, write the server check, send a test check
//   npx maskbreak status    what the last check from your app looked like
//
// Node.js 18+ (fetch). Never prints the whole API key and
// never writes it anywhere but the project's env file (which it makes sure
// git ignores). Files that already exist are kept unless --force.
const fs = require('node:fs');
const path = require('node:path');
const { connect, runGit, projectFile, expressEntry, expressTsHelper, relativeImport } = require('./connect');

const CREATE_FILE = fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);

const VERSION = require('../package.json').version;
const USER_AGENT = `maskbreak-cli/${VERSION}`;
const KEY_RE = /^sk_(live|test)_[A-Za-z0-9_]{6,200}$/;

// ---------------------------------------------------------------- output
const isTTY = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const ok = s => console.log(`${paint('32', '✓')} ${s}`);
const info = s => console.log(`${paint('2', '·')} ${s}`);
const warn = s => console.log(`${paint('33', '!')} ${s}`);
const hideKeys = s => s.replace(/sk_(live|test)_[A-Za-z0-9_]+/g, 'sk_…');
const fail = s => { console.error(`${paint('31', '✗')} ${hideKeys(s)}`); process.exitCode = 1; };
const bold = s => paint('1', s);
const dim = s => paint('2', s);
const masked = key => `${key.slice(0, 8)}…${key.slice(-4)}`;

// ---------------------------------------------------------------- args
function parseArgs(argv) {
    const out = { _: [] };
    for (const a of argv) {
        const m = a.match(/^--([a-z-]+)(?:=(.*))?$/);
        // Scope is a single choice. Reject ambiguity before a connect preview or a key lookup.
        if (m && ['flow', 'origin', 'project'].includes(m[1]) && Object.hasOwn(out, m[1])) {
            throw new Error('Use --' + m[1] + ' only once.');
        }
        // Reject ambiguous overwrite or installation choices.
        if (m && (m[1] === 'force' || m[1] === 'site') && out[m[1]] !== undefined) out[m[1]] = null;
        else if (m) out[m[1]] = m[2] === undefined ? true : m[2];
        else out._.push(a);
    }
    return out;
}

// The API's address. Tests point it at a local stand-in; anything else must
// be https, so a key never travels in clear text.
function apiBase() {
    const raw = process.env.MASKBREAK_API_URL;
    if (!raw) return 'https://maskbreak.com';
    let u;
    try { u = new URL(raw); } catch { throw new Error('MASKBREAK_API_URL is not a URL'); }
    const local = u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !local) throw new Error('MASKBREAK_API_URL must be https');
    return u.origin;
}

// ---------------------------------------------------------------- env files
function readEnvValue(file, name) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new Error(`Cannot read ${path.basename(file)}. Check file permissions.`);
    }
    let found;
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!m || m[1] !== name) continue;
        let v = m[2].trim();
        v = v.replace(/\s+#.*$/, '').trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (found !== undefined && found !== v) throw new Error('Choose a single ' + name + ' in ' + path.basename(file) + '.');
        found = v;
    }
    return found ?? null;
}

function ensureIgnored(dir, envFile) {
    // A worktree can have a .git file in a parent of the app.
    for (let d = dir; ; d = path.dirname(d)) {
        if (fs.lstatSync(path.join(d, '.git'), { throwIfNoEntry: false })) break;
        if (path.dirname(d) === d) return;
    }

    const gi = projectFile(dir, '.gitignore');
    const unknown = new Error(`Git could not verify that ${envFile} is untracked and ignored. The key was not saved. ` +
        'Check your Git installation and repository, or set MASKBREAK_API_KEY yourself.');
    // An ignore rule cannot protect a tracked file. Require a successful, empty index query.
    const tracked = runGit(dir, ['ls-files', '--', envFile]);
    if (tracked.error || tracked.status !== 0) throw unknown;
    if (tracked.stdout !== '') throw new Error(`${envFile} is already in git, so a key saved there would be shared with your next commit. ` +
        `Run git rm --cached ${envFile} and commit that, then run this again. No files written.`);

    function ignored() {
        const { status, error } = runGit(dir, ['check-ignore', '-q', '--', envFile]);
        if (error || (status !== 0 && status !== 1)) throw unknown;
        return status === 0;
    }
    if (ignored()) return;
    const text = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    fs.writeFileSync(gi, (text && !text.endsWith('\n') ? '\n' : '') + `${envFile}\n`, { flag: CREATE_FILE | fs.constants.O_APPEND });
    if (!ignored()) throw new Error(`Git would still add ${envFile}, so the key was not saved. Set MASKBREAK_API_KEY yourself.`);
    ok(`Added ${envFile} to .gitignore and confirmed Git ignores it`);
}

// ---------------------------------------------------------------- project
function detectProject(dir) {
    const manifest = projectFile(dir, 'package.json');
    let pkg = null;
    try {
        pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new TypeError('Invalid package metadata');
    } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('Cannot read package.json. Check permissions and JSON syntax.');
    }
    const has = n => !!pkg && !!((pkg.dependencies && pkg.dependencies[n]) || (pkg.devDependencies && pkg.devDependencies[n]));
    const exists = p => fs.existsSync(path.join(dir, p));
    const ts = exists('tsconfig.json');
    if (!pkg) {
        const other = exists('composer.json') ? 'php' : (exists('requirements.txt') || exists('pyproject.toml')) ? 'python' : null;
        return { node: false, other };
    }
    const esm = pkg.type === 'module';
    if (has('next')) {
        const src = exists('src/app') || exists('src/pages') ? 'src/' : '';
        const router = exists(`${src}pages`) && !exists(`${src}app`) ? 'pages' : 'app';
        return { node: true, framework: 'next', ts, esm: true, src, router, envFile: '.env.local' };
    }
    const framework = has('express') ? 'express' : has('fastify') ? 'fastify' : has('hono') ? 'hono' : 'node';
    if (framework === 'express') return { node: true, framework, ts, esm, dir, envFile: '.env' };
    return { node: true, framework, ts, esm, envFile: '.env' };
}

function helperPath(p, server) {
    if (p.framework === 'next') return `${p.src}lib/maskbreak.${p.ts ? 'ts' : 'js'}`;
    if (p.framework === 'express' && p.ts && p.dir)
        return expressTsHelper(p.dir, server || expressEntry(p.dir, true));
    return p.ts ? 'maskbreak.ts' : 'maskbreak.js';
}

// The server check: integrate.md's handler as one function (watch by default,
// enforce with MASKBREAK_MODE=enforce). The same rules, line for line.
function helperSource({ ts, esm }) {
    const T = (typed, plain) => (ts ? typed : plain);
    const exp = ts || esm ? 'export async function' : 'async function';
    return `// Written by \`npx maskbreak init\` (https://maskbreak.com/integrate.md).
// Server-side only, Node.js 18+. Never import this in browser code: it reads
// MASKBREAK_API_KEY.
//
// MASKBREAK_MODE 'watch' (the default): every check is sent and logged, and
// your action always continues, so a mistake here cannot lock anyone out.
// 'enforce': a block is stopped; a review, missing browser evidence or a
// check that cannot run is held for your own verification step. A month
// whose checks are used up holds actions listed in MASKBREAK_QUOTA_VERIFY_ACTIONS; others continue, logged. Compare the log lines with the
// dashboard's Events for a few days, then set MASKBREAK_MODE=enforce.
const MASKBREAK_MODE = process.env.MASKBREAK_MODE || 'watch';
${ts ? `
export type MaskbreakOutcome = 'allowed' | 'blocked' | 'challenged';
export type MaskbreakCheck = {
    hold: [number, string] | null; result: any;
    reportOutcome: (outcome: MaskbreakOutcome) => Promise<boolean>;
};
` : ''}
// Optional: set MASKBREAK_REPORT_OUTCOMES=1 on your server and call
// reportOutcome after your application actually acts. No automatic labels.
async function sendAttempt(path${T(': string', '')}, data${T(': object', '')}) {
    const response = await fetch('https://maskbreak.com/v1/protection/attempts' + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
        headers: { Authorization: 'Bearer ' + process.env.MASKBREAK_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    });
    if (!response.ok) throw new Error('Reporting failed (HTTP ' + response.status + ')');
    return response.json();
}

/**
 * Check one visit before a signup, login or checkout.
 * fields: the request body. A form post carries monocle, sentinel_fp and
 *   sentinel_tz; Sentinel.collect() returns token, fingerprintEventId, tz.
 * extra: what your server knows, e.g. { email, event: 'signup' }, and an
 *   accountId from your own session (never from the form).
 * action: a fixed name from your server route (defaults to extra.event).
 * Returns { hold, result, reportOutcome }: answer with hold ([status, message]) instead of
 * running the action when it is not null (only ever in enforce mode).
 */
${exp} checkVisit(fields${T(': Record<string, any>', '')} = {}, extra${T(': Record<string, any>', '')} = {}, action${T(': string', '')} = extra.event)${T(': Promise<MaskbreakCheck>', '')} {
    const token = fields.token || fields.monocle;
    const fingerprintEventId = fields.fingerprintEventId || fields.sentinel_fp;
    const tz = fields.tz || fields.sentinel_tz;
    const browserProbe = fields.browserProbe || fields.sentinel_probe;
    const missing = typeof token !== 'string' || !token.trim() ||
        typeof fingerprintEventId !== 'string' || !fingerprintEventId.trim();
    let result${T(': any', '')} = null, requestId${T(': string | null', '')} = null, hold${T(': [number, string] | null', '')} = null;
    let attemptId = '', evaluated = false;
    let monthUsedUp = false, status${T(': number | null', '')} = null, apiError${T(': string | null', '')} = null;
    // Watch mode sends the check even with a field missing, so the dashboard
    // can say which half did not arrive. Enforce mode holds it without a call.
    if (!missing || MASKBREAK_MODE !== 'enforce') {
        if (process.env.MASKBREAK_REPORT_OUTCOMES === '1' && process.env.MASKBREAK_API_KEY &&
            !process.env.MASKBREAK_API_KEY.startsWith('sk_test_') && !extra.attemptId &&
            action === extra.event && ['signup', 'login', 'checkout'].includes(action)) {
            try {
                const id = globalThis.crypto?.randomUUID() || (await import('node:crypto')).randomUUID();
                const receipt = await sendAttempt('', { attemptId: id, action });
                if (receipt?.attemptId !== id || receipt.action !== action) throw new Error('Invalid attempt receipt');
                attemptId = id;
            } catch {
                console.warn('[maskbreak] Outcome registration unavailable. Continuing without an app action.');
            }
        }
        try {
            const response = await fetch('https://maskbreak.com/v1/evaluate', {
                method: 'POST',
                redirect: 'error', signal: AbortSignal.timeout(5000),
                headers: {
                    Authorization: 'Bearer ' + (process.env.MASKBREAK_API_KEY || ''),
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    ...extra,
                    ...(attemptId ? { attemptId } : {}),
                    token,
                    fingerprintEventId,
                    tz,
                    ...(typeof browserProbe === 'string' && browserProbe ? { browserProbe } : {})
                })
            });
            requestId = response.headers.get('x-request-id');
            status = response.status;
            if (!response.ok) {
                const refusal${T(': any', '')} = await response.json();
                apiError = refusal?.code ?? refusal?.error ?? null;
                // Apply the server route's quota fallback below.
                if (response.status === 429 && refusal?.code === 'monthly_quota_exceeded') monthUsedUp = true;
                else throw new Error('Evaluation unavailable');
            } else {
                result = await response.json();
                if (!result || !['allow', 'review', 'block'].includes(result.decision) ||
                    result.test || result.sample || result.sandbox) {
                    throw new Error('No production verdict');
                }
                evaluated = true;
                if (result.decision === 'block') hold = [403, 'Request declined.'];
                else if (result.decision === 'review' || result.degraded || !result.device) hold = [409, 'Verification required.'];
            }
        } catch {
            if (!apiError) apiError = status == null ? 'request_failed' : 'invalid_response';
            hold = [503, 'Verification unavailable. Try again later.'];
        }
    }
    if (monthUsedUp && action && (process.env.MASKBREAK_QUOTA_VERIFY_ACTIONS || '').split(',').map(s => s.trim()).includes(action)) hold = [409, 'Verification required.'];
    if (missing) hold = [409, 'Verification required.']; // enforce never trusts half a check
    // One line per check. Never log the key, browser tokens or form data.
    // status 401: MASKBREAK_API_KEY is empty or wrong where this code runs.
    console.log('[maskbreak]', JSON.stringify({
        mode: MASKBREAK_MODE,
        status,
        error: apiError,
        decision: result?.decision ?? null,
        reasons: result?.reasons ?? null,
        antidetect_product: result?.device?.antidetect_product ?? null,
        request_id: requestId,
        month_used_up: monthUsedUp,
        enforce_would: hold ? 'return ' + hold[0] : 'continue'
    }));
    // A recommendation alone says nothing about the app's action. Only
    // accept a single explicit result per request, retrying that same value
    // if the receipt was lost. Concurrent calls share the in-flight write.
    let chosen = '', saved = false;
    let pending${T(': Promise<boolean> | null', '')} = null;
    async function reportOutcome(outcome${T(': MaskbreakOutcome', '')}) {
        if (!attemptId || !evaluated || !['allowed', 'blocked', 'challenged'].includes(outcome) ||
            (chosen && chosen !== outcome)) return false;
        if (saved) return true;
        if (pending) return pending;
        chosen = outcome;
        pending = sendAttempt('/' + attemptId + '/outcome', { outcome }).then(receipt => {
            if (receipt?.ok !== true || receipt.outcome !== outcome) throw new Error('Invalid outcome receipt');
            saved = true;
            return true;
        }).catch(() => {
            console.warn('[maskbreak] Outcome receipt unavailable.');
            return false;
        }).finally(() => { pending = null; });
        return pending;
    }
    return { hold: MASKBREAK_MODE === 'enforce' ? hold : null, result, reportOutcome };
}
${ts || esm ? '' : '\nmodule.exports = { checkVisit };\n'}`;
}

// ---------------------------------------------------------------- API
async function api(method, route, key, body) {
    const res = await fetch(apiBase() + route, {
        method,
        redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${key}`, 'User-Agent': USER_AGENT, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    // Preserve HTTP errors even when a gateway returned an HTML error page.
    if (!res.ok) {
        const reason = res.status === 403 ? await res.json().catch(() => null) : null;
        if (res.body && !res.bodyUsed) await res.body.cancel();
        return { status: res.status, json: null, code: reason?.code };
    }
    let json;
    try { json = await res.json(); }
    catch { throw new Error(`Unreadable Maskbreak response (HTTP ${res.status})`); }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Invalid Maskbreak response');
    if (route.split('?')[0] === '/v1/setup' && (!['test', 'live'].includes(json.key_type) || !json.status || typeof json.status !== 'string')) {
        throw new Error('Incomplete setup response. No valid key type or setup status.');
    }
    return { status: res.status, json };
}

// ---------------------------------------------------------------- key
function refusedKey(answer, key) {
    // This key is right. A new copy of it would be refused here as well.
    if (answer.code === 'ip_restricted') return `Your key (${masked(key)}) only works from the addresses on its own list, and this computer is not on it. ` +
        'Run this from an allowed address, or use a key without a list: https://maskbreak.com/settings#api-keys';
    return `Maskbreak refused this key (${masked(key)}). Copy it again from https://maskbreak.com/settings#api-keys`;
}

function promptHidden(question) {
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        if (!stdin.isTTY) return reject(new Error('no terminal'));
        process.stdout.write(question);
        let value = '';
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');
        const onData = ch => {
            for (const c of ch) {
                if (c === '\r' || c === '\n') {
                    stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData);
                    process.stdout.write('\n');
                    return resolve(value.trim());
                }
                if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }
                if (c === '\u007f' || c === '\b') { value = value.slice(0, -1); continue; }
                value += c;
            }
        };
        stdin.on('data', onData);
    });
}

async function findKey(args, dir, project) {
    const sources = [];
    if (args['key-stdin']) sources.push({ key: fs.readFileSync(0, 'utf8').trim(), from: 'standard input', save: true });
    if (process.env.MASKBREAK_API_KEY !== undefined) sources.push({ key: process.env.MASKBREAK_API_KEY.trim(), from: 'MASKBREAK_API_KEY', save: false });
    for (const f of ['.env.local', '.env']) {
        // status can inspect a specific key independently of the installed application.
        if (sources.length && args._[0] !== 'init') break;
        const key = readEnvValue(projectFile(dir, f), 'MASKBREAK_API_KEY');
        if (key === '' && args._[0] === 'init') {
            throw new Error('Empty MASKBREAK_API_KEY in ' + f + '. Remove or fill in the setting before running init again. No files written.');
        }
        if (key) sources.push({ key, from: f, save: false });
    }
    if (args._[0] === 'init' && sources.some(source => source.key !== sources[0].key)) {
        throw new Error('Different Maskbreak keys in ' + sources.map(source => source.from).join(', ') +
            '. Choose the project to use. Remove or update the conflicting setting before running init again. No files written.');
    }
    if (sources.length) return sources[0];
    console.log(`Your API key is on ${bold('https://maskbreak.com/settings#api-keys')} (a free account takes a minute: https://maskbreak.com/signup).`);
    try {
        const key = await promptHidden('Paste your API key (it is not shown): ');
        return { key, from: 'the prompt', save: true };
    } catch {
        throw new Error('No API key found. Set MASKBREAK_API_KEY, or pipe the key in with --key-stdin.');
    }
}

// ---------------------------------------------------------------- commands
async function init(args) {
    if (args.force !== undefined && args.force !== true) {
        return fail('Omit --force to keep your helper. To replace it, pass --force once without a value.');
    }
    const overwrite = args.force === true;
    const query = setupQuery(args);
    if (!query) return;
    if (args.flow && args.flow !== 'signup') return fail('init shows a signup example. Use connect --flow=login or --flow=checkout for another form.');
    const filters = query.toString();
    const dir = path.resolve(typeof args.dir === 'string' ? args.dir : '.');
    console.log(bold('Maskbreak setup') + dim(`  (${dir})`));
    const project = detectProject(dir);

    // 1. The key, checked against the API before anything is written.
    const found = await findKey(args, dir, project);
    if (!KEY_RE.test(found.key)) return fail(`That does not look like a Maskbreak API key (they start with sk_live_ or sk_test_). Copy it again from https://maskbreak.com/settings#api-keys`);
    let setup;
    try { setup = await api('GET', '/v1/setup' + (filters ? '?' + filters : ''), found.key); }
    catch (e) { return fail(`Could not verify setup (${e.message}). Check your connection and run it again.`); }
    if (setup.status === 401 || setup.status === 403) return fail(refusedKey(setup, found.key));
    if (setup.status !== 200 || !setup.json) return fail(`Maskbreak answered HTTP ${setup.status}. Try again in a minute.`);
    const s = setup.json;
    if (filters && !confirmedScope(query,s.verification)) {
        return fail('Maskbreak did not confirm the requested site. No files written.');
    }
    ok(`API key ${masked(found.key)} works (${s.key_type === 'test' ? 'test key' : 'live key'}, from ${found.from})`);
    if (s.key_type === 'test') warn('A test key marks every check TEST. Use your live key for the real site.');
    const siteId = typeof s.site_id === 'string' && /^site_[A-Za-z0-9]{16,64}$/.test(s.site_id) ? s.site_id : null;

    // Validate all destinations before creating a helper or saving a key.
    const envPath = project.node && found.save && projectFile(dir, project.envFile);

    // 2. The server check.
    if (!project.node) {
        info(project.other === 'python' ? 'Python project: use the SDK (pip install maskbreak) as https://maskbreak.com/integrations shows.'
            : project.other === 'php' ? 'PHP project: use the SDK (composer require sentinelsup/sdk) as https://maskbreak.com/integrations shows.'
            : 'No package.json here: nothing written. Run this in your app\'s folder, or follow https://maskbreak.com/integrations');
    } else {
        const rel = helperPath(project);
        const file = projectFile(dir, rel);
        if (envPath) ensureIgnored(fs.realpathSync(dir), project.envFile);
        if (fs.existsSync(file) && !overwrite) {
            info(`Kept your existing ${rel} (run with --force to replace it)`);
        } else {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, helperSource({ ts: project.ts, esm: project.esm }),
                { flag: overwrite ? CREATE_FILE | fs.constants.O_TRUNC : 'wx' });
            ok(`Wrote ${rel}: the server check, in watch mode (MASKBREAK_MODE=enforce later)`);
        }
        project.helper = rel;
    }

    // 3. The key in the project's env file.
    if (envPath) {
        const envFile = project.envFile;
        if (readEnvValue(envPath, 'MASKBREAK_API_KEY')) info(`${envFile} already has MASKBREAK_API_KEY: left as it is`);
        else {
            const before = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
            const fd = fs.openSync(envPath, CREATE_FILE | fs.constants.O_APPEND, 0o600);
            try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1) throw new Error('Choose a regular environment file without linked copies.');
                // The open mode only covers new files. Protect an existing env file before appending the key.
                fs.fchmodSync(fd, 0o600);
                fs.writeFileSync(fd, (before && !before.endsWith('\n') ? '\n' : '') + `MASKBREAK_API_KEY=${found.key}\n`);
            } finally {
                fs.closeSync(fd);
            }
            ok(`Saved the key in ${envFile} (server-side only: never a NEXT_PUBLIC_ or browser variable)`);
        }
        if (project.framework !== 'next') info(`Your server reads it from the environment: load ${envFile} with dotenv, or start Node with --env-file=${envFile}.`);
        info('Add the same MASKBREAK_API_KEY to your host\'s environment settings when you deploy.');
    }

    // 4. One free test check: a fixed test token, answered as a pretend VPN
    // visitor, not a check of a real visitor.
    try {
        const t = await api('POST', '/v1/evaluate', found.key, { token: 'test_vpn' });
        if (t.status === 200 && t.json?.test === true && ['allow', 'review', 'block'].includes(t.json.decision)) {
            ok(`Test check answered: a pretend VPN visitor gets ${bold(t.json.decision)} (${(t.json.reasons || []).join(', ') || 'no reasons'}). Test tokens are free.`);
        } else if (t.status === 200) warn('No valid test decision was returned.');
        else warn(`The test check answered HTTP ${t.status}${t.json && t.json.error ? `: ${t.json.error}` : ''}`);
    } catch (e) { warn(`The test check did not answer (${e.message})`); }

    // 5. What is left: the script on the page and the call in your route.
    const site = ` data-site="${siteId || 'YOUR_SITE_ID'}"`;
    if (!siteId) warn('Before adding this tag, save the form’s exact HTTPS hostname in Settings → Projects & sites. Replace YOUR_SITE_ID with the public data-site value from that project.');
    console.log('\n' + bold('Next, in your app:'));
    if (project.framework === 'next') {
        const x = project.ts ? 'tsx' : 'js';
        const pages = project.router === 'pages';
        console.log(`
1. Render this tag in the signup page's initial HTML (for example, ${project.src}${pages ? `pages/signup.${x}` : `app/signup/page.${x}`}). Add data-sentinel="" to the signup form:

   <script async src="https://maskbreak.com/assets/sentinel.js"${site} />

2. In the form's submit handler (client), send the evidence with the form:

   const evidence = window.Sentinel ? await window.Sentinel.collect() : {};
   await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
     body: JSON.stringify({ email, ...evidence }) });

3. In the ${pages ? 'API route' : 'Route Handler'} that handles it (server), before your existing code:

   import { checkVisit } from '@/lib/maskbreak';   // or a relative path to ${project.helper}`);
        console.log(pages ? `   export default async function handler(req, res) {
     const { hold } = await checkVisit(req.body, { email: req.body.email, event: 'signup' });
     if (hold) return res.status(hold[0]).json({ error: hold[1] });
     // … your existing signup code
   }` : `   export async function POST(request) {
     const body = await request.json();
     const { hold } = await checkVisit(body, { email: body.email, event: 'signup' });
     if (hold) return Response.json({ error: hold[1] }, { status: hold[0] });
     // … your existing signup code, using body
   }`);
    } else if (project.node) {
        const entry = (project.framework === 'express' && expressEntry(dir, project.ts)) ||
            project.helper.replace(/maskbreak\./, 'server.');
        const target = relativeImport(entry, project.helper);
        const imp = project.ts || project.esm || entry.endsWith('.mjs') ? `import { checkVisit } from '${target}';` :
            `const { checkVisit } = require('${target.replace(/\.js$/, '')}');`;
        console.log(`
1. On the page with your form:

   <script async src="https://maskbreak.com/assets/sentinel.js"${site}></script>
   <form class="monocle-enriched" method="POST" action="/signup" data-maskbreak-wait> … </form>

2. Before your existing handler in ${entry}. If your route is elsewhere, adjust the import relative to ${project.helper}:

   ${imp}
   app.use(express.urlencoded({ extended: false, limit: '64kb' }));
   app.post('/signup', async (req, res, next) => {
     const { hold } = await checkVisit(req.body, { email: req.body.email, event: 'signup' });
     if (hold) return res.status(hold[0]).json({ error: hold[1] });
     next();
   }, yourExistingSignupHandler);`);
    } else {
        console.log(`
1. On the page with your form:

   <script async src="https://maskbreak.com/assets/sentinel.js"${site}></script>

2. Send the check from your server: https://maskbreak.com/integrations`);
    }
    const scope = s.verification;
    const projectFlag = Number.isSafeInteger(scope?.project_id) && scope.project_id > 0 ? ' --project=' + scope.project_id : '';
    const origin = query.get('origin') || (scope?.project_id && scope.origin);
    const target = setupOrigin(origin) || 'https://YOUR-DOMAIN';
    console.log(`
${project.framework === 'next' ? '4' : '3'}. Submit your signup form once in watch mode.${target.includes('YOUR-DOMAIN') ? ' Replace YOUR-DOMAIN with the public host of that form.' : ''}
   ${bold('npx --package=https://maskbreak.com/downloads/maskbreak-' + VERSION + '.tgz maskbreak status --flow=signup --origin=' + target + projectFlag)}
   Use the same live key. A workspace key without --project checks the default site.
   The full guide: https://maskbreak.com/integrate.md`);
}

// A historical receipt can describe an older origin. Only offer a new check
// on an origin supported by the browser script. URL normalizes :443 away.
function setupOrigin(value) {
    if (typeof value !== 'string' || !/^https:\/\/[^/?#@\s\\]+\/?$/i.test(value)) return null;
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.port || !/^[a-z0-9.-]+$/i.test(url.hostname)) return null;
    return url.origin;
}

function setupQuery(args) {
    // A typo in a filter must never silently widen a verification request.
    const options = ['_', 'flow', 'origin', 'project', 'key-stdin', 'dir'];
    if (args._[0] === 'init') options.push('force');
    if (args._.length !== 1 || Object.keys(args).some(name => !options.includes(name))) {
        return fail('Unknown option. Check --flow, --origin and --project before continuing.');
    }
    const query = new URLSearchParams();
    if (args.flow !== undefined) {
        if (!['signup','login','checkout'].includes(args.flow)) return fail('Use --flow=signup, --flow=login or --flow=checkout.');
        query.set('event',args.flow);
    }
    if (args.origin !== undefined) {
        const origin = setupOrigin(args.origin);
        if (!origin) return fail('Use --origin with HTTPS on port 443, without credentials, paths, query strings or fragments.');
        query.set('origin',origin);
    }
    if (args.project !== undefined) {
        if (!/^[1-9]\d*$/.test(args.project) || !Number.isSafeInteger(Number(args.project))) return fail('Use a numeric --project=ID.');
        query.set('projectId',args.project);
    }
    return query;
}

function confirmedScope(query, v) {
    return v?.scope === 'form' && (!query.has('event') || query.get('event') === v.event) &&
        (!query.has('projectId') || Number(query.get('projectId')) === v.project_id) &&
        (!query.has('origin') || query.get('origin') === v.origin);
}

async function status(args) {
    const query = setupQuery(args);
    if (!query) return;
    const dir = path.resolve(typeof args.dir === 'string' ? args.dir : '.');
    const found = await findKey({ ...args }, dir, detectProject(dir));
    if (!KEY_RE.test(found.key)) return fail('That does not look like a Maskbreak API key (sk_live_… or sk_test_…).');
    let r;
    const filters = query.toString();
    try { r = await api('GET', '/v1/setup' + (filters ? '?' + filters : ''), found.key); }
    catch (e) { return fail(`Could not verify setup (${e.message}).`); }
    if (r.status === 401 || r.status === 403) return fail(refusedKey(r, found.key));
    if (r.status !== 200 || !r.json) return fail(`Maskbreak answered HTTP ${r.status}.`);
    const s = r.json;
    const v = s.verification;
    if (filters && !confirmedScope(query,v)) {
        return fail('Maskbreak did not confirm the requested scope. This form is still unverified.');
    }
    if (v?.scope === 'form') {
        info([v.project_id ? 'Project ' + v.project_id : 'Default site',v.event,v.origin].filter(Boolean).join(' · '));
    } else {
        info('Workspace history. Check a form with --flow=signup --origin=https://example.com.');
    }
    const label = v?.state === 'stale' ? 'stale' : s.status;
    const mark = v?.state === 'verified' ? ok : label === 'waiting' || label === 'complete' ? info : warn;
    mark(`${bold(label)}: ${s.message || ''}`);
    if (s.next_step) console.log(`  Next: ${s.next_step}`);
    if (s.last_check_at) console.log(dim(`  Last check ${s.last_check_at} · complete checks: ${Number.isSafeInteger(s.complete_checks) ? s.complete_checks : 'unavailable'}`));
    if (s.website && s.website.confirmed) console.log(dim(`  Website confirmed: ${s.website.origin}`));
    if (s.script_seen?.origin && s.website?.confirmed && s.script_seen.origin === s.website.origin) {
        console.log(dim('  Unverified page report for the confirmed website'));
    }
}

function help() {
    console.log(`maskbreak ${VERSION}

  npx maskbreak init     Set up Maskbreak in this app: finds your API key, writes the
                         server check (watch mode), saves the key in your env file,
                         sends a free test check and prints the script tag.
                         --origin=https://example.com --project=ID (optional)
  maskbreak connect      Preview form and route changes for Next.js or Express.
                         --flow=signup|login|checkout
                         --site=PUBLIC_SITE_ID required to get a plan ID and apply
                         --page=PATH --server=PATH --route=/path (optional)
                         --github show local review and draft PR commands (no upload)
                         --apply=PLAN_ID or --undo=PLAN_ID
  npx maskbreak status   What the last check from your app looked like, and what to fix.
                         --flow=signup|login|checkout --origin=https://example.com
                         --project=ID (optional with a project key)

Options:
  --origin=URL      public HTTPS origin on port 443, without a path
  --key-stdin       read the key from standard input (else MASKBREAK_API_KEY,
                    .env.local, .env, or a hidden prompt)
  --dir=PATH        the app's folder (default: here)
  --force           replace a helper file that already exists

Docs: https://maskbreak.com/integrate.md`);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const cmd = args._[0];
    if (args.version || cmd === 'version') return console.log(VERSION);
    if (!cmd || cmd === 'help' || args.help) return help();
    if (typeof fetch !== 'function') return fail('Node.js 18 or newer is needed.');
    // Other programs, the terminal history and npm's logs can read what stands in a command.
    if (args.key !== undefined) {
        return fail('A key in the command ends up in your terminal history and in npm\'s logs, so --key is gone. Replace that key at ' +
            'https://maskbreak.com/settings#api-keys. Then run this again without --key and paste the new one when asked, or set MASKBREAK_API_KEY.');
    }
    if (cmd === 'connect') {
        return connect(args, {detectProject, helperSource, helperPath});
    }
    if (cmd === 'init') return init(args);
    if (cmd === 'status') return status(args);
    fail(`Unknown command "${cmd}".`);
    help();
}

if (require.main === module) {
    main().catch(e => fail(e && e.message ? e.message : String(e)));
}

module.exports = { parseArgs, readEnvValue, detectProject, helperPath, helperSource, KEY_RE, VERSION };
