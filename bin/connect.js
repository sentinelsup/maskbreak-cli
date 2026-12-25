'use strict';

// The connector works locally. It only inserts code into source files the
// developer can identify in the preview. Neither source nor env values travel.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
// The download carries its own parsers. Nothing is ever loaded from the app's
// folder or its npm settings, since a project you only downloaded could plant code
// there. Only our own source tree, which has no built files, uses the packages.
const bundled = (file, source) => fs.existsSync(path.join(__dirname, file))
    ? require(path.join(__dirname, file)) : require(source);
// npx puts the app's node_modules/.bin first in PATH, and Windows looks in the app's
// folder too. So git is only taken from places outside the project.
function runGit(dir, args) {
    let root = dir;
    for (let at = dir; path.dirname(at) !== at; at = path.dirname(at)) {
        if (fs.existsSync(path.join(at, '.git'))) { root = at; break; }
    }
    const name = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
    const real = folder => { try { return fs.realpathSync(folder); } catch { return null; } };
    const home = real(root);
    const folders = (process.env[name] || '').split(path.delimiter).filter(path.isAbsolute).map(real).filter(folder => folder &&
        !folder.split(path.sep).includes('node_modules') && folder !== home && !folder.startsWith(home + path.sep));
    const file = folders.map(folder => path.join(folder, process.platform === 'win32' ? 'git.exe' : 'git'))
        .find(candidate => { try { return fs.statSync(candidate).isFile(); } catch { return false; } });
    if (!file) return { status: null, stdout: '' };
    return spawnSync(file, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
        cwd: dir, encoding: 'utf8', timeout: 5000, windowsHide: true,
        env: { ...process.env, [name]: folders.join(path.delimiter) },
    });
}
const babel = () => bundled('babel-parser.cjs', '@babel/parser');
const help = 'Use the manual instructions at https://maskbreak.com/integrations.';
function requireThat(ok, message) { if (!ok) throw Error(message); }

// Only init and status can select these fixed configuration files.
const local = (dir, relative) => projectFile(dir, relative, { sourceOnly: true });
function projectFile(dir, relative, { sourceOnly = false } = {}) {
    const config = !sourceOnly && ['.env', '.env.local', '.gitignore'].includes(relative);
    requireThat(config || (typeof relative === 'string' && relative.length < 400 &&
        relative.split('/').every(part => /^[\w()-][\w() .-]*$/.test(part) &&
            !part.endsWith('.') && !part.endsWith(' ') && part !== 'node_modules')), 'Choose a relative source path inside the app.');
    let file = dir;
    const parts = relative.split('/');
    for (const [i, part] of parts.entries()) {
        file = path.join(file, part);
        const info = fs.lstatSync(file, { throwIfNoEntry:false });
        if (info) requireThat(i < parts.length - 1 ? info.isDirectory() : info.isFile() && info.nlink === 1,
            'Choose regular project files, without symbolic links or linked copies.');
    }
    return file;
}
function read(dir, relative) {
    const file = local(dir, relative);
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!stat) return null;
    requireThat(stat.isFile() && stat.size <= 1024 * 1024, 'Choose a source file of at most 1 MB.');
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    requireThat(!text.includes('\0') && Buffer.from(text).equals(bytes), 'Choose UTF-8 source files.');
    return text;
}
function only(list, message) {
    requireThat(list.length === 1, message + ' ' + help);
    return list[0];
}
function choose(dir, explicit, guesses, pattern, flag) {
    const options = (explicit === undefined ? guesses : [explicit]).filter(name =>
        typeof name === 'string' && pattern.test(name) && fs.existsSync(local(dir,name)));
    return only(options, 'Could not identify one ' + flag + ' file. Pass --' + flag + '=PATH.');
}
function syntax(src, name) {
    try {
        return babel().parse(src, {sourceType:'unambiguous', plugins:['jsx','typescript','decorators-legacy']});
    } catch (e) {
        throw Error('Could not parse ' + name + ' at line ' + (e.loc?.line || '?') + '. ' + help);
    }
}
function nodes(ast, predicate) {
    const found = [];
    function visit(node, parents) {
        if (!node || typeof node.type !== 'string') return;
        if (predicate(node,parents)) found.push(node);
        for (const value of Object.values(node)) {
            if (Array.isArray(value)) value.forEach(child => visit(child,[node,...parents]));
            else if (value && typeof value === 'object') visit(value,[node,...parents]);
        }
    }
    visit(ast,[]);
    return found;
}
const isFunction = n => /Function|Method/.test(n.type);
const nameOf = key => key?.name || key?.value;
const prop = (obj,key) => obj?.properties?.find(n => n.type === 'ObjectProperty' && !n.computed && nameOf(n.key) === key)?.value;
const isMember = (n, field) => n?.type === 'MemberExpression' && !n.computed && n.property.name === field;
function importPoint(ast) {
    const directives = ast.program.directives;
    return directives.at(-1)?.end || ast.program.interpreter?.end || 0;
}
function relativeImport(from, to) {
    const p = path.posix.relative(path.posix.dirname(from),to.replace(/\.ts$/,'.js'));
    return p.startsWith('.') ? p : './' + p;
}
const expressServers = ['server','app','src/server','src/app','index','src/index']
    .flatMap(n=>['js','ts','mjs','cjs'].map(x=>n+'.'+x));

