// Drives the whole panel (src/index.tsx) against the Forma stub: tabs, the metrics workflow, that
// the render keeps its loaded scene while other tabs are shown, and copying work to another project.

import { mkdirSync, readFileSync } from 'node:fs';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
};
const test = async (name, body) => {
    try { await body(); } catch (error) { check(`${name} (threw)`, false, String(error?.message ?? error).split('\n')[0]); }
};
const calls = (page, name) => page.evaluate((n) => globalThis.__formaCalls.filter((c) => c.name === n).length, name);
const selectedTab = (page) => page.$eval('[role="tab"][aria-selected="true"]', (t) => t.textContent);

export const runPanelTests = async ({ openPage }) => {
    const { page, context, errors } = await openPage();
    await page.locator('.building-row[role="button"]').first().waitFor({ timeout: 15000 });

    await test('tabs', async () => {
        const names = await page.getByRole('tab').allTextContents();
        check('tabs: Metrics, Render and Data, Metrics first', names.join('|') === 'Metrics|Render|Data'
            && await selectedTab(page) === 'Metrics', names);
        await page.getByRole('tab', { name: 'Metrics' }).focus();
        await page.keyboard.press('ArrowRight');
        check('tabs: arrow keys move between tabs', await selectedTab(page) === 'Render'
            && await page.locator('#panel-render').isVisible() && !(await page.locator('#panel-metrics').isVisible()));
        await page.keyboard.press('ArrowLeft');
    });

    await test('metrics', async () => {
        check('metrics: one row per building', await page.locator('.building-row[role="button"]').count() === 3);
        await page.locator('.building-row[role="button"]').first().click();
        check('metrics: selecting a row shows its details and moves the camera',
            await page.getByRole('heading', { name: 'Building 1' }).isVisible() && await calls(page, 'camera.move') === 1);

        await page.selectOption('#colour-mode', 'floors');
        check('colour: the legend follows the chosen measure', await page.getByText('15 floors and over').isVisible());
        await page.getByRole('button', { name: 'Apply colours' }).click();
        await page.getByText(/shows colours by floors/).waitFor({ timeout: 5000 });
        check('colour: Apply colours sets element colours and says what is shown', await calls(page, 'elementColors.set') === 1);
        await page.getByRole('button', { name: 'Clear colours' }).click();
        await page.getByText(/No selection needed/).waitFor({ timeout: 5000 });
        check('colour: Clear colours clears them', await calls(page, 'elementColors.clearAll') >= 1
            && await page.getByRole('button', { name: 'Clear colours' }).isDisabled());
    });

    await test('render survives tab switches', async () => {
        await page.getByRole('tab', { name: 'Render' }).click();
        await page.getByRole('button', { name: 'Load scene' }).click();
        await page.getByRole('button', { name: 'Reload', exact: true }).waitFor({ timeout: 20000 });
        await page.getByRole('tab', { name: 'Data' }).click();
        await page.getByRole('tab', { name: 'Render' }).click();
        await page.waitForTimeout(200);
        check('render: the loaded scene is kept when switching tabs',
            await page.getByRole('button', { name: 'Reload', exact: true }).isVisible()
            && await page.getByRole('button', { name: 'Load scene' }).count() === 0);
        const width = await page.$eval('#panel-render canvas', (c) => c.width);
        check('render: the preview is sized again after being hidden', width > 100, { canvasWidth: width });
    });

    await test('data', async () => {
        await page.getByRole('tab', { name: 'Data' }).click();
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.getByRole('button', { name: 'Download CSV' }).click(),
        ]);
        check('data: CSV export downloads', /^building-metrics-\d{4}-\d\d-\d\d\.csv$/.test(download.suggestedFilename()),
            download.suggestedFilename());
        check('data: import is offered to editors', await page.getByRole('button', { name: 'Choose CSV…' }).isVisible());

        // Export selected buildings only: a selected child element counts as its building.
        const exportSection = page.locator('#panel-data .section').filter({ has: page.getByRole('heading', { name: 'Export', exact: true }) });
        await exportSection.getByLabel('Export selected buildings only').check();
        await page.evaluate(() => { globalThis.__formaScene.selection = []; });
        await page.getByRole('button', { name: 'Download CSV' }).click();
        await exportSection.getByText(/^No buildings selected/).waitFor({ timeout: 5000 });
        check('data: with nothing selected, no CSV and a message', true);
        await page.evaluate(() => { globalThis.__formaScene.selection = ['root/b3/floor-1', 'root/b1']; });
        const [subset] = await Promise.all([
            page.waitForEvent('download'),
            page.getByRole('button', { name: 'Download CSV' }).click(),
        ]);
        const csv = readFileSync(await subset.path(), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
        const ids = csv.slice(1).map((line) => line.split(',').at(-1).replace(/"/g, '')).sort();
        check('data: CSV of selected buildings only (a child counts as its building)',
            ids.join('|') === 'root/b1|root/b3' && await exportSection.getByText(/CSV with 2 selected buildings created/).isVisible(), csv);
        await exportSection.getByLabel('Export selected buildings only').uncheck();
        await page.evaluate(() => { globalThis.__formaScene.selection = []; });
    });

    check('panel: no page errors', errors.length === 0, errors.join(' | '));
    await context.close();

    await test('transfer', () => transferTests(openPage));
    await test('transfer, other elements', () => elementTests(openPage));
    return results;
};

const BUILT_INS = [
    { id: 'residential', name: 'Residential' }, { id: 'commercial', name: 'Commercial' }, { id: 'unspecified', name: 'Unspecified' },
];

/**
 * Exports a transfer file from one stub project and imports it into another whose site is offset by
 * (7, 3) m and lacks building 3. Building 1 has floors: retail on the west half of the ground floor.
 */
const transferTests = async (openPage) => {
    const floors = (fnWest, fnEast, fnUpper) => ({
        levels: [
            { height: 4, spaces: [{ rect: [-30, -10, -20, 10], function: fnWest }, { rect: [-20, -10, -10, 10], function: fnEast }] },
            { height: 26, spaces: [{ rect: [-30, -10, -10, 10], function: fnUpper }] },
        ],
    });
    const source = await openPage({
        scene: {
            functions: [...BUILT_INS, { id: 'f-retail', name: 'Retail', color: '#ff0000' }],
            floors: { 'root/b1': floors('f-retail', 'residential', 'residential') },
        },
        storage: {
            'categories.json': JSON.stringify({ version: 1, categories: [{ id: 'ph', name: 'Phase', values: [{ id: 'p1', name: 'Phase 1', color: '#123456' }] }] }),
            'assignments-proposal-1.json': JSON.stringify({ version: 1, assignments: { ph: { 'root/b1': 'p1', 'root/b3': 'p1' } } }),
        },
    });
    const page = source.page;
    await page.locator('.building-row[role="button"]').first().waitFor({ timeout: 15000 });
    await page.getByRole('tab', { name: 'Data' }).click();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Export transfer file' }).click(),
    ]);
    const text = readFileSync(await download.path(), 'utf8');
    const file = JSON.parse(text);
    const byPath = Object.fromEntries(file.buildings.map((b) => [b.path, b]));
    check('transfer: export names the file and carries every building',
        /^forma-transfer-\d{4}-\d\d-\d\d\.json$/.test(download.suggestedFilename()) && file.buildings.length === 3, download.suggestedFilename());
    check('transfer: floors and functions exported where Forma has them, a mesh otherwise',
        byPath['root/b1'].floorStacks.length === 1 && !byPath['root/b1'].mesh && byPath['root/b2'].mesh && byPath['root/b3'].floorStacks.length === 0
        && file.buildingFunctions.some((f) => f.name === 'Retail'));
    check('transfer: categories exported by name', byPath['root/b1'].values.Phase === 'Phase 1' && !byPath['root/b2'].values.Phase, byPath['root/b2'].values);

    // Export again, selected buildings only.
    const transferSection = page.locator('#panel-data .section').filter({ has: page.getByRole('heading', { name: 'Copy to another project' }) });
    await transferSection.getByLabel('Export selected buildings only').check();
    await page.evaluate(() => { globalThis.__formaScene.selection = ['root/b2'] });
    const [subset] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Export transfer file' }).click(),
    ]);
    const subsetFile = JSON.parse(readFileSync(await subset.path(), 'utf8'));
    check('transfer: export of selected buildings only',
        subsetFile.buildings.map((b) => b.path).join('|') === 'root/b2' && await transferSection.getByText(/1 selected building created/).isVisible(),
        subsetFile.buildings.map((b) => b.path));
    await page.evaluate(() => { globalThis.__formaScene.selection = [] });
    await page.getByRole('button', { name: 'Export transfer file' }).click();
    await transferSection.getByText(/^No buildings selected/).waitFor({ timeout: 5000 });
    check('transfer: with nothing selected, no file and a message', true);
    await transferSection.getByLabel('Export selected buildings only').uncheck();

    const triangles = await page.evaluate(() => Object.fromEntries(Object.entries(globalThis.__formaScene.buildings).map(([k, v]) => [k, [...v]])));
    check('transfer: no page errors in the source project', source.errors.length === 0, source.errors.join(' | '));
    await source.context.close();

    // The other project: same site 7 m east and 3 m north, building 3 missing, functions unset, nothing stored.
    const moved = (arr) => arr.map((v, i) => (i % 3 === 0 ? v + 7 : i % 3 === 1 ? v + 3 : v));
    const target = await openPage({
        scene: {
            buildings: { 'root/b1': moved(triangles['root/b1']), 'root/b2': moved(triangles['root/b2']) },
            functions: BUILT_INS,
            floors: { 'root/b1': { ...floors(undefined, undefined, undefined), transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 3, 0, 1] } },
            rootUrn: 'urn:adsk-forma-elements:proposal:pro_new:prop-9:1700000001',
        },
        storage: {},
    });
    const tp = target.page;
    await tp.locator('.building-row[role="button"]').first().waitFor({ timeout: 15000 });
    await tp.getByRole('tab', { name: 'Data' }).click();
    await tp.locator('input[type="file"][accept=".json,application/json"]').setInputFiles({ name: 'transfer.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await tp.getByRole('heading', { name: 'Transfer preview' }).waitFor({ timeout: 10000 });
    // Kept for a look after UI changes (not checked).
    const shots = new URL('../.out/shots/', import.meta.url);
    mkdirSync(shots, { recursive: true });
    await tp.locator('#panel-data').screenshot({ path: new URL('panel-transfer-preview.png', shots).pathname });
    const preview = await tp.locator('.import-preview').innerText();
    check('transfer: preview matches 2 of 3 buildings and reports the site offset',
        /2 of 3\s+buildings in the file matched/.test(preview) && /offset .* by 7\.0 m east and 3\.0 m north/.test(preview), preview);
    check('transfer: preview offers functions for the matched building and the missing function',
        /Set functions on 1 matched building/.test(preview) && /Add 1 building function this project lacks \(Retail\)/.test(preview)
        && /Add 1 building from the file that is missing here/.test(preview));
    const callsOf = (name) => tp.evaluate((n) => globalThis.__formaCalls.filter((c) => c.name === n).map((c) => c.args), name);
    check('transfer: nothing changes before Apply', (await callsOf('settings.buildingFunctions.add')).length === 0
        && (await callsOf('elements.replace')).length === 0);

    await tp.getByLabel(/Add 1 building from the file/).check();
    await tp.getByRole('button', { name: 'Apply transfer' }).click();
    await tp.getByText(/^Done:/).waitFor({ timeout: 10000 });
    const done = await tp.getByText(/^Done:/).innerText();
    const added = await callsOf('settings.buildingFunctions.add');
    const stacks = await callsOf('floorStack.createFromFloors');
    const replaced = await callsOf('elements.replace');
    const placed = await callsOf('elements.add');
    const meshes = await callsOf('integrateElements.createElementV2');
    const units = stacks[0]?.plans.flatMap((p) => p.units.map((u) => u.functionId ?? null));
    check('transfer: the missing function is added once', added.length === 1 && added[0].name === 'Retail' && added[0].color === '#ff0000', added);
    check('transfer: building 1 is rebuilt with the copied functions, mapped to this project\'s IDs, in place',
        stacks.length === 1 && JSON.stringify(units) === JSON.stringify(['fn-3', 'residential', 'residential'])
        && replaced.length === 1 && replaced[0].path === 'root/b1', { units, replaced });
    const t = placed[0]?.transform ?? [];
    check('transfer: building 3 is added from its mesh, moved by the site offset, as a building',
        meshes.length === 1 && meshes[0].properties.category === 'building' && placed.length === 1
        && Math.abs(t[12] - (-5 + 7)) < 1e-6 && Math.abs(t[13] - (25 + 3)) < 1e-6 && t[14] === 0, { t, props: meshes[0]?.properties });
    const stored = await tp.evaluate(() => globalThis.__storage);
    const cats = JSON.parse(stored['categories.json'] ?? '{}').categories ?? [];
    const assigned = JSON.parse(stored['assignments-prop-9.json'] ?? '{}').assignments ?? {};
    const phase = cats.find((c) => c.name === 'Phase');
    const p1 = phase?.values.find((v) => v.name === 'Phase 1');
    check('transfer: categories copied, to the matched and the added building, with their colours',
        p1?.color === '#123456' && assigned[phase.id]?.['root/b1'] === p1.id && assigned[phase.id]?.['root/added-2'] === p1.id
        && !assigned[phase.id]?.['root/b2'], { assigned, done });
    check('transfer: no page errors in the target project', target.errors.length === 0, target.errors.join(' | '));
    await target.context.close();

    const taller = moved(triangles['root/b2']).map((v, i) => (i % 3 === 2 ? v * 21 / 18 : v));
    await test('transfer, replace', () => replaceTests(openPage, text, moved(triangles['root/b1']), taller));
};

/**
 * A project where an earlier transfer added building 1 as a shape (no floors) and building 2 is 3 m
 * taller than in the file. Building 1 is offered for replacement, ticked; building 2 is listed as differing.
 */
const replaceTests = async (openPage, text, b1Triangles, b2Triangles) => {
    const target = await openPage({
        scene: {
            buildings: { 'root/shape-1': b1Triangles, 'root/b2': b2Triangles },
            functions: [...BUILT_INS, { id: 'f-shop', name: 'Retail', color: '#00ff00' }],
            floors: {},
            rootUrn: 'urn:adsk-forma-elements:proposal:pro_new:prop-10:1700000002',
        },
        storage: {
            'categories.json': JSON.stringify({ version: 1, categories: [{ id: 'blk', name: 'Block', values: [{ id: 'a', name: 'A', color: '#abcdef' }] }] }),
            'assignments-prop-10.json': JSON.stringify({ version: 1, assignments: { blk: { 'root/shape-1': 'a' } } }),
        },
    });
    const tp = target.page;
    await tp.locator('.building-row[role="button"]').first().waitFor({ timeout: 15000 });
    await tp.getByRole('tab', { name: 'Data' }).click();
    await tp.locator('input[type="file"][accept=".json,application/json"]').setInputFiles({ name: 'transfer.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await tp.getByRole('heading', { name: 'Transfer preview' }).waitFor({ timeout: 10000 });
    await tp.getByText(/^Show the 1 pair that differs$/).click();
    await tp.getByText(/^Choose buildings to replace/).click();
    const shots = new URL('../.out/shots/', import.meta.url);
    await tp.locator('#panel-data').screenshot({ path: new URL('panel-transfer-replace.png', shots).pathname });
    const preview = await tp.locator('.import-preview').innerText();
    check('transfer, replace: the pair that differs is listed with both sizes',
        /Building 2 → Building 2 here: height 18\.0 → 21\.0 m, footprint 400 → 400 m²/.test(preview), preview);
    check('transfer, replace: a matched building with no floors is offered, ticked as it matches in size',
        /Replace 1 of 1 matched building with no floors here/.test(preview) && /Building 1 → Building 1 here: height 30\.0 → 30\.0 m/.test(preview)
        && !/Functions can't be copied/.test(preview), preview);
    const callsOf = (name) => tp.evaluate((n) => globalThis.__formaCalls.filter((c) => c.name === n).map((c) => c.args), name);
    check('transfer, replace: nothing changes before Apply', (await callsOf('elements.remove')).length === 0 && (await callsOf('elements.add')).length === 0);

    await tp.getByLabel(/^Replace 1 of 1/).check();
    await tp.getByRole('button', { name: 'Apply transfer' }).click();
    await tp.getByText(/^Done:/).waitFor({ timeout: 10000 });
    const done = await tp.getByText(/^Done:/).innerText();
    const stacks = await callsOf('floorStack.createFromFloors');
    const placed = await callsOf('elements.add');
    const removed = await callsOf('elements.remove');
    const units = stacks[0]?.plans.flatMap((p) => p.units.map((u) => u.functionId ?? null));
    const t = placed[0]?.transform ?? [];
    check('transfer, replace: the file\'s building is added with its functions, moved by the site offset, then the shape removed',
        stacks.length === 1 && JSON.stringify(units) === JSON.stringify(['f-shop', 'residential', 'residential'])
        && placed.length === 1 && t[12] === 7 && t[13] === 3 && JSON.stringify(removed) === JSON.stringify([{ path: 'root/shape-1' }])
        && /1 building replaced/.test(done), { units, t, removed, done });
    const stored = await tp.evaluate(() => globalThis.__storage);
    const cats = JSON.parse(stored['categories.json'] ?? '{}').categories ?? [];
    const assigned = JSON.parse(stored['assignments-prop-10.json'] ?? '{}').assignments ?? {};
    const phase = cats.find((c) => c.name === 'Phase');
    const newPath = 'root/added-2';
    check('transfer, replace: category values move to the new building, and the file\'s are set on it',
        assigned.blk?.[newPath] === 'a' && !assigned.blk?.['root/shape-1'] && phase && assigned[phase.id]?.[newPath], { assigned });
    check('transfer, replace: no page errors', target.errors.length === 0, target.errors.join(' | '));
    await target.context.close();
};

const at = (x, y) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1];
const LOOK = {
    background: '#ffffff', buildingColour: null, contextColour: '#eeeeee', lineColour: '#000000', lineWeight: 1,
    silhouettes: true, silhouetteWeight: 1.5, depthWeight: 0, ambient: 0.5, sunIntensity: 1, shadows: true, shadowSoftness: 0,
};
const presetsJson = (presets) => JSON.stringify({ version: 1, presets: presets.map(([name, look], i) => ({ id: `p${i}`, name, look, saved: '2026-01-01T00:00:00Z' })) });
const SITE = { type: 'embedded-json', data: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[0, 0], [60, 0], [60, 50], [0, 0]]] } }] } };

