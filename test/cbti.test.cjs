const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { join } = require('node:path');
const vm = require('node:vm');

const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].slice(1);
const axes = ['SU', 'AC', 'LF', 'PM'];
const codes = axes.reduce((prefixes, axis) =>
    prefixes.flatMap(prefix => [...axis].map(letter => prefix + letter)), ['']);

function fixture() {
    return {
        configs: { normal: [{ entry_id: 'entry.123', label: '属性', type: 'select', options: ['選択'], required: true }] },
        sns: { normal: {} },
        quiz: axes.flatMap(([type, opposite], axisIndex) => Array.from({ length: 3 }, (_, questionIndex) => ({
            no: axisIndex * 3 + questionIndex + 1, question: '設問', type, opposite
        }))),
        results: Object.fromEntries(codes.map(code => [
            [...code].reverse().join(''), { type_name: code, description: '説明' }
        ]))
    };
}

function harness(data = fixture()) {
    const nodes = new Map();
    const answers = new Map();
    const requests = [];
    const alerts = [];
    const timers = new Map();
    let timerId = 0;
    function element(id) {
        if (!nodes.has(id)) {
            nodes.set(id, {
                style: {}, children: [], innerHTML: '', value: '',
                classList: { add() {}, remove() {} }, addEventListener() {}
            });
        }
        return nodes.get(id);
    }
    const context = vm.createContext({
        window: {
            location: new URL('https://example.test/?mode=unknown'),
            addEventListener() {}, scrollTo() {}
        },
        document: {
            getElementById: element,
            documentElement: { style: { setProperty() {} } },
            querySelector(selector) {
                if (selector.startsWith('#')) return element(selector);
                const id = selector.match(/^input\[name="([^"]+)"\]:checked$/)?.[1];
                return answers.has(id) ? { value: answers.get(id) } : null;
            }
        },
        CSS: { supports: () => false },
        URL, URLSearchParams, FormData, AbortController,
        alert: message => alerts.push(message),
        console: { error() {} },
        setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
        clearTimeout(id) { timers.delete(id); },
        fetch(url, options) {
            requests.push({ url, options });
            return options.method === 'POST' ? context.form(options) : context.load(options);
        },
        load: async () => ({ ok: true, json: async () => data }),
        form: async () => ({ type: 'opaque' }),
        data
    });
    const run = code => vm.runInContext(code, context);
    for (const [, script] of scripts) run(script);
    const ids = run('Array.from({ length: 12 }, (_, index) => ENTRY_IDS[`q${index + 1}`])');
    return {
        context, run, element, requests, alerts, ids, answers, timers,
        fill(values) { ids.forEach((id, index) => answers.set(id, String(values[index]))); }
    };
}

for (const [failure, response] of [
    ['network', async () => { throw new Error('offline'); }],
    ['HTTP', async () => ({ ok: false, status: 503 })],
    ['JSON', async () => ({ ok: true, json: async () => { throw new SyntaxError('JSON'); } })]
]) {
    test(`load failure (${failure}) exposes retry and retry restores app`, async () => {
        const app = harness();
        const success = app.context.load;
        app.context.load = response;
        await app.run('loadData()');
        assert.equal(app.element('btn-retry-load').style.display, 'block');
        assert.match(app.element('loading-text').textContent, /読み込めませんでした/);
        app.context.load = success;
        await app.run('loadData()');
        assert.equal(app.element('loading-screen').style.display, 'none');
        assert.equal(app.element('btn-retry-load').style.display, 'none');
        assert.match(app.element('step1-dynamic-container').innerHTML, /属性/);
    });
}

test('GAS timeout aborts the request and an in-flight load is not duplicated', async () => {
    const app = harness();
    app.context.load = ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
    });
    const loading = app.run('loadData()');
    await app.run('loadData()');
    assert.equal(app.requests.length, 1);
    for (const callback of app.timers.values()) callback();
    await loading;
    assert.equal(app.element('btn-retry-load').style.display, 'block');
});

for (const [name, corrupt] of [
    ['empty quiz', data => { data.quiz = []; }],
    ['missing question 12', data => { data.quiz.pop(); }],
    ['wrong axis balance', data => { Object.assign(data.quiz[0], { type: 'A', opposite: 'C' }); }],
    ['missing axis', data => {
        for (const question of data.quiz.slice(9)) Object.assign(question, { type: 'S', opposite: 'U' });
    }],
    ['duplicate question ID', data => { data.quiz[1].no = '1'; }],
    ['out-of-range question ID', data => { data.quiz[0].no = 13; }],
    ['blank opposite', data => { data.quiz[0].opposite = ''; }],
    ['mismatched scoring pair', data => { data.quiz[0].opposite = 'C'; }],
    ['missing result', data => { delete data.results.PLAS; }],
    ['ambiguous result', data => { data.results.SALP = data.results.PLAS; }],
    ['invalid result', data => { data.results.PLAS.type_name = ''; }],
    ['duplicate form field ID', data => { data.configs.normal.push(data.configs.normal[0]); }]
]) {
    test(`inconsistent data is blocked (${name})`, async () => {
        const data = fixture();
        corrupt(data);
        const app = harness(data);
        await app.run('loadData()');
        assert.equal(app.element('btn-retry-load').style.display, 'block');
        app.run('goToStep2(); submitQuiz()');
        assert.equal(app.requests.length, 1);
    });
}