// Use a single conventional entry for init's example. Connect supplies its
// actual selection (including a nested --server) instead.
function expressEntry(dir, ts) {
    const matches = expressServers.filter(file => file.endsWith('.ts') === ts && fs.existsSync(path.join(dir,file)));
    return matches.length === 1 ? matches[0] : null;
}

function expressTsHelper(dir, server) {
    const text = read(dir, 'tsconfig.json');
    let root;
    if (text !== null) {
        // tsconfig allows comments and trailing commas. Read literal options
        // only, without executing project code or following extends paths.
        const invalid = 'Cannot identify the TypeScript source directory in tsconfig.json. '+help;
        const option = (obj, key) => {
            requireThat(obj.type === 'ObjectExpression' && obj.properties.every(p =>
                p.type === 'ObjectProperty' && !p.computed && p.key.type === 'StringLiteral'), invalid);
            const matches = obj.properties.filter(p => p.key.value === key);
            requireThat(matches.length <= 1, invalid);
            return matches[0]?.value;
        };
        let config;
        try { config = babel().parseExpression(text); }
        catch { throw Error(invalid); }
        const opts = option(config, 'compilerOptions');
        const value = opts && option(opts, 'rootDir');
        if (value) {
            requireThat(value.type === 'StringLiteral' && /^(?:\.|(?:\.\/)?src)\/?$/.test(value.value),
                'Automatic Express setup supports rootDir "." or "src". '+help);
            root = value.value.includes('src') ? 'src/' : '';
        } else {
            requireThat(!option(config, 'extends'), invalid);
        }
    }
    if (root === 'src/') {
        requireThat(!server || server.startsWith(root), 'Choose a TypeScript server inside rootDir "src". '+help);
        // Even a byte-identical old helper can still match TypeScript's
        // default include outside rootDir. Never move a customer's file.
        requireThat(!fs.existsSync(local(dir,'maskbreak.ts')),
            'maskbreak.ts is outside rootDir. Move it into src after checking for an existing src/maskbreak.ts and update its imports. '+help);
    } else if (root === undefined) {
        // Preserve a previously installed root helper when no explicit
        // rootDir prevents it from being part of the compilation.
        const inSrc = server ? server.startsWith('src/') : fs.existsSync(path.join(dir,'src'));
        root = inSrc && !fs.existsSync(local(dir,'maskbreak.ts')) ? 'src/' : '';
    }
    return root + 'maskbreak.ts';
}
function add(plan, at, text) {
    plan.inserts.push({ at, text: plan.before?.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text });
}
function signupCollector(typed, src) {
    const browser = typed ? '(window as Window & { Sentinel?: { collect(options?: { timeout: number }): Promise<unknown> } })' : 'window';
    return `let maskbreakScriptPending = true;
let maskbreakScriptElement${typed ? ': Element | null' : ''} = null;
const maskbreakScriptWaiters = new Set${typed ? '<() => void>' : ''}();
function maskbreakScriptClient() {
    // An element named Sentinel can also appear on window.
    const client = ${browser}.Sentinel;
    return typeof client?.collect === 'function' ? client : undefined;
}
function maskbreakScriptSettled() {
    maskbreakScriptPending = false;
    maskbreakScriptElement?.removeEventListener('load', maskbreakScriptSettled);
    maskbreakScriptElement?.removeEventListener('error', maskbreakScriptSettled);
    maskbreakScriptElement = null;
    maskbreakScriptWaiters.forEach(done => done());
}
function maskbreakScriptReady() {
    if (!maskbreakScriptPending || maskbreakScriptElement) return;
    // Next can report a cached URL as ready while the original script is still loading.
    if (maskbreakScriptClient()) return maskbreakScriptSettled();
    maskbreakScriptElement = document.querySelector('script[src="${src}"]');
    if (!maskbreakScriptElement) return maskbreakScriptSettled();
    maskbreakScriptElement.addEventListener('load', maskbreakScriptSettled);
    maskbreakScriptElement.addEventListener('error', maskbreakScriptSettled);
}
async function maskbreakScriptCollect() {
    const client = maskbreakScriptClient();
    if (client) return client.collect();
    if (!maskbreakScriptPending) return;

    // Give a loading script a short grace period inside collect's five-second budget.
    const started = performance.now();
    const grace = 120;
    await new Promise${typed ? '<void>' : ''}(resolve => {
        const done = () => {
            clearTimeout(timer);
            maskbreakScriptWaiters.delete(done);
            resolve();
        };
        const timer = setTimeout(() => {
            done();
            // A shared script may have failed before we could observe its error.
            if (maskbreakScriptElement && !maskbreakScriptWaiters.size) maskbreakScriptSettled();
        }, grace);
        maskbreakScriptWaiters.add(done);
    });
    // A busy tab can deliver the load event before an overdue timer.
    const elapsed = performance.now() - started;
    if (elapsed >= grace) return;
    return maskbreakScriptClient()?.collect({ timeout: 5000 - Math.ceil(elapsed) });
}
`;
}
function nextForm(form, route, site, flow, pages) {
    const ast = syntax(form.before, form.name);
    const typed = /\.tsx$/.test(form.name);
    const tag = only(nodes(ast, n => n.type === 'JSXOpeningElement' && n.name?.name === 'form' && !n.selfClosing),
        'Expected one form in the page.');
    const submit = only(tag.attributes.filter(a => a.name?.name === 'onSubmit'),
        'Expected a form with one onSubmit handler.').value?.expression;
    requireThat(submit && !tag.attributes.some(a=>a.type==='JSXSpreadAttribute'),
        'Choose a form with an explicit onSubmit handler. '+help);
    const handler = submit.type==='Identifier' ? only(nodes(ast,n=>
        (n.type==='FunctionDeclaration' || n.type==='VariableDeclarator') && n.id?.name===submit.name),
        'Expected a single named submit handler.') : submit;
    const fn = handler.type==='VariableDeclarator' ? handler.init : handler;
    requireThat(fn?.async,'Choose an async onSubmit handler. '+help);
    const send = only(nodes(fn, (n,parents) => n.type === 'CallExpression' && n.callee.name === 'fetch' &&
        n.arguments[0]?.value === route && parents.find(isFunction)===fn), 'Expected one async fetch to ' + route + ' from the form handler.');
    const config = send.arguments[1], body = prop(config,'body');
    requireThat(prop(config,'method')?.value?.toUpperCase?.() === 'POST' &&
        body?.type === 'CallExpression' && isMember(body.callee, 'stringify') && body.callee.object.name === 'JSON' &&
        body.arguments.length === 1 && ['ObjectExpression','Identifier'].includes(body.arguments[0].type) &&
        config.properties.every(p=>p.type==='ObjectProperty' && !p.computed) &&
        ['method','body'].every(k=>config.properties.filter(p=>nameOf(p.key)===k).length===1),
        'Expected a JSON POST with a single object body. ' + help);
    if (form.name.includes('/app/') || form.name.startsWith('app/')) {
        requireThat(ast.program.directives.some(d => d.value.value === 'use client'), 'Pass the client component that submits the form with --page.');
    }
    const signup = flow === 'signup';
    const src = 'https://maskbreak.com/assets/sentinel.js';
    const browser = typed ? '(window as Window & { Sentinel?: { collect(): Promise<unknown> } })' : 'window';
    const client = signup ? '' : `\n    const client = ${browser}.Sentinel;`;
    const collect = signup ? 'maskbreakScriptCollect()' : 'client?.collect()';
    add(form, importPoint(ast), `
import MaskbreakScript from 'next/script';
${signup ? signupCollector(typed, src) : ''}async function withMaskbreakProof(payload${typed ? ': unknown' : ''}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || '_maskbreak' in payload) return payload;${client}
    try {
        const proof = await ${collect};
        if (!proof || typeof proof !== 'object' || !('token' in proof) || !proof.token) {
            console.warn('Maskbreak evidence incomplete');
        }
        return { ...payload, _maskbreak: proof || {} };
    } catch {
        console.warn('Maskbreak collection failed');
        return { ...payload, _maskbreak: {} };
    }
}
`);
    // The App Router already emits this hint for next/script.
    const preload = signup && pages ? `<link rel="preload" as="script" href="${src}" />\n      ` : '';
    // Next calls onLoad alone when this component joins an in-flight script.
    const callbacks = signup ? ' onLoad={maskbreakScriptSettled} onReady={maskbreakScriptReady} onError={maskbreakScriptSettled}' : '';
    add(form,tag.end,`
      ${preload}<MaskbreakScript src="${src}" data-eager="1"${site}${callbacks} />`);
    add(form,body.arguments[0].start,'await withMaskbreakProof(');
    add(form,body.arguments[0].end,')');
}
function nextServer(server, target, flow, pages) {
    const ast = syntax(server.before,server.name);
    const handlers = nodes(ast,n => n.type === (pages ? 'ExportDefaultDeclaration' : 'ExportNamedDeclaration') &&
        n.declaration?.type === 'FunctionDeclaration' && n.declaration.async && (pages || n.declaration.id?.name === 'POST'));
    const fn = only(handlers,'Expected one exported async POST handler.').declaration;
    requireThat(fn.params[0]?.type === 'Identifier','Select a handler with a named request argument.');
    const req = fn.params[0].name;
    const site = pages ? only(nodes(fn, n => n.type === 'MemberExpression' && isMember(n,'body') && n.object.name === req),
        'Expected the handler to read req.body once.') :
        only(nodes(fn, (n,parents) => n.type === 'AwaitExpression' && n.argument.type === 'CallExpression' &&
            isMember(n.argument.callee,'json') && n.argument.callee.object.name === req && parents.find(isFunction) === fn),
        'Expected the route to await request.json() once.');
    // Insert at the assignment, never inside a validator or a nested callback.
    const statement = only(nodes(fn,n => n.type === 'VariableDeclaration' && n.declarations.length === 1 && n.declarations[0].init === site),
        'Assign the request body to a variable before using it.');
    requireThat(fn.body.body.includes(statement), 'Expected a top-level body assignment inside the route handler.');
    const reply = pages ? fn.params[1]?.name : null;
    requireThat(!server.before.slice(site.start,site.end).includes('*/'), 'Remove comments from the body read before running setup.');
    if (pages) requireThat(reply, 'Select an API route with a named response argument.');
    add(server, importPoint(ast), `
import { checkVisit as maskbreakVisit } from '${target}';
`);
    // Keep application data separate. Send only browser evidence and a fixed
    // action to the helper. Do not send the original form or its fields.
    add(server, statement.start, `const mbPayload = ${pages ? req + '.body' : 'await ' + req + '.json()'};
    const mbEvidence = mbPayload?._maskbreak;
    if (mbPayload && typeof mbPayload === 'object') delete mbPayload._maskbreak;
    const mbVisit = await maskbreakVisit(mbEvidence && typeof mbEvidence === 'object' ? mbEvidence : {}, { event: '${flow}' });
    const mbHold = mbVisit.hold;
    // Optional, after your app acts: await mbVisit.reportOutcome('allowed');
    // Use 'challenged' for a verification step or 'blocked' for a refusal.
    if (mbHold) return ${pages ? reply + '.status(mbHold[0]).json({ error: mbHold[1] })' : 'Response.json({ error: mbHold[1] }, { status: mbHold[0] })'};
    `);
    // Keep the original read recoverable as a comment. A second request.json()
    // would consume an already read stream.
    add(server,site.start,'mbPayload /* ');
    add(server,site.end,' */');
}

