// Reads and creates the non-building elements of a transfer in Forma. The pure part is elementCopy.ts.

import { Forma } from "forma-embedded-view-sdk/auto";
import {
    CopiedElement, CopiedRepresentation, ElementDef, EXCLUDED_CATEGORIES, MAX_DEPTH, categoryOf, elementHash, fromBase64,
    placeShifted, toBase64,
} from "./elementCopy";
import type { Shift } from "./transfer";

type Urn = Parameters<typeof Forma.elements.get>[0]['urn'];
type FormaElement = Awaited<ReturnType<typeof Forma.elements.get>>['element'];
/** Elements by URN, as `elements.get` returns them (keyed by plain string here, for lookups by child URN). */
type ElementMap = Record<string, FormaElement>;

/** A direct child of the proposal root that the transfer can copy. */
export interface TopLevel {
    path: string;
    urn: string;
    category: string;
    name?: string;
    /** False when Forma's licensing forbids exporting it (some purchased context data) or anything under it. */
    exportable: boolean;
}

export interface Scan {
    items: TopLevel[];
    elements: ElementMap;
}

const licensedOut = (urn: string, elements: ElementMap, depth = 0): boolean => {
    const el = elements[urn];
    if (!el || depth > MAX_DEPTH) return false;
    if (el.metadata?.licensing?.exportable === false) return true;
    return (el.children ?? []).some((c) => licensedOut(c.urn, elements, depth + 1));
};

/**
 * The proposal's top-level elements other than buildings: anything that is a building, or a group holding
 * buildings, is left to the building transfer, and terrain and buildings are never offered.
 */
export const scanTopLevel = async (buildingPaths: string[]): Promise<Scan> => {
    const rootUrn = await Forma.udm.getRootUrn() as Urn;
    const { element: root, elements } = await Forma.elements.get({ urn: rootUrn, recursive: true });
    const items: TopLevel[] = [];
    for (const child of root.children ?? []) {
        const path = `root/${child.key}`;
        if (buildingPaths.some((b) => b === path || b.startsWith(`${path}/`))) continue;
        const el = elements[child.urn];
        const category = categoryOf(el?.properties?.category, child.urn);
        if (EXCLUDED_CATEGORIES.has(category) || category === 'system:terrain') continue;
        const name = typeof el?.properties?.name === 'string' ? el.properties.name : child.name;
        items.push({ path, urn: child.urn, category, name, exportable: !licensedOut(child.urn, elements) });
    }
    return { items, elements };
};

const readRepresentation = async (rep: any): Promise<CopiedRepresentation> => {
    const extra = {
        ...(rep.selection !== undefined ? { selection: rep.selection } : {}),
        ...(rep.properties ? { properties: rep.properties } : {}),
    };
    if (rep.type === 'embedded-json') return { kind: 'json', data: rep.data, ...extra };
    if (rep.type === 'embedded-binary') return { kind: 'blob', data: rep.data, ...extra };
    const { data } = await Forma.elements.blobs.get({ blobId: rep.blobId });
    return { kind: 'blob', data: toBase64(data), ...extra };
};

/**
 * Reads the given top-level elements with everything under them. Definitions are shared, so an element used
 * many times is read once; `onProgress` gets the number of top-level elements done.
 */
export const readElements = async (
    items: TopLevel[], scan: Scan, onProgress: (done: number) => void,
): Promise<{ defs: Record<string, ElementDef>; elements: CopiedElement[] }> => {
    const defs: Record<string, ElementDef> = {};
    const ids = new Map<string, string>();
    const elements: ElementMap = { ...scan.elements };

    const encode = async (urn: string, depth: number): Promise<string> => {
        const known = ids.get(urn);
        if (known) return known;
        if (depth > MAX_DEPTH) throw new Error('the element hierarchy is too deep to copy');
        let el: FormaElement | undefined = elements[urn];
        if (!el) {
            const got = await Forma.elements.get({ urn: urn as Urn, recursive: true });
            Object.assign(elements, got.elements);
            el = got.element;
        }
        const id = `d${ids.size}`;
        ids.set(urn, id);
        const representations: Record<string, CopiedRepresentation> = {};
        for (const [name, rep] of Object.entries(el.representations ?? {})) {
            if (rep) representations[name] = await readRepresentation(rep);
        }
        const children: ElementDef['children'] = [];
        for (const c of el.children ?? []) {
            children.push({
                def: await encode(c.urn, depth + 1),
                ...(c.key !== undefined ? { key: c.key } : {}),
                ...(c.transform ? { transform: [...c.transform] } : {}),
            });
        }
        defs[id] = { properties: { ...(el.properties ?? {}) }, representations, children };
        return id;
    };

    const out: CopiedElement[] = [];
    for (const [i, item] of items.entries()) {
        const def = await encode(item.urn, 0);
        const { transform } = await Forma.elements.getWorldTransform({ path: item.path });
        out.push({ category: item.category, ...(item.name ? { name: item.name } : {}), transform: [...transform], def, hash: '' });
        onProgress(i + 1);
    }
    for (const e of out) e.hash = elementHash(e.def, defs);
    return { defs, elements: out };
};

/** Creates definitions in Forma, children first, each once; returns the URN for a definition. */
export const elementCreator = (defs: Record<string, ElementDef>) => {
    const created = new Map<string, Promise<Urn>>();
    const create = (id: string, depth = 0): Promise<Urn> => {
        const known = created.get(id);
        if (known) return known;
        const run = (async () => {
            const def = defs[id];
            if (!def || depth > MAX_DEPTH) throw new Error('the file is missing part of this element');
            const children = [];
            for (const c of def.children) {
                children.push({ urn: await create(c.def, depth + 1), ...(c.key !== undefined ? { key: c.key } : {}), ...(c.transform ? { transform: c.transform as any } : {}) });
            }
            const representations: Record<string, any> = {};
            for (const [name, r] of Object.entries(def.representations)) {
                const extra = { ...(r.selection !== undefined ? { selection: r.selection } : {}), ...(r.properties ? { properties: r.properties } : {}) };
                if (r.kind === 'json') representations[name] = { type: 'embedded-json', data: r.data, ...extra };
                else {
                    const { blobId } = await Forma.integrateElements.uploadFile({ data: fromBase64(r.data as string) });
                    representations[name] = { type: 'linked', blobId, ...extra };
                }
            }
            const { urn } = await Forma.integrateElements.createElementV2({
                properties: def.properties as any, representations, ...(children.length ? { children } : {}),
            });
            return urn;
        })();
        created.set(id, run);
        // A failure is not cached, so a later element using the same definition tries again.
        run.catch(() => created.delete(id));
        return run;
    };
    return create;
};

/** Creates one top-level element and adds it to the proposal, moved by the site offset. */
export const addElement = async (element: CopiedElement, create: (id: string) => Promise<Urn>, shift: Shift): Promise<string> => {
    const urn = await create(element.def);
    const { path } = await Forma.elements.add({ urn, transform: placeShifted(element.transform, shift), ...(element.name ? { name: element.name } : {}) });
    return path;
};