test('all 16 codes use the existing positive/negative scoring and result lookup', async () => {
    for (const code of codes) {
        for (const [positive, negative] of [[4, 1], [3, 2]]) {
            const app = harness();
            await app.run('loadData()');
            app.fill(app.context.data.quiz.map(({ type }) => code.includes(type) ? positive : negative));
            app.run('submitQuiz()');
            assert.equal(app.element('result-code').textContent, `${code} タイプ`);
            assert.equal(app.element('result-type-name-display').textContent, code);
        }
    }
});

test('weights and ties are preserved', async () => {
    const app = harness();
    await app.run('loadData()');
    app.fill([4, 2, 2, 4, 2, 2, 3, 1, 2, 2, 3, 3]);
    app.run('submitQuiz()');
    assert.equal(app.element('result-code').textContent, 'SAFP タイプ');
});

test('required survey and unanswered quiz remain blocked', async () => {
    const app = harness();
    await app.run('loadData()');
    app.run('goToStep2()');
    assert.equal(app.alerts.length, 1);
    app.element('entry.123').value = '選択';
    app.run('goToStep2()');
    assert.equal(app.element('step2-area').style.display, 'block');
    app.fill(Array(12).fill(4));
    app.answers.delete(app.ids[11]);
    app.run('submitQuiz()');
    assert.equal(app.alerts.length, 2);
    assert.equal(app.requests.length, 1);
});

test('external text is escaped, unsafe URLs are omitted and the own type is highlighted', async () => {
    const data = fixture();
    const markup = '<example> " &';
    data.configs.normal[0].label = markup;
    data.configs.normal[0].options = [markup];
    data.quiz[0].question = markup;
    data.sns.normal = { x_url: 'javascript:void(0)', hp_url: 'https://example.test/?x=1&y=2' };
    data.axis = [{ axis_code: 'S', axis_name: markup, description: markup }];
    Object.assign(data.results.PLAS, {
        type_name: markup, description: `${markup}\n次<br>行`, short_desc: markup,
        job: markup, trivia: markup, avatar_url: 'data:text/html,example'
    });
    const app = harness(data);
    await app.run('loadData()');
    app.fill(Array(12).fill(4));
    app.run('submitQuiz(); openZukan()');
    for (const id of ['step1-dynamic-container', 'questions-container', 'result-description',
        'result-job-text', 'result-trivia-text', 'zukan-axis-tbody', 'zukan-type-list']) {
        assert.match(app.element(id).innerHTML, /&lt;example&gt; &quot; &amp;/, id);
    }
    assert.match(app.element('result-description').innerHTML, /<br>次<br>行/);
    assert.equal(app.element('result-type-name-display').textContent, markup);
    assert.match(app.element('zukan-type-list').innerHTML, /is-my-type/);
    assert.doesNotMatch(app.element('zukan-type-list').innerHTML, /data:text\/html/);
    assert.doesNotMatch(app.element('official-links-container').innerHTML, /javascript:/);
    assert.match(app.element('official-links-container').innerHTML, /x=1&amp;y=2/);
});

for (const outcome of ['opaque', 'offline', 'timeout']) {
    test(`result is immediate and POST is sent once (${outcome})`, async () => {
        const app = harness();
        let complete;
        app.context.form = ({ signal }) => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
            complete = () => outcome === 'offline' ? reject(new Error('offline')) : resolve({ type: 'opaque' });
        });
        await app.run('loadData()');
        app.element('entry.123').value = '選択';
        app.fill(Array(12).fill(4));
        app.run('submitQuiz(); submitQuiz()');
        assert.equal(app.element('result-area').style.display, 'block');
        assert.match(app.element('submission-status').textContent, /送信しています/);
        assert.equal(app.requests.length, 2);
        const { method, mode, body } = app.requests[1].options;
        assert.equal(method, 'POST');
        assert.equal(mode, 'no-cors');
        assert.equal(body.get('entry.123'), '選択');
        for (const id of app.ids) assert.deepEqual(body.getAll(id), ['4']);
        assert.equal(body.get('entry.1431082762'), 'SALP');
        if (outcome === 'timeout') {
            for (const callback of app.timers.values()) callback();
        } else {
            complete();
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.match(app.element('submission-status').textContent, /確認できません/);
        assert.equal(/通信エラー/.test(app.element('submission-status').textContent), outcome !== 'opaque');
        app.run('submitQuiz()');
        assert.equal(app.requests.length, 2);
        assert.equal(app.timers.size, 0);
    });
}