function htmlForm(form, route, site, flow) {
    const parser = bundled('html-parser.cjs', '../../../lib/html-parser');
    const doc = parser.parse(form.before,{sourceCodeLocationInfo:true});
    const forms = [], heads = [];
    const attr = (node,key) => node.attrs.find(a=>a.name===key)?.value;
    // A script anywhere on the page can intercept submission. Only opt in
    // ordinary static signups, leaving custom submit timing to the app.
    let nativeSignup = flow === 'signup';
    (function visit(node) {
        if (node.tagName === 'script' || node.tagName === 'base' || node.attrs?.some(a =>
            /^(?:on[a-z]|@|x-on:|v-on:|(?:data-)?hx-|wire:|ng-|data-(?:action|turbo|remote)|form(?:action|method|target)$)/i.test(a.name)))
            nativeSignup = false;
        if (['input','select','textarea','button'].includes(node.tagName)) {
            requireThat(!['monocle','sentinel_fp','sentinel_tz','sentinel_probe'].includes(attr(node,'name')),
                'Your form uses a reserved field. Your files are unchanged. '+help);
        }
        if (node.tagName==='head' && node.sourceCodeLocation?.startTag) heads.push(node);
        if (node.tagName==='form' && attr(node,'method')?.toUpperCase()==='POST' &&
            attr(node,'action')===route && !attr(node,'onsubmit') &&
            (!attr(node,'enctype') || attr(node,'enctype')==='application/x-www-form-urlencoded')) forms.push(node);
        (node.childNodes||[]).forEach(visit);
    })(doc);
    const node=only(forms,'Expected one native POST form with action="'+route+'".');
    const head=only(heads,'Include a <head> tag for the browser script.');
    add(form,head.sourceCodeLocation.startTag.endOffset,`
  <script async src="https://maskbreak.com/assets/sentinel.js" data-eager${site}></script>`);
    const pos = node.sourceCodeLocation.attrs?.class;
    const wait = nativeSignup && attr(node,'data-maskbreak-wait') === undefined &&
        (!attr(node,'target') || attr(node,'target') === '_self');
    if (pos) {
        const raw = form.before.slice(pos.startOffset,pos.endOffset);
        requireThat(/^class\s*=\s*(["']).*\1$/is.test(raw),'Quote the class attribute of your form.');
        add(form,pos.endOffset-1,' monocle-enriched');
    }
    const attributes = (pos ? '' : ' class="monocle-enriched"') + (wait ? ' data-maskbreak-wait' : '');
    if (attributes) add(form,node.sourceCodeLocation.startTag.endOffset-1,attributes);
}
function expressServer(server, route, target, flow, project) {
    const ast = syntax(server.before,server.name);
    const endpoint = only(nodes(ast, n => n.type === 'CallExpression' && isMember(n.callee,'post') &&
        n.arguments[0]?.value === route && n.arguments.length>=2), 'Expected one app.post handler for ' + route + '.');
    const handler = endpoint.arguments.at(-1);
    requireThat(['Identifier','FunctionExpression','ArrowFunctionExpression','MemberExpression'].includes(handler.type),
        'Select an Express route with a single final handler.');
    const parser = n=>n.type==='CallExpression' && isMember(n.callee,'urlencoded');
    const app = endpoint.callee.object;
    const parsed = nodes(ast,n=>n.type==='CallExpression' && isMember(n.callee,'use') &&
        app.type==='Identifier' && n.callee.object.name===app.name && n.end<endpoint.start &&
        n.arguments.every(arg=>arg.type!=='StringLiteral') && n.arguments.some(parser));
    requireThat(parsed.length || endpoint.arguments.slice(1,-1).some(parser), 'Set up express.urlencoded() before this route. ' + help);
    const ts = /\.ts$/.test(server.name);
    const esm = ts || /\.mjs$/.test(server.name) || (project.esm && !/\.cjs$/.test(server.name));
    const dep = esm ? `import { checkVisit as maskbreakVisit } from '${target}';` : `const { checkVisit: maskbreakVisit } = require('${target}');`;
    add(server,importPoint(ast),'\n'+dep+'\n');
    const signature = ts ? "req: import('express').Request, res: import('express').Response, next: import('express').NextFunction" : 'req, res, next';
    add(server,handler.start, `async (${signature}) => {
    try {
        const fields = req.body || {};
        const { monocle, sentinel_fp, sentinel_tz, sentinel_probe } = fields;
        delete fields.monocle;
        delete fields.sentinel_fp;
        delete fields.sentinel_tz;
        delete fields.sentinel_probe;
        const { hold, reportOutcome } = await maskbreakVisit({ monocle, sentinel_fp, sentinel_tz, sentinel_probe }, { event: '${flow}' });
        // In the final handler, after your app acts, optionally call
        // await res.locals.maskbreakReportOutcome('allowed');
        // Use 'challenged' for a verification step or 'blocked' for a refusal.
        res.locals.maskbreakReportOutcome = reportOutcome;
        if (hold) { res.status(hold[0]).json({ error: hold[1] }); return; }
        next();
    } catch (error) { next(error); }
}, `);
}

function planFiles(dir, args, cli) {
    const flow = args.flow || 'signup';
    requireThat(['signup','login','checkout'].includes(flow),'Choose --flow=signup, login or checkout.');
    const previewOnly = args.site === undefined && args.apply === undefined;
    requireThat(previewOnly || (typeof args.site === 'string' && /^site_[A-Za-z0-9]{16,64}$/.test(args.site)),
        'Installation requires a public site ID. Preview again without --apply and add --site=YOUR_PUBLIC_SITE_ID using the project’s data-site value from Settings → Projects & sites.');
    const site = ` data-site="${args.site || 'YOUR_PUBLIC_SITE_ID'}"`;
    const p = cli.detectProject(dir);
    requireThat(['next','express'].includes(p.framework), 'Connect supports Next.js and Express projects with a package.json. '+help);
    const next = p.framework==='next', pages = next && p.router==='pages';
    const route = args.route || (next ? '/api/' : '/') + flow;
    requireThat(typeof route === 'string' && /^\/[\w-]+(?:\/[\w-]+)*$/.test(route) && (!next || route.startsWith('/api/')),
        'Use a local POST route like ' + (next ? '/api/' : '/') + flow + '.');
    const base = next ? p.src+p.router+'/' : '';
    const formPath = next ? base+flow+(pages?'':'/page') : '';
    const apiPath = next ? base+route.slice(1)+(pages?'':'/route') : '';
    const pageName = choose(dir,args.page,next ? ['tsx','jsx','js'].map(x=>formPath+'.'+x) :
        ['public/'+flow+'.html',flow+'.html','public/index.html','index.html'], next ? /\.(tsx|jsx|js)$/ : /\.html?$/, 'page');
    const serverName = choose(dir,args.server,next ? ['ts','js'].map(x=>apiPath+'.'+x) :
        expressServers,/\.(ts|js|mjs|cjs)$/, 'server');
    requireThat(!next || [apiPath+'.ts',apiPath+'.js'].includes(serverName), 'The Next.js API file must match --route.');
    if (!next) {
        // Express projects can mix typed and plain JavaScript entry points.
        // Generate a helper the chosen server can load after compilation.
        p.ts=/\.ts$/.test(serverName);
        if (!p.ts && /\.cjs$/.test(serverName) && p.esm)
            throw Error('Use an ESM server for this module project.');
    }
    const helper = cli.helperPath(p, serverName);
    requireThat(new Set([pageName,serverName,helper]).size===3,'Choose separate page and server files.');
    const [page,server,util] = [pageName,serverName,helper].map(name=>({name,before:read(dir,name),inserts:[]}));
    requireThat(!/maskbreak\.com\/assets\/sentinel|monocle-enriched|withMaskbreakProof|MaskbreakScript|_maskbreak/i.test(page.before)
        && !/maskbreakVisit|maskbreakReportOutcome|checkVisit|mbPayload|mbEvidence|mbHold|mbVisit|_maskbreak/.test(server.before),
        'These files already contain Maskbreak code or reserved names. No edits made.');
    const target = next ? relativeImport(serverName,helper).replace(/\.js$/, '') : relativeImport(serverName,helper);
    const source = cli.helperSource(p);
    requireThat(util.before===null || util.before===source,'Your helper was customized. Keeping it unchanged. '+help);
    if (next) {
        nextForm(page,route,site,flow,pages);
        nextServer(server,target,flow,pages);
    } else {
        htmlForm(page,route,site,flow);
        expressServer(server,route,target,flow,p);
    }
    const files = [page,server];
    if (util.before===null) { add(util,0,source); files.push(util); }
    for (const f of files) {
        let pos=0, after='';
        for (const i of f.inserts.sort((a,b)=>a.at-b.at)) {
            after+=(f.before||'').slice(pos,i.at);
            pos=i.at;
            i.start=after.length;
            after+=i.text;
        }
        f.after=after+(f.before||'').slice(pos);
        if (!/\.html?$/.test(f.name)) syntax(f.after,f.name);
    }
    return {files,framework:p.framework,flow,route,helper,source};
}
function receipt(files) {
    // Store positions and hashes only. Undo never needs a copy of the user's files.
    return files.map(f=>({
        name:f.name, original:f.before===null?null:hash(f.before), edited:hash(f.after),
        changes:f.inserts.map(i=>[i.start,i.text.length])
    }));
}
function commit(dir, files) {
    const staged=[], done=[];
    try {
        for (const f of files) {
            requireThat(read(dir,f.name)===f.before,'The project changed. Preview it again before applying.');
            const file=local(dir,f.name);
            const mode=f.before===null ? 0o644 : fs.statSync(file).mode & 0o777;
            fs.mkdirSync(path.dirname(file),{recursive:true});
            const tmp=file+'.maskbreak-'+crypto.randomUUID();
            if (f.after!==null) fs.writeFileSync(tmp,f.after,{flag:'wx',mode});
            staged.push({...f,file,tmp,mode});
        }
        for (const f of staged) {
            requireThat(read(dir,f.name)===f.before,'The project changed during installation.');
            if (f.after===null) fs.unlinkSync(f.file);
            else fs.renameSync(f.tmp,f.file);
            done.push(f);
        }
    } catch (e) {
        for (const f of done.reverse()) {
            if (f.before===null) fs.unlinkSync(f.file);
            else fs.writeFileSync(f.file,f.before,{mode:f.mode});
        }
        throw e;
    } finally {
        for (const f of staged) if (fs.existsSync(f.tmp)) fs.unlinkSync(f.tmp);
    }
}
const planId = data => hash(data).slice(0,16);
const receiptPath = id => 'maskbreak-undo-'+id+'.json';
function undo(dir,id) {
    requireThat(typeof id==='string' && /^[a-f0-9]{16}$/.test(id), 'Use --undo=PLAN_ID from the install receipt.');
    const name=receiptPath(id), data=read(dir,name);
    requireThat(data && planId(data)===id,'Missing or changed undo receipt.');
    const files=JSON.parse(data).map(f=>{
        requireThat(/\.(?:html?|[cm]?js|jsx|ts|tsx)$/.test(f.name),'Invalid receipt.');
        const before=read(dir,f.name);
        requireThat(before!==null && hash(before)===f.edited, 'An installed file was edited. No files restored. Review the changes manually.');
        let after=before;
        for (const [pos,size] of f.changes.reverse()) after=after.slice(0,pos)+after.slice(pos+size);
        requireThat(f.original===null ? after==='' && /(^|\/)maskbreak\.[jt]s$/.test(f.name) : hash(after)===f.original, 'Invalid receipt.');
        return {name:f.name,before,after:f.original===null?null:after};
    });
    commit(dir,[...files,{name,before:data,after:null}]);
    console.log('Restored the original source files.');
}
// Read only local metadata. Never log remote URLs (which can include credentials),
// upload files, invoke gh or change Git state. The developer owns publication.
function githubPlan(dir,files) {
    const guidance='Run without --github for a local preview.';
    function git(...args) {
        const result=runGit(dir,args);
        requireThat(result.status===0,'Use an existing GitHub clone with a local origin branch. '+guidance);
        return result.stdout.trimEnd();
    }
    const remote=git('remote','get-url','--all','origin');
    const match=remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w-][\w.-]*?)(?:\.git)?$/);
    requireThat(match && git('remote','get-url','--push','--all','origin')===remote,
        'Use a single GitHub origin without embedded credentials or a separate push URL. '+guidance);
    const base=git('branch','--show-current');
    requireThat(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(base) &&
        git('rev-parse','HEAD')===git('rev-parse','--verify','refs/remotes/origin/'+base),
        'Start on a branch that matches origin. '+guidance);
    requireThat(!git('status','--porcelain','--untracked-files=no','--ignore-submodules=all'),
        'Commit or stash your tracked changes first. '+guidance);
    const existing=files.filter(f=>f.before!==null).map(f=>f.name);
    git('ls-files','--error-unmatch','--',...existing);
    // local() excludes quotes and shell metacharacters. Always quote spaces,
    // route groups and names starting with a dash, and use literal pathspecs.
    const paths=files.map(f=>"'"+f.name+"'").join(' ');
    return {repo:match[1],base,paths};
}
function printDraft({repo,base,paths},id,flow) {
    const branch='maskbreak/watch-'+id;
    const title='Observe '+flow+' checks with Maskbreak in watch mode';
    console.log('\nOptional GitHub review. No files staged, committed or uploaded. Run from this app folder in a POSIX shell.');
    console.log('git switch -c '+branch);
    console.log('git add -- '+paths);
    console.log('git diff --cached --check');
    console.log('git diff --cached -- '+paths);
    console.log('For a local patch instead, save the next command’s output privately. It can include nearby source lines.');
    console.log('git diff --cached --binary -- '+paths);
    console.log('Only after reviewing the diff and testing locally, commit the selected files. Check the destination and branch before publishing.');
    console.log("git commit --only -m '"+title+"' -- "+paths);
    console.log('git log --oneline origin/'+base+'..HEAD');
    console.log('The next commands publish the branch to '+repo+' and open a draft pull request. Stop if this lists unrelated commits or your plan does not support drafts.');
    console.log('git push origin HEAD:refs/heads/'+branch);
    console.log("gh pr create --draft --repo "+repo+" --base "+base+" --head "+branch+" --title '"+title+"' --body 'Verify the form and server in watch mode. Keep the key in server secrets. Confirm both network and device results before considering enforcement.'");
}
function connect(args,cli) {
    requireThat(!Object.keys(args).some(k=>!['_','dir','site','flow','page','server','route','apply','undo','github'].includes(k)) && args._.length===1,
        'Use connect with --flow, --page, --server, --site or --route. API keys do not belong in this command.');
    requireThat(args.github===undefined || args.github===true,'Use --github without a value. GitHub credentials are never required for the preview.');
    requireThat(args.dir===undefined || typeof args.dir==='string' && args.dir.trim().length,'Choose a project folder with --dir=PATH.');
    const dir=fs.realpathSync(path.resolve(args.dir || '.'));
    if (args.undo!==undefined) {
        requireThat(args.apply===undefined, 'Choose apply or undo.');
        return undo(dir,args.undo);
    }
    const {files,framework,flow,route,helper,source}=planFiles(dir,args,cli);
    const github=args.github && githubPlan(dir,files);
    const data=JSON.stringify(receipt(files),null,2)+'\n';
    const id=planId(data), name=receiptPath(id);
    console.log(`Maskbreak · ${framework==='next'?'Next.js':'Express'} · ${flow} · POST ${route}`);
    console.log('Watch mode by default. Keep MASKBREAK_MODE unset or set to watch. Set MASKBREAK_API_KEY on the server only.');
    const reporter = framework === 'next' ? 'mbVisit.reportOutcome' : 'res.locals.maskbreakReportOutcome';
    console.log('Optional app actions: set MASKBREAK_REPORT_OUTCOMES=1 on the server with a full-scope live key.');
    console.log('After your app acts, add one matching call in the handler. Leave unknown actions unreported.');
    for (const [label,action] of [['Success','allowed'],['Verification','challenged'],['Refusal','blocked']]) {
        console.log('  ' + label + ": await " + reporter + "('" + action + "');");
    }
    if (github) console.log('GitHub destination: '+github.repo+' on '+github.base+'. Applying this plan only edits local files.');
    if (args.apply===undefined) {
        console.log('Preview only. Showing the inserted code. No files changed.');
        for (const f of files) {
            console.log('\n'+f.name+(f.before===null?' (new)':''));
            for (const i of f.inserts) {
                const lines=(f.before||'').slice(0,i.at).split('\n');
                console.log('  line '+lines.length+', column '+(lines.at(-1).length+1));
                console.log(i.text.split('\n').map(l=>'+ '+l).join('\n'));
            }
        }
        if (!args.site) {
            console.log('\nTo install, save your form’s exact HTTPS hostname at https://maskbreak.com/settings?open=projects#api-keys');
            console.log('Repeat this preview with --site=YOUR_PUBLIC_SITE_ID using the public data-site value from that project’s script tag.');
            return;
        }
        console.log('\nReview the changes, then repeat this command with --apply='+id);
        return;
    }
    requireThat(args.apply===id,'Plan changed. Run connect without --apply to review a fresh preview.');
    requireThat(read(dir,name)===null,'This plan has already been applied.');
    if (!files.some(f=>f.name===helper)) requireThat(read(dir,helper)===source,'Your helper changed. Review it before applying.');
    commit(dir,[...files,{name,before:null,after:data}]);
    console.log('Installed. Keep the undo receipt locally. To restore unchanged files, run connect --undo='+id);
    console.log('Test the form once in watch mode. Open https://maskbreak.com/dashboard#integration to confirm both checks arrived.');
    if (github) printDraft(github,id,flow);
}
module.exports = {connect,runGit,planFiles,projectFile,expressEntry,expressTsHelper,relativeImport};