/**
 * Copies a site limit, a vegetation group (two instances of one tree, stored as a blob), a label and two render
 * presets to a project offset by (7, 3) m that already has the site limit and one of the presets. A licensed
 * element is offered but can't be exported.
 */
const elementTests = async (openPage) => {
    const tree = { urn: 'urn:adsk-forma-elements:integrate:pro_test:tree:1', representations: { volumeMesh: { type: 'linked', blobId: 'tree-blob' } } };
    const source = await openPage({
        scene: {
            others: {
                site: { category: 'site_limit', name: 'Site', transform: at(0, 0), representations: { footprint: SITE } },
                trees: { category: 'vegetation', transform: at(20, 30), children: [{ key: 'a', element: tree, transform: at(1, 0) }, { key: 'b', element: tree, transform: at(4, 0) }] },
                gate: { category: 'label', name: 'North gate', transform: at(3, 4), representations: { footprint: { type: 'embedded-json', data: { text: 'North gate' } } } },
                city: { category: 'context', exportable: false, representations: { volumeMesh: { type: 'linked', blobId: 'tree-blob' } } },
            },
            blobs: { 'tree-blob': [1, 2, 3, 4, 5] },
        },
        storage: { 'render-presets.json': presetsJson([['Dusk', LOOK], ['Morning', { ...LOOK, ambient: 0.9 }]]) },
    });
    const page = source.page;
    await page.locator('.building-row[role="button"]').first().waitFor({ timeout: 15000 });
    await page.getByRole('tab', { name: 'Data' }).click();
    await page.getByText('Also export other elements and render presets').click();
    await page.getByLabel(/^Vegetation \(1\)/).waitFor({ timeout: 5000 });
    const offered = await page.locator('details.transfer-list').first().innerText();
    check('elements: export lists other element types with counts, licensed ones locked, and the presets',
        /Site limits \(1\)/.test(offered) && /Labels \(1\)/.test(offered) && /Context \(0; 1 licensed, can't be exported\)/.test(offered)
        && /Render presets \(2 saved\)/.test(offered) && await page.getByLabel(/^Context/).isDisabled(), offered);
    for (const name of [/^Site limits/, /^Vegetation/, /^Labels/, /^Render presets/]) await page.getByLabel(name).check();
    const shots = new URL('../.out/shots/', import.meta.url);
    await page.locator('#panel-data').screenshot({ path: new URL('panel-transfer-elements-export.png', shots).pathname });
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Export transfer file' }).click(),
    ]);
    const text = readFileSync(await download.path(), 'utf8');
    const file = JSON.parse(text);
    const veg = file.elements.find((e) => e.category === 'vegetation');
    const vegDef = file.elementDefs[veg?.def];
    check('elements: the file carries each element with its position, and a shared tree once, its blob as base64',
        file.version === 2 && file.elements.map((e) => e.category).sort().join('|') === 'label|site_limit|vegetation'
        && Object.keys(file.elementDefs).length === 4 && vegDef?.children[0].def === vegDef?.children[1].def
        && file.elementDefs[vegDef.children[0].def].representations.volumeMesh.data === 'AQIDBAU=' && veg.transform[12] === 20
        && file.renderPresets.length === 2 && await page.getByText(/plus labels \(1\), site limits \(1\), vegetation \(1\), 2 render presets/).isVisible(),
        { categories: file.elements.map((e) => e.category), defs: Object.keys(file.elementDefs) });
    check('elements: no page errors in the source project', source.errors.length === 0, source.errors.join(' | '));
    const triangles = await page.evaluate(() => Object.fromEntries(Object.entries(globalThis.__formaScene.buildings).map(([k, v]) => [k, [...v]])));
    await source.context.close();

    const moved = (arr) => arr.map((v, i) => (i % 3 === 0 ? v + 7 : i % 3 === 1 ? v + 3 : v));
    const target = await openPage({
        scene: {
            buildings: Object.fromEntries(Object.entries(triangles).map(([k, v]) => [k, moved(v)])),
            others: { site: { category: 'site_limit', name: 'Site', transform: at(7, 3), representations: { footprint: SITE } } },
            rootUrn: 'urn:adsk-forma-elements:proposal:pro_new:prop-11:1700000003',
        },
        storage: { 'render-presets.json': presetsJson([['Dusk', LOOK], ['Morning', LOOK]]) },
    });
    const tp = target.page;
    await tp.locator('.building-row[role="button"]').first().waitFor({ timeout: 15000 });
    await tp.getByRole('tab', { name: 'Data' }).click();
    await tp.locator('input[type="file"][accept=".json,application/json"]').setInputFiles({ name: 'transfer.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await tp.getByRole('heading', { name: 'Transfer preview' }).waitFor({ timeout: 10000 });
    await tp.locator('.import-preview').screenshot({ path: new URL('panel-transfer-elements-preview.png', shots).pathname });
    const preview = await tp.locator('.import-preview').innerText();
    check('elements: the preview offers what this project lacks and counts what it already has',
        /Site limits: add 0, 1 already here/.test(preview) && /Vegetation: add 1/.test(preview) && /Labels: add 1/.test(preview)
        && /Add 1 render preset, 1 already here/.test(preview) && await tp.getByLabel(/^Site limits: add 0/).isDisabled()
        && !(await tp.getByLabel(/^Vegetation: add 1/).isChecked()), preview);
    const callsOf = (name) => tp.evaluate((n) => globalThis.__formaCalls.filter((c) => c.name === n).map((c) => c.args), name);
    check('elements: nothing is created before Apply', (await callsOf('integrateElements.createElementV2')).length === 0);

    await tp.getByLabel(/^Vegetation: add 1/).check();
    await tp.getByLabel(/^Labels: add 1/).check();
    await tp.getByRole('button', { name: 'Apply transfer' }).click();
    await tp.getByText(/^Done:/).waitFor({ timeout: 10000 });
    const done = await tp.getByText(/^Done:/).innerText();
    const uploads = await callsOf('integrateElements.uploadFile');
    const createdEls = await callsOf('integrateElements.createElementV2');
    const placed = await callsOf('elements.add');
    const group = createdEls.find((c) => c.properties.category === 'vegetation');
    const byName = Object.fromEntries(placed.map((a) => [a.name ?? 'unnamed', a.transform]));
    check('elements: the tree is uploaded and created once, and the group holds it twice with its own placements',
        uploads.length === 1 && JSON.stringify(uploads[0].bytes) === '[1,2,3,4,5]' && createdEls.length === 3
        && group?.children.length === 2 && group.children[0].urn === group.children[1].urn && group.children[1].transform[12] === 4,
        { uploads, created: createdEls.map((c) => c.properties) });
    check('elements: each is placed moved by the site offset, the site limit is not added again',
        placed.length === 2 && byName.unnamed?.[12] === 27 && byName.unnamed?.[13] === 33 && byName['North gate']?.[12] === 10
        && byName['North gate']?.[13] === 7 && !createdEls.some((c) => c.properties.category === 'site_limit'), byName);
    const stored = JSON.parse((await tp.evaluate(() => globalThis.__storage))['render-presets.json']).presets.map((p) => p.name);
    check('elements: the new preset is added, renamed as its name is taken, and the identical one skipped',
        JSON.stringify(stored) === JSON.stringify(['Dusk', 'Morning', 'Morning (2)']) && /1 render preset added/.test(done), { stored, done });
    check('elements: no page errors in the target project', target.errors.length === 0, target.errors.join(' | '));
    await target.context.close();
};
