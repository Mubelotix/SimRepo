const assert = require('node:assert/strict');
const { readFileSync, statSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { Script } = require('node:vm');

const distribution = path.join(__dirname, '../distribution');
const builtFile = (file) => path.join(distribution, file);
const manifest = JSON.parse(readFileSync(builtFile('manifest.json'), 'utf8'));

test('the built manifest points to packaged assets', () => {
    const files = [
        ...Object.values(manifest.icons),
        ...manifest.content_scripts.flatMap(({ js = [], css = [] }) => [...js, ...css]),
        manifest.background.service_worker,
        ...manifest.background.scripts,
        manifest.options_ui.page,
    ];
    for (const file of files) {
        assert.ok(statSync(builtFile(file)).isFile(), `${file} must be a packaged file`);
    }
});

test('content scripts and Firefox background scripts parse as classic scripts', () => {
    const scripts = [
        ...manifest.content_scripts.flatMap(({ js = [] }) => js),
        ...manifest.background.scripts,
    ];
    for (const filename of scripts) {
        new Script(readFileSync(builtFile(filename), 'utf8'), { filename });
    }
});
